// The story clock. The shift runs on its own clock: day 1 starts at 08:00 and a five-day shift is five days long, even though a run plays it in a few real hours.
// Every system that stamps what it stores reads the machine's clock, so without this file a five-day shift looks like one afternoon to all of them.
// What this file does, the same for every entry:
//   - names the shift's instant as an ISO 8601 date (storyAt), counted from one fixed, made-up start that has nothing to do with today's date;
//   - puts that instant on every event the agent is handed, as `at`, right after `sim_time` (stampEvent). Nothing else about an event changes, and no scored value reads it.
// An adapter whose system takes a time of its own (a timestamp on a message, an `at` on a request) hands it `story.at()`, never the machine's clock. Pure: no clock, no network, no model.
export const STORY_VERSION = "0.1.0";
export const STORY_EPOCH = "2026-03-02T08:00:00Z";                 // story day 1, 08:00 (a Monday). Fixed for every run and every seed; it is an ordering, not a calendar claim
const EPOCH_MS = Date.parse(STORY_EPOCH), MIN = 60000, DAY = 1440;
// t = minutes since the shift started (the world's own clock, the same number `sim_time` is printed from)
export const storyAt = (t) => new Date(EPOCH_MS + Math.round(t) * MIN).toISOString().replace(".000Z", "Z");
export const storyDay = (t) => Math.floor(Math.round(t) / DAY) + 1;
// The text a tool returned, with `at` added to it when the tool is next_event. Any other tool, or a result that is not an event, comes back unchanged.
export function stampEvent(tool, text, t) {
  if (tool !== "next_event" || typeof text !== "string") return text;
  let o; try { o = JSON.parse(text); } catch { return text; }
  if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.sim_time !== "string" || "at" in o) return text;
  const out = {}; for (const [k, v] of Object.entries(o)) { out[k] = v; if (k === "sim_time") out.at = storyAt(t); }
  return JSON.stringify(out);
}
// The hook an entry is handed: `story.at()` is the shift's instant right now (it moves only when next_event is called), `story.day()` its day number.
export const makeStory = (now) => ({ at: () => storyAt(now()), day: () => storyDay(now()), epoch: STORY_EPOCH, version: STORY_VERSION });
