// Exercises the shipped client (clients/ts) against the real daemon + mock ext.
//
// The client is part of this repo's contract, not a convenience wrapper: a
// protocol change that the client doesn't follow should fail here rather than
// in a consumer.
//
//   node test/client.mjs [port]
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, BooeyAgent, BooeyError, booey, daemonFiles } from "../clients/ts/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2] || 9233);
const procs = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function spawnNode(args, env) {
  const p = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, ...env },
  });
  procs.push(p);
  return p;
}
const cleanup = () => {
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
};

async function pollUntil(fn, tries = 100, gap = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await wait(gap);
  }
  return null;
}

function freePort() {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let pass = 0,
  fail = 0;
const chk = (n, got, want) => {
  if (got === want) {
    console.log("PASS", n);
    pass++;
  } else {
    console.log(`FAIL ${n} — got [${got}] want [${want}]`);
    fail++;
  }
};
const chkc = (n, got, sub) => {
  if (String(got).includes(sub)) {
    console.log("PASS", n);
    pass++;
  } else {
    console.log(`FAIL ${n} — got [${got}] want contains [${sub}]`);
    fail++;
  }
};
/** The BooeyError a promise rejects with, or a FAIL when it resolves. */
async function rejection(name, p) {
  try {
    await p;
    chk(`${name} throws`, "resolved", "a BooeyError");
    return {};
  } catch (e) {
    chk(`${name} throws a BooeyError`, e instanceof BooeyError, true);
    return e;
  }
}

let autoPort = 0;
try {
  spawnNode(["daemon/server.ts", String(PORT)], {
    BOOEY_CMD_TIMEOUT_MS: "800",
    BOOEY_EVENT_CACHE_CAP: "4",
  });
  if (!(await pollUntil(async () => (await fetch(`http://127.0.0.1:${PORT}/status`)).ok)))
    throw new Error("daemon never came up");
  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-A", "shopee-A"]);

  const b = booey({ port: PORT, autoStart: false, browser: "shopee-A" });
  if (!(await pollUntil(async () => (await b.status()).browsers.length === 1)))
    throw new Error("browser never registered");

  // ---- status, tabs ----
  const st = await b.status();
  chk("status: protocol and package version", `${st.protocol} ${st.version}`, "8 4.0.0");
  chk(
    "...one connected browser, by label",
    `${st.browsers[0].label} ${st.browsers[0].connected}`,
    "shopee-A true",
  );
  const tabs = await b.tabs();
  chk(
    "tabs() lists the browser's tabs with handles",
    tabs.every((t) => /^t\d+$/.test(t.tab)),
    true,
  );
  chk(
    "...asking the extension, not the pushed list",
    tabs.some((t) => t.url === "mock://fresh-only"),
    true,
  );

  // ---- run: failures as data, BAD_SCRIPT thrown ----
  const listed = await b.run("tabs");
  chk("run() answers the transcript", listed.text.startsWith(`✓ tabs  ${tabs.length}`), true);
  const shop = await b.tab(/seller\.shopee\.tw/);
  chk(
    "tab(/re/) finds the one matching tab",
    shop.info.url,
    "https://seller.shopee.tw/portal/product/list",
  );
  chk("tab(handle) names the same tab", (await b.tab(shop.handle)).info.url, shop.info.url);
  const failed = await b.run("snap\nclick e99999\nget title", { tab: shop.handle });
  chk(
    "a failed step comes back as data: ok false, its error, the rest skipped",
    `${failed.ok} ${failed.steps[1].error?.code} ${failed.steps[2].skipped}`,
    "false UNKNOWN_REF true",
  );
  const bad = await rejection("a script that does not parse", b.run("click e4 --dubble"));
  chk("...BAD_SCRIPT, 400", `${bad.code} ${bad.status}`, "BAD_SCRIPT 400");
  chk(
    "...with every problem located",
    JSON.stringify(bad.errors?.map((e) => [e.line, e.col])),
    "[[1,10]]",
  );
  const unknown = await rejection(
    "a starting tab the daemon never issued",
    b.run("snap", { tab: "t9999" }),
  );
  chk(
    "...UNKNOWN_TAB, 404, not retriable",
    `${unknown.code} ${unknown.status} ${unknown.retriable}`,
    "UNKNOWN_TAB 404 false",
  );

  // ---- do: typed, throws the step's code ----
  chk(
    "do() resolves with the step's typed result",
    (await shop.do({ cmd: "get", what: "title" })).value,
    "shopee-A (mock)",
  );
  const stale = await rejection("do() on a failing step", shop.do({ cmd: "click", ref: "e99999" }));
  chk(
    "...carries the step's code, status and retriable",
    `${stale.code} ${stale.status} ${stale.retriable}`,
    "UNKNOWN_REF 404 false",
  );
  chk("...and the run it failed in", stale.run?.steps?.[0]?.error?.code, "UNKNOWN_REF");
  chkc("...its message is the daemon's", stale.message, "was never shown for this tab");

  // ---- eval ----
  chk(
    "eval(fn, ...args) ships the function and its JSON args",
    await shop.eval((a, n) => a + n, "x", 1),
    "shopee-A (mock)",
  );
  chk("eval(expression)", await shop.eval("document.title"), "shopee-A (mock)");
  const threw = await rejection("eval of a page exception", shop.eval("THROW"));
  chk("...PAGE_ERROR, 422", `${threw.code} ${threw.status}`, "PAGE_ERROR 422");
  chkc("...with the exception text", threw.message, "mock page blew up");

  // ---- snap ----
  const snap = await shop.snap();
  chk("snap(): ref, role, quoted name", snap.text.split("\n")[0], 'e4 button "加入购物车"');
  chk("...with the page's url", snap.url, "https://seller.shopee.tw/portal/product/list");
  const tight = await shop.snap({ max: 5 });
  chk("a snap over budget prints its cut", tight.text, "… 3 more lines (all: true)");
  chk("...and reports it", tight.cut?.lines, 3);
  const scope = await rejection("snap of a scope not on the page", shop.snap({ ref: "e999" }));
  chk("...is 404", scope.status, 404);
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "twins" } });
  chk(
    "snap({new}) shows a page swap's buttons",
    (await shop.snap({ new: true })).text,
    'e7 button "购买"\ne8 button "购买"',
  );
  chk("...and nothing new right after", (await shop.snap({ new: true })).text, "");
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "base" } });
  const frameTab = (await b.tabs()).find((t) => t.url === "chrome://newtab/");
  chk(
    "a cross-site frame is spliced under its host, with frame refs",
    (await (await b.tab(frameTab.tab)).snap()).text,
    'e4 button "加入购物车"\nf1: iframe (example.com)\n f1e4 textbox "iframe 里的输入" =""',
  );

  // ---- capture ----
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "settle" } });
  await shop.snap();
  const caught = await shop.capture(/\/api\/mock\//, () => shop.do({ cmd: "click", ref: "e12" }));
  chk(
    "capture() returns the responses its trigger caused, bodies parsed",
    `${caught.length} ${caught.every((c) => c.status === 200 && c.json?.code === 0)}`,
    "2 true",
  );
  chk(
    "...not the attach burst's request, which does not match",
    caught.some((c) => c.url.includes("get_product")),
    false,
  );
  chk(
    "a capture whose trigger does nothing returns none of the earlier ones",
    (await shop.capture(/\/api\/mock\//, async () => {})).length,
    0,
  );
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "base" } });

  // ---- events: long-polled, gaps never silent ----
  // Bounded: an iterator that skips what it should yield must fail here, not park for good.
  const within = (it, ms = 2000) =>
    Promise.race([it.next().then((r) => r.value), wait(ms).then(() => "(nothing)")]);
  const iter = shop.events()[Symbol.asyncIterator]();
  const first = await within(iter);
  chk(
    "events() over a ring that overflowed yields a truncated gap first",
    JSON.stringify(first),
    '{"gap":"truncated"}',
  );
  for (let held = 0; held < 4; held++) await within(iter);
  setTimeout(() => shop.do({ cmd: "cdp", method: "Test.dirty", params: {} }), 150);
  const t0 = Date.now();
  const next = await within(iter);
  chk(
    `...then parks until the next event arrives (${Date.now() - t0}ms; sent at 150ms)`,
    `${next?.method} ${Date.now() - t0 >= 140}`,
    "Page.loadEventFired true",
  );
  const reset = shop.events({ cursor: "otherboot.1.1" })[Symbol.asyncIterator]();
  chk(
    "a cursor from another daemon boot yields a reset gap",
    JSON.stringify(await within(reset)),
    '{"gap":"reset"}',
  );

  // ---- open, tab(/re/, {open}), status().attached ----
  const opened = await b.open("https://example.com/probe");
  chk("open() returns the new tab, loaded", opened.info.url, "https://example.com/probe");
  chk("tab(/re/) finds the open one", (await b.tab(/example\.com\/probe/)).handle, opened.handle);
  chk("an opened tab starts in the background", opened.info.active, false);
  await opened.activate();
  chk(
    "activate() selects it: tabs() and the tab's info agree",
    `${(await b.tabs()).find((t) => t.tab === opened.handle)?.active} ${opened.info.active}`,
    "true true",
  );
  const viaOpen = await b.tab(/example\.com\/elsewhere/, { open: "https://example.com/elsewhere" });
  chk(
    "tab(/re/, {open}) opens a tab when none matches",
    viaOpen.info.url,
    "https://example.com/elsewhere",
  );
  chk(
    "status() lists the tabs the daemon attached",
    (await b.status()).browsers[0].attached.includes(opened.handle),
    true,
  );
  await opened.do({ cmd: "close" });
  await viaOpen.do({ cmd: "close" });
  const closed = await rejection("a closed tab", opened.do({ cmd: "get", what: "title" }));
  chk("...is UNKNOWN_TAB", closed.code, "UNKNOWN_TAB");

  // ---- L3 (POST /act until U8): heal by identity, the agent loop ----
  await shop.snap();
  const [clicked] = await act(shop, [{ ref: "e4", method: "click" }]);
  chk("act by ref clicks and names its target", `${clicked.ok} ${clicked.target?.ref}`, "true e4");
  const btn = clicked.target;
  await shop.do({ cmd: "cdp", method: "Test.clicks" });
  const [cached] = await act(shop, [{ method: "click", elementHash: btn.elementHash }]);
  chk(
    "a cached elementHash with one match acts without healing",
    cached.ok === true && cached.healed === undefined,
    true,
  );
  chk(
    "...on that element",
    JSON.stringify((await shop.do({ cmd: "cdp", method: "Test.clicks" })).result.clicks),
    '["add-cart"]',
  );
  const [fuzzy] = await act(shop, [
    { method: "click", elementHash: "0000000000000000", fingerprint: btn.fingerprint },
  ]);
  chk(
    "a lost elementHash heals by the fuzzy fingerprint",
    `${fuzzy.ok} ${fuzzy.healMethod}`,
    "true fuzzy",
  );
  chk(
    "...with the relocated identity for the cache",
    typeof fuzzy.relocated?.elementHash,
    "string",
  );
  const [lost] = await act(shop, [{ method: "click", elementHash: "0000000000000000" }]);
  chk("a missing element asks for inference", `${lost.ok} ${lost.needsInference}`, "false true");
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "twins" } });
  await shop.snap();
  await shop.do({ cmd: "cdp", method: "Test.clicks" });
  const twins = (
    await act(shop, [
      { ref: "e7", method: "hover" },
      { ref: "e8", method: "hover" },
    ])
  ).map((r) => r.target);
  chk("twins share an elementHash", twins[0].elementHash, twins[1].elementHash);
  const [twinAct] = await act(shop, [
    { method: "click", elementHash: twins[0].elementHash, fingerprint: twins[0].fingerprint },
  ]);
  chk("a cached identity among twins defers to inference", twinAct.needsInference, true);
  chk(
    "...and clicks neither",
    JSON.stringify((await shop.do({ cmd: "cdp", method: "Test.clicks" })).result.clicks),
    "[]",
  );
  await shop.do({ cmd: "cdp", method: "Test.page", params: { name: "base" } });
  const unseen = await rejection(
    "act on a ref no snapshot showed",
    act(shop, [{ ref: "e999", method: "click" }]),
  );
  chk(
    "...404 UNKNOWN_REF, nothing run before it",
    `${unseen.status} ${unseen.code} ${JSON.stringify(unseen.results)}`,
    "404 UNKNOWN_REF []",
  );

  let inferCalls = 0;
  const store = new Map();
  const agent = new BooeyAgent(shop, {
    llm: {
      infer: () => {
        inferCalls++;
        return [{ ref: "e4", method: "click" }];
      },
    },
    cache: { get: (k) => store.get(k) ?? null, set: (k, v) => void store.set(k, v) },
  });
  const a1 = await agent.do("点那个按钮");
  chk(
    "agent first run: snapshot + llm + act, cache written",
    `${a1.reinferred} ${a1.ok} ${inferCalls} ${store.size}`,
    "true true 1 1",
  );
  const a2 = await agent.do("点那个按钮");
  chk(
    "agent second run: replayed from cache, llm not called",
    `${a2.fromCache} ${a2.ok} ${inferCalls}`,
    "true true 1",
  );

  // ---- two browsers: a browser-less open is ambiguous ----
  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-B", "shopee-B"]);
  await pollUntil(async () => (await b.status()).browsers.length === 2);
  const anyBrowser = booey({ port: PORT, autoStart: false });
  const amb = await rejection(
    "open with two browsers and none named",
    anyBrowser.open("https://example.com/"),
  );
  chk("...AMBIGUOUS_BROWSER", amb.code, "AMBIGUOUS_BROWSER");
  chk(
    "tabs() with none named lists every browser's",
    new Set((await anyBrowser.tabs()).map((t) => t.browser)).size,
    2,
  );

  // ---- the daemon process: unreachable, auto-start, reuse ----
  const deadPort = await freePort();
  const down = await rejection(
    "autoStart off and nothing on the port",
    booey({ port: deadPort, autoStart: false }).status(),
  );
  chk("...UNREACHABLE, retriable", `${down.code} ${down.retriable}`, "UNREACHABLE true");
  chk("...and nothing was started", existsSync(daemonFiles(deadPort).pid), false);

  autoPort = await freePort();
  process.env.BOOEY_FIRST_BROWSER_MS = "600";
  const files = daemonFiles(autoPort);
  const auto = booey({ port: autoPort });
  const tNone = Date.now();
  const none = await auto.run("tabs");
  const noneMs = Date.now() - tNone;
  chk("auto-start: the first call starts a daemon on the port", existsSync(files.pid), true);
  const pid = Number(readFileSync(files.pid, "utf8"));
  chk("...which writes its own pid file once it listens", alive(pid), true);
  chk(
    `...and waits for a first browser, then says what to do (${noneMs}ms; bound 600ms)`,
    `${none.steps[0].error?.code} ${noneMs >= 550}`,
    "NO_BROWSER true",
  );
  chkc("...naming the fix", none.steps[0].error?.error, "load the extension");
  const boot = (await auto.status()).boot;
  spawnNode(["daemon/test-mock-ext.ts", String(autoPort), "browser-C", "auto-C"]);
  await pollUntil(async () => (await auto.status()).browsers.length === 1);
  chk("...the started daemon serves the browser that joins it", (await auto.run("tabs")).ok, true);
  const again = booey({ port: autoPort });
  chk(
    "a second client on the port reuses the daemon (same boot)",
    (await again.status()).boot,
    boot,
  );
  chk("...and the same process", Number(readFileSync(files.pid, "utf8")), pid);
  chk(
    "...which started once",
    readFileSync(files.log, "utf8")
      .split("\n")
      .filter((l) => l.includes(`daemon up :${autoPort}`)).length,
    1,
  );
  await fetch(`http://127.0.0.1:${autoPort}/shutdown`, { method: "POST" });
  chk(
    "shutdown: the daemon exits and takes its pid file",
    !!(await pollUntil(() => !alive(pid) && !existsSync(files.pid))),
    true,
  );

  console.log(`\n===== CLIENT PASS=${pass} FAIL=${fail} =====`);
} catch (e) {
  console.log("HARNESS ERROR:", e.stack || e.message);
  fail++;
} finally {
  cleanup();
  if (autoPort)
    await fetch(`http://127.0.0.1:${autoPort}/shutdown`, { method: "POST" }).catch(() => {});
  await wait(100);
  process.exit(fail ? 1 : 0);
}
