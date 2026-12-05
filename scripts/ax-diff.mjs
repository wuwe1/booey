// The names the daemon derives against Chrome's own, on a real page of yours:
// `snap --fp` next to `snap --fp --ax` in one tab, every ref whose names differ.
// test:e2e runs the same comparison on the fixtures; this is for the pages a
// fixture does not have. A miss worth keeping becomes a pattern in
// test/fixtures/aria.html.
//
//   node scripts/ax-diff.mjs t4            (a tab handle, from `booey tabs`)
//   node scripts/ax-diff.mjs '/github/'    (a URL/title regex)
import { booey } from "../clients/ts/index.ts";

const target = process.argv[2];
if (!target) {
  console.error("usage: node scripts/ax-diff.mjs <tab handle | /regex/>");
  process.exit(2);
}
const re = /^\/(.*)\/$/.exec(target);
const tab = await booey().tab(re ? new RegExp(re[1]) : target);
const r = await tab.run("snap --fp\nsnap --fp --ax");
const [derived, ax] = [0, 1].map((i) => r.steps?.[i]?.result?.refs ?? []);
const byRef = new Map(ax.map((x) => [x.ref, x]));
const misses = derived.filter((d) => byRef.get(d.ref)?.name !== d.name);
for (const d of misses) {
  const a = byRef.get(d.ref);
  console.log(
    `${d.ref} ${d.role || d.tag}  ax=${JSON.stringify(a?.name)}  ours=${JSON.stringify(d.name)}`,
  );
}
console.log(
  `${misses.length} of ${derived.length} refs differ  (${r.steps?.[0]?.result?.url ?? ""})`,
);
process.exitCode = misses.length ? 1 : 0;
