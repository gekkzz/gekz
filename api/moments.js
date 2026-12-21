// Vercel serverless function: POST /api/moments
// Multi-Take Moments > Scan Clips/Timestamps. For each line ("description: Clip N a-b, acceptable / not acceptable
// (reason)") the page sends six frames from that range of the clip (one picture, each frame labelled with its time)
// and what's said there (transcribed in the browser by Whisper, with times in the clip). Back comes, per line, whether
// the description matches what happens in that range and whether the verdict's reason holds up.

import crypto from "node:crypto";

export const config = { maxDuration: 120 };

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
const MAX_MS = 115000;                             // maxDuration above, less a few seconds to answer the page

const MODEL = "claude-opus-5-6";
const EFFORT = "medium";
const PRICE_IN = 4, PRICE_OUT = 20;           // USD per million tokens for MODEL (update if prices change)

const SYSTEM = `You check a reviewer's "multi-take moments" for a video-editing task. The source clips contain several takes of the same moment; for each take the reviewer wrote a line: a description of the moment, a clip and time range, and whether that take is acceptable (if not, why).

For each line you get six frames from that range of the clip (each labelled with its time in the clip) and a transcript of what is said from about a second before the range to about a second after it, with times in the clip.

Decide for each line:
- ok: the described moment happens in this range (what's shown and/or said matches the description), and the verdict's reason (if any) fits what the frames and transcript show.
- issue: the described action or line is not in this range at all (it happens clearly outside it, or not at all), or what's shown/said clearly contradicts the description or the reason (e.g. the reason says no bottle is visible but the frames show one; the reason says she stops after a word but the transcript shows her finishing).
- unsure: the material can't settle it (a fine judgement like whether a pause is long enough, missing frames or transcript, a detail too small to see).

Be lenient about times: a range that starts or ends a little early or late, or cuts a word or two, is fine. Only call the times wrong when the action is not inside the range at all. Transcripts are machine-made: small word differences are not a problem; judge the meaning. The transcript only covers about a second either side of the range, so whatever it contains was said in or right around the range; its times are approximate (a few tenths of a second).

For issue and unsure give a short, concrete note the reviewer can act on (what you saw or heard, and where, e.g. "The line is said at 0:31-0:33, after this range" or "The bottle is visible in all six frames"). For ok, note can be empty. Return one result per line with its k.`;

const SCHEMA = { type: "object", additionalProperties: false, required: ["results"],
  properties: { results: { type: "array", items: { type: "object", additionalProperties: false, required: ["k", "status", "note"],
    properties: { k: { type: "integer" }, status: { type: "string", enum: ["ok", "issue", "unsure"] }, note: { type: "string" } } } } } };

const sameSecret = (a, b) => { const h = s => crypto.createHash("sha256").update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").slice(0, n);
const fmt = t => { t = Math.max(0, +t || 0); const m = Math.floor(t / 60); return m + ":" + (t - m * 60).toFixed(2).padStart(5, "0"); };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const key = process.env.ANTHROPIC_API_KEY, pass = process.env.CHECK_PASSWORD;
  if (!key || !pass) return res.status(500).json({ error: "The site is missing ANTHROPIC_API_KEY or CHECK_PASSWORD in its Vercel Environment Variables. Add both, then redeploy." });
  if (!sameSecret(req.headers["x-check-password"] || "", pass)) return res.status(401).json({ error: "Wrong password." });

  const b = typeof req.body === "string" ? safeJSON(req.body) : (req.body || {});
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 12);
  if (!items.length) return res.status(400).json({ error: "No lines were sent." });
  const content = [{ type: "text", text: `<prompt>\n${clip(b.prompt, 3000) || "(not given)"}\n</prompt>\n\nCheck these ${items.length} lines.` }];
  items.forEach(it => {
    const words = Array.isArray(it.words) ? it.words.slice(0, 80).map(w => `[${fmt(w.start)}-${fmt(w.end)}] ${clip(w.text, 300)}`).join("\n") : "";
    content.push({ type: "text", text: `<line k="${Number.isInteger(it.k) ? it.k : 0}">
Description: ${clip(it.desc, 600)}
Range: ${clip(it.range, 80)}
Verdict: ${clip(it.verdict, 20) || "(none)"}${it.reason ? `\nReason: ${clip(it.reason, 600)}` : ""}
Transcript (times in the clip):
${words || "(no transcript" + (it.note ? ": " + clip(it.note, 200) : "") + ")"}
Frames: ${it.sheet ? "the picture below" : "(none" + (it.note ? ": " + clip(it.note, 200) : "") + ")"}
</line>` });
    if (typeof it.sheet === "string" && it.sheet.length > 100 && it.sheet.length < 2e6) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: it.sheet } });
  });

  const started = Date.now();
  let api;
  try {
    api = await claudeFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 6000, output_config: { effort: EFFORT, format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM, messages: [{ role: "user", content }] })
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
  if (!report || !Array.isArray(report.results)) return res.status(502).json({ error: "The model's reply could not be read.", meta });
  return res.status(200).json({ report, meta });
}
function safeJSON(s) { try { return JSON.parse(s); } catch { return null; } }
