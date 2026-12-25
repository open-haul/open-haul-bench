// The run's own record, one JSON line per thing that happened, appended before the run moves on. A run that was stopped or killed is rebuilt from it:
//   { k: "user", text }                        a message the app sent: the task, then any nudge
//   { k: "tool", id, tool, args, result, call } a tool call that was carried out, with the text it answered
//   { k: "step", call, messages, usage }        a finished step of the AI SDK loop: the messages it added to the conversation, and its token usage
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { repairLines } from "../../core/drive-core.mjs";

export function openRecord(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "record.jsonl"), found = existsSync(file), rows = repairLines(file).map((l) => JSON.parse(l));
  const tools = new Map(rows.filter((r) => r.k === "tool").map((r) => [r.id, r]));
  let steps = rows.filter((r) => r.k === "step").length, users = rows.filter((r) => r.k === "user").length;
  return {
    found, rows, tool: (id) => tools.get(id), steps: () => steps, users: () => users,
    messages: () => rows.flatMap((r) => (r.k === "user" ? [{ role: "user", content: r.text }] : r.k === "step" ? r.messages : [])),
    add(row) { appendFileSync(file, JSON.stringify(row) + "\n"); if (row.k === "tool") tools.set(row.id, row); else if (row.k === "step") steps++; else users++; },
  };
}
