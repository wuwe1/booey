// Hermetic real-browser test: own daemon on a free port + own headless Chromium
// (temp profile) with a port-baked copy of the extension. Never touches 9224.
// Needs Playwright's Chromium; fails (exit 1) when none is found: a test that
// didn't run must never read as a pass.
//
//   node test/e2e-browser.mjs        (npm run test:e2e)
//   BOOEY_CHROME=<binary> BOOEY_PLAYWRIGHT=<playwright-core entry> to override
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { elementHash, record, replay } from "../clients/ts/heal.ts";
import { booey } from "../clients/ts/index.ts";
import { createDaemon } from "../daemon/create.ts";
import { ANSWERS_DURING_DIALOG } from "../daemon/sched.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let PASS = 0;
let FAIL = 0;
function ok(name, cond, detail = "") {
  if (cond) PASS++;
  else FAIL++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
}

async function loadPlaywright() {
  const cands = [process.env.BOOEY_PLAYWRIGHT, "playwright-core", "playwright"].filter(Boolean);
  for (const c of cands) {
    try {
      return await import(c.startsWith("/") ? pathToFileURL(c).href : c);
    } catch {}
  }
  return null;
}

/**
 * The Chromium build the pinned playwright-core was released with (package-lock
 * fixes it, so the browser moves only in a reviewed diff); BOOEY_CHROME overrides.
 * `npx playwright-core install chromium` downloads it.
 */
function findChrome(chromium) {
  if (process.env.BOOEY_CHROME) return process.env.BOOEY_CHROME;
  const p = chromium.executablePath();
  return existsSync(p) ? p : null;
}

const pw = await loadPlaywright();
const chromium = pw && (pw.chromium ?? pw.default.chromium);
const chrome = chromium && findChrome(chromium);
if (!chrome) {
  console.error(
    `FAIL e2e-browser: ${!pw ? "playwright-core" : "Chromium"} not found. ` +
      "Run `npm install` and `npx playwright-core install chromium`, " +
      "or set BOOEY_PLAYWRIGHT=<playwright-core entry> / BOOEY_CHROME=<binary>.",
  );
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), "booey-e2e-"));
const daemon = await createDaemon({ port: 0, log: () => {} });
/** The last check stops the daemon early; the teardown must not close it twice. */
let stopping;
const stopDaemon = () => (stopping ??= daemon.close());
const port = daemon.httpServer.address().port;
let ctx;
try {
  ok("daemon is on a free port, not 9224", port !== 9224, String(port));

  const prep = spawnSync(
    process.execPath,
    [
      join(ROOT, "cli/booey.ts"),
      "ext",
      "prepare",
      "--port",
      String(port),
      "--out",
      join(scratch, "ext"),
    ],
    { encoding: "utf8" },
  );
  const extDir = prep.stdout.trim();
  ok(
    "`ext prepare` prints the dir",
    prep.status === 0 && extDir === join(scratch, "ext"),
    prep.stderr,
  );
  ok(
    "booey.json carries the port",
    JSON.parse(readFileSync(join(extDir, "booey.json"), "utf8")).port === port,
  );
  ok("repo extension/ left untouched", !existsSync(join(ROOT, "extension/booey.json")));

  ctx = await chromium.launchPersistentContext(join(scratch, "profile"), {
    executablePath: chrome,
    headless: true,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto("data:text/html,<title>booey-e2e</title><h1>hi</h1>");

  const b = booey({ port, autoStart: false });
  const until = async (fn) => {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const browsers = await until(async () => {
    const st = await b.status();
    return st.browsers.some((x) => x.connected) ? st.browsers : null;
  });
  ok("the browser appears in /status", !!browsers, "none connected");
  console.log("  browsers:", JSON.stringify(browsers));
  const tabs = await until(async () => {
    const arr = await b.tabs();
    return arr.some((x) => String(x.title).includes("booey-e2e")) ? arr : null;
  });
  ok("the navigated tab appears in tabs", !!tabs, "tab not listed");
  console.log("  tabs:", JSON.stringify(tabs));
  /** Chrome's own tab id, for the extension's worker (the client speaks handles). */
  const chromeId = (tab) => daemon.registry.handles.get(tab.handle).id;
  const attached = async (tab) =>
    (await b.status()).browsers.some((x) => x.attached.includes(tab.handle));
  const readEvents = async (tab, cursor) => {
    const q = new URLSearchParams({ tab: tab.handle, ...(cursor ? { cursor } : {}) });
    return (await fetch(`http://127.0.0.1:${port}/events?${q}`)).json();
  };

  // L3 against a real page: refs name backendNodeIds, so an inserted sibling
  // (an identical twin included) never moves a ref onto its neighbour.
  const html = `<title>booey-l3</title>
    <ul id=list>${["A", "B", "C"].map((x) => `<li><button class=add onclick="this.dataset.clicked=1">Add ${x}</button></li>`).join("")}</ul>
    <div>${'<button class=buy onclick="this.dataset.clicked=1">Buy</button>'.repeat(2)}</div>
    <input id=q value="old">
    <button id=under onclick="this.dataset.clicked=1">Under</button>
    <span id=cart-count role=status>Cart (1)</span>
    <div style="height:3000px"></div>
    <button id=deep onclick="this.dataset.clicked=1">Deep</button>`;
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  const l3info = await until(async () =>
    (await b.tabs()).find((t) => String(t.title).includes("booey-l3")),
  );
  const l3 = await b.tab(l3info.tab);
  const clicked = (tab = l3) =>
    tab.eval(() =>
      [...document.querySelectorAll("button[data-clicked]")].map((x) => x.textContent),
    );
  const unclick = () =>
    l3.eval(`document.querySelectorAll("[data-clicked]").forEach((x) => delete x.dataset.clicked)`);
  const refOf = (text, role, name) =>
    [...text.matchAll(/^\s*(e\d+) (\w+)(?: "([^"]*)")?/gm)]
      .filter((m) => m[2] === role && (m[3] ?? "") === name)
      .map((m) => m[1]);
  const codeOf = (p) =>
    p.then(
      () => "resolved",
      (e) => `${e.status} ${e.code}`,
    );
  const snap = await l3.snap();
  const [refB] = refOf(snap.text, "button", "Add B");
  ok("snapshot gives the target button a ref", /^e\d+$/.test(refB ?? ""), snap.text);
  ok("a live region's text shows in the snapshot", snap.text.includes('"Cart (1)"'), snap.text);
  const refused = await l3.do({ cmd: "cdp", method: "Bogus.enable" }).then(
    () => null,
    (e) => e,
  );
  ok(
    "a CDP method real Chrome refuses is 422 CDP_ERROR, with Chrome's reason parsed out",
    `${refused?.status} ${refused?.code}` === "422 CDP_ERROR" &&
      refused.message === "Bogus.enable: 'Bogus.enable' wasn't found",
    `${refused?.status} ${refused?.code} ${refused?.message}`,
  );
  await l3.eval(
    `document.getElementById("list").insertAdjacentHTML("afterbegin", '<li><button class=add onclick="this.dataset.clicked=1">Add B</button></li>')`,
  );
  const moved = await l3.do({ cmd: "click", ref: refB });
  ok(
    "an identical twin inserted above: the ref still clicks the original",
    JSON.stringify(await clicked()) === '["Add B"]' &&
      (await l3.eval(
        () => document.querySelector("#list li:nth-child(3) button").dataset.clicked,
      )) === "1",
    JSON.stringify(await clicked()),
  );
  ok(
    "...and the receipt names the ref it was given",
    moved.target?.ref === refB,
    JSON.stringify(moved),
  );
  await unclick();

  const [refDeep] = refOf((await l3.snap({ all: true })).text, "button", "Deep");
  await l3.do({ cmd: "click", ref: refDeep });
  ok(
    "a button below the fold is scrolled to and clicked",
    JSON.stringify(await clicked()) === '["Deep"]',
    JSON.stringify(await clicked()),
  );
  await unclick();

  const buy = refOf(snap.text, "button", "Buy");
  const buyCache = record(await l3.run(buy.map((ref) => ({ cmd: "hover", ref }))));
  ok(
    "identical twins share an elementHash in a real page",
    buy.length === 2 && elementHash(buyCache[0].fp) === elementHash(buyCache[1].fp),
    JSON.stringify(buyCache),
  );
  const tie = await replay(l3, [{ step: { cmd: "click" }, fp: buyCache[0].fp }]);
  ok(
    "a cached click among twins: replay stops with needsInference",
    tie.needsInference === true && tie.results.length === 0,
    JSON.stringify(tie.stopped),
  );
  ok(
    "...and clicks neither twin",
    !(await clicked()).includes("Buy"),
    JSON.stringify(await clicked()),
  );

  // A cached click survives a redesign: the button moves under new wrappers, its
  // classes churn, and a look-alike promo appears beside it.
  const bump =
    "this.dataset.clicked=1;document.getElementById('cart-count').textContent='Cart (2)'";
  await l3.eval(
    (html) => document.body.insertAdjacentHTML("afterbegin", html),
    `<div id=shop><div class=card><button id=add class="btn primary" onclick="${bump}">Add to cart</button></div></div>`,
  );
  const [addRef] = refOf((await l3.snap()).text, "button", "Add to cart");
  const addCache = record(await l3.run([{ cmd: "click", ref: addRef }]));
  await unclick();
  await l3.eval((html) => {
    document.getElementById("cart-count").textContent = "Cart (1)";
    document.getElementById("shop").outerHTML = html;
  }, `<section id=shop><div class="Card_x9"><div><button id=add class="Button_root__a1 primary" onclick="${bump}">Add to cart</button></div></div>` +
    `<button id=promo class="btn primary" onclick="this.dataset.clicked=1">Deal of the day</button></section>`);
  const healedReal = await replay(l3, addCache);
  ok(
    "after a redesign replay heals by the fuzzy level, clicks the button, and says migrated",
    healedReal.ok &&
      healedReal.migrated &&
      JSON.stringify(await clicked()) === '["Add to cart"]' &&
      healedReal.actions[0].fp.tagPath !== addCache[0].fp.tagPath,
    `${JSON.stringify(healedReal.stopped)} ${JSON.stringify(await clicked())} ${JSON.stringify(healedReal.actions)}`,
  );
  ok(
    "...and the live region's new text shows in the next snapshot",
    (await l3.snap()).text.includes('"Cart (2)"'),
  );
  await unclick();
  await l3.eval(() => document.getElementById("shop").remove());

  const [refQ] = refOf(snap.text, "textbox", "");
  await l3.do({ cmd: "fill", ref: refQ, text: "new text" });
  ok(
    "fill replaces the value",
    (await l3.eval(() => document.getElementById("q").value)) === "new text",
    await l3.eval(() => document.getElementById("q").value),
  );

  const [refUnder] = refOf(snap.text, "button", "Under");
  await l3.eval(
    `document.body.insertAdjacentHTML("beforeend", '<div id=cover style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>')`,
  );
  let cover = "";
  try {
    await l3.do({ cmd: "click", ref: refUnder });
  } catch (e) {
    cover = `${e.code} ${e.message}`;
  }
  ok(
    "a covered element is NOT_INTERACTABLE, naming the cover",
    /^NOT_INTERACTABLE .*div#cover/.test(cover),
    cover,
  );
  ok(
    "...and is never clicked",
    !(await clicked()).includes("Under"),
    JSON.stringify(await clicked()),
  );

  await page.goto(`data:text/html,${encodeURIComponent(html.replace("booey-l3", "booey-l3b"))}`);
  await until(async () => (await b.tabs()).some((t) => String(t.title).includes("booey-l3b")));
  ok(
    "a ref from before a navigation is STALE_REF",
    (await codeOf(l3.do({ cmd: "click", ref: refB }))) === "409 STALE_REF",
  );
  ok("...and clicks nothing", (await clicked()).length === 0, JSON.stringify(await clicked()));

  // backendNodeIds outlive a debugger session (measured): after a detach the next
  // action re-attaches on first use, and a ref of the same document still works.
  const keepHtml =
    '<title>booey-keep</title><button id=k onclick="this.dataset.clicked=1">Keep</button>';
  await page.goto(`data:text/html,${encodeURIComponent(keepHtml)}`);
  await until(async () => (await b.tabs()).some((t) => String(t.title).includes("booey-keep")));
  const [refK] = refOf((await l3.snap()).text, "button", "Keep");
  await l3.do({ cmd: "detach" });
  ok("detached", (await attached(l3)) === false);
  await l3.do({ cmd: "click", ref: refK });
  ok(
    "after a detach, an action re-attaches on first use and a ref of the same document still clicks",
    JSON.stringify(await clicked()) === '["Keep"]',
    JSON.stringify(await clicked()),
  );
  await unclick();

  const extWorker = () => ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js"));
  // The toolbar button shows the daemon link (background.js showLink).
  const button = () =>
    extWorker().evaluate(async () => ({
      title: await chrome.action.getTitle({}),
      badge: await chrome.action.getBadgeText({}),
    }));
  const linked = await button();
  ok(
    "the toolbar button says the daemon is connected",
    /connected to the daemon/.test(linked.title) && linked.badge === "",
    JSON.stringify(linked),
  );
  // Each look: Chrome takes its icon files (setIcon rejects a missing one), badge and title.
  const looks = await extWorker().evaluate(async () => {
    const out = {};
    for (const state of ["stopped", "down", "up"]) {
      try {
        await showLink(state);
        out[state] = {
          title: await chrome.action.getTitle({}),
          badge: await chrome.action.getBadgeText({}),
        };
      } catch (e) {
        out[state] = String(e);
      }
    }
    return out;
  });
  ok(
    "...each link state's icons load, with its badge and title",
    looks.stopped?.badge === "!" &&
      /reload this extension/.test(looks.stopped.title) &&
      looks.down?.badge === "" &&
      /no daemon/.test(looks.down.title) &&
      /connected to the daemon/.test(looks.up?.title),
    JSON.stringify(looks),
  );
  // Chrome says "Another debugger is already attached" when this extension
  // already holds the tab's session. A session the worker does not know about
  // (attached behind its back here) is probed and taken back, not refused.
  const other = await b.open(`data:text/html,${encodeURIComponent("<title>booey-own</title>")}`);
  await other.do({ cmd: "detach" }); // open attaches to wait for the load
  const direct = await extWorker().evaluate(
    (id) =>
      new Promise((r) =>
        chrome.debugger.attach({ tabId: id }, "1.3", () =>
          r(chrome.runtime.lastError?.message ?? "ok"),
        ),
      ),
    chromeId(other),
  );
  ok("a session attached behind the worker's back", direct === "ok", direct);
  const adopted = await codeOf(other.do({ cmd: "get", what: "title" }));
  ok(
    "attaching that tab takes our own session back: no DEBUGGER_BUSY",
    adopted === "resolved",
    adopted,
  );
  await other.do({ cmd: "close" });

  // A service worker restart: Chrome keeps the extension's debugger sessions
  // (measured), the new worker finds them by probing and reports them in hello,
  // and the daemon keeps the attachment, its cursor, and its refs.
  const [refK2] = refOf((await l3.snap()).text, "button", "Keep");
  const beforeStop = await readEvents(l3);
  const browserState = [...daemon.registry.browsers.values()][0];
  const oldLink = browserState.link;
  await extWorker().evaluate(() => {
    globalThis.beforeRestart = true;
  });
  const sw = await ctx.newCDPSession(page);
  const versions = new Map();
  sw.on("ServiceWorker.workerVersionUpdated", (e) => {
    for (const v of e.versions) versions.set(v.versionId, v);
  });
  await sw.send("ServiceWorker.enable");
  const running = await until(async () =>
    [...versions.values()].find(
      (v) => v.scriptURL.endsWith("/background.js") && v.runningStatus === "running",
    ),
  );
  await sw.send("ServiceWorker.stopWorker", { versionId: running.versionId });
  const relinked = await until(async () => browserState.link !== oldLink && browserState.connected);
  ok("the restarted worker reconnects under the same browser id", !!relinked);
  const fresh = await extWorker().evaluate(
    (id) => [globalThis.beforeRestart === undefined, attachedTabs.has(id)],
    chromeId(l3),
  );
  ok(
    "the worker really restarted, and found our session again by probing",
    JSON.stringify(fresh) === "[true,true]",
    JSON.stringify(fresh),
  );
  ok("...and the daemon kept the attachment", (await attached(l3)) === true);
  const afterRestart = await readEvents(l3, beforeStop.cursor);
  ok(
    "...whose cursor reads on: no reset, the gap reported as truncated",
    afterRestart.reset === false && afterRestart.truncated === true,
    JSON.stringify(afterRestart),
  );
  const evalAfter = await codeOf(l3.eval("document.title"));
  ok("...commands run on the kept session: no DEBUGGER_BUSY", evalAfter === "resolved", evalAfter);
  await l3.do({ cmd: "click", ref: refK2 });
  ok(
    "...and a ref from before the restart still clicks",
    JSON.stringify(await clicked()) === '["Keep"]',
    JSON.stringify(await clicked()),
  );
  const mark = await readEvents(l3);
  await l3.do({ cmd: "cdp", method: "Page.reload" });
  const flowing = await until(async () =>
    (await readEvents(l3, mark.cursor)).events.some((e) => e.method === "Page.loadEventFired"),
  );
  ok("...and its events flow again (the filter was installed anew)", !!flowing);

  // A background tab (chrome.tabs.create active:false) takes the click too.
  // Under Playwright the tab reads visibilityState "visible" whatever booey does
  // (measured: Playwright's own focus emulation on every page), so "background"
  // is checked as Chrome's own tab state, asked of the extension's worker.
  const bg = await b.open(
    `data:text/html,${encodeURIComponent('<title>booey-bg</title><button onclick="this.dataset.clicked=1">Go</button>')}`,
  );
  const active = await extWorker()?.evaluate(
    async (id) => (await chrome.tabs.get(id)).active,
    chromeId(bg),
  );
  ok("the opened tab is not its window's active tab", active === false, String(active));
  ok(
    "...and tabs says so",
    (await b.tabs()).find((t) => t.tab === bg.handle)?.active === false,
    JSON.stringify(await b.tabs()),
  );
  const shownActive = await bg.activate();
  const nowActive = await extWorker()?.evaluate(
    async (id) => (await chrome.tabs.get(id)).active,
    chromeId(bg),
  );
  const listed = await b.tabs();
  ok(
    "activate selects the tab in Chrome, and tabs shows it as the only active one in its window",
    shownActive.active === true &&
      nowActive === true &&
      listed.find((t) => t.tab === bg.handle)?.active === true &&
      listed.find((t) => t.tab === l3.handle)?.active === false,
    JSON.stringify({ shownActive, nowActive, listed }),
  );
  const [goRef] = refOf((await bg.snap()).text, "button", "Go");
  await bg.do({ cmd: "click", ref: goRef });
  ok(
    "a click in a background tab lands",
    JSON.stringify(await clicked(bg)) === '["Go"]',
    JSON.stringify(await clicked(bg)),
  );
  await bg.do({ cmd: "close" });

  // /run on real Chromium: open the bench shop page, snap, click a ref, settle, read.
  const fixtures = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (["/shop.html", "/twins.html", "/oopif.html", "/oopif-frame.html"].includes(url.pathname)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(ROOT, "test/fixtures/bench", url.pathname)));
    } else if (url.pathname === "/aria.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(ROOT, "test/fixtures/aria.html")));
    } else if (url.pathname === "/api/reviews") {
      const n = Number(url.searchParams.get("page"));
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ page: n, reviews: [{ author: `b${n}`, text: `review ${n}` }] }));
      }, 40);
    } else if (url.pathname === "/poll.html") {
      res.writeHead(200, { "content-type": "text/html" });
      // Back to back from the parse on, with no timer: a setInterval's first tick
      // after the load is due 60ms in, and a busy fresh renderer can push it past
      // the 100ms quiet window, so that page was idle for real.
      res.end(
        `<title>poll</title><script>(async () => { for (;;) await fetch("/api/reviews?page=9"); })()</script>`,
      );
    } else if (url.pathname === "/nav.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>nav</title><a id=go href="/shop.html">To the shop</a>` +
          `<button id=al onclick="alert('hi there');this.textContent='alerted'">Alert</button>` +
          `<form action="/shop.html"><button>Form GET</button></form>` +
          `<form method=post action="/shop.html"><button>Form POST</button></form>` +
          `<button onclick="location.href='/shop.html'">Assign location</button>` +
          `<button onclick="history.pushState({}, '', '#pushed')">Push state</button>` +
          `<button>Plain</button>`,
      );
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  await new Promise((r) => fixtures.listen(0, "127.0.0.1", r));
  const site = `http://127.0.0.1:${fixtures.address().port}`;
  const runReq = async (body) => {
    const r = await fetch(`http://127.0.0.1:${port}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const refIn = (text, re) => text.match(re)?.[1];
  try {
    const opened = await runReq({ script: `open ${site}/shop.html\nsnap` });
    ok(
      "run: open + snap on the shop page",
      opened.status === 200,
      opened.body.text ?? opened.body.error,
    );
    const shopTab = opened.body.tab?.tab;
    ok(
      "run: open names the new tab's handle in the trailer",
      /^t\d+$/.test(shopTab ?? ""),
      opened.body.text,
    );
    const snapText = opened.body.steps?.[1]?.result?.text ?? "";
    const addRef = refIn(snapText, /(e\d+) button "Add to cart"/);
    const reviewsRef = refIn(snapText, /(e\d+) button "Load reviews"/);
    const clicked = await runReq({
      tab: shopTab,
      script: `click ${addRef}\nget text ${addRef}\nclick ${reviewsRef}`,
    });
    const lines = clicked.body.text?.split("\n") ?? [];
    ok("run: click a ref, settle, read its text", clicked.status === 200, clicked.body.text);
    ok(
      "run: the click's receipt says the DOM changed",
      /^✓ click e\d+ {2}button "Add to cart" {2}dom changed {2}settled \d+ms$/.test(lines[0] ?? ""),
      lines[0],
    );
    ok("run: get text reads what the click wrote", lines[1]?.endsWith('"Added"'), lines[1]);
    ok(
      "run: a click that fetches waits for its five requests",
      /^✓ click e\d+ {2}button "Load reviews" {2}\+5 req, dom changed {2}settled \d+ms$/.test(
        lines[2] ?? "",
      ),
      lines[2],
    );
    ok(
      "run: ...and settled after they finished (>= 40ms server delay + 100ms quiet)",
      (clicked.body.steps?.[2]?.result?.settle?.ms ?? 0) >= 140,
      JSON.stringify(clicked.body.steps?.[2]?.result?.settle),
    );

    const nav = await runReq({ tab: shopTab, script: `goto ${site}/nav.html\nsnap` });
    ok(
      "run: goto reports where it navigated",
      nav.body.text?.includes(`navigated → ${site}/nav.html`),
      nav.body.text,
    );
    const goRef = refIn(nav.body.steps?.[1]?.result?.text ?? "", /(e\d+) link "To the shop"/);
    const followed = await runReq({ tab: shopTab, script: `click ${goRef}\nget title` });
    ok(
      "run: a click that navigates reports navigated → the new URL",
      followed.body.text?.split("\n")[0]?.includes(`navigated → ${site}/shop.html`),
      followed.body.text,
    );
    ok(
      "run: the trailer shows the new page",
      followed.body.text?.includes(`-- ${shopTab} `) &&
        followed.body.text?.includes(`${site}/shop.html`),
      followed.body.text,
    );
    // Settle gives a navigation its 150ms to start only when the page requested
    // one (Page.frameRequestedNavigation). That event can trail the input's
    // answer; the Page.enable barrier after the input must bring it in first,
    // through chrome.debugger, the extension and the WS. Every way a click
    // navigates still says so, and a click that navigates nowhere does not wait.
    for (const [button, want] of [
      ["Form GET", `navigated → ${site}/shop.html?`],
      ["Form POST", `navigated → ${site}/shop.html`],
      ["Assign location", `navigated → ${site}/shop.html`],
      ["Push state", `navigated in page → ${site}/nav.html#pushed`],
    ]) {
      const at = await runReq({ tab: shopTab, script: `goto ${site}/nav.html\nsnap` });
      const ref = refIn(
        at.body.steps?.[1]?.result?.text ?? "",
        new RegExp(`(e\\d+) button "${button}"`),
      );
      const r = await runReq({ tab: shopTab, script: `click ${ref}` });
      ok(
        `run: a click on "${button}" reports ${want.split(" →")[0]}`,
        r.body.text?.includes(want),
        r.body.text,
      );
    }
    {
      const at = await runReq({ tab: shopTab, script: `goto ${site}/nav.html\nsnap` });
      const ref = refIn(at.body.steps?.[1]?.result?.text ?? "", /(e\d+) button "Plain"/);
      const r = await runReq({ tab: shopTab, script: `click ${ref}` });
      const ms = r.body.steps?.[0]?.result?.settle?.ms;
      ok(
        `run: a click that navigates nowhere settles without the 150ms grace (${ms}ms)`,
        r.body.text?.includes("quiet") && ms < 150,
        r.body.text,
      );
    }

    const thrown = await runReq({ tab: shopTab, script: 'eval throw new Error("boom")' });
    ok(
      "run: eval that throws is 422 PAGE_ERROR with the exception text",
      thrown.status === 422 &&
        thrown.body.code === "PAGE_ERROR" &&
        thrown.body.error.startsWith("Error: boom"),
      `${thrown.status} ${thrown.body.code} ${thrown.body.error}`,
    );
    const rawEval = await runReq({
      tab: shopTab,
      script: 'cdp Runtime.evaluate {"expression":"throw 1"}',
    });
    ok(
      "run: raw cdp Runtime.evaluate keeps exceptionDetails in a success",
      rawEval.status === 200 && !!rawEval.body.steps?.[0]?.result?.result?.exceptionDetails,
      JSON.stringify(rawEval.body).slice(0, 200),
    );

    // Playwright, the harness's own CDP client, dismisses every dialog nobody
    // listens for; a listener that does nothing leaves it to booey.
    ctx.on("dialog", () => {});
    const dlg = await runReq({ tab: shopTab, script: `goto ${site}/nav.html\nsnap` });
    const alRef = refIn(dlg.body.steps?.[1]?.result?.text ?? "", /(e\d+) button "Alert"/);
    const t0 = Date.now();
    const alerted = await runReq({
      tab: shopTab,
      script: `click ${alRef}\ndialog accept\nget text ${alRef}`,
    });
    const al = alerted.body.text?.split("\n") ?? [];
    ok(
      "run: a click that opens an alert returns at once with the dialog in its receipt",
      al[0]?.includes('dialog open: alert "hi there"') && Date.now() - t0 < 3000,
      alerted.body.text,
    );
    ok(
      "run: dialog accept answers it, and the page runs on",
      alerted.status === 200 && al[2]?.endsWith('"alerted"'),
      alerted.body.text,
    );

    // Condition waits on a real page: one MutationObserver promise in the page.
    await runReq({ tab: shopTab, script: `goto ${site}/shop.html` });
    const later = await runReq({
      tab: shopTab,
      script: `eval setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<p id=late>late text</p>"), 300), 1\nwait --text "late text"`,
    });
    ok(
      "run: wait --text resolves when the text appears (300ms later)",
      later.status === 200 && later.body.steps?.[1]?.result?.ms >= 250,
      later.body.text,
    );
    const gone = await runReq({
      tab: shopTab,
      script: `eval setTimeout(() => document.getElementById("late").remove(), 200), 1\nwait --gone "late text"`,
    });
    ok(
      "run: wait --gone resolves when it leaves (200ms later)",
      gone.status === 200 && gone.body.steps?.[1]?.result?.ms >= 150,
      gone.body.text,
    );
    const hidden = await runReq({
      tab: shopTab,
      script: `eval document.body.insertAdjacentHTML("beforeend", "<p style=display:none>secret words</p>"), 1\nwait --text "secret words" --timeout 400`,
    });
    ok(
      "run: hidden text never appears (innerText), and the wait is 504 WAIT_TIMEOUT",
      hidden.status === 504 && hidden.body.code === "WAIT_TIMEOUT",
      `${hidden.status} ${hidden.body.text}`,
    );
    const across = await runReq({
      tab: shopTab,
      script: `eval setTimeout(() => { location.href = "/nav.html" }, 200), 1\nwait --text "To the shop" --timeout 3000`,
    });
    ok(
      "run: wait --text re-arms in the next document after a navigation",
      across.status === 200 && across.body.steps?.[1]?.result?.ms < 2000,
      across.body.text,
    );
    const back = await runReq({ tab: shopTab, script: `goto ${site}/shop.html\nsnap` });
    const cartRef = refIn(back.body.steps?.[1]?.result?.text ?? "", /(e\d+) button "Add to cart"/);
    const shown = await runReq({
      tab: shopTab,
      script: `eval (() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "Add to cart"); b.style.visibility = "hidden"; setTimeout(() => { b.style.visibility = "" }, 250); return 1 })()\nwait ${cartRef}`,
    });
    ok(
      "run: wait <ref> resolves when its element becomes visible again",
      shown.status === 200 && shown.body.steps?.[1]?.result?.ms >= 200,
      shown.body.text,
    );
    const snapAgain = await runReq({ tab: shopTab, script: "snap" });
    const loadRef = refIn(
      snapAgain.body.steps?.[0]?.result?.text ?? "",
      /(e\d+) button "Load reviews"/,
    );
    const resp = await runReq({
      tab: shopTab,
      script: `click ${loadRef} --no-settle\nwait --response /api/reviews\nwait --idle`,
    });
    const r = resp.body.steps?.[1]?.result?.response;
    ok(
      "run: wait --response gets the response a click started, body parsed",
      resp.status === 200 && r?.status === 200 && Array.isArray(r?.json?.reviews),
      resp.body.text,
    );

    const listed = await runReq({
      tab: shopTab,
      script: "net --filter /api/reviews --bodies --chars 20000",
    });
    const allReviews = listed.body.steps?.[0]?.result?.records ?? [];
    const reviews = allReviews.slice(-5);
    ok(
      "run: net --bodies lists this document's five review requests with their JSON bodies",
      listed.status === 200 &&
        reviews.every((x) => x.status === 200 && Array.isArray(x.json?.reviews)) &&
        new Set(reviews.map((x) => x.json?.page)).size === 5,
      listed.body.text,
    );
    ok(
      "run: ...and says so for requests of an earlier document, whose bodies Chrome dropped",
      allReviews.length === 10 &&
        allReviews.slice(0, 5).every((x) => x.body === null && /No resource/.test(x.error)),
      listed.body.text,
    );
    const oneBody = await runReq({ tab: shopTab, script: `net body ${reviews[0]?.requestId}` });
    ok(
      "run: net body <id> prints that response's body",
      oneBody.status === 200 && oneBody.body.text?.includes('"reviews":['),
      oneBody.body.text,
    );

    await runReq({
      tab: shopTab,
      script: `eval setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<b>appeared later</b>"), 300), 1`,
    });
    const shop = await b.tab(shopTab);
    const tSel = Date.now();
    const appeared = await shop.do({
      cmd: "wait",
      cond: { text: "appeared later" },
      timeout: 3000,
    });
    ok(
      "client: do(wait --text) resolves when the text appears (300ms later)",
      appeared.ms >= 200 && Date.now() - tSel >= 200,
      `${appeared.ms} ${Date.now() - tSel}ms`,
    );
    const never = await codeOf(
      shop.do({ cmd: "wait", cond: { text: "never there" }, timeout: 300 }),
    );
    ok(
      "client: do() of a wait that times out throws 504 WAIT_TIMEOUT",
      never === "504 WAIT_TIMEOUT",
      never,
    );

    const t1 = Date.now();
    const idle = await runReq({ tab: shopTab, script: "wait --idle" });
    ok(
      "run: wait --idle on a page quiet since before it looked answers at once",
      idle.status === 200 && Date.now() - t1 < 60,
      `${idle.body.text} ${Date.now() - t1}ms`,
    );
    const poll = await runReq({ script: `open ${site}/poll.html\nwait --idle --timeout 700` });
    ok(
      "run: a page that keeps fetching is never idle (504 WAIT_TIMEOUT)",
      poll.status === 504 && poll.body.code === "WAIT_TIMEOUT",
      `${poll.status} ${poll.body.text}`,
    );
    await runReq({ tab: poll.body.tab?.tab, script: "close" });
    await runReq({ tab: shopTab, script: "close" });

    // bench S8's fixture: the frame comes from localhost inside a 127.0.0.1 page,
    // another site, so Chrome runs it in its own renderer.
    const oopif = await b.open(`${site}/oopif.html`);
    let lastSnap = "";
    // The ordinal is whatever the snapshot says: a frame target Chrome replaced
    // on the way in keeps the number it had.
    const sendRef = await until(async () => {
      lastSnap = (await oopif.snap()).text;
      return refIn(lastSnap, /(f\d+e\d+) button "Send feedback"/) ?? null;
    });
    ok("the cross-site frame's button gets a frame ref", !!sendRef, lastSnap);
    const frame = sendRef ? Number(/^f(\d+)/.exec(sendRef)[1]) : 1;
    const where = await oopif.do({
      cmd: "cdp",
      frame,
      method: "Runtime.evaluate",
      params: { expression: "location.href" },
    });
    ok(
      "cdp --frame evaluates in the out-of-process frame",
      where.result?.result?.value ===
        `http://localhost:${fixtures.address().port}/oopif-frame.html`,
      JSON.stringify(where),
    );
    await oopif.do({ cmd: "click", ref: sendRef });
    const counted = await oopif.run(
      `cdp --frame f${frame} Runtime.evaluate {"expression":"window.clicks"}`,
    );
    ok(
      "...where a frame-ref click landed (script form)",
      counted.steps[0]?.result?.result?.result?.value === 1,
      counted.text,
    );
    await oopif.do({ cmd: "close" });

    // The names the daemon derives, against Chrome's own on this Chromium: every
    // ref `snap --fp` lists must carry the name `snap --fp --ax` reads from the AX
    // tree. Recorded fixtures (test/capture.test.ts) pin one old Chrome; this runs
    // on every playwright-core bump. A miss prints the element, both names.
    {
      const named = await b.open(`${site}/aria.html`);
      const misses = [];
      let compared = 0;
      for (const path of ["/aria.html", "/shop.html", "/twins.html"]) {
        if (path !== "/aria.html") await named.run(`goto ${site}${path}`);
        const r = await named.run("snap --fp\nsnap --fp --ax");
        const [derived, ax] = [0, 1].map((i) => r.steps?.[i]?.result?.refs ?? []);
        const byRef = new Map(ax.map((x) => [x.ref, x]));
        ok(
          `contract: ${path} shows the same refs with and without --ax (${derived.length})`,
          derived.length > 0 &&
            derived.every((d) => byRef.has(d.ref)) &&
            ax.length === derived.length,
          `${derived.length} vs ${ax.length}`,
        );
        for (const d of derived) {
          const a = byRef.get(d.ref);
          if (!a) continue;
          compared++;
          if (a.name !== d.name)
            misses.push(
              `${path} ${d.ref} ${d.tag} ax=${JSON.stringify(a.name)} ours=${JSON.stringify(d.name)}`,
            );
        }
      }
      ok(
        `contract: derived names equal Chrome's AX names (${compared} refs, ${ctx.browser()?.version() ?? ""})`,
        compared > 50 && misses.length === 0,
        `\n    ${misses.join("\n    ")}`,
      );

      // An action names its element by --find, no snapshot first: one match acts.
      await named.run(`goto ${site}/aria.html`);
      const found = await named.run(
        'fill --find "Display name" Grace\ncheck --find Weekly --role radio\neval [document.getElementById("name").value, document.querySelectorAll("input[type=radio]")[1].checked]',
      );
      ok(
        "fill --find and check --find act on the one match",
        found.ok && JSON.stringify(found.steps[2]?.result?.value) === '["Grace",true]',
        found.text,
      );
      const several = await named.run("click --find Delete --role button");
      ok(
        "click --find matching two buttons is AMBIGUOUS_MATCH, listing both",
        !several.ok &&
          several.steps[0]?.error?.code === "AMBIGUOUS_MATCH" &&
          /button "Delete"/.test(several.text) &&
          /button "Delete project"/.test(several.text),
        several.text,
      );
      await named.do({ cmd: "close" });
    }

    // ANSWERS_DURING_DIALOG is measured here, not believed. With an alert open,
    // each candidate goes through the extension's own debugger session
    // (Browser.request, past Tab.cdp's DIALOG_OPEN guard) and answers within
    // PROBE_MS or not; an error answer counts as an answer. The measured set must
    // equal the table, so a Chrome that changed fails and prints the table it needs.
    // Last, in a tab of its own that it closes: a probe Chrome holds until the
    // dialog closes (focus, insertText, scroll) runs then, and must not land in
    // another check's page.
    {
      const probeTab = await b.open(`${site}/nav.html`);
      const probeSnap = await runReq({ tab: probeTab.handle, script: "snap" });
      const alRef = refIn(probeSnap.body.steps?.[0]?.result?.text ?? "", /(e\d+) button "Alert"/);
      const tab = daemon.registry.handles.get(probeTab.handle);
      const node = Number(alRef.slice(1));
      const PROBE_MS = 1500;
      const answers = async (method, params) => {
        try {
          await tab.browser.request(
            { type: "cdp", tab: tab.id, method, params },
            { timeoutMs: PROBE_MS, order: "shared" },
          );
          return true;
        } catch (e) {
          if (e?.code === "TIMEOUT") return false;
          throw e;
        }
      };
      const openAlert = async () => {
        await until(async () => !tab.attachment?.watch.loading);
        await runReq({
          tab: probeTab.handle,
          script: 'eval setTimeout(() => alert("probe"), 0), 1',
        });
        return !!(await until(async () => tab.attachment?.watch.dialog));
      };
      const closeAlert = async () => {
        if (tab.attachment?.watch.dialog)
          await answers("Page.handleJavaScriptDialog", { accept: true });
        await until(async () => !tab.attachment?.watch.dialog);
      };
      // Methods that leave the dialog open: sent together, in one dialog.
      const open = {
        "Browser.getVersion": {},
        "DOM.describeNode": { backendNodeId: node },
        "DOM.focus": { backendNodeId: node },
        "DOM.getBoxModel": { backendNodeId: node },
        "DOM.getContentQuads": { backendNodeId: node },
        "DOM.getDocument": { depth: 0 },
        "DOM.getFrameOwner": { frameId: tab.attachment?.watch.mainFrame },
        "DOM.getNodeForLocation": { x: 1, y: 1 },
        "DOM.resolveNode": { backendNodeId: node },
        "DOM.scrollIntoViewIfNeeded": { backendNodeId: node },
        "DOMSnapshot.captureSnapshot": { computedStyles: [] },
        "Emulation.setFocusEmulationEnabled": { enabled: true },
        "Input.dispatchKeyEvent": { type: "keyUp", key: "Shift" },
        "Input.dispatchMouseEvent": { type: "mouseMoved", x: 1, y: 1 },
        "Input.insertText": { text: "" },
        "Network.enable": {},
        "Network.getCookies": {},
        "Network.getResponseBody": { requestId: "probe" },
        "Page.bringToFront": {},
        "Page.captureScreenshot": {},
        "Page.enable": {},
        "Page.getFrameTree": {},
        "Page.getLayoutMetrics": {},
        "Page.getNavigationHistory": {},
        "Runtime.evaluate": { expression: "1" },
        "Runtime.getProperties": { objectId: "probe" },
        "Runtime.releaseObjectGroup": { objectGroup: "probe" },
      };
      // Methods that may close it: one dialog each.
      const closing = {
        "Page.handleJavaScriptDialog": async () => ({ accept: true }),
        "Page.navigate": async () => ({ url: `${site}/nav.html` }),
        "Page.reload": async () => ({}),
        "Page.navigateToHistoryEntry": async () => {
          const h = await tab.cdp("Page.getNavigationHistory", {});
          return { entryId: h.entries[h.currentIndex - 1].id };
        },
      };
      const measured = new Set();
      const opened = [await openAlert()];
      const got = await Promise.all(Object.entries(open).map(([m, p]) => answers(m, p)));
      for (const [i, m] of Object.keys(open).entries()) if (got[i]) measured.add(m);
      await closeAlert();
      for (const [m, params] of Object.entries(closing)) {
        opened.push(await openAlert());
        if (await answers(m, await params())) measured.add(m);
        await closeAlert();
      }
      const probed = new Set([...Object.keys(open), ...Object.keys(closing)]);
      const want = [...measured].sort();
      ok("dialog probe: every alert opened", opened.every(Boolean), JSON.stringify(opened));
      ok(
        "dialog probe: every ANSWERS_DURING_DIALOG entry is probed",
        [...ANSWERS_DURING_DIALOG].every((m) => probed.has(m)),
        [...ANSWERS_DURING_DIALOG].filter((m) => !probed.has(m)).join(", "),
      );
      ok(
        "dialog probe: what Chrome answers while an alert is open is ANSWERS_DURING_DIALOG",
        JSON.stringify(want) === JSON.stringify([...ANSWERS_DURING_DIALOG].sort()),
        `Chrome ${ctx.browser()?.version() ?? ""} answers: new Set(${JSON.stringify(want)})`,
      );
      await probeTab.do({ cmd: "close" });
    }

    // Last, since nothing works after it: the daemon goes away, the button turns grey.
    await stopDaemon();
    const unlinked = await until(async () => {
      const s = await button();
      return /no daemon/.test(s.title) ? s : null;
    });
    ok(
      "when the daemon goes away, the toolbar button says so",
      unlinked !== null,
      JSON.stringify(await button()),
    );
  } finally {
    fixtures.close();
  }
} finally {
  await ctx?.close().catch(() => {});
  await stopDaemon();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`PASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
