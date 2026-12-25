// Free, offline: Argentic's one-line setup inside the Vercel AI SDK (adapters/argentic-one-line). The real adapter with the real, pinned packages in its own process, against a stand-in for the API in this one. No model, no network, no cost.
//   npm run test:one-line      (installs the pinned packages first)
// What it proves: the entry plays a shift to its end; every request carries the shift's own clock; a reply without a tool call gets the harness's message and is counted; a run killed at many points or paused at its spend line, then resumed, ends with
// the same log, grade and conversation as one that never stopped, and the API was never asked for a step under a second key; a resume that cannot be exact is refused before any request.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, done } from "./kit.mjs";
import { watchedFetch } from "../adapters/argentic-one-line/ai-sdk.mjs";

// ---- the stand-in: one answer for each key, kept; a fixed policy decides what the "agent" does next
const agents = {}, sent = [], sha = (s) => createHash("sha256").update(s).digest("hex");
const server = createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8"), [, agent, what] = /^\/v1\/agents\/([^/]+)\/(runs?)\b/.exec(req.url) ?? [], send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  const a = (agents[agent] ??= { keys: {}, position: 0, tools: {}, events: 0, replies: [], asked: 0, repeats: 0 });
  if (what === "runs") return send(200, { runs: a.replies.map((reply) => ({ state: "done", result: { reply } })).reverse().slice(0, 50) });
  const key = req.headers["idempotency-key"], prior = a.keys[key], body = JSON.parse(text);
  if (prior) { if (prior.hash !== sha(text)) return send(422, { error: "idempotency_key_reused" }); a.repeats++; return send(200, prior.answer); }
  a.asked++; sent.push({ agent, key, body });
  await new Promise((r) => setTimeout(r, 3));
  const calls = [], next = () => calls.push({ tool: "next_event", args: {} }); let reply = null;
  if (body.message !== undefined) next();
  for (const r of body.results ?? []) {
    const ev = r.result; if (a.tools[r.position] !== "next_event" || !ev || typeof ev !== "object") continue;
    a.events++;
    if (ev.type === "shift.over") calls.push({ tool: "finish", args: { summary: "shift over" } });
    else if (ev.probe_id) calls.push({ tool: "answer", args: { probe_id: ev.probe_id, value: "42" } }, { tool: "next_event", args: {} });   // two calls in one reply
    else if (a.events % 25 === 0) reply = `Nothing more to do after ${ev.event_id}.`;                                                      // words and no call
    else if (a.events % 3 === 0) calls.push({ tool: "reply", args: { ref: ev.event_id, text: "ok" } });
    else next();
  }
  if (!calls.length && reply === null) next();
  if (reply) a.replies.push(reply);
  const actions = calls.map((c) => ({ position: (a.position += 3), ...c })); for (const x of actions) a.tools[x.position] = x.tool;
  const answer = { status: actions.length ? "waiting" : "done", reply, run_id: `run_${a.asked}`, actions, turns: 1, usage: { prompt_tokens: 1000, output_tokens: 20, cache_hit_tokens: 900 } };
  a.keys[key] = { hash: sha(text), answer }; send(200, answer);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${server.address().port}`, root = mkdtempSync(join(tmpdir(), "t39-")), bench = new URL("..", import.meta.url).pathname;

function launch(name, { cap = 5, seed = 7, resume = true, kill } = {}) {
  const dir = join(root, name), p = spawn(process.execPath, ["run.mjs", "--adapter", "./adapters/argentic-one-line/ai-sdk.mjs", "--name", name, "--root", root, "--seed", String(seed), "--hours", "3", "--events-per-hour", "20", "--cap-usd", String(cap), ...(resume ? ["--resume"] : [])], { cwd: bench, stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, ARGENTIC_BASE_URL: api, ARGENTIC_API_KEY: "test", MODEL_KEY: "test-model-key" } });
  let err = ""; p.stderr.on("data", (d) => (err += d));
  const lines = () => { try { return readFileSync(join(dir, "one-line", "record.jsonl"), "utf8").split("\n").length; } catch { return 0; } }, from = lines();
  return new Promise((res) => { const t = kill && setInterval(() => { if (lines() >= from + kill) p.kill("SIGKILL"); }, 1); p.on("exit", (code) => { clearInterval(t); res({ code, err, dir }); }); });
}
const read = (dir, f) => readFileSync(join(dir, f), "utf8"), json = (dir, f) => JSON.parse(read(dir, f)), rows = (dir, f) => read(dir, f).trim().split("\n").map((l) => JSON.parse(l));
const same = (a, b) => ["log.json", "grade.json", "wakes.json"].every((f) => read(a, f) === read(b, f)), talk = (dir) => JSON.stringify(rows(dir, "one-line/record.jsonl").filter((r) => r.k !== "tool").map((r) => r.text ?? r.messages)).replaceAll(/arg_(\d+)_[a-z0-9]+/g, "arg_$1");
const of = (name) => agents[`longshift-${name}`];

const ref = await launch("ref"), S = json(ref.dir, "summary.json"), asks = sent.filter((s) => s.agent === "longshift-ref");
check("the entry plays the shift to its end", ref.code === 0 && S.stop_reason === "finish" && S.complete === true, `${S.stop_reason}; ${S.model_calls} steps, ${S.tool_calls} tool calls ${ref.err.slice(0, 300)}`);
check("one request to the API for each step of the app's loop", of("ref").asked === S.model_calls && of("ref").repeats === 0);
const ats = asks.map((s) => s.body.at);
check("every request carries the shift's own clock, and it only goes forward", ats.every((t) => /^2026-03-0\dT/.test(t)) && ats.every((t, i) => i === 0 || t >= ats[i - 1]) && new Set(ats).size > 20, `${ats[0]} to ${ats.at(-1)}`);
check("only what is new is sent: the task or a nudge as the message, tool results as results", asks.every((s) => (s.body.message !== undefined) !== (s.body.results !== undefined) && !s.body.earlier_messages && !s.body.untrusted_text));
check("the brief and all 12 tools go along, and the app sets no thinking", asks.every((s) => /operations desk/.test(s.body.system) && s.body.tools.length === 12 && s.body.model.params?.thinking?.type !== "disabled"));
const nudges = rows(ref.dir, "events.jsonl").filter((e) => e.type === "nudge").length;
check("a reply without a tool call gets the harness's message, and it is counted", nudges > 0 && nudges === asks.filter((s) => /^Your previous reply ended with/.test(s.body.message ?? "")).length && rows(ref.dir, "events.jsonl").findLast((e) => e.type === "one_line_end").nudges === nudges, `${nudges}`);
const cfg = json(ref.dir, "run.json").one_line_config;
check("run.json says what ran: the packages, the clock, thinking, the nudge", cfg.versions.ai === "7.1.20" && cfg.versions["@argentic-ai/client"] === "0.20.0" && /default/.test(cfg.thinking) && /nudge|harness/.test(cfg.nudge));
check("spend is counted, all fresh input as a cache write", Math.abs(S.spent_usd - S.model_calls * (100 * 0.2 + 900 * 0.01 + 20 * 0.5) / 1e6) < 1e-4, `$${S.spent_usd}`);

const plain = await launch("plain", { resume: false });
check("a run without --resume records the same", plain.code === 0 && same(ref.dir, plain.dir) && talk(ref.dir) === talk(plain.dir));

let cut; for (const kill of [1, 2, 3, 40, 57, 90, 1, 4]) cut = await launch("cut", { kill });
cut = await launch("cut");
check("killed at eight points and resumed: the same log, grade and conversation", cut.code === 0 && same(ref.dir, cut.dir) && talk(ref.dir) === talk(cut.dir) && json(cut.dir, "run.json").resumes.length === 8, cut.err.slice(0, 300));
check("... no step was asked for under a second key, and none has two rows", of("cut").asked === of("ref").asked && rows(cut.dir, "metrics.jsonl").length === S.model_calls && json(cut.dir, "summary.json").model_calls === S.model_calls, `${of("cut").asked} asked, ${of("cut").repeats} answered again for free`);

const p1 = await launch("pause", { cap: S.spent_usd / 2 }), atPause = of("pause").asked;
check("spend past the cap pauses the run: exit 76, no summary", p1.code === 76 && !existsSync(join(p1.dir, "summary.json")) && existsSync(join(p1.dir, "paused.json")));
const p1b = await launch("pause", { cap: S.spent_usd / 2 });
check("... the same cap again asks for nothing", p1b.code === 76 && of("pause").asked === atPause);
const other = await launch("pause", { seed: 8 });
check("... another seed is refused before any request", other.code !== 0 && /cannot be resumed/.test(other.err) && of("pause").asked === atPause);
const p2 = await launch("pause");
check("... and a higher cap finishes it, the same as the unbroken run", p2.code === 0 && same(ref.dir, p2.dir) && talk(ref.dir) === talk(p2.dir) && of("pause").asked === of("ref").asked);

// ---- the keys
const got = [], net = watchedFetch({ step: () => 4, stableKeys: true, send: async (_u, i) => { got.push(i.headers.get("idempotency-key")); return Response.json({ turns: 2 }); } }), post = (k, body) => net.fetch("http://x/v1/agents/a/run", { method: "POST", headers: { "Idempotency-Key": k }, body });
await post("r1", "A"); await post("r1", "A"); await post("r2", "A"); await post("r3", "B");
check("a key follows the step and the body; the client's own new key for the same request stays a new key", got[0] === got[1] && got[2] === `${got[0]}-2` && got[3] !== got[0] && got.every((k) => /^ohb-4-/.test(k)) && net.seen.turns === 8, got.join(" "));
server.close(); done();
