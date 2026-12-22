// Rival adapter: LangChain Deep Agents (the `deepagents` package, JS) with its documented persistent memory configured. A separate, named arm next to deepagents.mjs ("as shipped, nothing configured").
// Why it exists: deepagents.mjs ran createDeepAgent without the `memory` option, so the agent had no AGENTS.md memory and nowhere to keep notes that outlive its context. This arm configures what the vendor documents
// for an agent that keeps long-term memory, and changes nothing else (same model, same summarization defaults, same window condition, same checkpointer, same meter).
// Every choice below follows the vendor's own page and is recorded in run.json (`rival_config`) and in the run's first event:
//   [memory] https://docs.langchain.com/oss/javascript/deepagents/long-term-memory
//        "Pass file paths to `memory=` when creating the agent"; a CompositeBackend with a default StateBackend and a "/memories/" route to a StoreBackend; the memory file is /memories/AGENTS.md;
//        a seeded file is written to the store at the backend-relative key "/AGENTS.md"; "For local development, the example uses an in-memory store".
//   [namespace] the page's example scopes the StoreBackend to rt.serverInfo.assistantId (agent-scoped memory). A library call has no assistant id, so the StoreBackend's documented static `namespace` array is used (typings, StoreBackendOptions.namespace).
//   [prompt] createDeepAgent's own memory middleware adds the vendor's <agent_memory> block and <memory_guidelines> to the system prompt (deepagents 1.17.1, createMemoryMiddleware). We add no text of our own.
// Known property of the package, not ours: the memory block is read once per thread (before_agent skips when `memoryContents` is already in state), so within one thread the prompt shows the AGENTS.md the thread started with and later edits are read with read_file.
//   RIVAL_MODE=anthropic MODEL_KEY=<key> UPSTREAM=https://api.anthropic.com node run.mjs --adapter ./adapters/rivals/deepagents-memory.mjs --name dam-s1 --seed 20261217 --hours 12 --cap-usd 10
// Durable runs (`--resume`; the same exit codes as the Argentic entry: 76 = paused at --cap-usd, 75 = interrupted, and neither writes a summary: the same command continues the run). Three pieces of state, all in the run folder, written before the run moves on:
//   1. the graph: LangGraph's SQLite checkpointer (da-state/da-state.sqlite), written synchronously (`durability: "sync"`), so a restart continues from the newest step;
//   2. the world: it lives in this process but is a deterministic function of the tool calls, so every call the harness executes is JOURNALED in the same sqlite file, keyed by the tool_call_id the model gave it. A restart runs the journal on a fresh world
//      (each answer must come out as it did, or the resume is refused before any model call), and a call the graph asks for again after the restart (it re-runs the step it was in) is answered from the journal: nothing is executed twice;
//   3. the meter: the ledger is continued (request count, spend, the rows already turned into metrics), so spend and the pause line carry across a restart.
// A pause is LangGraph's own cooperative drain (RunControl.requestDrain): the graph finishes the step it is in, saves it and stops at the step boundary, so a pause loses no model call. A kill (SIGKILL, a lost box) can land while one model request is in flight: that one request is paid again on resume.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Stop, Pause, ResumeMismatch } from "../../core/adapter.mjs";
import { startGateway, STOP_TEXT, storyClock } from "./gateway.mjs";
import { tieredPrice } from "../../tools/meter-proxy.mjs";
import { amendRunJson } from "./run-config.mjs";
import { openDurableState } from "./deepagents/durable-state.mjs";

const here = dirname(fileURLToPath(import.meta.url)), daDir = join(here, "deepagents");
const req = createRequire(join(daDir, "package.json"));
const pkgVersion = (p) => { try { return JSON.parse(readFileSync(join(daDir, "node_modules", p, "package.json"), "utf8")).version; } catch { return "unknown"; } };
const versions = () => ({ deepagents: pkgVersion("deepagents"), langchain: pkgVersion("langchain"), anthropic: pkgVersion("@langchain/anthropic"), core: pkgVersion("@langchain/core"), langgraph: pkgVersion("@langchain/langgraph") });
const MEMORY_PATH = "/memories/AGENTS.md", STORE_KEY = "/AGENTS.md", NAMESPACE = ["longshift", "agent-memory"];
const SEED = "# Agent memory\n";   // the docs seed the file before the first run; this is only a title, no task content
const DOCS = { memory: "https://docs.langchain.com/oss/javascript/deepagents/long-term-memory", backends: "https://docs.langchain.com/oss/javascript/deepagents/backends", summarization: "https://docs.langchain.com/oss/javascript/deepagents/overview" };

// ledger rows the provider answered (status 200); a half row from a kill is not counted
const okRows = (file) => { let n = 0; try { for (const l of readFileSync(file, "utf8").split("\n")) if (l) { try { if (JSON.parse(l).status === 200) n++; } catch { /* half a row */ } } } catch { /* no ledger yet */ } return n; };

export default {
  name: "rival-deepagents-memory",
  durable: true,
  version: () => { const v = versions(); return `deepagents ${v.deepagents} + memory, langchain ${v.langchain}, @langchain/anthropic ${v.anthropic}, @langchain/langgraph ${v.langgraph}`; },
  async run({ tools, system, task, nudge, budget, model, event, log, finished, dir, checkpoint, durable = null }) {
    const { createDeepAgent, computeSummarizationDefaults, CompositeBackend, StateBackend, StoreBackend } = await import(req.resolve("deepagents"));
    const { ChatAnthropic } = await import(req.resolve("@langchain/anthropic"));
    const { tool } = await import(req.resolve("@langchain/core/tools"));
    const { RunControl, GraphDrained } = await import(req.resolve("@langchain/langgraph"));
    if (durable && (typeof RunControl !== "function" || typeof GraphDrained !== "function")) throw new Error("this @langchain/langgraph has no RunControl/GraphDrained (cooperative drain), which a durable run needs: install the locked version (adapters/rivals/deepagents/package-lock.json)");
    // THINKING_BINDING (drop_block): the API's own remedy for "Invalid signature in thinking block ... bound to a different conversation", which the package's emergency summarization retry can trigger (it keeps recent messages whose thinking blocks were bound to the dropped prefix). Set per run by the runner; recorded in rival_config.
    const thinkingBinding = process.env.THINKING_BINDING || null;
    // Durable state (see deepagents/durable-state.mjs): LangGraph's SQLite checkpointer plus the memory store written through to the same file, in <run dir>/da-state/ (DA_STATE_DIR overrides).
    // A run folder that already holds a state file RESUMES: same thread, same memory, the graph continues from its newest checkpoint.
    const state = await openDurableState({ dir: process.env.DA_STATE_DIR ?? join(dir ?? process.cwd(), "da-state"), req });
    if (state.resumed && !durable) { state.close(); throw new Error(`${state.path} holds the state of an earlier run: continue it with --resume, or use a new --name`); }
    // 1. the world: the journal, run in order on the fresh world. Every answer must come out as the text it was before the stop.
    if (durable?.resuming) {
      try {
        const entries = state.journal.all(), known = new Set(tools.map((t) => t.name));
        if (entries.length && !state.resumed) throw new ResumeMismatch("resume: the journal holds tool calls but the graph has no checkpoint; this state is not one run's");
        for (const e of entries) {
          if (!known.has(e.tool)) throw new ResumeMismatch(`resume: the journal has a call to ${e.tool}, which this checkout's world does not offer`);
          if (durable.rebuild(e.tool, JSON.parse(e.args), e.call) !== e.result) throw new ResumeMismatch(`resume: ${e.tool} (${e.key}) answered differently on the rebuilt world than before the stop; the run cannot be continued safely, no model call was made`);
        }
        log(`rebuilt the world from ${entries.length} journaled tool calls`);
      } catch (e) { state.close(); throw e; }
    }
    // 2. the meter: continue the ledger. `reported` = the ledger rows the run had already turned into metrics, never more than the ledger holds (a checkpoint copies the files a moment apart)
    const reported = durable?.resuming ? Math.min(durable.metricRows, okRows(join(dir ?? process.cwd(), "ledger.jsonl"))) : 0, sheet = tieredPrice(process.env.MODEL_PRICES).sheet;
    const meterResume = durable?.resuming ? { reported, onFirstLive: (row, prevWrite) => {   // the first call after a stop writes the prompt cache again: that extra is the harness's doing, recorded apart (the Argentic arm's rule)
      const over = Math.max(0, (row.tokens?.cache_write ?? 0) - prevWrite), r = (row.prompt_tokens ?? 0) > (sheet.long_threshold ?? Infinity) && sheet.long ? { ...sheet, ...sheet.long } : sheet;
      durable.noteResumeOverhead({ usd: over * ((r.cache_write ?? r.in) - (r.cache_hit ?? r.in)) / 1e6, tokens: over, call: durable.modelCalls() }); } } : null;
    const gw = (await startGateway({ dir: dir ?? process.cwd(), entry: "deepagents-memory", model, event, bedrock: thinkingBinding ? { thinkingBinding } : {}, resume: meterResume })).attach(budget, () => { state.flush(); checkpoint?.(); });
    const abort = new AbortController(); let stopErr = null, pauseErr = null, fatalErr = null;
    const control = durable ? new RunControl() : null;
    const onStop = (e) => {
      if (durable && e instanceof Pause) { if (!pauseErr) { pauseErr = e; log(`pausing: ${e.reason}`); control.requestDrain("pause"); } return; }   // a pause is not an abort: the graph finishes its step, saves it and stops at the step boundary
      if (!stopErr) { stopErr = e; log(`stopping: ${e.reason}`); setTimeout(() => abort.abort(), 50); }
    };
    // a failure the run cannot go on from (the journal cannot be written, a call came without an id): stop the graph at the step boundary and raise it from run(). Thrown into a tool it would reach the model as a tool error.
    const halt = (err) => { fatalErr ??= err; control.requestDrain("fatal"); return new GraphDrained("fatal"); };
    const lcTools = (durable ? tools : gw.guard(tools, onStop)).map((t) => tool(async (args, config) => {
      // durable: the model's own id for the call is its key. A call that was executed before a stop and is asked for again (the graph re-runs the step it was in) is answered from the journal, with the text it got the first time.
      const key = durable ? config?.toolCall?.id ?? config?.toolCallId ?? null : null;
      if (durable) {
        if (!key) throw halt(new Error(`tool call ${t.name} reached the harness without an id; the run cannot be made resumable`));
        const hit = state.journal.get(key);
        if (hit) { if (hit.tool !== t.name || hit.args !== JSON.stringify(args ?? {})) throw halt(new ResumeMismatch(`resume: tool call ${key} was ${hit.tool} before the stop and is ${t.name} now`)); return hit.result; }
      }
      if (finished()) { onStop(new Stop("finish")); return "The shift is already closed."; }
      if (!durable) { const out = await t.execute(args ?? {}); return typeof out === "string" ? out : JSON.stringify(out); }
      const s = gw.drain(budget);
      if (s) { onStop(s); if (s instanceof Pause) throw new GraphDrained("pause"); return STOP_TEXT(s.reason); }   // paused: nothing was executed and nothing is recorded, the step runs again on resume
      const out = await t.execute(args ?? {}), text = typeof out === "string" ? out : JSON.stringify(out);
      try { state.journal.add({ key, tool: t.name, args: args ?? {}, result: text, call: durable.modelCalls() }); } catch (e) { throw halt(e); }
      return text;
    }, { name: t.name, description: t.description, schema: t.input_schema }));
    // No reply limit is set: ChatAnthropic picks its own from the model name. A reply cut off at it, or left empty by it, is the package's result and the run goes on.
    // Every summary the package asks for is copied to the run folder, so a person can read what the rival was left with. Listening changes no request. The package tags that call "nostream"; test/38 fails if a version stops doing so.
    const recorder = { awaitHandlers: true, handleLLMEnd(output, _runId, _parentRunId, tags) {
      if (!tags?.includes("nostream")) return;
      const reply = output.generations?.[0]?.[0]?.message, text = String(reply?.text ?? "");
      appendFileSync(join(dir ?? process.cwd(), "rival-summaries.jsonl"), JSON.stringify({ stop_reason: reply?.response_metadata?.stop_reason ?? null, output_tokens: reply?.usage_metadata?.output_tokens ?? null, chars: text.length, text }) + "\n");
    } };
    const llm = new ChatAnthropic({ model: model.id, apiKey: gw.apiKey, anthropicApiUrl: gw.url, maxRetries: 6, callbacks: [recorder] });
    const windowTokens = process.env.RIVAL_WINDOW ? Number(process.env.RIVAL_WINDOW) : null;   // same window condition as deepagents.mjs
    if (windowTokens) Object.defineProperty(llm, "profile", { value: { ...llm.profile, maxInputTokens: windowTokens }, configurable: true });
    const defaults = computeSummarizationDefaults(llm);
    // memory: the documented CompositeBackend (default StateBackend, "/memories/" routed to a StoreBackend over an in-memory store), seeded the documented way, loaded through createDeepAgent's `memory` option
    const store = state.store;
    const memoryBackend = new StoreBackend({ store, namespace: NAMESPACE });
    if (!state.resumed) { const seeded = await memoryBackend.write(STORE_KEY, SEED); if (seeded?.error) throw new Error(`could not seed ${MEMORY_PATH}: ${seeded.error}`); }
    const backend = new CompositeBackend(new StateBackend(), { "/memories/": memoryBackend });
    const agent = createDeepAgent({ model: llm, tools: lcTools, systemPrompt: system, checkpointer: state.saver, store, backend, memory: [MEMORY_PATH] });
    const thread = { configurable: { thread_id: state.threadId }, recursionLimit: 100000, signal: abort.signal, ...(durable ? { control, durability: "sync" } : {}) };   // sync: a step is saved before the next one starts
    const cfg = { rival: "deepagents", arm: "deepagents-memory", versions: versions(), mode: gw.mode, model: model.id, thinking_block_binding: thinkingBinding ? { prefix_mismatch_behavior: thinkingBinding, beta: "thinking-binding-controls-2026-08-01", source: "the API error message for the 400 (Invalid `signature` in `thinking` block); an Anthropic API setting, not a Deep Agents option", applied_by: "tools/bedrock-shim.mjs (absent thinking becomes adaptive, the model default)" } : null, provider: gw.mode === "bedrock" ? `AWS Bedrock ${gw.shim?.modelId ?? ""} (${process.env.AWS_REGION ?? "us-east-1"})`.replace("  "," ") : "Anthropic API (direct)",
      memory: { option: `memory: ["${MEMORY_PATH}"]`, backend: "CompositeBackend(StateBackend default, { '/memories/': StoreBackend })", store: "InMemoryStore (the docs' local-development store)", namespace: NAMESPACE, namespace_note: "static namespace: a library call has no assistant id", seed: SEED, loaded: "once per thread, by the package's memory middleware", prompt: "the package's own <agent_memory> and <memory_guidelines>; nothing added by the harness" },
      summarization: { trigger: defaults.trigger, keep: defaults.keep, truncate_args: defaults.truncateArgsSettings, source: windowTokens ? `computeSummarizationDefaults(llm), unchanged, with the profile window set to ${windowTokens}` : "computeSummarizationDefaults(llm), unchanged" },
      ...(durable ? { durable: { graph: "LangGraph SqliteSaver, durability sync (da-state/da-state.sqlite)", world: "rebuilt from a keyed tool-call journal in the same file (key = the model's tool_call_id)", meter: "ledger.jsonl continued: request count, spend and reported rows restored", pause: "RunControl.requestDrain at --cap-usd: the step in flight finishes and is saved, exit 76", memory_commit: "memory-store writes are committed in the same statement as the step that made them" } } : {}),
      window_tokens: windowTokens, profile_max_input_tokens: llm.profile?.maxInputTokens ?? null, prompt_caching: "shipped anthropicPromptCachingMiddleware", file_offload: "shipped filesystem middleware (tool results over 20,000 tokens), StateBackend", recursion_limit: 100000, reply_limit: { max_tokens: llm.maxTokens, source: "ChatAnthropic's own default for this model; a cut-off or empty reply under it is left as the result" }, story_clock: storyClock("none in any request. The package stamps its stored files and the summarization history file header ('## Summarized at ...') with the machine's time; the model sees that only if it reads that file"), docs: DOCS };
    try { amendRunJson(dir ?? process.cwd(), { rival_config: cfg }); } catch (e) { if (!durable?.resuming) throw e; }   // a resume keeps the first launch's rival_config (the harness carries it across its own rewrite of run.json)
    event({ type: "rival_config", ...cfg });
    const timer = setInterval(() => { try { const s = gw.drain(budget); if (s) onStop(s); } catch (e) { onStop(e instanceof Stop ? e : new Stop(`meter error: ${String(e?.message ?? e).slice(0, 120)}`)); } }, 1000);
    let input = state.resumed ? null : { messages: [{ role: "user", content: task }] }, nudges = 0;   // null = continue the graph from its newest checkpoint
    // SIGTERM (a supervisor stopping the box): drain at the step boundary instead of dying mid-step, then leave the run resumable. If the step will not end in 30 s the process goes anyway.
    const onTerm = () => { fatalErr ??= new Error("stopped by SIGTERM at a step boundary"); control.requestDrain("sigterm"); setTimeout(() => process.exit(143), 30_000).unref(); };
    if (durable) process.once("SIGTERM", onTerm);
    try {
      // the state a stopped run left may already hold a pause or a finished shift: nothing to run
      const s0 = durable ? (gw.drain(budget) ?? (() => { try { budget.check(); return null; } catch (e) { if (e instanceof Stop || e instanceof Pause) return e; throw e; } })()) : null;   // rows already reported only add their spend back, so the cap is asked here too: a run stopped at its cap is still at it
      if (s0) { onStop(s0); if (stopErr) throw stopErr; if (pauseErr && !finished()) throw pauseErr; }
      for (;;) {
        try { await agent.invoke(input, thread); }
        catch (e) { if (fatalErr) throw fatalErr; if (pauseErr && !stopErr) { if (finished()) return; throw pauseErr; } if (!stopErr) { const msg = String(e?.message ?? e); if (/prompt is too long|context.{0,20}(length|window)|too many tokens/i.test(msg)) { event({ type: "context_overflow_from_model", error: msg.slice(0, 200) }); throw new Stop("context window exceeded (the model refused the prompt)"); } throw e; } }
        gw.drain(budget);
        if (stopErr) throw stopErr;
        if (finished()) return;
        if (fatalErr) throw fatalErr;
        if (pauseErr) throw pauseErr;
        if (++nudges > 80) throw new Stop("too many replies without a tool call");
        input = { messages: [{ role: "user", content: nudge({ status: "ended without a tool call" }) }] };
        event({ type: "nudge", nudges });
      }
    } finally {
      clearInterval(timer); if (durable) process.off("SIGTERM", onTerm);
      const s = gw.drain(budget);
      let summarized = null; try { const st = await agent.getState({ configurable: thread.configurable }); const ev = st?.values?._summarizationEvent; summarized = ev ? { cutoffIndex: ev.cutoffIndex, file: ev.filePath ?? null } : false; } catch { /* state unreadable: leave null */ }
      // what the agent kept in memory: files in the memory namespace and the size of AGENTS.md, so a run shows whether the memory was used at all
      let mem = null; try { const items = await store.search(NAMESPACE, { limit: 1000 }); writeFileSync(join(dir ?? process.cwd(), "rival-memory-at-end.md"), items.map((i) => `## ${i.key}\n\n${[i.value?.content ?? ""].flat().join("\n")}\n`).join("\n")); const agentsMd = items.find((i) => i.key === STORE_KEY); mem = { files: items.map((i) => i.key), agents_md_chars: String(Array.isArray(agentsMd?.value?.content) ? agentsMd.value.content.join("\n") : agentsMd?.value?.content ?? "").length }; } catch { /* store unreadable: leave null */ }
      // counted from the run's own files, so a resumed run counts all of it
      const lines = (f) => { try { return readFileSync(join(dir ?? process.cwd(), f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
      const atLimit = (x) => x.stop_reason === "max_tokens", summaries = lines("rival-summaries.jsonl");
      event({ type: "rival_end", ledger_rows: gw.rowsSeen(), api_errors: gw.errors(), replies_cut_off: lines("ledger.jsonl").filter(atLimit).length, summaries: { asked: summaries.length, cut_off: summaries.filter(atLimit).length, empty: summaries.filter((x) => !x.text.trim()).length }, usd: gw.totalUsd(), stop: s?.reason ?? null, summarization_event_in_state: summarized, memory_at_end: mem });
      await gw.close();
      state.close();
    }
  },
};
