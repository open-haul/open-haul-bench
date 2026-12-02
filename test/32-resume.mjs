// Free, offline: a durable run (--resume) survives being killed, and a run killed and resumed ends exactly where one that was never killed ends.
// No model, no network, no cost: the Argentic entry runs in its own process against test/fake-engine.mjs (a stand-in that keeps its state in a file, the way the real engine keeps it in its database), using the published client 0.10.0 (test/fixtures).
// What it proves:  1. a durable run that is never stopped scores and logs byte for byte what a run without --resume does;  2. the same run killed (SIGKILL) at several different points and resumed each time ends with the same log, grade, wake list and call metrics,
// with every engine wake paid for once (the engine is never asked for a stopped wake twice, never sees a call repeated);  3. spend past the cap pauses the run instead of ending it, and a higher cap continues it to the same result;  4. an engine that goes down leaves the run resumable;
// 5. a resume that cannot be exact (code, scenario, a tool call answered differently) refuses before any call is made, and a folder with an unfinished run is never started over by accident.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, done } from "./kit.mjs";

const here = (f) => new URL(f, import.meta.url).pathname, tmp = mkdtempSync(join(tmpdir(), "resume-")), shape = { seed: 7, hours: 3, eventsPerHour: 6 };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const engines = [];
async function engine(name, extra = []) {
  const file = join(tmp, `${name}.engine.json`), p = spawn(process.execPath, [here("./fake-engine.mjs"), file, ...extra], { stdio: ["ignore", "pipe", "inherit"] }); engines.push(p);
  const port = await new Promise((res) => p.stdout.once("data", (d) => res(JSON.parse(String(d).split("\n")[0]).listening)));
  return { file, p, port, url: `http://127.0.0.1:${port}`, stats: async () => (await fetch(`http://127.0.0.1:${port}/__stats`)).json(), cool: () => fetch(`http://127.0.0.1:${port}/__cool`), stop: () => p.kill("SIGKILL") };
}
// one process = one launch of the run. killAt: SIGKILL it once metrics.jsonl has that many rows.
function drive(e, name, opts = {}, { killAt = null } = {}) {
  const root = join(tmp, "runs"), dir = join(root, name), p = spawn(process.execPath, [here("./resume-driver.mjs"), JSON.stringify({ name, root, baseUrl: e.url, capUsd: 5, ...shape, ...opts })], { stdio: ["ignore", "ignore", "pipe"] });
  let err = ""; p.stderr.on("data", (d) => (err += d));
  const rows = () => { try { return readFileSync(join(dir, "metrics.jsonl"), "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  return new Promise((res) => { let killed = false; const t = killAt === null ? null : setInterval(() => { if (rows() >= killAt) { killed = true; clearInterval(t); p.kill("SIGKILL"); } }, 3); p.on("exit", async (code, sig) => { if (t) clearInterval(t); if (code !== 0) await e.cool().catch(() => {}); res({ code, sig, killed, err, dir }); }); });   // a run that stopped for a while: the provider's cache has expired by the time it is back
}
const J = (dir, f) => JSON.parse(readFileSync(join(dir, f), "utf8")), raw = (dir, f) => readFileSync(join(dir, f), "utf8");
const drop = (o, ks) => Object.fromEntries(Object.entries(o).filter(([k]) => !ks.includes(k)));
const TIME = ["started", "ended", "wall_s", "hosted_429", "resumes", "base_url"];   // clock readings, and the engine port (a new one each launch)
// the run's own name is in its wake keys; every run here has a different one
const jsonl = (dir, f, ks = []) => raw(dir, f).split("\n").filter(Boolean).map((l) => JSON.stringify(drop(JSON.parse(l), ks)).replaceAll(dir.split("/").pop() + "-s", "RUN-s")).join("\n");
// everything a run records that is not a clock reading
const MONEY = ["spent_usd", "cost_usd_reported", "resume_overhead_usd", "resume_overhead_note"], ROWMONEY = ["t", "latency_ms", "usd", "after_resume", "resume_overhead_usd"];   // what a resume changes on purpose: the cache is written again once
const same = (a, b, extra = []) => ["log.json", "grade.json", "wakes.json"].every((f) => raw(a, f) === raw(b, f)) && jsonl(a, "metrics.jsonl", ["cache_read", "cache_write"]) === jsonl(b, "metrics.jsonl", ["cache_read", "cache_write"]) && jsonl(a, "wake-metrics.jsonl", ROWMONEY) === jsonl(b, "wake-metrics.jsonl", ROWMONEY)
  && JSON.stringify(drop(J(a, "summary.json"), [...TIME, ...MONEY, ...extra])) === JSON.stringify(drop(J(b, "summary.json"), [...TIME, ...MONEY, ...extra])) && JSON.stringify(drop(J(a, "run.json"), [...TIME, ...MONEY, ...extra])) === JSON.stringify(drop(J(b, "run.json"), [...TIME, ...MONEY, ...extra]));

// 1. reference runs: without --resume (how every run was made until now) and with it, never stopped
const e1 = await engine("ref"), plain = await drive(e1, "plain"), e1b = await engine("ref2"), dur = await drive(e1b, "durable", { resume: true });
check("a run without --resume finishes", plain.code === 0 && existsSync(join(plain.dir, "summary.json")), plain.err.slice(0, 300));
check("a durable run that is never stopped finishes", dur.code === 0 && existsSync(join(dur.dir, "summary.json")), dur.err.slice(0, 300));
const total = (await e1b.stats()).paid;
check("a durable run that is never stopped records exactly what a run without --resume records (only the 'resume' label differs)", same(plain.dir, dur.dir, ["resume"]));
check("the run was long enough to cut", total > 300, `${total} wakes`);
check("an unfinished folder is never started over by accident", await (async () => { const e = await engine("guard"); const first = await drive(e, "g", {}, { killAt: 5 }); const again = await drive(e, "g", {}); e.stop(); return first.killed && again.code !== 0 && /--resume/.test(again.err); })());
e1.stop(); e1b.stop();

// 2. killed at several points, resumed each time: the same end
{
  const e = await engine("kill"), name = "killed", cuts = [9, 40, 41, 97, 160, 161, 250, 300]; let launches = 0, dir = null;
  for (const k of cuts) { const r = await drive(e, name, { resume: true }, { killAt: k }); launches++; dir = r.dir; if (!r.killed) break; await wait(5); }
  const last = await drive(e, name, { resume: true }); launches++;
  const s = await e.stats();
  check("a run killed eight times and resumed each time finishes", last.code === 0 && existsSync(join(dir, "summary.json")), last.err.slice(0, 400));
  check("its log, grade, wake list and call metrics are byte for byte those of the run that was never stopped", same(dur.dir, dir, ["resume"]));
  check("it records each resume in run.json and summary.json", J(dir, "run.json").resumes?.length === cuts.length && J(dir, "summary.json").resumes?.length === cuts.length);
  check("no wake is paid for twice: the engine ran each call once (at most one that was in flight at a kill)", s.paid >= total && s.paid <= total + cuts.length, `paid ${s.paid} for ${total} wakes over ${launches} launches`);
  check("the engine was asked for a stopped wake again only for the one that was in flight at a kill (the real engine would run that one on)", s.resumed_paid <= cuts.length, `${s.resumed_paid} of ${cuts.length} kills`);
  const sk = J(dir, "summary.json"), sr = J(dur.dir, "summary.json"), rj = J(dir, "run.json"), extraPaid = sk.spent_usd - sr.spent_usd;
  check("the cache rewrite after each resume costs real money, and it is recorded apart in run.json with a one-line disclosure", extraPaid > 0 && rj.resume_overhead_usd > 0 && typeof rj.resume_overhead_note === "string" && !/\n/.test(rj.resume_overhead_note) && rj.resumes.some((r) => r.overhead_usd > 0), `paid +${extraPaid.toFixed(6)}, overhead ${rj.resume_overhead_usd}`);
  check("the reported cost leaves it out: it is the uninterrupted run's cost, and spent_usd is still what was paid", Math.abs(sk.cost_usd_reported - sr.spent_usd) < 2.5e-4 && sk.spent_usd > sk.cost_usd_reported && sr.cost_usd_reported === undefined, `reported ${sk.cost_usd_reported} vs uninterrupted ${sr.spent_usd}`);
  check("the rows are not duplicated by the re-walk", raw(dir, "metrics.jsonl").split("\n").filter(Boolean).length === raw(dur.dir, "metrics.jsonl").split("\n").filter(Boolean).length && raw(dir, "wake-metrics.jsonl").split("\n").filter(Boolean).length === raw(dur.dir, "wake-metrics.jsonl").split("\n").filter(Boolean).length);
  e.stop();
}

// 3. spend past the cap pauses the run; a higher cap continues it to the same result
{
  const e = await engine("pause"), p1 = await drive(e, "paused", { resume: true, capUsd: 0.005 }), pausedAt = existsSync(join(p1.dir, "paused.json")) ? J(p1.dir, "paused.json") : null;
  check("spend past the cap pauses a durable run: exit 76, no summary, a paused.json", p1.code === 76 && !existsSync(join(p1.dir, "summary.json")) && pausedAt?.spent_usd >= 0.005, `exit ${p1.code} ${JSON.stringify(pausedAt)}`);
  const paidAtPause = (await e.stats()).paid;
  const p2 = await drive(e, "paused", { resume: true, capUsd: 5 }), s = await e.stats();
  check("the same command with a higher cap continues it to the end", p2.code === 0 && existsSync(join(p2.dir, "summary.json")) && !existsSync(join(p2.dir, "paused.json")), p2.err.slice(0, 300));
  check("it ends where the uninterrupted run ended, and nothing was paid twice", same(dur.dir, p2.dir, ["resume"]) && s.paid === total && s.resumed_paid === 0 && paidAtPause < total, `paid ${s.paid} of ${total}`);
  const hard = await drive(await engine("hard"), "hard", { capUsd: 0.005 });
  check("without --resume the cap still ends the run, as before", hard.code === 0 && J(hard.dir, "summary.json").stop_reason.startsWith("spend cap"));
  e.stop();
}

// 4. the engine goes down: the run is left resumable, not ended; when it is back the run continues to the same result
{
  const e = await engine("down", ["--down-after-paid", "120"]), d1 = await drive(e, "outage", { resume: true });
  check("an engine that goes down leaves a durable run as it is: exit 75, no summary", d1.code === 75 && !existsSync(join(d1.dir, "summary.json")), `exit ${d1.code} ${d1.err.slice(0, 200)}`);
  e.stop(); const back = await engine("down"), d2 = await drive(back, "outage", { resume: true }), s = await back.stats();
  check("with the engine back, the same command finishes the run with the same result", d2.code === 0 && same(dur.dir, d2.dir, ["resume"]) && s.resumed_paid <= 1 && s.paid === total, `${d2.code} paid ${s.paid}/${total}, repeated ${s.resumed_paid}`);
  back.stop();
}

// 5. a resume that cannot be exact refuses before any call is made
{
  const e = await engine("refuse"), k = await drive(e, "r", { resume: true }, { killAt: 60 }); await wait(300); const before = (await e.stats()).paid;   // a wake that was in flight at the kill still finishes in the engine
  const otherSeed = await drive(e, "r", { resume: true, seed: 8 });
  check("a resume on another scenario is refused, and no call is made", otherSeed.code !== 0 && /cannot be resumed here/.test(otherSeed.err) && !existsSync(join(k.dir, "summary.json")) && (await e.stats()).paid === before, otherSeed.err.slice(0, 200));
  const ledgerFile = join(k.dir, "private", "client-state.json"), ledger = JSON.parse(readFileSync(ledgerFile, "utf8")), key = Object.keys(ledger.entries).find((x) => ledger.entries[x].tool === "next_event");
  ledger.entries[key].result = { ...ledger.entries[key].result, text: "tampered" }; writeFileSync(ledgerFile, JSON.stringify(ledger));
  const bad = await drive(e, "r", { resume: true });
  check("a tool call that answers differently on the rebuilt world stops the resume: no summary, no new call", bad.code !== 0 && /answered differently/.test(bad.err) && !existsSync(join(k.dir, "summary.json")) && (await e.stats()).paid <= before + 1, bad.err.slice(0, 200));
  const none = await drive(e, "fresh-with-flag", { resume: true }, { killAt: 3 });
  check("--resume on a folder that has no run yet simply starts one", none.killed && existsSync(join(none.dir, "run.json")));
  e.stop();
}
for (const p of engines) p.kill("SIGKILL");
done();
