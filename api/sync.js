// Vercel serverless function: POST /api/sync
// Rubric > a criterion edited (its wording or timestamps) > Update notes. The page sends the criterion before and
// after the edit, the row's verdict and reason, and its Went Well / Went Wrong entries. Back come the reason and the
// entries rewritten only where they no longer match the edited criterion. Text only: nothing is invented beyond what
// the criterion, the reason and the notes say.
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
const EFFORT = "medium";
const PRICE_IN = 4, PRICE_OUT = 20;           // USD per million tokens for MODEL (update if prices change)

const SYSTEM = `You keep a video-editing task's review notes in step with its rubric. The reviewer just edited one rubric criterion (its wording and/or its source-clip timestamps). The row's reason for its verdict and the "Went Well" / "Went Wrong" entries tagged with this criterion were written for the old version, so some of them may now describe it wrongly.

Your job:
1. reason: the reviewer's reason for the verdict, updated only where it no longer fits the edited criterion (a requirement that changed, a moment that moved, a detail that was added or dropped). Return it unchanged if it still fits. If <reason_before> is given, the reviewer has already corrected the reason: return <reason> exactly as it is, and treat what changed between the two as a change the notes must follow (an entry repeating a fact the new reason corrects gets that fact corrected too).
2. notes: the entries (prose only; the page keeps their tags). Return an entry only if it must change to match the edited criterion: same voice, same length, the same facts about the video, only what the edit makes wrong is changed. An entry that covers other criteria too keeps everything about them. Return "" for an entry only if it was solely about something the edit removed. Leave out entries that don't need changing.

Rules: never invent what the video does or doesn't show; what the entries say about the generated video stays as it is unless the edit makes it contradict the criterion. Never add timestamps (the page handles tags). No markdown.`;

const SCHEMA = { type: "object", additionalProperties: false, required: ["reason", "notes"],
  properties: { reason: { type: "string" },
    notes: { type: "array", items: { type: "object", additionalProperties: false, required: ["k", "text"], properties: { k: { type: "integer" }, text: { type: "string" } } } } } };

const sameSecret = (a, b) => { const h = s => crypto.createHash("sha256").update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, n);

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const key = process.env.ANTHROPIC_API_KEY, pass = process.env.CHECK_PASSWORD;
  if (!key || !pass) return res.status(500).json({ error: "The site is missing ANTHROPIC_API_KEY or CHECK_PASSWORD in its Vercel Environment Variables. Add both, then redeploy." });
  if (!sameSecret(req.headers["x-check-password"] || "", pass)) return res.status(401).json({ error: "Wrong password." });

  const b = typeof req.body === "string" ? safeJSON(req.body) : (req.body || {});
  const row = b.row || {}, before = b.before || {};
  if (!row.crit) return res.status(400).json({ error: "Nothing to update." });
  const notes = (Array.isArray(b.notes) ? b.notes : []).slice(0, 40);
  const text = `<prompt>\n${clip(b.prompt, 3000) || "(not given)"}\n</prompt>

<criterion_before>
${clip(before.crit, 3000)}
Timestamps: ${clip(before.ts, 1000) || "(none)"}
</criterion_before>

<criterion_after id="${clip(row.id, 10)}" polarity="${row.kind === "E" ? "negative" : "positive"}"${row.verdict ? ` verdict="${clip(row.verdict, 6)}"` : ""}>
${clip(row.crit, 3000)}
Timestamps: ${clip(row.ts, 1000) || "(none)"}
</criterion_after>

${before.reason ? `<reason_before>${clip(before.reason, 1500)}</reason_before>\n` : ""}<reason>${clip(row.reason, 1500)}</reason>

<notes>
${notes.map(n => `<entry k="${Number.isInteger(n.k) ? n.k : 0}" list="${clip(n.side, 12)}"${n.shared ? ' shared="yes"' : ""}>${clip(n.text, 1500)}</entry>`).join("\n") || "(none)"}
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
  if (!report || typeof report.reason !== "string") return res.status(502).json({ error: "The model's reply could not be read.", meta });
  return res.status(200).json({ report, meta });
}
function safeJSON(s) { try { return JSON.parse(s); } catch { return null; } }
