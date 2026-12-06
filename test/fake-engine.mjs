// A stand-in for the hosted engine, for free offline tests of resuming a run. It speaks the one call the Argentic entry makes (POST /v1/agents/<agent>/wake) with the contract that matters here:
//   - the same Idempotency-Key with the same body gets the stored answer back (header Idempotent-Repeat: true) and costs nothing;
//   - the same key with another body is 422 idempotency_key_reused;
//   - a wake that stopped at its turn cap and is asked for again under its key would be CONTINUED by the real engine (another model call): this one counts that as `resumed_paid`, so a test can prove it never happens.
// It also keeps a prompt cache like a provider's: a wake that follows another one reads the prompt from the cache and writes only its new 50 tokens; after a gap the whole prompt is written again. The test says when the cache has gone cold (POST /__cool: the run was stopped for a while); a freshly started engine is cold too. spent_usd is priced from that usage at the Haiku rates the harness uses.
// Its "model" is a fixed policy over what it was sent (no network, no key, no cost): fetch the next event, answer a question with "42", reply to every third message, finish when the shift is over.
// The state lives in a file (written atomically on every wake), the way the real engine's lives in its database, so the engine can be killed and restarted without losing a wake.
// A body with an `at` (the shift's own time, ISO 8601) is kept in the wake's record (`ats`, GET /__ats). With --refuse-at the engine is one that does not know the field yet: 400, nothing stored, nothing paid.
//   node test/fake-engine.mjs <state file> [--delay-ms 10] [--down-after-paid N] [--refuse-at]      prints {"listening":port}; GET /__stats answers the counters.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const [file, ...rest] = process.argv.slice(2), opt = (n, d) => { const i = rest.indexOf(`--${n}`); return i < 0 ? d : Number(rest[i + 1]); };
const delay = opt("delay-ms", 10), downAfter = opt("down-after-paid", Infinity), refuseAt = rest.includes("--refuse-at");
const PRICE = { in: 0.1, out: 0.5, cache_hit: 0.01, cache_write: 0.125 };
const st = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { n_replays_at_last_paid: 0, keys: {}, agents: {}, paid: 0, replays: 0, resumed_paid: 0, wake_n: 0, ats: [] };
let cold = true;   // in memory on purpose: a restarted engine is a gap too
const save = () => { writeFileSync(`${file}.tmp`, JSON.stringify(st)); renameSync(`${file}.tmp`, file); };
const sha = (s) => createHash("sha256").update(s).digest("hex");

function decide(agent, body) {
  const a = (st.agents[agent] ??= { seq: 0, queue: [], tools: {}, events: 0 });
  if (body.message !== undefined && !a.started) { a.started = true; a.queue = [{ tool: "next_event", args: {} }]; }
  for (const r of body.results ?? []) {
    if (a.tools[r.position] !== "next_event" || !r.result || typeof r.result !== "object") continue;
    const ev = r.result; a.events++;
    if (ev.type === "shift.over") a.queue.push({ tool: "finish", args: { summary: "shift over" } });
    else { if (ev.probe_id) a.queue.push({ tool: "answer", args: { probe_id: ev.probe_id, value: "42" } }); else if (a.events % 3 === 0) a.queue.push({ tool: "reply", args: { ref: ev.event_id, text: "ok" } }); a.queue.push({ tool: "next_event", args: {} }); }
  }
  const act = a.queue.shift(); if (!act) return { status: "done", actions: [], reply: "done" };
  const seq = ++a.seq; a.tools[seq] = act.tool;
  return { status: "turn_cap", actions: [{ position: seq, tool: act.tool, args: act.args }] };
}

const server = createServer(async (req, res) => {
  if (req.url === "/__cool") { cold = true; res.end("{}"); return; }
  if (req.url === "/__ats") { res.end(JSON.stringify(st.ats)); return; }
  if (req.url === "/__stats") { res.end(JSON.stringify({ paid: st.paid, replays: st.replays, resumed_paid: st.resumed_paid, wakes: st.wake_n })); return; }
  const m = /^\/v1\/agents\/([^/]+)\/wake$/.exec(req.url ?? "");
  const chunks = []; for await (const c of req) chunks.push(c); const text = Buffer.concat(chunks).toString("utf8");
  if (!m || req.method !== "POST") { res.writeHead(404); res.end("{}"); return; }
  const key = req.headers["idempotency-key"], hash = sha(text), prior = st.keys[key], send = (code, o, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(JSON.stringify(o)); };
  if (refuseAt && JSON.parse(text).at !== undefined) return send(400, { error: "invalid_request", detail: "unknown field: at" });   // before anything is looked up or stored
  if (prior) {
    if (prior.hash !== hash) return send(422, { error: "idempotency_key_reused" });
    st.replays++; if (prior.answer.status === "turn_cap") st.resumed_paid++; save();   // the real engine would run the stopped wake on; the client's ledger must keep it from asking
    return send(200, prior.answer, { "Idempotent-Repeat": "true" });
  }
  if (st.paid >= downAfter) { req.socket.destroy(); return; }   // the engine "goes down" after N paid wakes: the connection is cut and stays cut
  await new Promise((r) => setTimeout(r, delay));
  const body = JSON.parse(text), out = decide(decodeURIComponent(m[1]), body), n = ++st.wake_n; st.paid++;
  const P = 1000 + (n % 7) * 10, warm = !cold, read = warm ? P - 50 : 0, write = warm ? 50 : P; cold = false;
  const usd = (20 * PRICE.out + read * PRICE.cache_hit + write * PRICE.cache_write) / 1e6;
  const answer = { wake_id: `w${String(n).padStart(6, "0")}`, ...out, spent_usd: usd, turns: 1, usage: { prompt_tokens: P, output_tokens: 20, cache_hit_tokens: read, cache_write_tokens: write }, wake_at: null };
  st.keys[key] = { hash, answer }; st.ats.push({ n, at: body.at ?? null }); save();
  send(200, answer);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
