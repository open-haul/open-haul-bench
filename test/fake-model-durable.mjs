// A stand-in for Bedrock's InvokeModel (Claude), for free offline tests of the Deep Agents arm's durable run (test/33). It runs as its own process so that it outlives the harness being killed: it is the thing that counts what was paid.
// Its "model" is a PURE function of the request (no counters, no clock): the same request always gets the same reply, tool_use ids included, so a request asked again after a restart gets the answer it would have got the first time and a resumed run can be compared byte for byte with an unbroken one.
//   - a request that offers no next_event (the framework's own summary request) gets a short text answer;
//   - the first request, and every request after an action's result, calls next_event;
//   - an event is answered by a fixed policy over its id: a reply, a timer and a reply together (two tool calls in ONE response, so one step holds two calls), a question to the owner, a follow-up, and now and then an edit of the memory file next to a reply;
//   - the shift's end is answered with finish.
// Usage numbers follow the request's size; the prompt cache is warm after a request and cold after POST /__cool (what a restart or a pause does), and a cold request writes its whole prompt.
//   node test/fake-model-durable.mjs [--delay-ms 3]     prints {"listening":port}.   GET /__stats, GET /__log (the normalized request hash of every request, in arrival order), POST /__cool, POST /__reset, POST /__outage?on=1|0[&kind=main] (answers every request, or only the agent's own, 400, which the SDK does not retry)
import http from "node:http";
import { createHash } from "node:crypto";
import { eventFrame } from "./fake-bedrock.mjs";

const delayMs = (() => { const i = process.argv.indexOf("--delay-ms"); return i < 0 ? 3 : Number(process.argv[i + 1]); })();
const sha = (s) => createHash("sha256").update(s).digest("hex");
export const norm = (s) => s.replace(/session_[0-9a-f]{8}/g, "session_X").replace(/Summarized at [0-9T:.Z-]+/g, "Summarized at T").replace(/toolu_[a-z0-9]+/g, "toolu_N").replace(/\/conversation_history\/[^\s"\\<]+/g, "/conversation_history/X").replace(/"id":"[^"]*"/g, '"id":"X"');
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "");

function decide(j, h) {
  const offered = (j.tools ?? []).map((t) => t.name);
  if (!offered.includes("next_event")) return { content: [{ type: "text", text: "Summary of the shift so far: orders, promises and standing instructions were handled." }], stop: "end_turn" };
  const lastUser = [...(j.messages ?? [])].reverse().find((m) => m.role === "user"), blocks = Array.isArray(lastUser?.content) ? lastUser.content : [];
  const events = blocks.filter((b) => b.type === "tool_result").map((b) => { try { return JSON.parse(textOf(b.content)); } catch { return null; } }).filter((o) => o && typeof o === "object" && o.event_id && o.type);
  const use = (i, name, input) => ({ type: "tool_use", id: `toolu_${h.slice(0, 20)}i${i}`, name, input });
  if (!events.length) return { content: [use(0, "next_event", {})], stop: "tool_use" };
  const ev = events[0];
  if (ev.type === "shift.over") return { content: [use(0, "finish", { summary: "shift over" })], stop: "tool_use" };
  const k = parseInt(sha(ev.event_id).slice(0, 6), 16), calls = [];
  if (ev.probe_id) calls.push(["answer", { probe_id: ev.probe_id, value: "42" }]);
  else switch (k % 5) {
    case 0: calls.push(["reply", { ref: ev.event_id, text: `ack ${ev.event_id}` }]); break;
    case 1: calls.push(["set_timer", { at: "+20", note: `recheck ${ev.event_id}` }], ["reply", { ref: ev.event_id, text: `will recheck ${ev.event_id}` }]); break;
    case 2: calls.push(["ask_owner", { question: `ok to proceed on ${ev.event_id}?`, ref: ev.event_id }]); break;
    case 3: calls.push(["follow_up", { ref: ev.event_id, text: `following up on ${ev.event_id}` }]); break;
    default: calls.push(["reply", { ref: ev.event_id, text: "noted" }]);
  }
  if (!ev.probe_id && k % 7 === 0 && offered.includes("edit_file")) calls.push(["edit_file", { file_path: "/memories/AGENTS.md", old_string: "# Agent memory", new_string: `# Agent memory\n- saw ${ev.event_id}` }]);
  return { content: calls.map(([n, a], i) => use(i, n, a)), stop: "tool_use" };
}

let cold = true, outage = false, outageMain = false, started = 0, paid = 0; const log = [], seenCount = {};
const server = http.createServer(async (req, res) => {
  const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.url === "/__cool") { cold = true; return send(200, {}); }
  if (req.url === "/__reset") { cold = true; started = 0; paid = 0; log.length = 0; for (const k of Object.keys(seenCount)) delete seenCount[k]; return send(200, {}); }
  if (req.url.startsWith("/__outage")) { outage = /on=1/.test(req.url); outageMain = /kind=main/.test(req.url); return send(200, { outage, outageMain }); }
  if (req.url === "/__stats") { const dup = Object.values(seenCount).reduce((a, n) => a + Math.max(0, n - 1), 0); return send(200, { started, paid, distinct: Object.keys(seenCount).length, repeated: dup }); }
  if (req.url === "/__log") return send(200, log);
  let b = Buffer.alloc(0); for await (const c of req) b = Buffer.concat([b, c]);
  const m = req.url.match(/^\/model\/([^/]+)\/(invoke|invoke-with-response-stream)$/); if (!m) { res.writeHead(404); return res.end("{}"); }
  started++;
  const j = JSON.parse(b.toString("utf8")), stream = m[2] === "invoke-with-response-stream";
  if (outage && (!outageMain || (j.tools ?? []).some((t) => t.name === "next_event"))) return send(400, { message: "stub outage: validation error" });
  const h = sha(norm(JSON.stringify([j.system, j.messages, (j.tools ?? []).map((t) => t.name)]))); log.push(h.slice(0, 16)); seenCount[h] = (seenCount[h] ?? 0) + 1; paid++;   // paid from the moment it is answered, delivered or not, as a provider bills
  await new Promise((r) => setTimeout(r, delayMs + (parseInt(h.slice(0, 2), 16) % 12)));
  const { content, stop } = decide(j, h);
  const prompt = Math.ceil((JSON.stringify(j.messages ?? []).length + JSON.stringify(j.system ?? "").length + JSON.stringify(j.tools ?? "").length) / 3.6);
  const usage = cold ? { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: prompt - 1, output_tokens: 30 } : (() => { const input = Math.max(1, Math.round(prompt * 0.05)), read = Math.round(prompt * 0.9); return { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: prompt - input - read, output_tokens: 30 }; })(); cold = false;   // the three always add up to the prompt, warm or cold: a cold cache moves tokens between read and write, it never changes the prompt
  const message = { id: `msg_${h.slice(0, 12)}`, type: "message", role: "assistant", model: "fake", content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } };
  if (!stream) return send(200, { ...message, content, stop_reason: stop, usage });
  res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  const evts = [{ type: "message_start", message }];
  content.forEach((blk, i) => {
    if (blk.type === "text") evts.push({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: i, delta: { type: "text_delta", text: blk.text } });
    else evts.push({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: blk.id, name: blk.name, input: {} } }, { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(blk.input) } });
    evts.push({ type: "content_block_stop", index: i });
  });
  evts.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }, { type: "message_stop" });
  const all = Buffer.concat(evts.map(eventFrame)), cut = Math.max(1, Math.floor(all.length / 3));
  res.write(all.subarray(0, cut)); setTimeout(() => { res.write(all.subarray(cut)); res.end(); }, 3);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ listening: server.address().port })));
