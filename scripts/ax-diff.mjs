// The names the daemon derives against Chrome's own, on a real page of yours:
// `snap --all` next to `snap --all --ax` in one tab, every ref whose names
// differ. test:e2e runs the same comparison on the fixtures; this is for the
// pages a fixture does not have. A miss worth keeping becomes a pattern in
// test/fixtures/aria.html.
//
//   node scripts/ax-diff.mjs t4            (a tab handle)
//   node scripts/ax-diff.mjs '/github/'    (a URL/title regex)
import { booey } from "../clients/ts/index.ts";

const target = process.argv[2];
if (!target) {
  console.error("usage: node scripts/ax-diff.mjs <tab handle | /regex/>");
  process.exit(2);
}
const re = /^\/(.*)\/$/.exec(target);
const tab = await booey().tab(re ? new RegExp(re[1]) : target);
const r = await tab.run("snap --all\nsnap --all --ax");
/** `e12 button "Name"` lines of a snap → ref → name. */
const namesOf = (text) =>
  new Map(
    [...(text ?? "").matchAll(/^\s*((?:f\d+)?e\d+) (\S+)(?: ("(?:[^"\\]|\\.)*"))?/gm)].map((m) => [
      m[1],
      { role: m[2], name: m[3] ?? "" },
    ]),
  );
const [ours, ax] = [0, 1].map((i) => namesOf(r.steps[i]?.result));
let misses = 0;
for (const [ref, d] of ours) {
  const a = ax.get(ref);
  if (a?.name === d.name) continue;
  misses++;
  console.log(`${ref} ${d.role}  ax=${a?.name ?? "(none)"}  ours=${d.name}`);
}
console.log(`${misses} of ${ours.size} refs differ`);
process.exitCode = misses ? 1 : 0;
