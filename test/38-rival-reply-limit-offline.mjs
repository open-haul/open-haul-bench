// Free, offline: the Deep Agents memory arm sends the package's own reply limit, keeps going when a reply is cut off or empty under it, and leaves what the rival wrote where a person can read it. A fake Bedrock; no model, no network, no cost.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAdapter } from "../core/adapter.mjs";
import { startFakeBedrock } from "./fake-bedrock.mjs";
import { check, done } from "./kit.mjs";

const root = mkdtempSync(join(tmpdir(), "longshift-t38-"));
let summary = null; const sent = [];   // sent: { summary, max_tokens } of every request the fake was asked
const fake = await startFakeBedrock({
  onRequest: (j) => sent.push({ summary: !(j.tools ?? []).some((t) => t.name === "next_event"), max_tokens: j.max_tokens }),
  respond: (n, j, offered) => (offered.includes("next_event") ? undefined : summary ?? undefined),
});
Object.assign(process.env, { RIVAL_MODE: "bedrock", BEDROCK_ENDPOINT: fake.url, THINKING_BINDING: "drop_block", RIVAL_WINDOW: "20000", AWS_BEARER_TOKEN_BEDROCK: "test" });
const { default: adapter } = await import("../adapters/rivals/deepagents-memory.mjs");
const run = async (name) => { sent.length = 0; const r = await runAdapter({ adapter, root, name, seed: 7, hours: 3, eventsPerHour: 36, quiet: true, modelId: "claude-haiku-5-5", apiKey: "x", capUsd: 5, maxMs: 240_000, resume: true }); process.exitCode = 0; return { ...r, sent: [...sent] }; };
const events = (dir) => readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const json = (dir, f) => JSON.parse(readFileSync(join(dir, f), "utf8"));
const written = (dir) => readFileSync(join(dir, "rival-summaries.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const end = (dir) => events(dir).filter((e) => e.type === "rival_end").pop();

const plain = await run("plain");
const asked = plain.sent.filter((x) => x.summary).length;
check("every request (the agent's and the summaries') carries ChatAnthropic's own limit for this model, 4096", asked > 0 && plain.sent.every((x) => x.max_tokens === 4096), JSON.stringify([...new Set(plain.sent.map((x) => x.max_tokens))]));
check("run.json records that limit", json(plain.dir, "run.json").rival_config.reply_limit.max_tokens === 4096);
check("every summary is copied to the run folder with its text and stop reason", written(plain.dir).length === asked && written(plain.dir).every((x) => x.chars > 0 && x.stop_reason === "end_turn"), `${written(plain.dir).length} recorded, ${asked} asked`);
check("the memory files are written out at the end", /## \/AGENTS\.md/.test(readFileSync(join(plain.dir, "rival-memory-at-end.md"), "utf8")));

summary = { content: [{ type: "text", text: "Summary of the shift so f" }], stop: "max_tokens" };
const cut = await run("cut");
check("a summary cut off at the package's limit is the result: the run finishes and counts it", cut.summary?.complete === true && end(cut.dir).summaries.cut_off > 0 && end(cut.dir).summaries.cut_off === end(cut.dir).summaries.asked && end(cut.dir).replies_cut_off >= end(cut.dir).summaries.cut_off, `${cut.summary?.stop_reason ?? cut.reason}; ${JSON.stringify(end(cut.dir).summaries)}`);
summary = { content: [], stop: "end_turn" };
const blank = await run("empty");
check("an empty summary is too", blank.summary?.complete === true && end(blank.dir).summaries.empty > 0, `${blank.summary?.stop_reason ?? blank.reason}; ${JSON.stringify(end(blank.dir).summaries)}`);

// no rival arm sets a reply limit of the harness's own
const rivals = new URL("../adapters/rivals/", import.meta.url);
const limited = ["deepagents.mjs", "deepagents-memory.mjs", "langchain-default.mjs"].filter((f) => /\bmaxTokens\s*:|\bmax_tokens\s*:\s*\d/.test(readFileSync(new URL(f, rivals), "utf8")));
check("no LangChain arm overrides the package's reply limit", limited.length === 0, limited.join(", "));
await fake.close(); done();
