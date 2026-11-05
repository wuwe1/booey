// Records what real Chromium answers to the exact CDP calls daemon/page/capture.ts
// makes, for the bench fixtures, into test/fixtures/capture/<name>.json.gz. The
// unit tests run on these recordings, and the mock's captureSnapshot answer is
// checked against their shape, so neither can pass on a shape Chrome never sends.
//
// It also records Chrome's own accessible names (Accessibility.getFullAXTree) for
// the name-quality check in test/capture.test.ts, and a scroll probe: one element's
// getBoundingClientRect next to its captured bounds, with the page scrolled.
//
//   BOOEY_PLAYWRIGHT=<playwright-core entry> node test/record-capture.mjs
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { CAPTURE_PARAMS } from "../daemon/page/capture.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures/bench");
const OUT = join(HERE, "fixtures/capture");

async function loadPlaywright() {
  for (const c of [process.env.BOOEY_PLAYWRIGHT, "playwright-core", "playwright"].filter(Boolean)) {
    try {
      const m = await import(c.startsWith("/") ? pathToFileURL(c).href : c);
      return m.chromium ? m : m.default;
    } catch {}
  }
  return null;
}

function findChrome() {
  if (process.env.BOOEY_CHROME) return process.env.BOOEY_CHROME;
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache)
    .filter((n) => n.startsWith("chromium-"))
    .sort()
    .reverse()) {
    const p = join(
      cache,
      d,
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    if (existsSync(p)) return p;
  }
  return null;
}

async function serve() {
  const server = http.createServer((req, res) => {
    const file = join(FIXTURES, new URL(req.url, "http://x").pathname);
    if (!file.startsWith(FIXTURES) || !existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => server.close() };
}

/** [backendDOMNodeId, role, name] for every non-ignored AX node of one frame. */
async function axNames(cdp, frameId) {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree", frameId ? { frameId } : {});
  return nodes
    .filter((n) => !n.ignored && typeof n.backendDOMNodeId === "number")
    .map((n) => [n.backendDOMNodeId, n.role?.value ?? "", n.name?.value ?? ""]);
}

function frameIds(tree, out = []) {
  out.push(tree.frame.id);
  for (const c of tree.childFrames ?? []) frameIds(c, out);
  return out;
}

async function record(page, url, { scrollY = 0, probe } = {}) {
  await page.goto(url, { waitUntil: "load" });
  if (scrollY) await page.evaluate((y) => window.scrollTo(0, y), scrollY);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Accessibility.enable");
  const main = await cdp.send("DOMSnapshot.captureSnapshot", CAPTURE_PARAMS);
  const metrics = await cdp.send("Page.getLayoutMetrics");
  const { frameTree } = await cdp.send("Page.getFrameTree");
  // In-process child frames share the main renderer's backendNodeId space.
  const ax = [];
  for (const id of frameIds(frameTree)) ax.push(...(await axNames(cdp, id).catch(() => [])));
  const oopifs = [];
  for (const frame of page.frames().slice(1)) {
    let fcdp;
    try {
      fcdp = await page.context().newCDPSession(frame);
    } catch {
      continue; // in-process: newCDPSession takes only out-of-process frames
    }
    await fcdp.send("Accessibility.enable");
    const own = (await fcdp.send("Page.getFrameTree")).frameTree.frame.id;
    const owner = await cdp.send("DOM.getFrameOwner", { frameId: own });
    oopifs.push({
      frameId: own,
      url: frame.url(),
      owner: owner.backendNodeId,
      raw: await fcdp.send("DOMSnapshot.captureSnapshot", CAPTURE_PARAMS),
      ax: await axNames(fcdp),
    });
    await fcdp.detach();
  }
  const probed = probe
    ? await page.evaluate((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { selector: sel, rect: [r.x, r.y, r.width, r.height], scrollY: window.scrollY };
      }, probe)
    : null;
  await cdp.detach();
  return { url, scrollY, metrics, main, oopifs, ax, probe: probed };
}

const pw = await loadPlaywright();
const chrome = findChrome();
if (!pw || !chrome) {
  console.error(
    "record-capture: playwright-core or Chromium not found (BOOEY_PLAYWRIGHT / BOOEY_CHROME)",
  );
  process.exit(1);
}
const a = await serve();
const b = await serve();
const browser = await pw.chromium.launch({ executablePath: chrome, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const base = `http://127.0.0.1:${a.port}`;
  const runs = {
    shop: [`${base}/shop.html`],
    twins: [`${base}/twins.html`],
    oopif: [`${base}/oopif.html`],
    coverage: [`${base}/coverage.html?xo=${b.port}`, { probe: "#far" }],
    "coverage-scrolled": [`${base}/coverage.html?xo=${b.port}`, { scrollY: 300, probe: "#far" }],
  };
  mkdirSync(OUT, { recursive: true });
  for (const [name, [url, opts]] of Object.entries(runs)) {
    const rec = { name, chrome: browser.version(), ...(await record(page, url, opts)) };
    const json = JSON.stringify(rec);
    writeFileSync(join(OUT, `${name}.json.gz`), gzipSync(json));
    console.log(
      `${name}: main ${JSON.stringify(rec.main).length} B, ${rec.main.documents.length} docs, ` +
        `${rec.oopifs.length} oopif, ${rec.ax.length} ax nodes`,
    );
  }
} finally {
  await browser.close();
  a.close();
  b.close();
}
console.log(`wrote ${resolve(OUT)}`);
