// End to end on real headless Chromium: own daemon on a free port, a copy of
// extension/ with that port baked in: the language on a real page (open,
// snap, find, the actions, expect, query, a def), the fact log, the invariant
// "leave the person's windows as you found them", and the person's stop and pause.
//
//   node test/e2e.mjs        (npm run test:e2e)
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

// Short enough to see TAB_BUSY; set before the daemon's config is read.
process.env.BOOEY_LEASE_WAIT_MS ??= "1500";
const { ANSWERS_DURING_DIALOG } = await import("../daemon/methods.ts");
const { createDaemon } = await import("../daemon/server.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
let PASS = 0;
let FAIL = 0;
function ok(name, cond, detail = "") {
  if (cond) PASS++;
  else FAIL++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fixtures ----
const PAGES = {
  "/shop": `<!doctype html><title>shop</title><main>
    <h1>Shop</h1>
    <button id=add onclick="document.getElementById('cart').textContent='1 item'">Add to cart</button>
    <p id=cart>empty</p>
    <button id=later onclick="setTimeout(()=>{const p=document.createElement('p');p.textContent='Thanks!';document.body.append(p)},300)">Later</button>
    <button id=fetch onclick="Promise.all([1,2,3].map(i=>fetch('/api/'+i)))">Load</button>
    <a id=next href="/next">Next page</a>
    <a id=terms href="/terms" target=_blank>Terms</a>
    <a id=spa href="/elsewhere" target=_blank onclick="event.preventDefault();document.getElementById('cart').textContent='routed'">Routed</a>
    <input type=file id=up aria-label="Upload">
  </main>`,
  "/form": `<!doctype html><title>form</title><main>
    <h1>Form</h1>
    <label>Email <input id=email></label>
    <textarea aria-label=Notes id=notes>hi</textarea>
    <label>Size <select id=size><option value=s>Small</option><option value=m>Medium</option></select></label>
    <label><input type=checkbox id=sub> Subscribe</label>
    <button id=hov onmouseenter="out('hovered')">Hover me</button>
    <p id=result>-</p>
    <a id=tlink href="/terms" target=_blank>Read terms</a>
    <div style="height:3000px"></div>
    <script>
      function out(t) { document.getElementById('result').textContent = t; }
      document.addEventListener('keydown', (e) => { if (e.key === 'x') out('pressed x'); });
    </script>
  </main>`,
  "/search": `<!doctype html><title>search</title><main>
    <form action="/results" target=_blank>
      <label>Query <input name=q></label><input type=hidden name=lang value=en>
      <input name=action type=hidden value=shadowed>
      <button>Search</button>
    </form>
    <form action="/results" target=_blank onsubmit="event.preventDefault();document.getElementById('out').textContent='handled'">
      <button>Handled</button>
    </form>
    <p id=out>-</p>
  </main>`,
  "/results": "<!doctype html><title>results</title><h1>Results</h1>",
  "/next": "<!doctype html><title>next</title><h1>Next</h1>",
  "/terms": "<!doctype html><title>terms</title><h1>Terms</h1>",
  "/twin": `<!doctype html><title>twin</title>
    <ul id=list><li><button onclick="this.dataset.clicked=1">Add B</button></li></ul>
    <button onclick="this.dataset.clicked=1">Under</button>
    <div style="height:3000px"></div>
    <button onclick="this.dataset.clicked=1">Deep</button>`,
  "/nav": `<!doctype html><title>nav</title>
    <a href="/shop">To the shop</a>
    <button onclick="alert('hi there');this.textContent='alerted'">Alert</button>
    <form action="/shop"><button>Form GET</button></form>
    <form method=post action="/shop"><button>Form POST</button></form>
    <button onclick="location.href='/shop'">Assign location</button>
    <button>Plain</button>
    <input id=q aria-label=Query>
    <textarea aria-label=Notes></textarea>
    <button onclick="Promise.all(['r1','r2','r3'].map(i=>fetch('/api/'+i)))">Fetch</button>`,
};
const fixtures = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ n: req.url.slice(5) }));
    }, 80);
    return;
  }
  res.setHeader("content-type", "text/html");
  const path = new URL(req.url, "http://x").pathname;
  const pages = ["/shop.html", "/twins.html", "/oopif.html", "/oopif-frame.html"];
  if (pages.includes(path)) return res.end(readFileSync(join(HERE, "fixtures/pages", path)));
  if (path === "/aria.html") return res.end(readFileSync(join(HERE, "fixtures/aria.html")));
  res.end(PAGES[path] ?? "<!doctype html><title>404</title>");
});
await new Promise((r) => fixtures.listen(0, "127.0.0.1", r));
const site = `http://127.0.0.1:${fixtures.address().port}`;

// ---- daemon + browser ----
let { http: daemonHttp, daemon, close: closeDaemon } = createDaemon();
await new Promise((r) => daemonHttp.listen(0, "127.0.0.1", r));
const port = daemonHttp.address().port;
const scratch = mkdtempSync(join(tmpdir(), "booey-e2e-"));
const extDir = join(scratch, "ext");
cpSync(resolve(HERE, "../extension"), extDir, { recursive: true });
writeFileSync(join(extDir, "booey.json"), JSON.stringify({ port }));
const ctx = await chromium.launchPersistentContext(join(scratch, "profile"), {
  executablePath: process.env.BOOEY_CHROME ?? chromium.executablePath(),
  headless: true,
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});

const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    ...(body
      ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
      : {}),
  });
  return { status: r.status, body: await r.json() };
};
const run = (script, tab) => api("POST", "/run", { script, ...(tab ? { tab } : {}) });
const facts = async (since = "") =>
  (await api("GET", `/log?since=${since}&limit=100000`)).body.facts;

try {
  // The person's window: one tab showing their own page.
  const person = ctx.pages()[0] ?? (await ctx.newPage());
  await person.goto(`${site}/next`);
  for (let i = 0; i < 100 && !(await api("GET", "/status")).body.browsers?.[0]?.up; i++)
    await sleep(100);
  ok(
    "the extension connects and says hello",
    (await api("GET", "/status")).body.browsers?.[0]?.up === true,
  );

  const worker = () => ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js"));
  const windows = () =>
    worker().evaluate(async () =>
      (await chrome.windows.getAll({ populate: true })).map((w) => ({
        id: w.id,
        focused: w.focused,
        tabs: w.tabs.map((t) => ({ url: t.url, active: t.active })),
      })),
    );
  const before = await windows();
  const personWindow = before.find((w) => w.tabs.some((t) => t.url.endsWith("/next")))?.id;

  // ---- open: a tab in the agent window, the person's window untouched ----
  const opened = await run(`open ${site}/shop`);
  const t = opened.body.tab;
  ok(
    "open answers with a handle",
    opened.status === 200 && /^t\d+$/.test(t ?? ""),
    opened.body.text,
  );
  ok(
    "open waits for the page (navigated →)",
    /navigated → .*\/shop/.test(opened.body.text),
    opened.body.text,
  );
  const after = await windows();
  ok(
    "open makes an agent window of its own",
    after.length === before.length + 1,
    JSON.stringify(after),
  );
  const personNow = after.find((w) => w.id === personWindow);
  ok(
    "the person's window keeps its active tab",
    personNow?.tabs.find((x) => x.active)?.url.endsWith("/next"),
    JSON.stringify(personNow),
  );

  // ---- snap + click ----
  const snap = await run("snap", t);
  const ref = (name) => new RegExp(`(e\\d+)[^\\n]*${name}`).exec(snap.body.text)?.[1];
  ok("snap shows the buttons with refs", ref("Add to cart") && ref("Load"), snap.body.text);
  const add = await run(`click ${ref("Add to cart")}\nexpect text "1 item"`, t);
  ok(
    "click, then expect text sees its effect",
    add.status === 200 && /^held/.test(add.body.steps[1]?.result ?? ""),
    add.body.text,
  );
  const already = await run('expect text "1 item"', t);
  ok(
    "expect says when it held at once (it verified nothing new)",
    already.body.steps[0]?.result === "held at once",
    already.body.text,
  );
  const missing = await run("expect text nowhere-on-the-page --within 300", t);
  ok(
    "a state that does not come within its window is 422 EXPECT_FAILED, saying what and how long",
    missing.status === 422 &&
      missing.body.steps[0]?.error?.code === "EXPECT_FAILED" &&
      /did not appear within 300ms/.test(missing.body.steps[0]?.error?.message ?? ""),
    missing.body.text,
  );
  const quiet = add.body.steps[0]?.result;
  ok("a click that starts nothing settles quiet", quiet === "quiet", quiet);

  const load = await run(
    `click ${ref("Load")}\nexpect response /api\\/3/ status 2xx\nexpect no request /track/\nquery requests /api/`,
    t,
  );
  ok(
    "a click that fetches waits for its requests (+3 req)",
    /\+3 req/.test(load.body.steps[0]?.result ?? ""),
    load.body.text,
  );
  ok(
    "expect response finds the click's request, already in the window since the click's mark",
    /^held at once: 200 GET .*\/api\/3/.test(load.body.steps[1]?.result ?? ""),
    load.body.text,
  );
  ok("expect no request: none in the window", load.body.steps[2]?.ok === true, load.body.text);
  ok(
    "query requests lists them as data",
    ((load.body.steps[3]?.result ?? "").match(/"status": 200/g) ?? []).length >= 3,
    load.body.text,
  );

  const later = await run(`click ${ref("Later")}\nexpect text Thanks!`, t);
  ok(
    "expect text for text added 300ms later waits for it",
    later.status === 200 && /^held after \d+ms$/.test(later.body.steps[1]?.result ?? ""),
    later.body.text,
  );
  const read = await run(
    `gettext ${ref("Add to cart")}\nexpect $1 = "Add to cart"\nexpect $1 = "Remove"`,
    t,
  );
  ok(
    "gettext reads a value; expect on a value is checked once, and a mismatch says what it got",
    read.body.steps[0]?.result === "Add to cart" &&
      read.body.steps[1]?.ok &&
      read.body.steps[2]?.error?.code === "EXPECT_FAILED" &&
      /got "Add to cart"/.test(read.body.steps[2]?.error?.message ?? ""),
    read.body.text,
  );
  const defd = await run(
    'def addone\n  click --find "Add to cart"\n  expect text "1 item"\naddone',
    t,
  );
  ok("a def in the script runs as one line", defd.status === 200, defd.body.text);

  // ---- a step's result by number: find, then $_ ----
  const byStep = await run('find "Add to cart" --role button\nclick $_', t);
  ok(
    "find then click $_: one match, clicked",
    byStep.status === 200 &&
      /^1 match\n/.test(byStep.body.steps[0]?.result ?? "") &&
      byStep.body.steps[1]?.step === "click $_",
    byStep.body.text,
  );
  const sugar = await run('click --find "Add to cart"', t);
  ok(
    "click --find is find then $_ in one step: names its ref",
    /^e\d+ quiet$/.test(sugar.body.steps[0]?.result ?? ""),
    sugar.body.text,
  );
  const twoOf = await run("click --find Load", t);
  ok(
    "--find matching two (Load, Upload) is 400 AMBIGUOUS_MATCH listing each once",
    twoOf.status === 400 &&
      /\n {2}e\d+ button "Load".*\n {2}e\d+ button "Upload"/.test(twoOf.body.text),
    twoOf.body.text,
  );
  const many = await run("find a\nclick $1", t);
  ok(
    "$1 of a find with several matches is 400 AMBIGUOUS_MATCH, and nothing is clicked",
    many.status === 400 && many.body.steps[1]?.error?.code === "AMBIGUOUS_MATCH",
    many.body.text,
  );
  const none = await run("click --find Nothing-like-this", t);
  ok("--find with no match is 404 NO_MATCH", none.status === 404, none.body.text);

  // ---- a link the page opens in a new tab: owned by the agent, the person's window untouched ----
  const mark = (await api("GET", "/status")).body.browsers[0].head;
  const terms = await run(`click ${ref("Terms")}`, t);
  ok("clicking a target=_blank link succeeds", terms.status === 200, terms.body.text);
  await sleep(300);
  ok(
    "the new-tab guard opens the link behind and says so",
    /opened .*\/terms behind, in t\d+/.test(terms.body.steps[0]?.result ?? ""),
    terms.body.text,
  );
  const created = (await facts(mark)).filter((f) => f.k === "tab.created");
  ok(
    "one tab opened, by booey (no opener: the page never opened it)",
    created.length === 1 && created[0].opener === undefined,
    JSON.stringify(created),
  );
  const status = (await api("GET", "/status")).body.browsers[0];
  ok(
    "the background tab is the agent's",
    status.tabs.some((x) => /\/terms/.test(x.url)),
    JSON.stringify(status.tabs),
  );
  const agentWin = (await windows()).find((w) => w.tabs.some((x) => x.url.endsWith("/terms")));
  ok(
    "the agent window keeps the agent's tab in front",
    agentWin?.tabs.find((x) => x.active)?.url.endsWith("/shop"),
    JSON.stringify(agentWin),
  );

  // ---- a GET form with target=_blank: opened behind like a link ----
  {
    const s = (await run(`open ${site}/search`)).body.tab;
    const front = async () =>
      (await windows())
        .find((w) => w.tabs.some((x) => x.url.endsWith("/search")))
        ?.tabs.find((x) => x.active)?.url;
    const behind = (r) =>
      / opened (\S+) behind, in t\d+/.exec(r.body.steps.at(-1)?.result ?? "")?.[1];
    const before = await front();
    const clicked = await run("fill --find Query shoes\nclick --find Search --role button", s);
    ok(
      "a GET form with target=_blank: the guard opens its URL behind (fields, hidden ones, not the shadowing name)",
      behind(clicked) === `${site}/results?q=shoes&lang=en&action=shadowed`,
      clicked.body.text,
    );
    ok(
      "…and nothing needed a repair: the agent window's front tab is the one it was",
      !clicked.body.steps.some((x) => x.repaired) && (await front()) === before,
      `${clicked.body.text} front=${await front()} before=${before}`,
    );
    const entered = await run("fill --find Query boots\npress Enter", s);
    ok(
      "Enter in the form's field (implicit submission) opens behind too",
      behind(entered) === `${site}/results?q=boots&lang=en&action=shadowed` &&
        !entered.body.steps.some((x) => x.repaired),
      entered.body.text,
    );
    const handled = await run('click --find Handled\nexpect text "handled"', s);
    ok(
      "a form the page handles itself is left alone",
      handled.status === 200 && !behind({ body: { steps: handled.body.steps.slice(0, 1) } }),
      handled.body.text,
    );
    for (const x of (await api("GET", "/status")).body.browsers[0].tabs)
      if (/\/(search|results)/.test(x.url)) await run("close", x.handle);
  }
  const focusFacts = (await facts(mark)).filter(
    (f) => f.k === "window.focused" || f.k === "tab.activated",
  );
  ok(
    "no window took focus and no tab was activated",
    focusFacts.length === 0,
    JSON.stringify(focusFacts),
  );

  const mark2 = (await api("GET", "/status")).body.browsers[0].head;
  const spa = await run(`click ${ref("Routed")}\nexpect text routed`, t);
  ok(
    "a link the page handles itself is left to the page",
    spa.status === 200 && !/opened/.test(spa.body.text),
    spa.body.text,
  );
  ok("...and opens no tab", (await facts(mark2)).filter((f) => f.k === "tab.created").length === 0);

  const up = await run(`click ${ref("Upload")}`, t);
  ok(
    "a file input opens no dialog; the receipt says a chooser opened",
    /file chooser opened \(selectSingle/.test(up.body.steps[0]?.result ?? ""),
    up.body.text,
  );
  const w2 = await windows();
  ok(
    "the person's window still shows their tab",
    w2
      .find((w) => w.id === personWindow)
      ?.tabs.find((x) => x.active)
      ?.url.endsWith("/next"),
    JSON.stringify(w2),
  );

  // ---- refs fail closed across a navigation ----
  const next = await run(`click ${ref("Next page")}`, t);
  ok(
    "a link click reports navigated →",
    /navigated → .*\/next/.test(next.body.steps[0]?.result ?? ""),
    next.body.text,
  );
  const stale = await run(`click ${ref("Add to cart")}`, t);
  ok(
    "a ref from before the navigation is 409 STALE_REF",
    stale.status === 409 && stale.body.steps[0]?.error?.code === "STALE_REF",
    stale.body.text,
  );
  const never = await run("click e99999", t);
  ok("a ref no snapshot showed is 404 UNKNOWN_REF", never.status === 404, never.body.text);

  // ---- page actions: fill, type, select, check, hover, press, scroll ----
  const formTab = (await run(`open ${site}/form`)).body.tab;
  const formPage = () => ctx.pages().find((p) => p.url().endsWith("/form"));
  const actions = [];
  const act = async (script) => {
    const r = await run(script, formTab);
    actions.push(r);
    return r;
  };
  await act('fill --find Email a@b.example\nfind Notes\ntype $_ " there"');
  ok(
    "fill --find replaces the value; type $_ adds to what is there",
    (await formPage().evaluate(() => [email.value, notes.value].join("|"))) ===
      "a@b.example|hi there",
    `${await formPage().evaluate(() => [email.value, notes.value].join("|"))}\n${actions.at(-1).body.text}`,
  );
  await act("select --find Size Medium");
  ok("select picks the option by its label", (await formPage().evaluate(() => size.value)) === "m");
  const checked = await act("check --find Subscribe\ncheck --find Subscribe");
  ok(
    "check clicks once; checking again skips the click (--unless)",
    (await formPage().evaluate(() => sub.checked)) &&
      /^e\d+ quiet$/.test(checked.body.steps[0]?.result ?? "") &&
      /skipped pointer \(--unless\)$/.test(checked.body.steps[1]?.result ?? ""),
    checked.body.text,
  );
  await act("uncheck --find Subscribe");
  ok("uncheck clears it", (await formPage().evaluate(() => sub.checked)) === false);
  await act('hover --find "Hover me"');
  ok(
    "hover moves the pointer over it",
    (await formPage().evaluate(() => result.textContent)) === "hovered",
    `${await formPage().evaluate(() => [result.textContent, document.activeElement?.id, document.hasFocus()].join(" "))} ${actions.at(-1).body.text}`,
  );
  await act("press x");
  ok(
    "press sends the key to the page",
    (await formPage().evaluate(() => result.textContent)) === "pressed x",
    `${await formPage().evaluate(() => [result.textContent, document.activeElement?.id, document.hasFocus()].join(" "))} ${actions.at(-1).body.text}`,
  );
  await formPage().focus("#tlink");
  const enter = await act("press Enter");
  ok(
    "Enter on a focused target=_blank link: the guard opens it behind",
    / opened .*\/terms behind, in t\d+/.test(enter.body.steps[0]?.result ?? ""),
    enter.body.text,
  );
  await act("scroll down");
  ok(
    "scroll down scrolls the page a viewport",
    (await formPage().evaluate(() => scrollY === innerHeight)) === true,
  );
  ok(
    "every action succeeded and none needed a repair (the person was not disturbed)",
    actions.every((r) => r.status === 200 && !r.body.steps.some((x) => x.repaired)),
    actions.map((r) => r.body.text).join("\n"),
  );

  // ---- measured Chrome behaviour, each checked here (docs/design.md §11) ----
  const refIn = (text, re) => text?.match(re)?.[1];
  const idOf = (h) => daemon.byHandle(h)?.tab;
  const until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn().catch(() => null);
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(50);
    }
  };
  // Playwright, the harness's own CDP client, dismisses every dialog nobody
  // listens for; a listener that does nothing leaves it to booey.
  ctx.on("dialog", () => {});

  const tw = await run(`open ${site}/twin\nsnap --all`);
  const twTab = tw.body.tab;
  const twText = tw.body.steps[1]?.result ?? "";
  const twPage = () => ctx.pages().find((p) => p.url().endsWith("/twin"));
  /** The texts of the buttons clicked since the last call. */
  const clicked = () =>
    twPage().evaluate(() =>
      [...document.querySelectorAll("[data-clicked]")].map((x) => {
        delete x.dataset.clicked;
        return x.textContent;
      }),
    );
  const [refB, refDeep, refUnder] = ["Add B", "Deep", "Under"].map((n) =>
    refIn(twText, new RegExp(`(e\\d+) button "${n}"`)),
  );
  ok("snap --all shows every button, below the fold too", refB && refDeep && refUnder, twText);

  const bogus = await run("cdp Bogus.enable", twTab);
  ok(
    "a CDP method Chrome refuses is 422 CDP_ERROR, with Chrome's reason parsed out",
    bogus.status === 422 &&
      bogus.body.steps[0]?.error?.code === "CDP_ERROR" &&
      /Bogus\.enable.*wasn't found/.test(bogus.body.steps[0]?.error?.message ?? ""),
    bogus.body.text,
  );
  await run(
    `eval document.getElementById("list").insertAdjacentHTML("afterbegin", '<li><button onclick="this.dataset.clicked=1">Add B</button></li>')`,
    twTab,
  );
  await run(`click ${refB}`, twTab);
  const second = await twPage().evaluate(
    () => document.querySelector("#list li:nth-child(2) button").dataset.clicked,
  );
  ok(
    "an identical twin inserted above: the ref still clicks the original",
    second === "1" && JSON.stringify(await clicked()) === '["Add B"]',
  );
  await run(`click ${refDeep}`, twTab);
  ok("a button below the fold is scrolled to and clicked", (await clicked())[0] === "Deep");
  await run(
    `eval document.body.insertAdjacentHTML("beforeend", '<div id=cover style="position:fixed;inset:0"></div>')`,
    twTab,
  );
  const covered = await run(`click ${refUnder}`, twTab);
  ok(
    "a covered element is 409 NOT_INTERACTABLE, naming the cover",
    covered.status === 409 &&
      covered.body.steps[0]?.error?.code === "NOT_INTERACTABLE" &&
      /div#cover/.test(covered.body.steps[0]?.error?.message ?? ""),
    covered.body.text,
  );
  ok("...and is never clicked", (await clicked()).length === 0);
  await run('eval document.getElementById("cover").remove()', twTab);

  // backendNodeIds outlive a debugger session (measured): after a detach (the
  // person's pause and resume), the next use attaches again and a ref of the same
  // document still clicks.
  await worker().evaluate(() => setPaused(true));
  await until(async () =>
    (await facts()).some((f) => f.k === "debugger.detached" && f.tab === idOf(twTab)),
  );
  await worker().evaluate(() => setPaused(false));
  await sleep(200);
  const reattached = await run(`click ${refB}`, twTab);
  ok(
    "after a detach, the next use attaches again and a ref of the same document still clicks",
    reattached.status === 200 && (await clicked())[0] === "Add B",
    reattached.body.text,
  );

  // "Another debugger is already attached" is our own session: one the worker
  // does not know about (attached behind its back here) is probed and taken back.
  await worker().evaluate(() => setPaused(true));
  await sleep(200);
  await worker().evaluate(() => setPaused(false));
  await sleep(200);
  const direct = await worker().evaluate(
    (id) =>
      new Promise((r) =>
        chrome.debugger.attach({ tabId: id }, "1.3", () =>
          r(chrome.runtime.lastError?.message ?? "ok"),
        ),
      ),
    idOf(twTab),
  );
  ok("a session attached behind the worker's back", direct === "ok", direct);
  const adopted = await run("call document.title --read --as string", twTab);
  ok(
    "the next use takes our own session back: no DEBUGGER_BUSY",
    adopted.status === 200 && adopted.body.steps[0]?.result === "twin",
    adopted.body.text,
  );

  // A service worker restart: Chrome keeps the extension's debugger sessions
  // (measured); the new worker finds them by probing and reports them in hello,
  // and the daemon keeps the attachment and its refs.
  await worker().evaluate(() => {
    globalThis.beforeRestart = true;
  });
  const swMark = (await api("GET", "/status")).body.browsers[0].head;
  const sw = await ctx.newCDPSession(twPage());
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
  const relinked = await until(async () => {
    const since = await facts(swMark);
    return since.some((f) => f.k === "link.down") && since.some((f) => f.k === "link.up");
  }, 15000);
  ok("the restarted worker says hello again", !!relinked);
  const fresh = await until(() =>
    worker()
      .evaluate((id) => [globalThis.beforeRestart === undefined, attachedTabs.has(id)], idOf(twTab))
      .then((x) => (x[0] ? x : null)),
  );
  ok(
    "the worker really restarted, and found our session again by probing",
    JSON.stringify(fresh) === "[true,true]",
    JSON.stringify(fresh),
  );
  ok(
    "...and the daemon kept the attachment",
    !(await facts(swMark)).some((f) => f.k === "debugger.detached" && f.tab === idOf(twTab)),
  );
  const afterSw = await run(`click ${refB}`, twTab);
  ok(
    "...and a ref from before the restart still clicks",
    afterSw.status === 200 && (await clicked())[0] === "Add B",
    afterSw.body.text,
  );
  const reloaded = await run("reload", twTab);
  ok(
    "...and its events flow again: reload reports navigated →",
    /navigated → .*\/twin/.test(reloaded.body.steps[0]?.result ?? ""),
    reloaded.body.text,
  );

  // ---- page functions and raw CDP ----
  const thrown = await run('eval throw new Error("boom")', twTab);
  ok(
    "eval that throws is 422 PAGE_ERROR with the exception text",
    thrown.status === 422 &&
      thrown.body.steps[0]?.error?.code === "PAGE_ERROR" &&
      /^\(eval:1\) Error: boom/.test(thrown.body.steps[0].error.message),
    thrown.body.text,
  );
  const rawEval = await run('cdp Runtime.evaluate {"expression":"throw 1"}', twTab);
  ok(
    "raw cdp Runtime.evaluate keeps exceptionDetails in a success",
    rawEval.status === 200 && /exceptionDetails/.test(rawEval.body.steps[0]?.result ?? ""),
    rawEval.body.text,
  );

  // ---- settle: the Page.enable barrier brings in a navigation the click requested ----
  const nav = (await run(`open ${site}/nav`)).body.tab;
  const navRef = async (name) =>
    refIn(
      (await run(`goto ${site}/nav\nsnap`, nav)).body.steps[1]?.result,
      new RegExp(`(e\\d+) (?:button|link) "${name}"`),
    );
  for (const [name, want] of [
    ["To the shop", /navigated → .*\/shop(,|$)/],
    ["Form GET", /navigated → .*\/shop\?/],
    ["Form POST", /navigated → .*\/shop(,|$)/],
    ["Assign location", /navigated → .*\/shop(,|$)/],
  ]) {
    const r = await run(`click ${await navRef(name)}`, nav);
    ok(
      `a click on "${name}" reports navigated →`,
      want.test(r.body.steps[0]?.result ?? ""),
      r.body.text,
    );
  }
  {
    const ref = await navRef("Plain");
    const t0 = Date.now();
    const r = await run(`click ${ref}`, nav);
    ok(
      `a click that requested no navigation pays no 150ms grace (${Date.now() - t0}ms)`,
      r.body.steps[0]?.result === "quiet" && Date.now() - t0 < 240,
      r.body.text,
    );
  }
  {
    const ref = await navRef("Alert");
    const t0 = Date.now();
    const r = await run(`click ${ref}\naccept\ngettext ${ref}`, nav);
    ok(
      "a click that opens an alert returns at once with the dialog in its receipt",
      /dialog open \(alert: hi there\)/.test(r.body.steps[0]?.result ?? "") &&
        Date.now() - t0 < 3000,
      r.body.text,
    );
    ok(
      "accept answers it, and the page runs on",
      r.status === 200 && r.body.steps[2]?.result === "alerted",
      r.body.text,
    );
  }

  // ---- expect on a real page: one observer in the page, no polling ----
  await run(`goto ${site}/nav`, nav);
  const late = await run(
    'eval setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<p id=late>late text</p>"), 300), 1\nexpect text "late text"',
    nav,
  );
  ok(
    "expect text holds when the text appears (300ms later)",
    /^held after \d+ms$/.test(late.body.steps[1]?.result ?? ""),
    late.body.text,
  );
  const gone = await run(
    'eval setTimeout(() => document.getElementById("late").remove(), 200), 1\nexpect not text "late text"',
    nav,
  );
  ok(
    "expect not text holds when it leaves (200ms later)",
    /^held after/.test(gone.body.steps[1]?.result ?? ""),
    gone.body.text,
  );
  const hidden = await run(
    'eval document.body.insertAdjacentHTML("beforeend", "<p style=display:none>secret words</p>"), 1\nexpect text "secret words" --within 400',
    nav,
  );
  ok(
    "hidden text never counts (rendered text): 422 EXPECT_FAILED",
    hidden.status === 422 && hidden.body.steps[1]?.error?.code === "EXPECT_FAILED",
    hidden.body.text,
  );
  const across = await run(
    'eval setTimeout(() => { location.href = "/nav" }, 200), 1\nexpect text "To the shop" --within 3000',
    nav,
  );
  ok(
    "expect text arms again in the next document after a navigation",
    across.status === 200,
    across.body.text,
  );
  {
    const ref = await navRef("Plain");
    const r = await run(
      `eval (() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "Plain"); b.style.visibility = "hidden"; setTimeout(() => { b.style.visibility = "" }, 250); return 1 })()\nexpect ${ref} visible`,
      nav,
    );
    ok(
      "expect <ref> visible holds when its element shows again",
      /^held after/.test(r.body.steps[1]?.result ?? ""),
      r.body.text,
    );
    const v = await run(
      `eval setTimeout(() => { document.getElementById("q").value = "typed" ; document.getElementById("q").dispatchEvent(new Event("input")) }, 200), 1\nfind Query\nexpect $2 value typed`,
      nav,
    );
    ok(
      "expect value holds on an input event (no DOM mutation)",
      /^held after/.test(v.body.steps[2]?.result ?? ""),
      v.body.text,
    );
  }

  // ---- query: requests and bodies ----
  {
    const r = await run(
      `goto ${site}/nav\nfind Fetch\nclick $2\nexpect response /api\\/r3/\nquery requests /api/ --bodies`,
      nav,
    );
    const rows = JSON.parse(r.body.steps[4]?.result ?? "[]");
    ok(
      "query requests --bodies: this document's responses with their bodies",
      rows.filter((x) => /"n":"r\d"/.test(x.body ?? "")).length === 3,
      r.body.text,
    );
    const body = await run(`query body ${rows.at(-1)?.id}`, nav);
    ok(
      "query body <id> is that response's body",
      /"n":"r/.test(body.body.steps[0]?.result ?? ""),
      body.body.text,
    );
    const later = await run(`goto ${site}/nav\nquery requests /api/ --bodies`, nav);
    const old = JSON.parse(later.body.steps[1]?.result ?? "[]");
    ok(
      "...and says so for an earlier document's, whose bodies Chrome dropped",
      old.length >= 3 && old.slice(0, 3).every((x) => /^\(no body/.test(x.body ?? "")),
      later.body.text,
    );
  }

  // ---- a cross-site frame: its own renderer, its own session ----
  {
    const oo = (await run(`open ${site}/oopif.html`)).body.tab;
    let last = "";
    const sendRef = await until(async () => {
      last = (await run("snap", oo)).body.steps[0]?.result ?? "";
      return refIn(last, /(f\d+e\d+) button "Send feedback"/);
    });
    ok("the cross-site frame's button gets a frame ref", !!sendRef, last);
    const frame = sendRef ? /^(f\d+)/.exec(sendRef)[1] : "f1";
    const where = await run(
      `cdp Runtime.evaluate {"expression":"location.href","returnByValue":true} --frame ${frame}`,
      oo,
    );
    ok(
      "cdp --frame evaluates in the out-of-process frame",
      where.body.steps[0]?.result?.includes(
        `localhost:${fixtures.address().port}/oopif-frame.html`,
      ),
      where.body.text,
    );
    const hit = await run(
      `click ${sendRef}\ncdp Runtime.evaluate {"expression":"window.clicks","returnByValue":true} --frame ${frame}`,
      oo,
    );
    ok(
      "...where a frame-ref click landed",
      /"value":1/.test(hit.body.steps[1]?.result ?? ""),
      hit.body.text,
    );
    await run("close", oo);
  }

  // ---- names: the daemon's, against Chrome's own AX names on this Chromium ----
  {
    const named = (await run(`open ${site}/aria.html`)).body.tab;
    const misses = [];
    let compared = 0;
    const namesOf = (text) =>
      new Map(
        [...(text ?? "").matchAll(/^\s*((?:f\d+)?e\d+) (\S+)(?: ("(?:[^"\\]|\\.)*"))?/gm)].map(
          (m) => [m[1], m[3] ?? ""],
        ),
      );
    for (const path of ["/aria.html", "/shop.html", "/twins.html"]) {
      const r = await run(`goto ${site}${path}\nsnap --all\nsnap --all --ax`, named);
      const [ours, ax] = [1, 2].map((i) => namesOf(r.body.steps[i]?.result));
      ok(
        `contract: ${path} shows the same refs with and without --ax (${ours.size})`,
        ours.size > 0 && ours.size === ax.size && [...ours.keys()].every((k) => ax.has(k)),
        `${ours.size} vs ${ax.size}`,
      );
      for (const [ref, name] of ours) {
        if (!ax.has(ref)) continue;
        compared++;
        if (ax.get(ref) !== name) misses.push(`${path} ${ref} ax=${ax.get(ref)} ours=${name}`);
      }
    }
    ok(
      `contract: derived names equal Chrome's AX names (${compared} refs, ${ctx.browser()?.version() ?? ""})`,
      compared > 50 && misses.length === 0,
      `\n    ${misses.join("\n    ")}`,
    );
    const found = await run(
      `goto ${site}/aria.html\nfill --find "Display name" Grace\ncheck --find Weekly --role radio\neval [document.getElementById("name").value, document.querySelectorAll("input[type=radio]")[1].checked]`,
      named,
    );
    ok(
      "fill --find and check --find act on the one match",
      found.status === 200 && /^\["Grace",true\]/.test(found.body.steps[3]?.result ?? ""),
      found.body.text,
    );
    const several = await run("click --find Delete --role button", named);
    ok(
      "click --find matching two buttons is AMBIGUOUS_MATCH, listing both",
      several.body.steps[0]?.error?.code === "AMBIGUOUS_MATCH" &&
        /button "Delete"/.test(several.body.text) &&
        /button "Delete project"/.test(several.body.text),
      several.body.text,
    );
    await run("close", named);
  }

  // ---- ANSWERS_DURING_DIALOG, measured, not believed ----
  // With an alert open, each candidate goes through the extension's own debugger
  // session (past the daemon's DIALOG_OPEN guard) and answers within PROBE_MS or
  // not; an error answer counts as an answer. The measured set must equal the
  // table, so a Chrome that changed fails and prints the table it needs.
  {
    const probe = (await run(`open ${site}/nav\nsnap`)).body;
    const pTab = probe.tab;
    const pid = idOf(pTab);
    const alRef = refIn(probe.steps[1]?.result, /(e\d+) button "Alert"/);
    const pin = (await facts())
      .filter((f) => f.k === "snap" && f.tab === pid)
      .flatMap((f) => f.refs)
      .find((r) => r.ref === alRef);
    const node = pin?.node;
    const PROBE_MS = 1500;
    const send = (method, params) =>
      worker().evaluate(
        ([id, m, p, ms]) =>
          new Promise((res) => {
            const t = setTimeout(() => res(false), ms);
            chrome.debugger.sendCommand({ tabId: id }, m, p, () => {
              clearTimeout(t);
              void chrome.runtime.lastError;
              res(true);
            });
          }),
        [pid, method, params, PROBE_MS],
      );
    const dialogOpen = async () =>
      JSON.parse((await run("query dialog", pTab)).body.steps[0]?.result ?? "null");
    const openAlert = async () => {
      await run('eval setTimeout(() => alert("probe"), 0), 1', pTab);
      return !!(await until(dialogOpen));
    };
    const closeAlert = async () => {
      if (await dialogOpen()) await send("Page.handleJavaScriptDialog", { accept: true });
      await until(async () => !(await dialogOpen()));
    };
    const tree = await worker().evaluate(
      (id) =>
        new Promise((r) => chrome.debugger.sendCommand({ tabId: id }, "Page.getFrameTree", {}, r)),
      pid,
    );
    const leaveOpen = {
      "Browser.getVersion": {},
      "DOM.describeNode": { backendNodeId: node },
      "DOM.focus": { backendNodeId: node },
      "DOM.getBoxModel": { backendNodeId: node },
      "DOM.getContentQuads": { backendNodeId: node },
      "DOM.getDocument": { depth: 0 },
      "DOM.getFrameOwner": { frameId: tree?.frameTree?.frame?.id },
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
    const closing = {
      "Page.handleJavaScriptDialog": async () => ({ accept: true }),
      "Page.navigate": async () => ({ url: `${site}/nav` }),
      "Page.reload": async () => ({}),
      "Page.navigateToHistoryEntry": async () => {
        const h = await worker().evaluate(
          (id) =>
            new Promise((r) =>
              chrome.debugger.sendCommand({ tabId: id }, "Page.getNavigationHistory", {}, r),
            ),
          pid,
        );
        return { entryId: h.entries[Math.max(0, h.currentIndex - 1)].id };
      },
    };
    const measured = new Set();
    const opened = [await openAlert()];
    const got = await Promise.all(Object.entries(leaveOpen).map(([m, p]) => send(m, p)));
    for (const [i, m] of Object.keys(leaveOpen).entries()) if (got[i]) measured.add(m);
    await closeAlert();
    for (const [m, params] of Object.entries(closing)) {
      opened.push(await openAlert());
      if (await send(m, await params())) measured.add(m);
      await closeAlert();
    }
    const probed = new Set([...Object.keys(leaveOpen), ...Object.keys(closing)]);
    const want = [...measured].sort();
    ok("dialog probe: every alert opened", opened.every(Boolean), JSON.stringify(opened));
    ok(
      "dialog probe: every ANSWERS_DURING_DIALOG entry is probed",
      [...ANSWERS_DURING_DIALOG].every((m) => probed.has(m)),
    );
    ok(
      "dialog probe: what Chrome answers while an alert is open is ANSWERS_DURING_DIALOG",
      JSON.stringify(want) === JSON.stringify([...ANSWERS_DURING_DIALOG].sort()),
      `Chrome ${ctx.browser()?.version() ?? ""} answers: new Set(${JSON.stringify(want)})`,
    );
    await run("close", pTab);
  }

  // ---- the toolbar button: each link state loads its icons, badge and title ----
  {
    const looks = await worker().evaluate(async () => {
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
      "each link state's icons load, with its badge and title",
      looks.stopped?.badge === "!" &&
        /reload this extension/.test(looks.stopped.title) &&
        looks.down?.badge === "" &&
        /no daemon/.test(looks.down.title) &&
        /connected to the daemon/.test(looks.up?.title),
      JSON.stringify(looks),
    );
  }

  // ---- the SDK's wire: args, values, lib, cursors, leases, cancellation ----
  {
    const post = (body) => api("POST", "/run", body);
    const tricky = 'a"b\nclick e1 # not a line';
    const bound = await post({
      tab: nav,
      script: `goto ${site}/nav\nfind $label\nfill $2 $text\ngetvalue $2`,
      args: { label: "Notes", text: tricky },
    });
    ok(
      "args are bound as values: a quote, a newline and a # stay text, never script",
      bound.status === 200 &&
        bound.body.steps.length === 4 &&
        bound.body.steps[3]?.value === tricky,
      bound.body.text,
    );
    ok(
      "each line's value is data: a find's refs, a read's string",
      Array.isArray(bound.body.steps[1]?.value) && /^e\d+$/.test(bound.body.steps[1].value[0]),
      JSON.stringify(bound.body.steps[1]),
    );
    const flagArg = await post({
      tab: nav,
      script: "click --find $name\nexpect text $want",
      args: { name: "Plain", want: "To the shop" },
    });
    ok(
      "an argument works as a flag's value and in an expect predicate",
      flagArg.status === 200,
      flagArg.body.text,
    );
    const badArg = await post({ tab: nav, script: "snap", args: { "1x": 1, r: { ref: "nope" } } });
    ok(
      "a bad argument is 400 BAD_SCRIPT naming it",
      badArg.status === 400 &&
        /args\.1x/.test(badArg.body.error) &&
        /args\.r/.test(badArg.body.error),
      badArg.body.error,
    );

    const lib = [{ name: "site.booey", text: 'def alert\n  click --find "Alert"\n  accept\n' }];
    const withLib = await post({ tab: nav, script: `goto ${site}/nav\nalert`, lib });
    ok("a def from the caller's lib runs", withLib.status === 200, withLib.body.text);
    const shadow = await post({
      tab: nav,
      script: "snap",
      lib: [{ name: "site.booey", text: "def click el:ref\n  pointer $el down\n" }],
    });
    ok(
      "a lib cannot shadow a shipped definition, and says which file",
      shadow.status === 400 && /site\.booey: click is a shipped definition/.test(shadow.body.error),
      shadow.body.error,
    );

    // The window an event expect looks at spans calls: the next call passes `since`.
    const clickOnly = await post({ tab: nav, script: `goto ${site}/nav\nclick --find Fetch` });
    const fresh = await post({ tab: nav, script: "expect response /api\\/r3/ --within 300" });
    ok(
      "without since, a new call's window starts at the call (the response is not in it)",
      fresh.status === 422 && fresh.body.steps[0]?.error?.code === "EXPECT_FAILED",
      fresh.body.text,
    );
    const carried = await post({
      tab: nav,
      script: "expect response /api\\/r3/",
      since: clickOnly.body.mark,
    });
    ok(
      "with the previous call's mark as since, the click's response is in the window",
      carried.status === 200 && /^held at once: 200/.test(carried.body.steps[0]?.result ?? ""),
      carried.body.text,
    );
    const stale = await post({ tab: nav, script: "snap", since: "deadbeef.1" });
    ok(
      "a cursor from another daemon process is 409 DAEMON_RESTARTED",
      stale.status === 409 && stale.body.code === "DAEMON_RESTARTED",
      JSON.stringify(stale.body),
    );
    const reset = await api("GET", "/log?since=deadbeef.5&limit=3");
    ok(
      "GET /log with another process's cursor reads from the start, reset",
      reset.body.reset === true && reset.body.facts[0]?.seq === 1 && /\.\d+$/.test(reset.body.head),
      JSON.stringify(reset.body).slice(0, 200),
    );

    // A lease holds a tab across calls; another caller waits, then TAB_BUSY.
    const held = await post({ tab: nav, lease: true, script: "" });
    const id = held.body.lease?.id;
    ok(
      "lease: true takes a lease on the tab",
      held.status === 200 && !!id,
      JSON.stringify(held.body),
    );
    const inside = await post({ tab: nav, lease: id, script: "snap" });
    ok("a run inside the lease goes at once", inside.status === 200, inside.body.text);
    const t1 = Date.now();
    const busy = await post({ tab: nav, script: "snap" });
    ok(
      `another caller waits, then 409 TAB_BUSY (${Date.now() - t1}ms)`,
      busy.status === 409 &&
        busy.body.steps[0]?.error?.code === "TAB_BUSY" &&
        Date.now() - t1 >= 1400,
      busy.body.text,
    );
    const t2 = Date.now();
    const waiting = post({ tab: nav, script: "snap" });
    await sleep(300);
    await post({ lease: id, release: true, script: "" });
    const after = await waiting;
    ok(
      "...and goes once the lease is released",
      after.status === 200 && Date.now() - t2 >= 280,
      `${Date.now() - t2}ms ${after.body.text?.slice(0, 80)}`,
    );
    const gone = await post({ tab: nav, lease: id, script: "snap" });
    ok(
      "a released lease is 404 UNKNOWN_LEASE",
      gone.status === 404 && gone.body.code === "UNKNOWN_LEASE",
    );
    const short = await post({ tab: nav, lease: true, leaseMs: 300, script: "" });
    await sleep(600);
    const t3 = Date.now();
    const free = await post({ tab: nav, script: "snap" });
    ok(
      "a lease nobody uses ends after its TTL (a crashed caller holds nothing)",
      free.status === 200 && Date.now() - t3 < 1000 && !!short.body.lease,
      `${Date.now() - t3}ms`,
    );

    // The caller going away: the run stops at the next line, never mid-dispatch.
    const ac = new AbortController();
    const cancelled = fetch(`http://127.0.0.1:${port}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tab: nav,
        script: 'eval new Promise((r) => setTimeout(() => r("slept"), 600))\nsnap --all',
      }),
      signal: ac.signal,
    }).catch(() => null);
    await sleep(150);
    ac.abort();
    await cancelled;
    await sleep(900);
    const steps = (await facts()).filter((f) => f.k === "step");
    const first = steps.findLast((f) => f.text.startsWith("eval new Promise"));
    const later = steps.filter((f) => f.run === first?.run);
    ok(
      "a caller that went away: the line in flight ends, the next never starts",
      later.some((f) => f.phase === "end" && f.ok) && !later.some((f) => f.text === "snap --all"),
      JSON.stringify(later),
    );
  }

  // ---- the typed client (clients/ts) on the same daemon ----
  {
    const { booey, byText, Ref, BooeyError } = await import("../clients/ts/index.ts");
    const c = booey({ port, autoStart: false });
    const t = await c.open(`${site}/nav`);
    ok("sdk: open gives a Tab with its handle", /^t\d+$/.test(t.handle), t.handle);
    const refs = await t.find("Query");
    ok(
      "sdk: find gives Ref objects",
      refs.length === 1 && refs[0] instanceof Ref && /^e\d+$/.test(refs[0].id),
      JSON.stringify(refs),
    );
    await t.fill(refs[0], "hello");
    ok("sdk: a read gives its string", (await t.getvalue(byText("Query"))) === "hello");
    const tricky = 'x" --find Alert\nclick e1';
    await t.run`fill --find ${"Notes"} ${tricky}`;
    ok(
      "sdk: a tagged template binds every ${} as an argument, never as text",
      (await t.getvalue(byText("Notes"))) === tricky,
    );
    await t.click(byText("Fetch"));
    const held = await t.expect`response ${/api\/r3/}`.catch((e) => e.message);
    ok(
      "sdk: an expect in the next call still sees the click's response (since carried)",
      /^held at once: 200/.test(held),
      held,
    );
    const { v, n } = await t.batch((b) => {
      const q = b.find("Query");
      b.fill(q, "batched");
      return { v: b.getvalue(q), n: b.eval("1 + 2") };
    });
    ok(
      "sdk: a batch hands back its lines' values by name",
      v === "batched" && n === 3,
      `${v} ${n}`,
    );
    ok(
      "sdk: call passes its arguments by value",
      (await t.call("(a, b) => a + b", { args: [2, "3"] })) === "23",
    );
    ok("sdk: query url", String(await t.query("url")).endsWith("/nav"));
    const err = await t.click(byText("Nope")).catch((e) => e);
    ok(
      "sdk: a failed line throws one BooeyError with the code, the status and the run",
      err instanceof BooeyError && err.code === "NO_MATCH" && err.status === 404 && !!err.run,
      `${err?.code} ${err?.status} ${err?.message}`,
    );

    // hold: a lease for the length of a function; another caller waits, then TAB_BUSY.
    const other = booey({ port, autoStart: false });
    const busy = await t.hold(async (h) => {
      await h.snap();
      return (await other.tab(t.handle)).snap().catch((e) => e);
    });
    ok(
      "sdk: hold keeps another caller out (409 TAB_BUSY)",
      busy instanceof BooeyError && busy.code === "TAB_BUSY",
      String(busy?.message ?? busy).slice(0, 120),
    );
    const after = await (await other.tab(t.handle)).snap().then(
      () => "ok",
      (e) => e.code,
    );
    ok("sdk: ...and lets go when the function ends", after === "ok", after);

    // log(): the facts, long-polled, from a cursor on.
    const ac = new AbortController();
    const { browsers } = await c.status();
    const seen = (async () => {
      for await (const f of c.log({ since: browsers[0].head, signal: ac.signal }))
        if (f.k === "snap") return f;
    })().catch(() => null);
    await t.snap();
    const fact = await Promise.race([seen, sleep(3000).then(() => null)]);
    ac.abort();
    ok("sdk: log() yields the next fact as it lands", fact?.k === "snap", JSON.stringify(fact));
    await t.close();
  }

  // ---- the CLI: each call a process, the event window carried per tab ----
  {
    /** The CLI, not blocking this process: the daemon under test lives in it. */
    const cli = (...args) =>
      new Promise((res) => {
        const p = spawn(process.execPath, [
          resolve(HERE, "../cli/booey.ts"),
          "--port",
          String(port),
          ...args,
        ]);
        let stdout = "";
        p.stdout.on("data", (d) => {
          stdout += d;
        });
        p.stderr.on("data", (d) => {
          stdout += d;
        });
        p.on("exit", (status) => res({ status, stdout }));
      });
    const marks = `/tmp/booey-${port}.marks.json`;
    const opened = await cli("run", `open ${site}/nav`);
    const h = /→ (t\d+)/.exec(opened.stdout)?.[1];
    ok("cli: open names its tab", opened.status === 0 && !!h, opened.stdout);
    await cli("-t", h, "click", "--find", "Fetch");
    const next = await cli("-t", h, "expect", "response", "/api\\/r3/");
    ok(
      "cli: an expect in the next call sees the previous call's request (its mark kept per tab)",
      next.status === 0 && next.stdout.includes("held at once: 200"),
      next.stdout,
    );
    writeFileSync(marks, JSON.stringify({ [h]: "deadbeef.5" }));
    const restarted = await cli("-t", h, "snap");
    ok(
      "cli: a kept mark from an earlier daemon is dropped, and the call runs",
      restarted.status === 0 && JSON.parse(readFileSync(marks, "utf8"))[h] !== "deadbeef.5",
      restarted.stdout.slice(0, 200),
    );
    await cli("-t", h, "close");
    rmSync(marks, { force: true });
  }

  // ---- the log ----
  const all = await facts();
  const kinds = new Set(all.map((f) => f.k));
  ok(
    "the log holds Chrome's facts, the link's and booey's own",
    ["link.up", "cdp", "tab.created", "owned", "attached", "snap", "step"].every((k) =>
      kinds.has(k),
    ),
    [...kinds].join(","),
  );
  ok(
    "seqs are 1, 2, 3, ... with no gap",
    all.every((f, i) => f.seq === i + 1),
  );
  const t0 = Date.now();
  const head = (await api("GET", "/status")).body.browsers[0].head;
  setTimeout(() => void run("snap", t), 100);
  const polled = await api("GET", `/log?since=${head}&wait=5000`);
  ok(
    "GET /log?wait= answers when the next fact lands",
    polled.body.facts.length > 0 && Date.now() - t0 < 1000,
    `${Date.now() - t0}ms`,
  );

  const bad = await run("snap\nfrobnicate e1\nclick $5", t);
  ok(
    "a script with problems is 400 BAD_SCRIPT, every line's, and nothing runs",
    bad.status === 400 &&
      /line 2:1: unknown command frobnicate/.test(bad.body.error) &&
      /line 3:7: \$5/.test(bad.body.error),
    JSON.stringify(bad.body),
  );

  // ---- the popup: what booey does here, and the person's stop ----
  const extId = new URL(worker().url()).host;
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForFunction(() => document.getElementById("state-text")?.textContent !== "…");
  const shown = await popup.evaluate(() => ({
    state: document.getElementById("state-text")?.textContent,
    working: document.getElementById("working")?.textContent,
    tabs: [...document.querySelectorAll("#tabs li .title")].map((x) => x.textContent),
  }));
  ok("the popup says connected", shown.state === "connected", JSON.stringify(shown));
  ok(
    "the popup lists the tab booey works on",
    /Working on [1-9]/.test(shown.working ?? "") && shown.tabs.includes("next"),
    JSON.stringify(shown),
  );

  const t1 = Date.now();
  const waiting = run("expect text never-there --within 8000", t);
  await sleep(500);
  await popup.evaluate(() => {
    const li = [...document.querySelectorAll("#tabs li")].find(
      (x) => x.querySelector(".title")?.textContent === "next",
    );
    [...(li?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Stop")?.click();
  });
  const stoppedRun = await waiting;
  ok(
    "Stop in the popup ends the run's expect at once: 409 STOPPED",
    stoppedRun.status === 409 &&
      stoppedRun.body.steps[0]?.error?.code === "STOPPED" &&
      Date.now() - t1 < 3000,
    `${Date.now() - t1}ms ${stoppedRun.body.text}`,
  );
  const again = await run("snap", t);
  ok(
    "a later run may use the tab again (stop is not pause)",
    again.status === 200,
    again.body.text,
  );
  await popup.close();

  // ---- the person's pause: the extension refuses, whatever the daemon wants ----
  await worker().evaluate(() => setPaused(true));
  await sleep(200);
  const refused = await run("snap", t);
  ok(
    "paused: a step is 423 PAUSED",
    refused.status === 423 && refused.body.steps[0]?.error?.code === "PAUSED",
    refused.body.text,
  );
  const detached = (await facts(head)).filter(
    (f) => f.k === "debugger.detached" && f.reason === "stopped by the person",
  );
  ok("pause detaches every tab booey held", detached.length >= 1, JSON.stringify(detached));
  const title = await worker().evaluate(() => chrome.action.getTitle({}));
  ok("the toolbar button says paused", /paused/.test(title), title);
  await worker().evaluate(() => setPaused(false));
  await sleep(200);
  const resumed = await run("snap", t);
  ok("resumed: the next step attaches again and runs", resumed.status === 200, resumed.body.text);

  // ---- a daemon a caller just started: the browser redials into it ----
  // The old daemon goes as a process does; the extension backs off (1s, 2s, ...),
  // so a run that comes the moment the new one listens finds no browser yet.
  await closeDaemon();
  await sleep(3_500);
  ({ http: daemonHttp, daemon, close: closeDaemon } = createDaemon());
  await new Promise((r) => daemonHttp.listen(port, "127.0.0.1", r));
  const early = await run(`open ${site}/next`);
  ok(
    "a run the moment a new daemon listens waits for the browser's redial, then runs",
    early.status === 200,
    early.body.text ?? JSON.stringify(early.body),
  );
  const h = early.body.tab;
  if (h) await run("close", h);
} catch (e) {
  ok("no exception", false, e instanceof Error ? e.stack : String(e));
} finally {
  await ctx.close();
  await closeDaemon();
  fixtures.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nPASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
