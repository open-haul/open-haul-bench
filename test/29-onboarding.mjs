// Free, offline: the one-command scaffold and the README badge. A fresh scaffold is refused by the check until it is filled in; a passing submission gets a badge that shows right, wrong and forgot and says Self-reported; a failing one gets none.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlainLoop } from "../adapters/plain-loop.mjs";
import { checkSubmission } from "../tools/check-submission.mjs";
import { scaffold } from "../tools/new-submission.mjs";
import { badgeFor, badgeSvg } from "../tools/badge.mjs";
import { check, done } from "./kit.mjs";

const tmp = mkdtempSync(join(tmpdir(), "longshift-t29-")), root = join(tmp, "submissions"), throws = (f) => { try { f(); return null; } catch (e) { return e.message; } };
mkdirSync(root);

const dir = scaffold("my-system", { entry: "my_system", hours: 3, root, today: "2026-12-01" });
const card = readFileSync(join(dir, "SUBMISSION.md"), "utf8"), adapter = readFileSync(join(dir, "adapter.mjs"), "utf8");
check("the scaffold writes an adapter that names itself after the entry", /name: "my_system"/.test(adapter) && !/template-keep-everything/.test(adapter) && /export default/.test(adapter));
check("the scaffold fills the boring card fields", /^entry: my_system$/m.test(card) && /^hours: 3$/m.test(card) && /^date: 2026-12-01$/m.test(card) && /^model: claude-haiku-5-5$/m.test(card));
const r0 = checkSubmission(dir);
check("a fresh scaffold is not ready: it has no runs and the card still has blanks", r0.problems.some((p) => /no run folders/.test(p)) && r0.problems.some((p) => /"setup" is empty/.test(p)) && r0.problems.some((p) => /"relationship" is empty/.test(p)));
check("the scaffold refuses to overwrite a folder", /already exists/.test(throws(() => scaffold("my-system", { root })) ?? ""));
check("the scaffold refuses a bad slug and a bad shift length", /lower-case/.test(throws(() => scaffold("Bad Name", { root })) ?? "") && /3 to 48/.test(throws(() => scaffold("ok", { root, hours: 2 })) ?? ""));
check("the scaffold's own check says what is blank, so an entrant can fix it without reading the source", r0.problems.length >= 4);

// a complete submission built from three fake-model runs, as in test 26
let id = 0; const fake = async (p) => { const over = JSON.stringify(p.messages.at(-1)).includes("shift.over"), name = over ? "finish" : "next_event", size = Math.ceil(JSON.stringify(p.messages).length / 3.6);
  return { stop_reason: "tool_use", content: [{ type: "tool_use", id: `t${++id}`, name, input: name === "finish" ? { summary: "done" } : {} }], usage: { input_tokens: 40, cache_read_input_tokens: size - 40, output_tokens: 30 } }; };
const src = join(tmp, "src");
for (const seed of [20261201, 20261217, 20261218]) await runPlainLoop({ root: src, name: `s${seed}`, seed, hours: 3, quiet: true, callModel: fake, modelId: "claude-haiku-5-5", apiKey: "x", capUsd: 50, variant: "keep" });
const good = join(root, "plain-agent-keep"); mkdirSync(join(good, "runs"), { recursive: true });
writeFileSync(join(good, "SUBMISSION.md"), `---\nentry: plain-agent-keep\nversion: 1.0.0\nmodel: claude-haiku-5-5\ncondition: standard\nhours: 3\nseeds_run: 3\ndate: 2026-11-28\nrelationship: I wrote the adapter; I have no connection to the system's vendor\nsetup: Defaults as documented at https://example.com/docs\nchanges: Replaced the loop in TEMPLATE.mjs\n---\nNotes.\n`);
writeFileSync(join(good, "adapter.mjs"), "export default { name: 'x', async run() {} };");
for (const s of ["s20261201", "s20261217", "s20261218"]) cpSync(join(src, s), join(good, "runs", s), { recursive: true, filter: (f) => !/run\.log$|wakes\.json$/.test(f) });

const b = badgeFor(good);
check("a passing submission gets a badge", !b.problems && /^<svg /.test(b.svg), b.problems?.join(" | "));
check("the badge shows right, wrong and forgot, the shift length and Self-reported", /\d+% right · \d+% wrong · \d+% forgot · self-reported/.test(b.svg) && /OpenHaulBench 3 h/.test(b.svg));
check("the badge is well-formed and has an accessible name", /<title>OpenHaulBench: plain-agent-keep, 3 hour shift\./.test(b.svg) && /role="img"/.test(b.svg) && b.svg.trimEnd().endsWith("</svg>"));
check("verified is only on the badge when asked for", !/verified/.test(b.svg) && /verified/.test(badgeFor(good, { verified: true }).svg));
check("text in the badge is escaped", !/<script/.test(badgeSvg({ hours: 3, right: 1, wrong: 0, forgot: 0, entry: "<script>" })));
writeFileSync(join(good, "SUBMISSION.md"), readFileSync(join(good, "SUBMISSION.md"), "utf8").replace("hours: 3", "hours: 12"));
const bad = badgeFor(good);
check("a submission that fails the check gets no badge", Array.isArray(bad.problems) && !bad.svg && bad.problems.some((p) => /12 hours but the runs are 3/.test(p)));
check("the scaffold's blank submission gets no badge", Array.isArray(badgeFor(dir).problems));

rmSync(tmp, { recursive: true, force: true });
done();
