#!/usr/bin/env node
// Starts a submission in one command: a folder with an adapter copied from the template and a card with the boring fields filled in.
//   node tools/new-submission.mjs <slug> [--entry <adapter name>] [--hours 12] [--dir <submissions folder>]
// It prints the exact commands that come next, with the free cost estimate for your shift length. It never overwrites a folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function scaffold(slug, { entry = slug, hours = 12, root = fileURLToPath(new URL("../submissions/", import.meta.url)), today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`slug "${slug}" must be lower-case letters, digits and hyphens`);
  if (!/^[A-Za-z0-9_-]+$/.test(entry)) throw new Error(`entry "${entry}" must be letters, digits, - and _`);
  if (!(Number(hours) >= 3 && Number(hours) <= 48)) throw new Error("hours must be 3 to 48");
  const dir = join(root, slug); if (existsSync(dir)) throw new Error(`${dir} already exists; not overwriting it`);
  const template = readFileSync(new URL("../adapters/TEMPLATE.mjs", import.meta.url), "utf8");
  if (!template.includes('name: "template-keep-everything"')) throw new Error("adapters/TEMPLATE.mjs no longer names itself template-keep-everything; update tools/new-submission.mjs");
  const card = readFileSync(new URL("../submissions/SUBMISSION.template.md", import.meta.url), "utf8")
    .replace(/^entry: .*$/m, `entry: ${entry}`).replace(/^hours: .*$/m, `hours: ${hours}`).replace(/^date: .*$/m, `date: ${today}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "adapter.mjs"), template.replace('name: "template-keep-everything"', `name: ${JSON.stringify(entry)}`));
  writeFileSync(join(dir, "SUBMISSION.md"), card);
  return dir;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), flag = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d), slug = a.find((x, i) => !x.startsWith("--") && !a[i - 1]?.startsWith("--"));
  if (!slug) { console.error("usage: new-submission.mjs <slug> [--entry <name>] [--hours 12]"); process.exit(2); }
  const hours = Number(flag("--hours", 12));
  try {
    const made = scaffold(slug, { entry: flag("--entry", slug), hours, ...(flag("--dir") ? { root: flag("--dir") } : {}) });
    const dir = flag("--dir") ? made : `submissions/${slug}`;
    console.log(`Created ${dir}/ with adapter.mjs and SUBMISSION.md.\n`);
    console.log(`1. Replace the loop in ${dir}/adapter.mjs with your system. It decides what the model sees on each step; the tools, brief and scorer stay fixed.`);
    console.log(`2. What it will cost (free estimate): node tools/estimate-cost.mjs --hours ${hours}`);
    console.log(`3. Smoke test: export MODEL_KEY=<your key>; node run.mjs --adapter ${dir.startsWith("/") ? "" : "./"}${dir}/adapter.mjs --name try --seed 20261201 --hours 3 --cap-usd 2`);
    console.log(`4. Three seeds at ${hours} h:\n   for s in 20261201 20261217 20261218; do node run.mjs --adapter ${dir.startsWith("/") ? "" : "./"}${dir}/adapter.mjs --name ${slug}-$s --seed $s --hours ${hours} --cap-usd 5 && node tools/publish-run.mjs runs/${slug}-$s ${dir}/runs; done`);
    console.log(`5. Fill in the card (${dir}/SUBMISSION.md), then: node tools/check-submission.mjs ${dir} --table`);
    console.log(`6. node tools/badge.mjs ${dir}   # writes badge.svg for your README, then open a pull request that adds only ${dir}/`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
