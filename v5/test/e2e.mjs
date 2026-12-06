// v5 end to end on real headless Chromium: own daemon on a free port, a copy of
// v5/extension with that port baked in: the language on a real page (open,
// snap, find, the actions, expect, query, a def), the fact log, the invariant
// "leave the person's windows as you found them", and the person's stop and pause.
//
//   node v5/test/e2e.mjs        (npm run test:e2e:v5)
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createDaemon } from "../daemon/server.ts";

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
  "/next": "<!doctype html><title>next</title><h1>Next</h1>",
  "/terms": "<!doctype html><title>terms</title><h1>Terms</h1>",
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
  res.end(PAGES[req.url] ?? "<!doctype html><title>404</title>");
});
await new Promise((r) => fixtures.listen(0, "127.0.0.1", r));
const site = `http://127.0.0.1:${fixtures.address().port}`;

// ---- daemon + browser ----
const { http: daemonHttp } = createDaemon();
await new Promise((r) => daemonHttp.listen(0, "127.0.0.1", r));
const port = daemonHttp.address().port;
const scratch = mkdtempSync(join(tmpdir(), "booey-v5-e2e-"));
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
const facts = async (since = 0) =>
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
  const head = all.at(-1).seq;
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
} catch (e) {
  ok("no exception", false, e instanceof Error ? e.stack : String(e));
} finally {
  await ctx.close();
  daemonHttp.close();
  fixtures.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nPASS=${PASS} FAIL=${FAIL}`);
process.exit(FAIL ? 1 : 0);
