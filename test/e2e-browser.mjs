// Hermetic real-browser test: own daemon on a free port + own headless Chromium
// (temp profile) with a port-baked copy of the extension. Never touches 9224.
// Needs Playwright's Chromium; fails (exit 1) when none is found: a test that
// didn't run must never read as a pass.
//
//   node test/e2e-browser.mjs        (npm run test:e2e)
//   BOOEY_CHROME=<binary> BOOEY_PLAYWRIGHT=<playwright-core entry> to override
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RelayClient } from "../clients/ts/index.ts";
import { createDaemon } from "../daemon/create.ts";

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

const pw = await loadPlaywright();
const chrome = findChrome();
if (!pw || !chrome) {
  console.error(
    `FAIL e2e-browser: ${!pw ? "playwright-core" : "Chromium"} not found. ` +
      "Set BOOEY_PLAYWRIGHT=<playwright-core entry> / BOOEY_CHROME=<binary>, " +
      "or install them (npx playwright install chromium).",
  );
  process.exit(1);
}
const { chromium } = pw.chromium ? pw : pw.default;

const scratch = mkdtempSync(join(tmpdir(), "booey-e2e-"));
const daemon = await createDaemon({ port: 0, log: () => {} });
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

  const get = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  const until = async (fn) => {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const browsers = await until(async () => {
    const b = await get("/browsers");
    return (b.browsers || b).length ? b : null;
  });
  ok("browser appears in /browsers", !!browsers, "none connected");
  const list = browsers ? browsers.browsers || browsers : [];
  console.log("  browsers:", JSON.stringify(list));
  const tabs = await until(async () => {
    const t = await get("/tabs");
    const arr = t.tabs || t;
    return arr.some((x) => String(x.title).includes("booey-e2e")) ? arr : null;
  });
  ok("navigated tab appears in /tabs", !!tabs, "tab not listed");
  console.log("  tabs:", JSON.stringify(tabs));

  // L3 against a real page: refs name backendNodeIds, so an inserted sibling
  // (an identical twin included) never moves a ref onto its neighbour.
  const relay = new RelayClient({ base: `http://127.0.0.1:${port}` });
  const html = `<title>booey-l3</title>
    <ul id=list>${["A", "B", "C"].map((x) => `<li><button class=add onclick="this.dataset.clicked=1">Add ${x}</button></li>`).join("")}</ul>
    <div>${'<button class=buy onclick="this.dataset.clicked=1">Buy</button>'.repeat(2)}</div>
    <input id=q value="old">
    <button id=under onclick="this.dataset.clicked=1">Under</button>
    <span id=cart-count role=status>Cart (1)</span>
    <div style="height:3000px"></div>
    <button id=deep onclick="this.dataset.clicked=1">Deep</button>`;
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  const l3 = await until(async () =>
    (await relay.tabs()).find((t) => String(t.title).includes("booey-l3")),
  );
  await relay.attach(l3.tabId);
  const clicked = (tabId = l3.tabId) =>
    relay.evalFn(tabId, () =>
      [...document.querySelectorAll("button[data-clicked]")].map((b) => b.textContent),
    );
  const unclick = () =>
    relay.eval(
      l3.tabId,
      `document.querySelectorAll("[data-clicked]").forEach((b) => delete b.dataset.clicked)`,
    );
  const refOf = (text, role, name) =>
    [...text.matchAll(/^\s*(e\d+) (\w+)(?: "([^"]*)")?/gm)]
      .filter((m) => m[2] === role && (m[3] ?? "") === name)
      .map((m) => m[1]);
  const codeOf = (p) =>
    p.then(
      () => "resolved",
      (e) => `${e.status} ${e.code}`,
    );
  const snap = await relay.snapshot(l3.tabId);
  const [refB] = refOf(snap.text, "button", "Add B");
  ok("snapshot gives the target button a ref", /^e\d+$/.test(refB ?? ""), snap.text);
  ok("a live region's text shows in the snapshot", snap.text.includes('"Cart (1)"'), snap.text);
  const refused = await relay.send(l3.tabId, "Bogus.enable").then(
    () => null,
    (e) => e,
  );
  ok(
    "a CDP method real Chrome refuses is 422 CDP_ERROR, with Chrome's reason parsed out",
    `${refused?.status} ${refused?.code}` === "422 CDP_ERROR" &&
      refused.message === "Bogus.enable: 'Bogus.enable' wasn't found",
    `${refused?.status} ${refused?.code} ${refused?.message}`,
  );
  await relay.eval(
    l3.tabId,
    `document.getElementById("list").insertAdjacentHTML("afterbegin", '<li><button class=add onclick="this.dataset.clicked=1">Add B</button></li>')`,
  );
  const moved = await relay.act(l3.tabId, [{ ref: refB, method: "click" }]);
  console.log("  act after an identical twin went in above:", JSON.stringify(moved[0]));
  ok(
    "an identical twin inserted above: the ref still clicks the original",
    JSON.stringify(await clicked()) === '["Add B"]' &&
      (await relay.evalFn(
        l3.tabId,
        () => document.querySelector("#list li:nth-child(3) button").dataset.clicked,
      )) === "1",
    JSON.stringify(await clicked()),
  );
  ok("...with no heal involved", moved[0].healed === undefined, JSON.stringify(moved[0]));
  await unclick();

  const [refDeep] = refOf((await relay.snapshot(l3.tabId, { all: true })).text, "button", "Deep");
  await relay.act(l3.tabId, [{ ref: refDeep, method: "click" }]);
  ok(
    "a button below the fold is scrolled to and clicked",
    JSON.stringify(await clicked()) === '["Deep"]',
    JSON.stringify(await clicked()),
  );
  await unclick();

  const buy = refOf(snap.text, "button", "Buy");
  const buyTargets = (
    await relay.act(
      l3.tabId,
      buy.map((ref) => ({ ref, method: "hover" })),
    )
  ).map((r) => r.target);
  ok(
    "identical twins share an elementHash in a real page",
    buy.length === 2 && buyTargets[0].elementHash === buyTargets[1].elementHash,
    JSON.stringify(buyTargets),
  );
  const twinAct = await relay.act(l3.tabId, [
    {
      method: "click",
      elementHash: buyTargets[0].elementHash,
      fingerprint: buyTargets[0].fingerprint,
    },
  ]);
  console.log("  a cached identity among twins:", JSON.stringify(twinAct[0]));
  ok("a cached identity among twins defers to inference", twinAct[0].needsInference === true);
  ok(
    "...and clicks neither twin",
    !(await clicked()).includes("Buy"),
    JSON.stringify(await clicked()),
  );

  const [refQ] = refOf(snap.text, "textbox", "");
  await relay.act(l3.tabId, [{ ref: refQ, method: "fill", args: ["new text"] }]);
  ok(
    "fill replaces the value",
    (await relay.evalFn(l3.tabId, () => document.getElementById("q").value)) === "new text",
    await relay.evalFn(l3.tabId, () => document.getElementById("q").value),
  );

  const [refUnder] = refOf(snap.text, "button", "Under");
  await relay.eval(
    l3.tabId,
    `document.body.insertAdjacentHTML("beforeend", '<div id=cover style="position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>')`,
  );
  let cover = "";
  try {
    await relay.act(l3.tabId, [{ ref: refUnder, method: "click" }]);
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
  await until(async () => (await relay.tabs()).some((t) => String(t.title).includes("booey-l3b")));
  ok(
    "a ref from before a navigation is STALE_REF",
    (await codeOf(relay.act(l3.tabId, [{ ref: refB, method: "click" }]))) === "409 STALE_REF",
  );
  ok("...and clicks nothing", (await clicked()).length === 0, JSON.stringify(await clicked()));

  // backendNodeIds outlive a debugger session (measured): after a detach the next
  // action re-attaches on first use, and a ref of the same document still works.
  const keepHtml =
    '<title>booey-keep</title><button id=k onclick="this.dataset.clicked=1">Keep</button>';
  await page.goto(`data:text/html,${encodeURIComponent(keepHtml)}`);
  await until(async () => (await relay.tabs()).some((t) => String(t.title).includes("booey-keep")));
  const [refK] = refOf((await relay.snapshot(l3.tabId)).text, "button", "Keep");
  await relay.detach(l3.tabId);
  ok("detached", (await relay.page(l3.tabId)).attached === false);
  await relay.act(l3.tabId, [{ ref: refK, method: "click" }]);
  ok(
    "after a detach, an action re-attaches on first use and a ref of the same document still clicks",
    JSON.stringify(await clicked()) === '["Keep"]',
    JSON.stringify(await clicked()),
  );
  await unclick();

  const extWorker = () => ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js"));
  // Chrome says "Another debugger is already attached" when this extension
  // already holds the tab's session. A session the worker does not know about
  // (attached behind its back here) is probed and taken back, not refused.
  const other = await relay.openTab(
    `data:text/html,${encodeURIComponent("<title>booey-own</title>")}`,
  );
  await relay.detach(other.tabId); // openTab attaches when it had to wait for the commit
  const direct = await extWorker().evaluate(
    (id) =>
      new Promise((r) =>
        chrome.debugger.attach({ tabId: id }, "1.3", () =>
          r(chrome.runtime.lastError?.message ?? "ok"),
        ),
      ),
    other.tabId,
  );
  ok("a session attached behind the worker's back", direct === "ok", direct);
  const adopted = await codeOf(relay.attach(other.tabId));
  ok(
    "attaching that tab takes our own session back: no DEBUGGER_BUSY",
    adopted === "resolved",
    adopted,
  );
  await relay.closeTab(other.tabId);

  // A service worker restart: Chrome keeps the extension's debugger sessions
  // (measured), the new worker finds them by probing and reports them in hello,
  // and the daemon keeps the attachment, its cursor, and its refs.
  await relay.attach(l3.tabId);
  const [refK2] = refOf((await relay.snapshot(l3.tabId)).text, "button", "Keep");
  const beforeStop = await relay.readEvents(l3.tabId);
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
    l3.tabId,
  );
  ok(
    "the worker really restarted, and found our session again by probing",
    JSON.stringify(fresh) === "[true,true]",
    JSON.stringify(fresh),
  );
  ok("...and the daemon kept the attachment", (await relay.page(l3.tabId)).attached === true);
  const afterRestart = await relay.readEvents(l3.tabId, { cursor: beforeStop.cursor });
  ok(
    "...whose cursor reads on: no reset, the gap reported as truncated",
    afterRestart.reset === false && afterRestart.truncated === true,
    JSON.stringify(afterRestart),
  );
  const evalAfter = await codeOf(relay.eval(l3.tabId, "document.title"));
  ok("...commands run on the kept session: no DEBUGGER_BUSY", evalAfter === "resolved", evalAfter);
  await relay.act(l3.tabId, [{ ref: refK2, method: "click" }]);
  ok(
    "...and a ref from before the restart still clicks",
    JSON.stringify(await clicked()) === '["Keep"]',
    JSON.stringify(await clicked()),
  );
  const mark = await relay.readEvents(l3.tabId);
  await relay.send(l3.tabId, "Page.reload");
  const flowing = await until(async () =>
    (await relay.readEvents(l3.tabId, { cursor: mark.cursor })).events.some(
      (e) => e.method === "Page.loadEventFired",
    ),
  );
  ok("...and its events flow again (the filter was installed anew)", !!flowing);

  // A background tab (chrome.tabs.create active:false) takes the click too.
  // Under Playwright the tab reads visibilityState "visible" whatever booey does
  // (measured: Playwright's own focus emulation on every page), so "background"
  // is checked as Chrome's own tab state, asked of the extension's worker.
  const bg = await relay.openTab(
    `data:text/html,${encodeURIComponent('<title>booey-bg</title><button onclick="this.dataset.clicked=1">Go</button>')}`,
  );
  await until(async () =>
    (await relay.tabs()).some((t) => t.tabId === bg.tabId && String(t.title).includes("booey-bg")),
  );
  await relay.attach(bg.tabId);
  const active = await extWorker()?.evaluate(
    async (id) => (await chrome.tabs.get(id)).active,
    bg.tabId,
  );
  ok("the opened tab is not its window's active tab", active === false, String(active));
  const [goRef] = refOf((await relay.snapshot(bg.tabId)).text, "button", "Go");
  await relay.act(bg.tabId, [{ ref: goRef, method: "click" }]);
  ok(
    "a click in a background tab lands",
    JSON.stringify(await clicked(bg.tabId)) === '["Go"]',
    JSON.stringify(await clicked(bg.tabId)),
  );
  await relay.closeTab(bg.tabId);

  // /run on real Chromium: open the bench shop page, snap, click a ref, settle, read.
  const fixtures = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/shop.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(ROOT, "test/fixtures/bench/shop.html")));
    } else if (url.pathname === "/api/reviews") {
      const n = Number(url.searchParams.get("page"));
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ page: n, reviews: [{ author: `b${n}`, text: `review ${n}` }] }));
      }, 40);
    } else if (url.pathname === "/poll.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>poll</title><script>setInterval(() => fetch("/api/reviews?page=9"), 60)</script>`,
      );
    } else if (url.pathname === "/nav.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>nav</title><a id=go href="/shop.html">To the shop</a>` +
          `<button id=al onclick="alert('hi there');this.textContent='alerted'">Alert</button>`,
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
      script: "net --filter /api/reviews --bodies --max 20000",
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
      script: `eval setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<b id=appears-later>x</b>"), 300), 1`,
    });
    const tSel = Date.now();
    const selected = await relay.waitForSelector(shopTab, "#appears-later", {
      timeoutMs: 3000,
      visible: true,
    });
    ok(
      "client: waitForSelector resolves when the element appears (300ms later)",
      selected === true && Date.now() - tSel >= 200,
      `${selected} ${Date.now() - tSel}ms`,
    );
    let selCode = null;
    try {
      await relay.waitForSelector(shopTab, "#never-there", { timeoutMs: 300 });
    } catch (e) {
      selCode = e.code;
    }
    ok(
      "client: waitForSelector that never matches is WAIT_TIMEOUT",
      selCode === "WAIT_TIMEOUT",
      String(selCode),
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
  } finally {
    fixtures.close();
  }
} finally {
  await ctx?.close().catch(() => {});
  await daemon.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`PASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
