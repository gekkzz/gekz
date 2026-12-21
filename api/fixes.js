// Vercel serverless function: POST /api/fixes
// Flags tab > Fixes > Summarize. The page sends every change still in place on the task, grouped by criterion (raw
// before/after text), and gets back one short summary per group saying what was changed and what it was changed to.
// Text only: nothing is described beyond what the before/after text shows.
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

const SYSTEM = `You write a reviewer's change log for a video-editing task. The reviewer corrected parts of the task: rubric criteria (ID, polarity, weight, wording, source-clip timestamps, Pass/Fail verdict, reason), the "Went Well" and "Went Wrong" notes, the prompt, or the Multi-Take moments. For each section you get the raw before/after text of every change.

For each section write one short summary of what was changed and what it was changed to.

Rules:
- Say what it is now, concretely: the new wording's substance, the new timestamps, the new verdict and why (from the reason). Mention what it was only as far as it makes the change clear.
- Keep exact values that matter (timestamps, IDs, weights, Pass/Fail) as written.
- Use plain past tense, starting with the change: "Reworded the criterion to ...", "Changed the timestamps to ...", "Flipped the verdict to Fail: ...", "Added a Went Wrong entry saying ...", "Removed ...".
- One to three sentences per section. No preamble, no section label (the page adds it), no markdown.
- Describe only what the text shows. Never guess why the reviewer made a change unless the new reason or notes say it.
- A small edit (spelling, punctuation, a word or two) gets a short line saying so, e.g. "Fixed a typo in the criterion ('teh' to 'the').".
- Return one summary per section, with its key exactly as given.`;

const SCHEMA = { type: "object", additionalProperties: false, required: ["summaries"],
  properties: { summaries: { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "text"], properties: { key: { type: "string" }, text: { type: "string" } } } } } };

const sameSecret = (a, b) => { const h = s => crypto.createHash("sha256").update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, n);

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const key = process.env.ANTHROPIC_API_KEY, pass = process.env.CHECK_PASSWORD;
  if (!key || !pass) return res.status(500).json({ error: "The site is missing ANTHROPIC_API_KEY or CHECK_PASSWORD in its Vercel Environment Variables. Add both, then redeploy." });
  if (!sameSecret(req.headers["x-check-password"] || "", pass)) return res.status(401).json({ error: "Wrong password." });

  const b = typeof req.body === "string" ? safeJSON(req.body) : (req.body || {});
  const secs = (Array.isArray(b.sections) ? b.sections : []).slice(0, 80);
  if (!secs.length) return res.status(400).json({ error: "No changes were sent." });
  const text = `<prompt>\n${clip(b.prompt, 3000) || "(not given)"}\n</prompt>\n\n` + secs.map(s => `<section key="${clip(s.key, 80).replace(/"/g, "'")}" label="${clip(s.label, 80).replace(/"/g, "'")}"${s.polarity ? ` polarity="${clip(s.polarity, 10)}"` : ""}>
${s.criterion ? `<current_criterion>${clip(s.criterion, 1500)}</current_criterion>\n` : ""}<changes>
${clip(s.changes, 6000)}
</changes>
</section>`).join("\n\n") + "\n\nWrite one summary per section.";

  const started = Date.now();
  let api;
  try {
    api = await claudeFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 6000, output_config: { effort: EFFORT, format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM, messages: [{ role: "user", content: text }] })
    });
  } catch (e) { return res.status(502).json({ error: "Could not reach the Claude API: " + e.message }); }
  const data = await api.json().catch(() => null);
  if (!api.ok) { const msg = (data && data.error && data.error.message) || ("HTTP " + api.status); return res.status(api.status === 401 ? 500 : 502).json({ error: "Claude API error: " + msg }); }
  const usage = (data && data.usage) || {}, inT = usage.input_tokens || 0, outT = usage.output_tokens || 0;
  const meta = { model: MODEL, input_tokens: inT, output_tokens: outT, cost_usd: (inT * PRICE_IN + outT * PRICE_OUT) / 1e6, seconds: (Date.now() - started) / 1000 };
  if (data.stop_reason === "refusal") return res.status(502).json({ error: "The model declined to write the summaries.", meta });
  if (data.stop_reason === "schema_enforcement_failed") return res.status(502).json({ error: "Claude's reply didn't come back in the layout the app needs, even after asking again. Try once more.", meta });
  if (data.stop_reason === "max_tokens") return res.status(502).json({ error: "The reply was cut off. Try again.", meta });
  const report = safeJSON((data.content || []).filter(x => x.type === "text").map(x => x.text).join(""));
  if (!report || !Array.isArray(report.summaries)) return res.status(502).json({ error: "The model's reply could not be read.", meta });
  return res.status(200).json({ report, meta });
}
function safeJSON(s) { try { return JSON.parse(s); } catch { return null; } }
