// Vercel serverless function: POST /api/notes
// Rubric > a verdict flipped (Pass to Fail, or Fail to Pass). The page moves that criterion from Went Well to Went Wrong
// (or back) and asks here for the wording: the new entry, written from the criterion and the reviewer's reason, and the
// entries that covered several criteria rewritten without this one. Text only, no frames: nothing is invented beyond
// what the criterion, the reviewer's reason and the old notes say.
//
// Uses the same Environment Variables as the other functions:
//   ANTHROPIC_API_KEY  your key from the Claude Console (never put it in index.html or GitHub)
//   CHECK_PASSWORD     the password the page asks for
import crypto from "node:crypto";

export const config = { maxDuration: 60 };

/* Claude can be briefly overloaded: a busy reply (429, 5xx, 529) or a dropped connection is tried again twice, after a short pause */
async function claudeFetch(url, opts){
  const waits = [2000, 6000], t0 = Date.now(); let misses = 0;
  for (let i = 0; ; ){
    let r = null; const t1 = Date.now();
    try { r = await fetch(url, opts); }
    catch (e) { if (i >= waits.length) throw e; }
    if (r && r.ok){
      /* Opus 5.6 can miss the JSON layout it was given (stop_reason "schema_enforcement_failed"): ask again, up to twice,
         while another try as long as this one still fits in the function's time limit */
      const d = await r.clone().json().catch(() => null), now = Date.now();
      if (!d || d.stop_reason !== "schema_enforcement_failed" || misses >= 2 || (now - t0) + (now - t1) * 1.2 > MAX_MS) return r;
      misses++; continue;
    }
    if (r && (![429, 500, 502, 503, 504, 529].includes(r.status) || i >= waits.length)) return r;
    await new Promise(ok => setTimeout(ok, waits[i++]));
  }
}
const MAX_MS = 55000;                             // maxDuration above, less a few seconds to answer the page

const MODEL = "claude-opus-5-6";
const EFFORT = "low";
const PRICE_IN = 4, PRICE_OUT = 20;           // USD per million tokens for MODEL (update if prices change)

const SYSTEM = `You keep a video reviewer's notes in step with their rubric. A generated video was graded against criteria. Each criterion is Positive ("The video should ...": Pass means the video does it) or Negative ("The video should not ...": Pass means the video avoids it). The notes have two lists:
- Went Well: one entry per thing the video got right.
- Went Wrong: one entry per thing it got wrong, saying what happens instead and what was needed.

The reviewer has just changed one criterion's verdict. You write:
1. "entry": the new entry for the list it now belongs in (Went Wrong if it now fails, Went Well if it now passes).
2. "rewrites": the entries from the other list that covered this criterion together with others, rewritten so they no longer cover it.

Rules:
- Ground everything in what you are given: the criterion, the reviewer's reason for the new verdict, the previous reason, the prompt, and the existing entries. The reviewer's reason is the truth about what the video does; never contradict it and never invent details (times, objects, colours, words) it doesn't support.
- If the reviewer's reason is thin, say only what it supports, in the shape of the other entries: for Went Wrong, what the video does and what the criterion needed; for Went Well, what the video does right.
- Match the existing entries' voice exactly: plain present tense, describing what is on screen, one to three sentences, no hedging, no criterion IDs, no timestamps, no "the reviewer". Write "the video" or "the edit" the way the examples do.
- For a rewrite, keep the entry's wording as it is and only take out what belongs to the criterion being moved, mending the sentence so it still reads naturally. Never add anything.
- Output only the prose. The page adds the [ID, timestamps] tag in front itself.`;

const SCHEMA = { type: "object", additionalProperties: false, required: ["entry", "rewrites"],
  properties: {
    entry: { type: "string" },
    rewrites: { type: "array", items: { type: "object", additionalProperties: false, required: ["i", "text"], properties: { i: { type: "integer" }, text: { type: "string" } } } } } };

const sameSecret = (a, b) => { const h = s => crypto.createHash("sha256").update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, n);

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const key = process.env.ANTHROPIC_API_KEY, pass = process.env.CHECK_PASSWORD;
  if (!key || !pass) return res.status(500).json({ error: "The site is missing ANTHROPIC_API_KEY or CHECK_PASSWORD in its Vercel Environment Variables. Add both, then redeploy." });
  if (!sameSecret(req.headers["x-check-password"] || "", pass)) return res.status(401).json({ error: "Wrong password." });

  const b = typeof req.body === "string" ? safeJSON(req.body) : (req.body || {});
  const row = b.row || {};
  if (!String(row.crit || "").trim()) return res.status(400).json({ error: "No criterion was sent." });
  const nowFails = row.verdict === "fail", list = nowFails ? "Went Wrong" : "Went Well", other = nowFails ? "Went Well" : "Went Wrong";
  const examples = (Array.isArray(b.examples) ? b.examples : []).slice(0, 10).map(x => "- " + clip(x, 700)).join("\n") || "(none yet)";
  const rewrites = (Array.isArray(b.rewrites) ? b.rewrites : []).slice(0, 12).map(x => `#${parseInt(x.i)}: ${clip(x.text, 1200)}`).join("\n") || "(none)";
  const text = `<prompt>\n${clip(b.prompt, 3000) || "(not given)"}\n</prompt>

<criterion type="${row.kind === "E" ? "Negative" : "Positive"}">\n${clip(row.crit, 1500)}\n</criterion>

<new_verdict>${nowFails ? "Fail" : "Pass"}</new_verdict>
<reviewer_reason>\n${clip(row.reason, 1500) || "(none)"}\n</reviewer_reason>
<previous_reason>\n${clip(row.old_reason, 1500) || "(none)"}\n</previous_reason>

<${list.replace(" ", "_").toLowerCase()}_examples>\n${examples}\n</${list.replace(" ", "_").toLowerCase()}_examples>

<${other.replace(" ", "_").toLowerCase()}_entries_to_rewrite>
These ${other} entries covered this criterion together with others. Rewrite each without this criterion's part (keep its number as "i").
${rewrites}
</${other.replace(" ", "_").toLowerCase()}_entries_to_rewrite>

Write the new ${list} entry and the rewrites.`;

  const started = Date.now();
  let api;
  try {
    api = await claudeFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 3000, output_config: { effort: EFFORT, format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM, messages: [{ role: "user", content: text }] })
    });
  } catch (e) { return res.status(502).json({ error: "Could not reach the Claude API: " + e.message }); }
  const data = await api.json().catch(() => null);
  if (!api.ok) { const msg = (data && data.error && data.error.message) || ("HTTP " + api.status); return res.status(api.status === 401 ? 500 : 502).json({ error: "Claude API error: " + msg }); }
  const usage = (data && data.usage) || {}, inT = usage.input_tokens || 0, outT = usage.output_tokens || 0;
  const meta = { model: MODEL, input_tokens: inT, output_tokens: outT, cost_usd: (inT * PRICE_IN + outT * PRICE_OUT) / 1e6, seconds: (Date.now() - started) / 1000 };
  if (data.stop_reason === "refusal") return res.status(502).json({ error: "The model declined to write this note.", meta });
  if (data.stop_reason === "schema_enforcement_failed") return res.status(502).json({ error: "Claude's reply didn't come back in the layout the app needs, even after asking again. Try once more.", meta });
  if (data.stop_reason === "max_tokens") return res.status(502).json({ error: "The reply was cut off. Try again.", meta });
  const report = safeJSON((data.content || []).filter(x => x.type === "text").map(x => x.text).join(""));
  if (!report || typeof report.entry !== "string") return res.status(502).json({ error: "The model's reply could not be read.", meta });
  return res.status(200).json({ report, meta });
}
function safeJSON(s) { try { return JSON.parse(s); } catch { return null; } }
