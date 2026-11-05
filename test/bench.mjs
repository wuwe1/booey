// Benchmark harness: drives any booey checkout through its public surface (the
// typed client, the CLI, the daemon, the extension) and counts what a caller pays
// per scenario. It never instruments the code under test: an in-process proxy sits
// between the caller and the daemon (HTTP) and between the extension and the
// daemon (WS), and counts there.
//
//   node test/bench.mjs --mode mock|real [--root <checkout>]... [--runs N]
//                       [--warmup N] [--only S1,S6] [--out file.json]
//
// More than one --root runs the checkouts side by side, alternating run by run,
// so warmup and machine drift favor none of them. Real mode needs Chromium and
// playwright-core (BOOEY_CHROME / BOOEY_PLAYWRIGHT, as in test/e2e-browser.mjs).
// A scenario that throws, sees a non-2xx or ok:false response, or fails its
// correctness check is reported as failed, never as a number. Exit 1 if any did.
// The exception is a known failure: a scenario may name, per client version, the
// failure it is expected to show (`knownFail`). A run that fails that way is
// reported as known-fail with its evidence and does not fail the process; a run
// that fails any other way, or passes where a known failure was expected, does.
//
// Scenarios drive the client only through test/bench-adapters.mjs, picked by the
// checkout's package version, so one scenario measures every version.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { cpus, homedir, loadavg, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import WebSocket, { WebSocketServer } from "ws";
import { adapterFor } from "./bench-adapters.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures/bench");
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- args ----

function parseArgs(argv) {
  const o = { mode: "mock", roots: [], runs: undefined, warmup: 1, only: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === "--mode") o.mode = v();
    else if (a === "--root") o.roots.push(resolve(v()));
    else if (a === "--runs") o.runs = Number(v());
    else if (a === "--warmup") o.warmup = Number(v());
    else if (a === "--only") o.only = v().split(",");
    else if (a === "--out") o.out = resolve(v());
    else throw new Error(`unknown argument ${a}`);
  }
  if (!["mock", "real"].includes(o.mode)) throw new Error(`--mode must be mock or real`);
  if (!o.roots.length) o.roots.push(resolve(HERE, ".."));
  o.runs ??= o.mode === "real" ? 7 : 3;
  return o;
}

// ---- counting proxy ----

function newStats() {
  return {
    http: { requests: 0, reqBytes: 0, resBytes: 0, errors: 0, okFalse: 0, byPath: {} },
    ws: { toExt: { msgs: 0, bytes: 0 }, fromExt: { msgs: 0, bytes: 0 }, cmds: {} },
  };
}

function bump(map, key, fields) {
  map[key] ??= Object.fromEntries(Object.keys(fields).map((k) => [k, 0]));
  const e = map[key];
  for (const [k, v] of Object.entries(fields)) e[k] += v;
}

const HEARTBEAT = /^\{"type":"p[io]ng"/;
const RESPONSE_ID = /^\{"id":(\d+),/;

/**
 * One port that callers and the extension both dial. HTTP is forwarded to the
 * daemon and counted per request; an upgrade on /ext opens a twin WS to the
 * daemon and counts every message each way. ping/pong are liveness, not
 * scenario cost, so they are left out of the counts (but still reset quiet()).
 */
async function startProxy(daemonPort) {
  const agent = new http.Agent({ keepAlive: true });
  const p = { stats: newStats(), lastWsAt: Date.now(), port: 0, server: null };
  const inflight = new Map();

  const server = http.createServer((req, res) => {
    const t0 = performance.now();
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const up = http.request(
        {
          host: "127.0.0.1",
          port: daemonPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
          agent,
        },
        (ur) => {
          const rc = [];
          ur.on("data", (c) => rc.push(c));
          ur.on("end", () => {
            const rb = Buffer.concat(rc);
            const h = p.stats.http;
            h.requests++;
            h.reqBytes += body.length;
            h.resBytes += rb.length;
            if (ur.statusCode >= 400) h.errors++;
            if (rb.subarray(0, 12).toString() === '{"ok":false,') h.okFalse++;
            bump(h.byPath, `${req.method} ${req.url.split("?")[0]}`, {
              n: 1,
              reqBytes: body.length,
              resBytes: rb.length,
              ms: performance.now() - t0,
            });
            const headers = { ...ur.headers, "content-length": rb.length };
            delete headers["transfer-encoding"];
            res.writeHead(ur.statusCode, headers);
            res.end(rb);
          });
        },
      );
      up.on("error", (e) => {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `bench proxy: ${e.message}`, code: "INTERNAL" }));
      });
      up.end(body);
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ext) => {
      const daemon = new WebSocket(`ws://127.0.0.1:${daemonPort}${req.url}`);
      const pending = [];
      const closeCode = (c) => (c === 1000 || (c >= 3000 && c <= 4999) ? c : 1000);
      ext.on("message", (data, isBinary) => {
        p.lastWsAt = Date.now();
        const head = data.subarray(0, 40).toString();
        if (!HEARTBEAT.test(head)) {
          p.stats.ws.fromExt.msgs++;
          p.stats.ws.fromExt.bytes += data.length;
          const id = RESPONSE_ID.exec(head)?.[1];
          const cmd = id && inflight.get(id);
          if (cmd) {
            inflight.delete(id);
            bump(p.stats.ws.cmds, cmd.key, {
              n: 1,
              ms: performance.now() - cmd.t0,
              resBytes: data.length,
            });
          }
        }
        if (daemon.readyState === WebSocket.OPEN) daemon.send(data, { binary: isBinary });
        else pending.push([data, isBinary]);
      });
      daemon.on("open", () => {
        for (const [d, b] of pending.splice(0)) daemon.send(d, { binary: b });
      });
      daemon.on("message", (data, isBinary) => {
        p.lastWsAt = Date.now();
        if (!HEARTBEAT.test(data.subarray(0, 40).toString())) {
          p.stats.ws.toExt.msgs++;
          p.stats.ws.toExt.bytes += data.length;
          const m = JSON.parse(data.toString());
          if (typeof m.id === "number")
            inflight.set(String(m.id), {
              key: m.type === "cdp" ? `cdp ${m.method}` : m.type,
              t0: performance.now(),
            });
        }
        if (ext.readyState === WebSocket.OPEN) ext.send(data, { binary: isBinary });
      });
      ext.on("close", (c, r) => daemon.close(closeCode(c), r));
      daemon.on("close", (c, r) => ext.close(closeCode(c), r));
      ext.on("error", () => {});
      daemon.on("error", () => ext.terminate());
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  p.port = server.address().port;
  p.server = server;
  p.reset = () => {
    p.stats = newStats();
    inflight.clear();
  };
  /** Wait until the extension link has been silent for `ms`, so the async tail of
   * one step (an event burst, a debounced tabs-changed) lands where it belongs. */
  p.quiet = async (ms = 400, capMs = 3000) => {
    const cap = Date.now() + capMs;
    while (Date.now() - p.lastWsAt < ms && Date.now() < cap) await sleep(50);
  };
  p.close = async () => {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    agent.destroy();
  };
  return p;
}

// ---- fixture server ----

async function startFixtures() {
  const files = {
    "/shop.html": "shop.html",
    "/frame.html": "frame.html",
    "/twins.html": "twins.html",
    "/oopif.html": "oopif.html",
    "/oopif-frame.html": "oopif-frame.html",
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (files[url.pathname]) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(FIXTURES, files[url.pathname])));
    } else if (url.pathname === "/api/reviews") {
      const page = Number(url.searchParams.get("page"));
      const reviews = Array.from({ length: 10 }, (_, i) => ({
        author: `buyer${page * 10 + i}`,
        text: `Review ${page}-${i}: arrived on time, works as described.`,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ page, reviews }));
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// ---- real browser ----

async function loadPlaywright() {
  const cands = [process.env.BOOEY_PLAYWRIGHT, "playwright-core", "playwright"].filter(Boolean);
  for (const c of cands) {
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

// ---- sides: one checkout, its own daemon + proxy + browsers ----

const UNTIMED = { time: (_phase, fn) => fn(), procs: 0 };

const CLI_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !["BOOEY_BROWSER", "BOOEY_URL", "BOOEY_PORT"].includes(k),
  ),
);

async function until(what, fn, ms = 15_000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    const v = await fn().catch((e) => {
      last = e;
      return null;
    });
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${last.message})` : ""}`);
}

async function gitDescribe(root) {
  try {
    const sha = (await run("git", ["-C", root, "rev-parse", "--short", "HEAD"])).stdout.trim();
    const dirty = (
      await run("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"])
    ).stdout.trim();
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return "unknown";
  }
}

async function startSide(root, name, mode, ctx) {
  for (const f of ["daemon/create.ts", "clients/ts/index.ts", "cli/booey.ts", "node_modules/ws"])
    if (!existsSync(join(root, f)))
      throw new Error(`${root} has no ${f} (a worktree needs \`npm ci\` or a node_modules link)`);
  const { major, make } = adapterFor(root);
  const imp = (f) => import(pathToFileURL(join(root, f)).href);
  const { createDaemon } = await imp("daemon/create.ts");
  const lib = await imp("clients/ts/index.ts");
  const daemon = await createDaemon({ port: 0, log: () => {} });
  const daemonPort = daemon.httpServer.address().port;
  const proxy = await startProxy(daemonPort);
  const side = {
    name,
    root,
    commit: await gitDescribe(root),
    lib,
    proxy,
    daemon,
    labels: [],
    stops: [],
    adapter: major,
    /** Ops whose traffic is counted: they dial the proxy. */
    api: (rec, browser) =>
      make({
        lib,
        base: `http://127.0.0.1:${proxy.port}`,
        browser,
        rec,
        cli: (args) => cli(rec, args, browser),
      }),
    /** Setup/cleanup ops: they dial the daemon directly and are never counted. */
    direct: (browser) =>
      make({ lib, base: `http://127.0.0.1:${daemonPort}`, browser, rec: UNTIMED }),
  };
  const cli = async (rec, args, browser) => {
    rec.procs++;
    const argv = [join(root, "cli/booey.ts"), "--port", String(proxy.port), ...args];
    if (browser) argv.push("--browser", browser);
    const r = await run(process.execPath, argv, { env: CLI_ENV, maxBuffer: 256 << 20 });
    return r.stdout;
  };

  if (mode === "mock") {
    for (const label of ["bench-A", "bench-B"]) {
      const child = execFile(
        process.execPath,
        [join(root, "daemon/test-mock-ext.ts"), String(proxy.port), label.toLowerCase(), label],
        () => {},
      );
      side.stops.push(() => child.kill());
      side.labels.push(label);
    }
    await until("both mock browsers", async () => (await side.direct().browsers()).length === 2);
  } else {
    const out = join(ctx.scratch, `ext-${name}`);
    const prep = await run(
      process.execPath,
      [join(root, "cli/booey.ts"), "ext", "prepare", "--port", String(proxy.port), "--out", out],
      { env: CLI_ENV },
    );
    const extDir = prep.stdout.trim();
    const browser = await ctx.pw.chromium.launchPersistentContext(
      join(ctx.scratch, `profile-${name}`),
      {
        executablePath: ctx.chrome,
        headless: true,
        args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
      },
    );
    side.browser = browser;
    side.chromeVersion = browser.browser()?.version() ?? null;
    side.stops.push(() => browser.close());
    side.labels.push(undefined);
    await until("the extension to connect", async () => (await side.direct().browsers()).length);
  }
  side.close = async () => {
    for (const s of side.stops) await Promise.resolve(s()).catch(() => {});
    await proxy.close();
    await daemon.close();
  };
  return side;
}

// ---- what each mode's pages look like ----

/**
 * The mock answers canned values, so each check compares against what the mock
 * says; the real fixture is a page we control, so the checks there are exact.
 * Mock can't show a click changing the page: S6 there checks only that the
 * action and both snapshots succeeded.
 */
function expectations(mode, label) {
  return mode === "mock"
    ? {
        title: `${label} (mock)`,
        needle: label,
        netRe: /get_product_extensive_info/,
        netCount: 1,
        button: "加入购物车",
        clickVisible: false,
      }
    : {
        title: "Booey Bench Shop",
        needle: "Product 437",
        netRe: /\/api\/reviews\?page=\d/,
        netCount: 5,
        button: "Add to cart",
        clickVisible: true,
      };
}

let tabSeq = 0;
/** A tab that exists before the scenario starts, as if the user had it open. */
async function prepareTab(side, env, browser, file = "shop.html") {
  const direct = side.direct(browser);
  if (env.mode === "mock") {
    const re = /seller\.shopee\.tw/;
    return { handle: await direct.findTab(re), re, close: async () => {} };
  }
  const url = `${env.fixtures.base}/${file}?tab=${++tabSeq}`;
  const page = await side.browser.newPage();
  await page.goto(url, { waitUntil: "load" });
  const { tab } = await until("the fixture tab in the tab list", async () =>
    (await direct.tabs()).find((t) => t.url === url),
  );
  return {
    handle: tab,
    re: new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    page,
    close: () => page.close(),
  };
}

function fixtureUrl(env) {
  return env.mode === "mock" ? "https://bench.invalid/shop.html" : `${env.fixtures.base}/shop.html`;
}

function pngSize(bytes) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || sig.some((b, i) => bytes[i] !== b)) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

// ---- scenarios ----
//
// Each `run` is written the way a caller following README/SPEC would write it
// against the version under test: that is the cost an agent pays. `setup` and
// `cleanup` run outside the counted window and go straight to the daemon.
// `check` runs after the counted window and returns a failure reason or null.
// `knownFail` maps an adapter major to the failure that version is known to show.

const SCENARIOS = [
  {
    name: "S1",
    what: "open a URL, read document.title",
    async setup(side, env) {
      return { browser: side.labels[0], url: fixtureUrl(env) };
    },
    async run(side, _env, s, rec) {
      const api = side.api(rec, s.browser);
      s.handle = await api.open(s.url);
      return await api.eval(s.handle, () => document.title);
    },
    check: (title, env) =>
      title === env.expect.title ? null : `title ${JSON.stringify(title)} != expected`,
    async cleanup(side, _env, s) {
      if (s.handle) await side.direct(s.browser).close(s.handle);
    },
  },
  {
    name: "S2",
    what: "find tab by URL regex, attach, settled, read body.innerText",
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser) };
    },
    async run(side, _env, s, rec) {
      const api = side.api(rec, s.browser);
      const tab = await api.findTab(s.tab.re);
      await api.settle(tab);
      return await api.eval(tab, () => document.body.innerText);
    },
    check: (text, env) =>
      typeof text === "string" && text.includes(env.expect.needle)
        ? null
        : `innerText (${typeof text}, ${String(text).length} chars) lacks ${env.expect.needle}`,
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S3",
    what: "subscribe net, click a button that fetches, capture responses + bodies",
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser) };
    },
    async run(side, env, s, rec) {
      const loadReviews = () => document.getElementById("load-reviews")?.click();
      return await side.api(rec, s.browser).capture(s.tab.handle, env.expect.netRe, loadReviews);
    },
    check(rs, env) {
      if (rs.length !== env.expect.netCount)
        return `captured ${rs.length} responses, expected ${env.expect.netCount}`;
      const bad = rs.find((r) => r.status !== 200 || !r.body || !r.json);
      if (bad) return `response ${bad.url} status ${bad.status} without a JSON body`;
      if (env.mode === "real") {
        const pages = new Set(rs.map((r) => r.json.page));
        if (pages.size !== 5 || rs.some((r) => !r.json.reviews?.length))
          return `pages ${[...pages]} are not 1..5 with reviews`;
      }
      return null;
    },
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S4",
    what: "attach, screenshot",
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser) };
    },
    async run(side, _env, s, rec) {
      const png = await side.api(rec, s.browser).screenshot(s.tab.handle);
      rec.extra.pngBytes = png.length;
      return png;
    },
    check(png) {
      const size = pngSize(png);
      return size && size.w > 0 && size.h > 0 ? null : `not a PNG with nonzero size`;
    },
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S5",
    what: "two browsers at once: find tab, attach, read title",
    modes: ["mock"],
    async setup(side) {
      return { browsers: side.labels, handles: [] };
    },
    async run(side, _env, s, rec) {
      return await rec.time("both", () =>
        Promise.all(
          s.browsers.map(async (b) => {
            const api = side.api(UNTIMED, b);
            const tab = await api.findTab(/seller\.shopee\.tw/);
            s.handles.push([b, tab]);
            return { b, title: await api.eval(tab, () => document.title) };
          }),
        ),
      );
    },
    check: (rs) =>
      rs.every((r) => r.title === `${r.b} (mock)`) ? null : `titles ${JSON.stringify(rs)}`,
    async cleanup(side, _env, s) {
      for (const [b, tab] of s.handles) await side.direct(b).detach(tab);
    },
  },
  {
    name: "S6",
    what: "attach, snapshot, click by index, settled, re-snapshot",
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser) };
    },
    async run(side, env, s, rec) {
      const api = side.api(rec, s.browser);
      const tab = s.tab.handle;
      const snap = await api.snapshot(tab);
      const [ref] = snap.refs("button", env.expect.button);
      if (ref === undefined) throw new Error(`no "${env.expect.button}" button to act on`);
      await api.click(tab, ref);
      await api.settle(tab);
      const after = await api.snapshot(tab, "snapshot2");
      rec.extra.indexedTextChars = snap.text.length;
      rec.extra.nodes = snap.nodes;
      return { after, ref };
    },
    check: checkClick,
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S7",
    what: "identical buttons, snapshot, a twin inserted before the target, click the target",
    modes: ["real"],
    knownFail: { 3: /clicked the inserted twin/ },
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser, "twins.html") };
    },
    async run(side, _env, s, rec) {
      const api = side.api(rec, s.browser);
      const snap = await api.snapshot(s.tab.handle);
      const refs = snap.refs("button", "Add");
      if (refs.length !== TWINS) throw new Error(`saw ${refs.length} "Add" buttons, not ${TWINS}`);
      // The page changes under the agent, outside booey, between its look and its act.
      await s.tab.page.evaluate((i) => window.insertTwinBefore(i), TWIN_TARGET);
      await api.click(s.tab.handle, refs[TWIN_TARGET]);
    },
    async check(_r, _env, s) {
      const clicks = await s.tab.page.evaluate(() => window.clicks);
      if (clicks.length === 1 && clicks[0] === TWIN_TARGET) return null;
      if (clicks.includes(-1))
        return `clicked the inserted twin, not original button #${TWIN_TARGET} (page saw clicks ${JSON.stringify(clicks)})`;
      return `expected one click on original button #${TWIN_TARGET}, page saw ${JSON.stringify(clicks)}`;
    },
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S8",
    what: "snapshot, click a button inside a cross-site (out-of-process) iframe",
    modes: ["real"],
    knownFail: { 3: /act failed: (.*"element not found"|v3 \/act has no index for frame ref)/ },
    async setup(side, env) {
      const browser = side.labels[0];
      const tab = await prepareTab(side, env, browser, "oopif.html");
      await assertOopif(tab.page, "/oopif-frame.html");
      return { browser, tab };
    },
    async run(side, _env, s, rec) {
      const api = side.api(rec, s.browser);
      await api.reachFrames(s.tab.handle);
      const snap = await api.snapshot(s.tab.handle);
      const [ref] = snap.refs("button", "Send feedback");
      if (ref === undefined)
        throw new Error(
          `no "Send feedback" button in the snapshot; buttons seen: ${JSON.stringify(snap.refs("button", ""))}`,
        );
      await api.click(s.tab.handle, ref);
    },
    async check(_r, _env, s) {
      const frame = s.tab.page.frames().find((f) => f.url().includes("/oopif-frame.html"));
      const clicks = await frame.evaluate(() => window.clicks);
      return clicks === 1 ? null : `the frame's button saw ${clicks} clicks, expected 1`;
    },
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
  {
    name: "S1-cli",
    what: "CLI: open, attach, eval document.title",
    async setup(side, env) {
      return { browser: side.labels[0], url: fixtureUrl(env) };
    },
    async run(side, env, s, rec) {
      const { cli } = side.api(rec, s.browser);
      s.handle = await cli.open(s.url);
      // `open` returns before the page loads and the CLI has no wait, so a shell
      // caller re-evals until the title shows up.
      for (let i = 0; i < 50; i++) {
        const title = await cli.eval(s.handle, "document.title");
        if (title === env.expect.title) return title;
        await sleep(100);
      }
      return null;
    },
    check: (title, env) => (title === env.expect.title ? null : `title never matched`),
    async cleanup(side, _env, s) {
      if (s.handle) await side.direct(s.browser).close(s.handle);
    },
  },
  {
    name: "S6-cli",
    what: "CLI: attach, snapshot, act <index> click, snapshot",
    async setup(side, env) {
      const browser = side.labels[0];
      return { browser, tab: await prepareTab(side, env, browser) };
    },
    async run(side, env, s, rec) {
      const { cli } = side.api(rec, s.browser);
      const snap = await cli.snapshot(s.tab.handle);
      rec.extra.indexedTextChars = snap.text.length;
      const [ref] = snap.refs("button", env.expect.button);
      if (ref === undefined)
        throw new Error(`no "${env.expect.button}" button in the snapshot text`);
      await cli.click(s.tab.handle, ref);
      return { after: await cli.snapshot(s.tab.handle), ref };
    },
    check: checkClick,
    cleanup: (side, _env, s) => detachAndClose(side, s),
  },
];

/** twins.html has five identical "Add" buttons; S7 inserts a sixth before #2. */
const TWINS = 5;
const TWIN_TARGET = 2;

/** The fixture relabels a clicked button "Added". (The cart counter would be the
 * natural witness, but a role=status span's text never reaches the snapshot.) */
function checkClick({ after, ref }, env) {
  if (!after.text) return "re-snapshot has no text";
  if (env.expect.clickVisible && !after.refs("button", "Added").includes(ref))
    return `click did not change the page (button ${ref} not "Added")`;
  return null;
}

/** CLAUDE.md: cross-origin is not cross-site. A frame that stayed in-process
 * would make S8 test nothing, so setup proves Chrome split it out. */
async function assertOopif(page, path) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    if (!targetInfos.some((t) => t.type === "iframe" && t.url.includes(path)))
      throw new Error(`fixture frame ${path} is not an out-of-process iframe`);
  } finally {
    await cdp.detach();
  }
}

async function detachAndClose(side, s) {
  await side
    .direct(s.browser)
    .detach(s.tab.handle)
    .catch(() => {});
  await s.tab.close();
}

// ---- running ----

const SCENARIO_TIMEOUT_MS = 60_000;

async function runOnce(side, sc, env) {
  const rec = {
    phases: {},
    extra: {},
    procs: 0,
    async time(name, fn) {
      const t0 = performance.now();
      try {
        return await fn();
      } finally {
        rec.phases[name] = (rec.phases[name] ?? 0) + performance.now() - t0;
      }
    },
  };
  const s = await sc.setup(side, env);
  await side.proxy.quiet();
  side.proxy.reset();
  const t0 = performance.now();
  let result;
  let error = null;
  try {
    result = await Promise.race([
      sc.run(side, env, s, rec),
      sleep(SCENARIO_TIMEOUT_MS).then(() => {
        throw new Error(`timed out after ${SCENARIO_TIMEOUT_MS} ms`);
      }),
    ]);
  } catch (e) {
    error = e?.message ?? String(e);
  }
  const ms = performance.now() - t0;
  await side.proxy.quiet();
  const stats = structuredClone(side.proxy.stats);
  if (!error && stats.http.errors) error = `${stats.http.errors} HTTP responses >= 400`;
  if (!error && stats.http.okFalse) error = `${stats.http.okFalse} ok:false responses`;
  if (!error) error = await sc.check(result, env, s);
  const snap = stats.http.byPath["POST /snapshot"];
  if (snap) rec.extra.snapshotResBytes = Math.round(snap.resBytes / snap.n);
  await sc.cleanup(side, env, s).catch((e) => {
    error ??= `cleanup: ${e.message}`;
  });
  const known = sc.knownFail?.[side.adapter];
  let outcome = error ? "fail" : "pass";
  if (known && error && known.test(error)) outcome = "known-fail";
  else if (known && !error) {
    outcome = "fail";
    error = `passed, but its known failure on v${side.adapter} is ${known}: drop that knownFail entry`;
  }
  return {
    ok: outcome === "pass",
    outcome,
    error,
    ms,
    procs: rec.procs,
    phases: rec.phases,
    extra: rec.extra,
    stats,
  };
}

function spread(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { median, min: s[0], max: s[s.length - 1] };
}

function summarize(runs) {
  const ok = runs.filter((r) => r.ok);
  const pick = (f) => spread(ok.map(f).filter((v) => typeof v === "number"));
  const keys = (f) => [...new Set(ok.flatMap((r) => Object.keys(f(r))))];
  const byPath = Object.fromEntries(
    keys((r) => r.stats.http.byPath).map((k) => [
      k,
      {
        n: pick((r) => r.stats.http.byPath[k]?.n ?? 0),
        resBytes: pick((r) => r.stats.http.byPath[k]?.resBytes ?? 0),
        ms: pick((r) => r.stats.http.byPath[k]?.ms ?? 0),
      },
    ]),
  );
  const wsCmds = Object.fromEntries(
    keys((r) => r.stats.ws.cmds).map((k) => [
      k,
      {
        n: pick((r) => r.stats.ws.cmds[k]?.n ?? 0),
        ms: pick((r) => r.stats.ws.cmds[k]?.ms ?? 0),
        resBytes: pick((r) => r.stats.ws.cmds[k]?.resBytes ?? 0),
      },
    ]),
  );
  return {
    ok: ok.length,
    knownFail: runs.filter((r) => r.outcome === "known-fail").length,
    runs: runs.length,
    failures: runs.filter((r) => r.outcome === "fail").map((r) => r.error),
    knownFailures: runs.filter((r) => r.outcome === "known-fail").map((r) => r.error),
    ms: pick((r) => r.ms),
    procs: pick((r) => r.procs),
    http: {
      requests: pick((r) => r.stats.http.requests),
      reqBytes: pick((r) => r.stats.http.reqBytes),
      resBytes: pick((r) => r.stats.http.resBytes),
      byPath,
    },
    ws: {
      toExtMsgs: pick((r) => r.stats.ws.toExt.msgs),
      toExtBytes: pick((r) => r.stats.ws.toExt.bytes),
      fromExtMsgs: pick((r) => r.stats.ws.fromExt.msgs),
      fromExtBytes: pick((r) => r.stats.ws.fromExt.bytes),
      cmds: wsCmds,
    },
    phases: Object.fromEntries(keys((r) => r.phases).map((k) => [k, pick((r) => r.phases[k])])),
    extra: Object.fromEntries(keys((r) => r.extra).map((k) => [k, pick((r) => r.extra[k])])),
  };
}

function fmt(sp, digits = 0) {
  if (!sp) return "-";
  const f = (v) => v.toFixed(digits);
  return sp.min === sp.max ? f(sp.median) : `${f(sp.median)} [${f(sp.min)}–${f(sp.max)}]`;
}

function table(report) {
  const head =
    "| side | scenario | ok | wall ms | HTTP req | HTTP B req / res | WS msg d→e / e→d | WS B d→e / e→d | snapshot B | indexedText ch | CLI procs |";
  const lines = [
    head,
    `|${head
      .split("|")
      .slice(1, -1)
      .map(() => "---")
      .join("|")}|`,
  ];
  for (const side of report.sides)
    for (const [name, s] of Object.entries(side.scenarios)) {
      const status = s.failures.length ? " FAILED" : s.knownFail ? " known-fail" : "";
      lines.push(
        `| ${side.name} | ${name} | ${s.ok}/${s.runs}${status} | ${fmt(s.ms)} | ${fmt(s.http.requests)} | ` +
          `${fmt(s.http.reqBytes)} / ${fmt(s.http.resBytes)} | ${fmt(s.ws.toExtMsgs)} / ${fmt(s.ws.fromExtMsgs)} | ` +
          `${fmt(s.ws.toExtBytes)} / ${fmt(s.ws.fromExtBytes)} | ${fmt(s.extra.snapshotResBytes)} | ` +
          `${fmt(s.extra.indexedTextChars)} | ${s.procs?.max ? fmt(s.procs) : "-"} |`,
      );
      for (const f of [...new Set(s.failures)]) lines.push(`|  |  | ↳ ${f} | | | | | | | | |`);
      for (const f of [...new Set(s.knownFailures)])
        lines.push(`|  |  | ↳ known-fail: ${f} | | | | | | | | |`);
    }
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ctx = { scratch: mkdtempSync(join(tmpdir(), "booey-bench-")) };
  if (opts.mode === "real") {
    ctx.pw = await loadPlaywright();
    ctx.chrome = findChrome();
    if (!ctx.pw || !ctx.chrome) {
      console.error(
        `bench: ${ctx.pw ? "Chromium" : "playwright-core"} not found ` +
          "(set BOOEY_PLAYWRIGHT=<playwright-core entry> / BOOEY_CHROME=<binary>)",
      );
      process.exit(1);
    }
  }
  const scenarios = SCENARIOS.filter(
    (s) => (!s.modes || s.modes.includes(opts.mode)) && (!opts.only || opts.only.includes(s.name)),
  );
  const fixtures = await startFixtures();
  const sides = [];
  const startedAt = new Date().toISOString();
  const load = loadavg();
  try {
    for (const [i, root] of opts.roots.entries())
      sides.push(
        await startSide(root, `${String.fromCharCode(65 + i)}:${basename(root)}`, opts.mode, ctx),
      );
    const results = sides.map(() => Object.fromEntries(scenarios.map((s) => [s.name, []])));
    for (let iter = 0; iter < opts.warmup + opts.runs; iter++) {
      const order = iter % 2 ? [...sides.keys()].reverse() : [...sides.keys()];
      for (const si of order) {
        const side = sides[si];
        const env = { mode: opts.mode, fixtures, expect: expectations(opts.mode, side.labels[0]) };
        for (const sc of scenarios) {
          const r = await runOnce(side, sc, env);
          if (iter >= opts.warmup) results[si][sc.name].push(r);
          process.stderr.write(
            `${side.name} ${sc.name} #${iter - opts.warmup + 1}${iter < opts.warmup ? " (warmup)" : ""}: ` +
              `${r.ok ? `${r.ms.toFixed(0)} ms, ${r.stats.http.requests} req` : `${r.outcome.toUpperCase()} ${r.error}`}\n`,
          );
        }
      }
    }
    const report = {
      meta: {
        mode: opts.mode,
        runs: opts.runs,
        warmup: opts.warmup,
        startedAt,
        node: process.version,
        cpus: cpus().length,
        cpuModel: cpus()[0]?.model,
        loadavgAtStart: load,
        loadavgAtEnd: loadavg(),
        notes: [
          "HTTP bytes are bodies only (no headers). WS counts exclude ping/pong.",
          "wall ms covers the scenario body only; setup/cleanup are uncounted and go straight to the daemon.",
          "The daemon runs in-process, behind the counting proxy (one extra loopback hop per request).",
        ],
      },
      sides: sides.map((side, si) => ({
        name: side.name,
        root: side.root,
        commit: side.commit,
        adapter: `v${side.adapter}`,
        chrome: side.chromeVersion ?? null,
        scenarios: Object.fromEntries(
          scenarios.map((s) => [s.name, { what: s.what, ...summarize(results[si][s.name]) }]),
        ),
        runs: results[si],
      })),
    };
    const md = table(report);
    if (opts.out) {
      writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
      console.log(md);
    } else {
      console.log(JSON.stringify(report, null, 2));
      console.error(md);
    }
    const failed = report.sides.some((s) =>
      Object.values(s.scenarios).some((x) => x.failures.length),
    );
    process.exitCode = failed ? 1 : 0;
  } finally {
    for (const side of sides) await side.close().catch(() => {});
    fixtures.close();
    rmSync(ctx.scratch, { recursive: true, force: true });
  }
}

await main();
process.exit(process.exitCode ?? 0);
