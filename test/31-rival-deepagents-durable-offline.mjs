// Free, offline: the Deep Agents arm's durable state (adapters/rivals/deepagents/durable-state.mjs): LangGraph's SQLite checkpointer, memory store written through, superseded checkpoints lose the package's files channel.
// A small agent (the real createDeepAgent, real summarization at a 100,000-token window, the real meter proxy and Bedrock shim, a fake Bedrock) runs the same scripted shift three ways:
//   A. with MemorySaver (what the arm used before), B. with the durable state, C. a crash image of B's state file taken in the middle of step 130 (file bytes incl. the write-ahead log, as a killed process leaves them),
//      opened in a fresh folder and resumed with a null input.
// Checks: A and B send the model byte-identical requests (so the change is invisible to the model), C ends in the same transcript as B, the sqlite file stays small, and the memory store survives.
// No money, no network.
import { mkdtempSync, statSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startFakeBedrock } from "./fake-bedrock.mjs";
import { startGateway } from "../adapters/rivals/gateway.mjs";
import { openDurableState } from "../adapters/rivals/deepagents/durable-state.mjs";
import { check, done } from "./kit.mjs";

const here = dirname(fileURLToPath(import.meta.url)), daDir = join(here, "..", "adapters", "rivals", "deepagents"), req = createRequire(join(daDir, "package.json"));
const { createDeepAgent, CompositeBackend, StateBackend, StoreBackend } = await import(req.resolve("deepagents"));
const { ChatAnthropic } = await import(req.resolve("@langchain/anthropic"));
const { tool } = await import(req.resolve("@langchain/core/tools"));
const { MemorySaver, InMemoryStore } = await import(req.resolve("@langchain/langgraph"));
const { z } = await import(req.resolve("zod"));

const STEPS = Number(process.env.T31_STEPS ?? 260), WINDOW = Number(process.env.T31_WINDOW ?? 100_000), STOP_AT = Number(process.env.T31_STOP ?? 130), FILLER = "order 4411 for the Kestrel depot: 12 pallets, dock 3, carrier confirmed, standing instruction unchanged. ".repeat(40);
const norm = (s) => s.replace(/session_[0-9a-f]{8}/g, "session_X").replace(/Summarized at [0-9T:.Z-]+/g, "Summarized at T").replace(/toolu_[a-z0-9]+/g, "toolu_N").replace(/\/conversation_history\/[^\s"\\<]+/g, "/conversation_history/X").replace(/"id":"[^"]*"/g, '"id":"X"');
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

async function run({ saver, store, threadId, readDone = false, uniqueIds = false, snapshot = null, snapshotAt = null, input }) {
  const reqs = []; let read = readDone, readPath = null, imageStep = null, step = Number(process.env.T31_STEP0 ?? 0);
  // once the model has been told where the summarized history was saved, it reads the first lines of that file (same script in every leg): the tool output goes into the next request, so the comparison covers file reads
  const fake = await startFakeBedrock({ startAt: uniqueIds ? 100000 : 0, onRequest: (j) => { reqs.push(norm(JSON.stringify([j.system, j.messages, (j.tools ?? []).map((t) => t.name)]))); if (process.env.T31_AT_REQUEST && reqs.length === Number(process.env.T31_AT_REQUEST)) { imageStep = step; snapshot?.(); } }, respond: (n, j, offered) => { if (uniqueIds && offered.includes("next_event") && !/shift is over/i.test(JSON.stringify((j.messages ?? []).slice(-3)))) return { content: [{ type: "tool_use", id: `toolu_resumed${n}`, name: "next_event", input: {} }] }; if (read || !offered.includes("read_file")) return; const m = JSON.stringify(j.messages).match(/\/conversation_history\/[^\s"\\<]+/); if (!m) return; read = true; readPath = m[0].replace(/\\n.*$/, ""); return { content: [{ type: "tool_use", id: "toolu_readhist", name: "read_file", input: { file_path: m[0].replace(/\\n.*$/, ""), limit: 5 } }] }; } });
  process.env.BEDROCK_ENDPOINT = fake.url; process.env.RIVAL_MODE = "bedrock"; process.env.AWS_BEARER_TOKEN_BEDROCK = "test";
  const gw = await startGateway({ dir: mkdtempSync(join(tmpdir(), "t31-gw-")), entry: "t31", model: { id: "claude-haiku-5-5", maxContext: null } });
  const abort = new AbortController();
  const next = tool(async () => { step++; if (snapshotAt && step === snapshotAt) snapshot(); return step > STEPS ? "The shift is over." : `event ${step}: ${FILLER}`; }, { name: "next_event", description: "next event", schema: z.object({}) });
  const llm = new ChatAnthropic({ model: "claude-haiku-5-5", apiKey: gw.apiKey, anthropicApiUrl: gw.url, maxTokens: 256, maxRetries: 1 });
  Object.defineProperty(llm, "profile", { value: { ...llm.profile, maxInputTokens: WINDOW }, configurable: true });
  const agent = createDeepAgent({ model: llm, tools: [next], systemPrompt: "You run a shift. Call next_event until the shift is over, then stop.", checkpointer: saver, store, backend: new CompositeBackend(new StateBackend(), { "/memories/": new StoreBackend({ store, namespace: ["longshift", "agent-memory"] }) }) });
  const thread = { configurable: { thread_id: threadId }, recursionLimit: 100000, signal: abort.signal };
  let aborted = false;
  try { await agent.invoke(input, thread); } catch (e) { if (!abort.signal.aborted) throw e; aborted = true; }
  const st = await agent.getState({ configurable: thread.configurable });
  const transcript = norm(JSON.stringify((st.values.messages ?? []).map((m) => [m.getType?.() ?? m._getType?.(), typeof m.content === "string" ? m.content : JSON.stringify(m.content)])));
  const summarized = !!st.values._summarizationEvent;
  const saverBytes = saver.storage ? Object.values(saver.storage).flatMap((ns) => Object.values(ns)).flatMap((cps) => Object.values(cps)).reduce((n, [c, m]) => n + c.length + m.length, 0) : 0;
  await gw.close(); await fake.close();
  return { reqs, transcript, summarized, aborted, steps: step, saverBytes, imageStep };
}

// A: MemorySaver
const A = await run({ saver: new MemorySaver(), store: new InMemoryStore(), threadId: "t31", input: { messages: [{ role: "user", content: "start the shift" }] } });
// B: durable state, uninterrupted; in the middle of step 130 a crash image of the state file is copied (what a killed process leaves on disk)
const dirB = mkdtempSync(join(tmpdir(), "t31-b-")), dirC = mkdtempSync(join(tmpdir(), "t31-c-")), sB = await openDurableState({ dir: dirB, req });
await sB.store.put(["longshift", "agent-memory"], "/AGENTS.md", { content: ["# Agent memory", "- standing order: ship Fridays"], created_at: "x", modified_at: "x" });
const image = () => { for (const ext of ["", "-wal", "-shm"]) if (existsSync(sB.path + ext)) copyFileSync(sB.path + ext, join(dirC, "da-state.sqlite" + ext)); };
const B = await run({ saver: sB.saver, store: sB.store, threadId: sB.threadId, snapshotAt: process.env.T31_AT_REQUEST ? null : STOP_AT, snapshot: image, input: { messages: [{ role: "user", content: "start the shift" }] } });
sB.flush(); const bytesB = statSync(sB.path).size; sB.close();
// C: reopen the crash image, resume with a null input (the world, which is not part of the agent, is at event 129 and re-delivers event 130)
const sC = await openDurableState({ dir: dirC, req });
const recovered = await sC.store.get(["longshift", "agent-memory"], "/AGENTS.md");
process.env.T31_STEP0 = String(process.env.T31_AT_REQUEST ? B.imageStep : STOP_AT - 1);
const C = await run({ saver: sC.saver, store: sC.store, threadId: sC.threadId, readDone: true, uniqueIds: true, input: null });
sC.close();
// the MemorySaver's footprint for the same shift, for contrast
console.log(JSON.stringify({ A_requests: A.reqs.length, B_requests: B.reqs.length, summarized: A.summarized, memorysaver_kb: Math.round(A.saverBytes / 1024), sqlite_kb: Math.round(bytesB / 1024), C_resumed_flag: sC.resumed, C_requests_after_resume: C.reqs.length }));
check("the history file really was read through the routed backend (the model asked for it, the answer is in the requests)", B.reqs.some((r) => /toolu_N/.test(r) && /Kestrel/.test(r)) && A.reqs.length === B.reqs.length);
check("the scripted shift is long enough that Deep Agents summarizes on its own (the real middleware, a 100,000-token window)", A.summarized === true);
check("durable state sends the model byte-identical requests to MemorySaver, every one of them", A.reqs.length === B.reqs.length && sha(A.reqs.join("\n")) === sha(B.reqs.join("\n")), `${A.reqs.length} vs ${B.reqs.length}`);
check("the final transcripts are identical", A.transcript === B.transcript);
check("the sqlite file stays a small fraction of what MemorySaver holds for the same shift (one checkpoint, not one per step)", bytesB * 5 < A.saverBytes, `${Math.round(bytesB / 1024)} KB vs ${Math.round(A.saverBytes / 1024)} KB`);
check("the crash image reopens as a RESUME (same thread, the memory store survives)", sC.resumed === true && sC.threadId === sB.threadId && JSON.stringify(recovered?.value?.content) === JSON.stringify(["# Agent memory", "- standing order: ship Fridays"]));
check("the resumed agent finishes the shift and ends with exactly the transcript of the uninterrupted run", C.transcript === B.transcript, `${C.transcript.length} vs ${B.transcript.length} chars`);
check("the resume did the remaining work only (it did not start over)", C.reqs.length > 100 && C.reqs.length < B.reqs.length, `${C.reqs.length} requests after the resume, ${B.reqs.length} in the whole shift`);
check("after the resume the agent's prompts still carry the summary (the summarization event came back from the file)", C.reqs.slice(0, 20).every((r) => !/start the shift/.test(r) || /summar/i.test(r)));
done();
