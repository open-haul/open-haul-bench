// One launch of the Deep Agents memory arm, for test/33: what run.mjs does for `--adapter ... --resume`, plus the kill points a test needs that no outside signal can hit exactly.
//   node test/da-driver.mjs '{"name":"x","root":"/tmp/r","model":"http://127.0.0.1:PORT","seed":7,"hours":4,"eph":40,"cap":5,"resume":true,"window":20000,"killBeforeExec":N,"killAfterExec":N}'
//   killBeforeExec N: SIGKILL the process as the world is about to run its Nth tool call of this launch (nothing of the call exists anywhere);
//   killAfterExec N: SIGKILL it after the world ran the Nth call and before the arm could record it in its journal (the call changed the world, which lives only in this process).
import { runAdapter } from "../core/adapter.mjs";
const o = JSON.parse(process.argv[2]);
Object.assign(process.env, { RIVAL_MODE: "bedrock", BEDROCK_ENDPOINT: o.model, AWS_BEARER_TOKEN_BEDROCK: "test", THINKING_BINDING: "drop_block", RIVAL_WINDOW: String(o.window ?? 20000) });
const { default: base } = await import("../adapters/rivals/deepagents-memory.mjs");
let n = 0; const die = () => process.kill(process.pid, "SIGKILL");
const adapter = (o.killBeforeExec || o.killAfterExec) ? { ...base, run: (ctx) => base.run({ ...ctx, tools: ctx.tools.map((t) => ({ ...t, execute: async (a) => { const mine = ++n; if (o.killBeforeExec === mine) die(); const out = await t.execute(a); if (o.killAfterExec === mine) die(); return out; } })) }) } : base;
process.on("exit", () => { if (process.env.DA_DRIVER_DEBUG) console.error("driver: live tool calls this launch", n); });
await runAdapter({ adapter, name: o.name, root: o.root, seed: o.seed ?? 7, hours: o.hours ?? 4, eventsPerHour: o.eph ?? 40, capUsd: o.cap ?? 5, resume: !!o.resume, quiet: true, modelId: "claude-haiku-5-5", apiKey: "x", maxMs: o.maxMs });
process.exit(process.exitCode ?? 0);
