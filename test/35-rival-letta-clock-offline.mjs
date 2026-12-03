// Free, offline: the Letta arm (Letta Code local server and its agent SDK) against a fake Bedrock, through the meter proxy. Letta runs for real; only the model is fake. No money, no network.
// It is here for the clock audit (test/clock-audit.mjs): what Letta shows its model about time. Needs `npm ci` in adapters/rivals/letta; without it the test says so and exits 0 (it checks nothing then).
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAdapter } from "../core/adapter.mjs";
import { startFakeBedrock } from "./fake-bedrock.mjs";
import { check, done } from "./kit.mjs";
import { clockAudit, auditChecks } from "./clock-audit.mjs";
if (!existsSync(fileURLToPath(new URL("../adapters/rivals/letta/node_modules/@letta-ai/letta-code/letta.js", import.meta.url)))) { console.log("skipped: Letta is not installed (run npm ci in adapters/rivals/letta); nothing was checked"); process.exit(0); }
const root = mkdtempSync(join(tmpdir(), "longshift-t35-"));
process.env.HOME = join(root, "home");   // Letta Code writes its settings under HOME: keep them out of the real one
const audit = clockAudit(), fake = await startFakeBedrock({ onRequest: audit.onRequest });
process.env.BEDROCK_ENDPOINT = fake.url; process.env.RIVAL_MODE = "bedrock"; process.env.AWS_BEARER_TOKEN_BEDROCK = "test";
const { default: adapter } = await import("../adapters/rivals/letta.mjs");
const r = await runAdapter({ adapter, root, name: "letta-offline", seed: 20261201, hours: 3, quiet: true, modelId: "claude-haiku-5-5", apiKey: "x", capUsd: 5, maxMs: 240_000 });
const s = r.summary, ev = existsSync(join(r.dir, "events.jsonl")) ? readFileSync(join(r.dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const cfg = ev.find((e) => e.type === "rival_config");
console.log(JSON.stringify({ complete: s.complete, stop: s.stop_reason, model_calls: s.model_calls, spent: s.spent_usd, bedrock_requests: fake.count() }));
check("the whole shift runs through Letta Code, the meter proxy and a fake model", s.complete === true, s.stop_reason);
check("every request reached the fake model as the one configured model", fake.seen.length > 50 && fake.seen.every((x) => x.bad_fields.length === 0));
check("the run records what the arm was handed as time: the harness's `at` on every event, no native time input, and the machine clock Letta shows", cfg?.story_clock?.native_time_input?.startsWith("none") && /every next_event/.test(cfg.story_clock.event_at) && /real date and time/.test(cfg.story_clock.machine_clock_shown_to_model));
auditChecks(check, audit, ["long", "us"], "Letta");
await fake.close(); done();
