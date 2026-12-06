// How big the fact log gets on request-heavy pages (docs/booey-design.md §17.7).
// Headless Chromium, the v5 daemon in-process; prints bytes per fact kind and the
// heap the log holds. Not part of any suite.
//
//   node v5/test/measure-log.mjs [url ...]     (no url: a local page with 2000 fetches)
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createDaemon } from "../daemon/server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) return res.end(JSON.stringify({ ok: req.url }));
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><title>heavy</title><script>
    async function deep(n, i) { return n ? deep(n - 1, i) : fetch("/api/" + i + "?" + "x".repeat(200)); }
    (async () => { for (let i = 0; i < 2000; i += 50) await Promise.all(Array.from({ length: 50 }, (_, k) => deep(8, i + k))); document.title = "done"; })();
  </script>`);
});
await new Promise((r) => local.listen(0, "127.0.0.1", r));
const urls = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [`http://127.0.0.1:${local.address().port}/`];

const { daemon, http: d } = createDaemon();
await new Promise((r) => d.listen(0, "127.0.0.1", r));
const port = d.address().port;
const scratch = mkdtempSync(join(tmpdir(), "booey-v5-mem-"));
cpSync(resolve(HERE, "../extension"), join(scratch, "ext"), { recursive: true });
writeFileSync(join(scratch, "ext/booey.json"), JSON.stringify({ port }));
const ctx = await chromium.launchPersistentContext(join(scratch, "profile"), {
  executablePath: process.env.BOOEY_CHROME ?? chromium.executablePath(),
  headless: true,
  args: [
    `--disable-extensions-except=${join(scratch, "ext")}`,
    `--load-extension=${join(scratch, "ext")}`,
  ],
});
const run = async (script) =>
  (
    await fetch(`http://127.0.0.1:${port}/run`, {
      method: "POST",
      body: JSON.stringify({ script }),
    })
  ).json();
try {
  while (!daemon.browsers.size) await sleep(100);
  const b = [...daemon.browsers.values()][0];
  for (const url of urls) {
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const from = b.log.mark();
    const r = await run(`open ${url}\nwait --idle --timeout 30000`);
    await sleep(2000);
    const facts = b.log.since(from).facts;
    const by = new Map();
    for (const f of facts) {
      const key = f.k === "cdp" ? f.method : f.k;
      const n = Buffer.byteLength(JSON.stringify(f));
      const e = by.get(key) ?? { count: 0, bytes: 0 };
      e.count++;
      e.bytes += n;
      by.set(key, e);
    }
    global.gc?.();
    const total = [...by.values()].reduce((s, e) => s + e.bytes, 0);
    console.log(`\n${url}  (${r.ok ? "loaded" : r.text?.split("\n")[0]})`);
    console.log(
      `  ${facts.length} facts, ${(total / 1e6).toFixed(2)} MB as JSON, heap +${((process.memoryUsage().heapUsed - heap0) / 1e6).toFixed(1)} MB`,
    );
    for (const [k, e] of [...by].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 6))
      console.log(
        `  ${k.padEnd(34)} ${String(e.count).padStart(6)} × ${Math.round(e.bytes / e.count)} B`,
      );
  }
} finally {
  await ctx.close();
  d.close();
  local.close();
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
