// Vercel serverless function: POST /api/trim
// Rubric > a timestamp taken out of a row's Timestamps field > Update criterion. The page sends the criterion, the
// timestamps it keeps, the ones taken out, the row's reason and its Went Well / Went Wrong entries. Back comes the
// criterion without the wording (and the timestamps) of the removed moments, and the reason and entries rewritten only
// where they describe those moments. Text only: nothing new is written beyond trimming what is there.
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
const EFFORT = "medium";   // trimming the right words matters more than speed here
const PRICE_IN = 4, PRICE_OUT = 20;           // USD per million tokens for MODEL (update if prices change)

const SYSTEM = `You edit one rubric criterion for a video-editing task after the reviewer removed one or more source-clip timestamps from it.

How these criteria are built: "The video should have <the moment>, <alternative wordings joined by commas and "or">, ... (<Clip N a-b> or <Clip N a-b> or ...)". Each alternative describes the moment as it appears in one timestamp, and the alternatives almost always come in the same order as the timestamps in the closing parentheses. Some parts describe the moment in general and apply to every timestamp (for example on-screen text, or "any wording with that meaning"): keep those.

Your job:
1. crit: the criterion with the wording that belongs only to the removed timestamps taken out, and those timestamps taken out of the closing parentheses. Fix the joiners so it still reads naturally: with two alternatives left, "A or B"; with one left, just that wording, without "or". Keep every other word exactly as it is: same voice, same opening ("The video should have ..."), same punctuation style, same kept timestamps in the same order and format. If you can't tell which wording belongs to a removed timestamp, only take the timestamp out of the parentheses.
2. reason: the reviewer's reason for the verdict, unchanged unless it describes a removed moment; then trim that part only. Return it unchanged if it doesn't.
3. notes: the row's Went Well / Went Wrong entries (prose only; the page keeps the tags). Return an entry only if it must change: trimmed so it no longer describes a removed moment, or "" if the whole entry was only about removed moments. Leave out entries that don't need changing.

Never add new content, never rephrase what doesn't need it, no markdown.`;

const SCHEMA = { type: "object", additionalProperties: false, required: ["crit", "reason", "notes"],
  properties: { crit: { type: "string" }, reason: { type: "string" },
    notes: { type: "array", items: { type: "object", additionalProperties: false, required: ["k", "text"], properties: { k: { type: "integer" }, text: { type: "string" } } } } } };

const sameSecret = (a, b) => { const h = s => crypto.createHash("sha256").update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, n);

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const key = process.env.ANTHROPIC_API_KEY, pass = process.env.CHECK_PASSWORD;
  if (!key || !pass) return res.status(500).json({ error: "The site is missing ANTHROPIC_API_KEY or CHECK_PASSWORD in its Vercel Environment Variables. Add both, then redeploy." });
  if (!sameSecret(req.headers["x-check-password"] || "", pass)) return res.status(401).json({ error: "Wrong password." });

  const b = typeof req.body === "string" ? safeJSON(req.body) : (req.body || {});
  const row = b.row || {}, removed = (Array.isArray(b.removed) ? b.removed : []).slice(0, 20).map(x => clip(x, 80));
  if (!row.crit || !removed.length) return res.status(400).json({ error: "Nothing to update." });
  const notes = (Array.isArray(b.notes) ? b.notes : []).slice(0, 40);
  const text = `<prompt>\n${clip(b.prompt, 3000) || "(not given)"}\n</prompt>

<criterion id="${clip(row.id, 10)}" polarity="${row.kind === "E" ? "negative" : "positive"}"${row.verdict ? ` verdict="${clip(row.verdict, 6)}"` : ""}>
${clip(row.crit, 3000)}
</criterion>

<timestamps_kept>${clip(row.ts, 1000) || "(none)"}</timestamps_kept>
<timestamps_removed>${removed.join("; ")}</timestamps_removed>

<reason>${clip(row.reason, 1500)}</reason>

<notes>
${notes.map(n => `<entry k="${Number.isInteger(n.k) ? n.k : 0}" list="${clip(n.side, 12)}">${clip(n.text, 1500)}</entry>`).join("\n") || "(none)"}
</notes>`;

  const started = Date.now();
  let api;
  try {
    api = await claudeFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 4000, output_config: { effort: EFFORT, format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM, messages: [{ role: "user", content: text }] })
    });
  } catch (e) { return res.status(502).json({ error: "Could not reach the Claude API: " + e.message }); }
  const data = await api.json().catch(() => null);
  if (!api.ok) { const msg = (data && data.error && data.error.message) || ("HTTP " + api.status); return res.status(api.status === 401 ? 500 : 502).json({ error: "Claude API error: " + msg }); }
  const usage = (data && data.usage) || {}, inT = usage.input_tokens || 0, outT = usage.output_tokens || 0;
  const meta = { model: MODEL, input_tokens: inT, output_tokens: outT, cost_usd: (inT * PRICE_IN + outT * PRICE_OUT) / 1e6, seconds: (Date.now() - started) / 1000 };
  if (data.stop_reason === "refusal") return res.status(502).json({ error: "The model declined.", meta });
  if (data.stop_reason === "schema_enforcement_failed") return res.status(502).json({ error: "Claude's reply didn't come back in the layout the app needs, even after asking again. Try once more.", meta });
  if (data.stop_reason === "max_tokens") return res.status(502).json({ error: "The reply was cut off. Try again.", meta });
  const report = safeJSON((data.content || []).filter(x => x.type === "text").map(x => x.text).join(""));
  if (!report || typeof report.crit !== "string") return res.status(502).json({ error: "The model's reply could not be read.", meta });
  return res.status(200).json({ report, meta });
}
function safeJSON(s) { try { return JSON.parse(s); } catch { return null; } }
