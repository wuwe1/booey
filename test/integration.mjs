// All-in-Node integration test: spawns the real daemon + two mock-ext processes
// and asserts multi-browser addressing / isolation / concurrency / reconnect.
//
//   npm test            # or: node test/integration.mjs [port]
//
// Uses setTimeout-based polling for readiness (no shell `sleep`).
import { execFileSync, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2] || 9231);
const base = `http://127.0.0.1:${PORT}`;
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
function cleanup() {
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
}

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
/** Every 2xx whose body says ok:false. A failure must never look like a success. */
const okFalse2xx = [];
function seen(path, status, body) {
  if (status < 300 && body?.ok === false) okFalse2xx.push(`${status} ${path}`);
  return { status, body };
}
async function jget(path) {
  const r = await fetch(base + path);
  return seen(path, r.status, await r.json());
}
async function jpost(path, body) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return seen(path, r.status, await r.json());
}

/** One raw CDP command as a `cdp` step; body.result is Chrome's answer, the run's fields beside it. */
async function cdp(browser, tab, method, params = {}) {
  const r = await jpost("/run", { browser, tab, steps: [{ cmd: "cdp", method, params }] });
  return { status: r.status, body: { ...r.body, result: r.body.steps?.[0]?.result?.result } };
}
/** A browser's tabs, as the `tabs` step lists them. */
const tabsOf = async (browser) =>
  (await jpost("/run", { browser, script: "tabs" })).body.steps[0].result.tabs;
/** The handle of a Chrome tab id: a run that starts on it names it in its trailer. */
const handleOf = async (browser, tabId) =>
  (await jpost("/run", { browser, tab: tabId, script: "tabs" })).body.tab.tab;
/** Re-install a tab's subscription (the mock re-emits its event burst on every one). */
const reburst = (browser, tab) => jpost("/run", { browser, tab, steps: [{ cmd: "events" }] });
const connected = async () => (await jget("/status")).body.browsers.filter((b) => b.connected);
const attachedHandles = async () =>
  (await jget("/status")).body.browsers.flatMap((b) => b.attached);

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
const cli = (...a) =>
  execFileSync(process.execPath, ["cli/booey.ts", "--port", String(PORT), ...a], {
    cwd: ROOT,
  }).toString();

try {
  // CMD_TIMEOUT_MS is shortened so the "daemon gave up on a command" path is
  // reachable inside a test run. Every other command here answers instantly.
  // CMD_TIMEOUT_MS is shortened so the "daemon gave up on a command" path is
  // reachable inside a test run; the cache is shrunk so ring truncation is too.
  spawnNode(["daemon/server.ts", String(PORT)], {
    BOOEY_CMD_TIMEOUT_MS: "500",
    BOOEY_EVENT_CACHE_CAP: "4",
    BOOEY_ACTIONABLE_MS: "200",
    BOOEY_LEASE_WAIT_MS: "1000",
  });
  if (!(await pollUntil(async () => (await jget("/status")).status === 200)))
    throw new Error("daemon never came up");

  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-A", "shopee-A"]);
  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-B", "shopee-B"]);
  if (!(await pollUntil(async () => (await connected()).length === 2)))
    throw new Error("two browsers never registered");

  // discovery
  const browsers = await connected();
  chk("browsers count=2", browsers.length, 2);
  chkc("has shopee-A", JSON.stringify(browsers), "shopee-A");
  chkc("has shopee-B", JSON.stringify(browsers), "shopee-B");

  // only these routes are served
  for (const [m, path] of [
    ["POST", "/act"],
    ["GET", "/browsers"],
    ["GET", "/tabs"],
    ["POST", "/tabs/open"],
    ["POST", "/tabs/close"],
    ["POST", "/tabs/activate"],
    ["POST", "/attach"],
    ["POST", "/detach"],
    ["POST", "/send"],
    ["GET", "/page"],
    ["GET", "/sessions"],
    ["POST", "/snapshot"],
    ["GET", "/snapshot"],
    ["GET", "/events/subscribe"],
    ["POST", "/events/subscribe"],
    ["POST", "/events/clear"],
    ["POST", "/open-tab"],
  ]) {
    const r = m === "GET" ? await jget(path) : await jpost(path, {});
    chk(`${m} ${path} is gone: 404 NOT_FOUND`, `${r.status} ${r.body.code}`, "404 NOT_FOUND");
  }

  // addressing
  const evalReq = (tabId, browser) => cdp(browser, tabId, "Runtime.evaluate", { expression: "x" });
  chkc(
    "eval A by label",
    (await evalReq(1001, "shopee-A")).body.result.result.value,
    "shopee-A (mock)",
  );
  chkc(
    "eval B by label",
    (await evalReq(1002, "shopee-B")).body.result.result.value,
    "shopee-B (mock)",
  );
  chkc(
    "eval A by id",
    (await evalReq(1001, "browser-A")).body.result.result.value,
    "shopee-A (mock)",
  );

  // error codes
  const amb = await jpost("/run", {
    tab: 1001,
    steps: [{ cmd: "cdp", method: "Runtime.evaluate" }],
  });
  chk("ambiguous status 400", amb.status, 400);
  chkc("ambiguous msg", amb.body.error, "specify browser");
  chk("unknown status 404", (await cdp("nope", 1001, "Runtime.evaluate")).status, 404);
  const handleB = await handleOf("shopee-B", 1001);
  chk("a tab nobody used is not attached", (await attachedHandles()).includes(handleB), false);
  const firstUse = await cdp("shopee-B", 1001, "Page.reload");
  chk("a command on a tab nobody attached attaches it on first use", firstUse.status, 200);
  chk("...and it is attached now", (await attachedHandles()).includes(handleB), true);

  // tabs per browser
  chkc("tabs A", JSON.stringify(await tabsOf("shopee-A")), "shopee-A");
  chkc("tabs B", JSON.stringify(await tabsOf("shopee-B")), "shopee-B");

  // tab handles: daemon-issued, unique across browsers, enough to name a tab alone
  const listA = await tabsOf("shopee-A");
  const listB = await tabsOf("shopee-B");
  chk(
    "every listed tab carries a handle and a status",
    [...listA, ...listB].every((t) => /^t\d+$/.test(t.tab) && t.status === "complete"),
    true,
  );
  chk(
    "handles are unique across browsers",
    new Set([...listA, ...listB].map((t) => t.tab)).size,
    listA.length + listB.length,
  );
  chkc(
    "a handle names its tab with no browser selector, with two browsers connected",
    (await cdp(undefined, handleB, "Runtime.evaluate")).body.result?.result?.value,
    "shopee-B (mock)",
  );
  chk("...and the same handle again later", await handleOf("shopee-B", 1001), handleB);
  chk(
    "an unknown handle is 404 UNKNOWN_TAB",
    (await cdp(undefined, "t9999", "Runtime.evaluate")).body.code,
    "UNKNOWN_TAB",
  );
  const hA = await handleOf("shopee-A", 1001);

  // event cache isolation
  await wait(350); // mock pushes events 200ms after attach
  const evA = (await jget("/events?browser=shopee-A&tab=1001")).body;
  await cdp("shopee-B", 1001, "Test.dirty", { method: "Page.navigatedWithinDocument" });
  await wait(50);
  chkc("A has REQ-001", JSON.stringify(evA.events), "REQ-001");
  chkc(
    "B's tab 1001 has the event pushed for it",
    JSON.stringify((await jget("/events?browser=shopee-B&tab=1001")).body.events),
    "navigatedWithinDocument",
  );
  chk(
    "A's tab 1001 holds none of B's",
    JSON.stringify((await jget("/events?browser=shopee-A&tab=1001")).body.events).includes(
      "navigatedWithinDocument",
    ),
    false,
  );

  // ---- event subscriptions: a base that is always on, extras on top ----

  // The burst: one Page event and three Network events are base events...
  chk(
    "the base subscription delivers the burst's Page and Network events",
    evA.events.map((e) => e.method.split(".")[1]).join(),
    "loadEventFired,requestWillBeSent,responseReceived,loadingFinished",
  );
  // ...Network.dataReceived, which nothing subscribes, is dropped at the ext...
  chk(
    "unsubscribed method never crosses the wire",
    JSON.stringify(evA.events).includes("dataReceived"),
    false,
  );
  // ...and so is Runtime.consoleAPICalled until a caller adds `console`.
  chk(
    "only subscribed domains delivered",
    JSON.stringify(evA.events).includes("consoleAPICalled"),
    false,
  );
  for (const old of ["nav", "net", "targets"]) {
    const r = await jpost("/run", { browser: "shopee-B", tab: 1001, script: `events +${old}` });
    chk(
      `the old preset ${old} is gone (400 BAD_SCRIPT)`,
      `${r.status} ${r.body.code}`,
      "400 BAD_SCRIPT",
    );
  }

  // Bad selectors are rejected loudly rather than subscribing to nothing.
  const badSel = await jpost("/run", {
    browser: "shopee-B",
    tab: 1001,
    script: "events +bogus-preset",
  });
  chk("bad selector status 400", badSel.status, 400);
  chkc("bad selector message names the presets", badSel.body.error, "preset");

  // A well-shaped but nonexistent domain can only be caught by the browser.
  const badDom = await jpost("/run", { browser: "shopee-B", tab: 1001, script: "events +Bogus.*" });
  chkc(
    "unknown domain reported as failed",
    JSON.stringify(badDom.body.steps?.[0]?.result?.failed),
    "Bogus",
  );

  // Cursor: a second burst is readable incrementally, without re-reading the first.
  chk(
    "a cursor names the boot, the attachment, and the last seq",
    /^\w+\.\d+\.5$/.test(evA.cursor),
    true,
  );
  await reburst("shopee-A", 1001);
  await wait(350);
  const inc = (await jget(`/events?browser=shopee-A&tab=1001&cursor=${evA.cursor}`)).body;
  chk("a cursor returns only the new events", inc.events.length, 4);
  chk("...starting at seq 6", inc.events[0].seq, 6);
  chk("an incremental pull is not truncated", inc.truncated, false);
  chk("...nor reset", inc.reset, false);

  // The same log read whole: cap is 4, nine events were pushed (the auto-attached
  // frame's Target.attachedToTarget and two bursts), so it has holes
  // and says so instead of quietly returning a short list.
  const full = (await jget("/events?browser=shopee-A&tab=1001")).body;
  chk("a whole read of an overwritten ring reports truncation", full.truncated, true);
  chk("...holding the newest four", full.events.map((e) => e.seq).join(), "6,7,8,9");

  // An extra arrives once added: console now crosses the wire.
  await jpost("/run", { browser: "shopee-A", tab: 1001, script: "events +console" });
  await wait(350);
  chkc(
    "an added extra crosses the wire",
    JSON.stringify(
      (await jget(`/events?browser=shopee-A&tab=1001&cursor=${full.cursor}`)).body.events,
    ),
    "consoleAPICalled",
  );
  await jpost("/run", { browser: "shopee-A", tab: 1001, script: "events -console" });

  // One-line CLI sugar: `booey net --filter re -t t1` is `booey run -t t1 'net --filter re'`.
  chkc(
    "CLI sugar: booey net --filter lists the matching requests",
    cli("net", "--filter", "get_product_extensive", "-t", hA),
    "REQ-001 200 GET XHR https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
  );
  chk(
    "...and none for a filter nothing matches",
    cli("net", "--filter", "no-such-api", "-t", hA).includes("REQ-"),
    false,
  );

  // An event that lands for a tab nobody attached (a late one, after a detach)
  // must not bring that tab's state back.
  const h1999 = await handleOf("shopee-A", 1999); // only tabs.list has it
  for (const ev of [
    {
      method: "Target.attachedToTarget",
      params: { sessionId: "S-STRAY", targetInfo: { targetId: "T-STRAY", type: "iframe" } },
    },
    { method: "Page.frameNavigated", params: {} },
  ])
    await cdp("shopee-A", 1001, "Test.strayEvent", { tabId: 1999, ...ev });
  await wait(100);
  chk("a stray event does not attach the tab", (await attachedHandles()).includes(h1999), false);
  chk(
    "a tab the browser does not have is 404 UNKNOWN_TAB, not a zero-filled answer",
    `${(await cdp("shopee-A", 4242, "Runtime.evaluate")).status} ${(await jget("/events?browser=shopee-A&tab=4242")).body.code}`,
    "404 UNKNOWN_TAB",
  );

  // A cursor must stay honest across a reattach, which starts a new log.
  const evB = (q) => jget(`/events?browser=shopee-B&tab=1002${q}`).then((r) => r.body);
  await reburst("shopee-B", 1002);
  await wait(350);
  const beforeReset = await evB("");
  chk("a full ring held before the re-attach", beforeReset.events.length, 4);
  await jpost("/run", { browser: "shopee-B", tab: 1002, script: "detach" });
  await reburst("shopee-B", 1002);
  await wait(350);
  // The new log holds as many events as the old cursor had read, so only the
  // generation tells the two apart.
  const caughtUp = await evB(`&cursor=${beforeReset.cursor}`);
  chk("a cursor from before a re-attach reads reset, never silence", caughtUp.reset, true);
  chk("...and gets everything the new attachment holds", caughtUp.events.length, 4);
  chk(
    "...whose own cursor reads on without a reset",
    (await evB(`&cursor=${caughtUp.cursor}`)).reset,
    false,
  );
  chk(
    "a cursor from another daemon boot reads reset",
    (await evB(`&cursor=${caughtUp.cursor.replace(/^\w+/, "otherboot")}`)).reset,
    true,
  );
  chk(
    "a cursor ahead of the log was never issued: reset",
    (await evB(`&cursor=${caughtUp.cursor.replace(/\d+$/, "100")}`)).reset,
    true,
  );
  chk(
    "a malformed cursor is 400",
    (await jget("/events?browser=shopee-B&tab=1002&cursor=x")).status,
    400,
  );

  // concurrency
  const [ra, rb] = await Promise.all([evalReq(1001, "shopee-A"), evalReq(1002, "shopee-B")]);
  chkc("parallel A", ra.body.result.result.value, "shopee-A (mock)");
  chkc("parallel B", rb.body.result.result.value, "shopee-B (mock)");

  // status
  const st = (await jget("/status")).body;
  chk("status lists both browsers, connected", st.browsers.filter((x) => x.connected).length, 2);
  chk(
    "status names each browser's attached tabs by handle",
    st.browsers.every((x) => x.attached.every((h) => /^t\d+$/.test(h))),
    true,
  );

  // ---- v3: message ids, per-tab lanes, give-up semantics ----
  const now = () => process.hrtime.bigint();
  const msSince = (t) => Number(process.hrtime.bigint() - t) / 1e6;
  const sendA = (tab, method, params = {}) => cdp("shopee-A", tab, method, params);

  // Long-poll: a read with nothing new parks and answers as soon as an event
  // lands. Three in a row, each within 20ms: a poll loop would miss that.
  const lpPath = "/events?browser=shopee-A&tab=1001";
  let lpCursor = (await jget(lpPath)).body.cursor;
  const lags = [];
  let parkedEach = true;
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const parked = jget(`${lpPath}&cursor=${lpCursor}&wait=5000`).then((r) => ({
      r,
      at: Date.now(),
    }));
    await wait(150);
    await sendA(1001, "Test.dirty", {}); // the mock pushes the event before it answers
    const landed = Date.now();
    const { r, at } = await parked;
    lags.push(at - landed);
    parkedEach &&= at - t0 >= 140 && r.body.events.at(-1)?.method === "Page.loadEventFired";
    lpCursor = r.body.cursor;
  }
  chk("long-poll: each read parked until the event, and got it", parkedEach, true);
  chk(
    `long-poll: answered <= 20ms after the event landed (${lags.join(", ")}ms)`,
    lags.every((l) => l <= 20),
    true,
  );
  const tQuiet = Date.now();
  const quiet = await jget(`${lpPath}&cursor=${lpCursor}&wait=300&filter=^Nothing`);
  const quietMs = Date.now() - tQuiet;
  chk(
    `long-poll: nothing matching answers empty when the wait runs out (${quietMs}ms)`,
    `${quiet.status} ${quiet.body.events.length} ${quietMs >= 280 && quietMs < 600}`,
    "200 0 true",
  );
  chk(
    "long-poll: a wait that is not a number is 400",
    (await jget(`${lpPath}&wait=soon`)).status,
    400,
  );

  // Two tabs of the SAME browser. Under v2's single in-flight slot these
  // serialized; that was the cap this protocol bump exists to remove.
  let t = now();
  const cross = await Promise.all([
    sendA(1001, "Runtime.evaluate", { expression: "x", ms: 150 }),
    sendA(1002, "Runtime.evaluate", { expression: "x", ms: 150 }),
  ]);
  const crossMs = msSince(t);
  chk(
    "cross-tab both answered",
    cross.every((r) => r.body.ok === true),
    true,
  );
  chkc("cross-tab A answer correct", cross[0].body.result.result.value, "shopee-A (mock)");
  chk(`cross-tab overlapped (${crossMs.toFixed(0)}ms, serial would be ~300)`, crossMs < 280, true);

  // Within one tab, reads on the UNORDERED_CDP_METHODS list overlap...
  t = now();
  await Promise.all([
    sendA(1001, "Accessibility.getFullAXTree", { ms: 150 }),
    sendA(1001, "Accessibility.getFullAXTree", { ms: 150 }),
  ]);
  const readMs = msSince(t);
  chk(`intra-tab reads overlap (${readMs.toFixed(0)}ms)`, readMs < 280, true);

  // ...while anything else takes the tab exclusively.
  t = now();
  await Promise.all([
    sendA(1001, "Input.dispatchMouseEvent", { ms: 120 }),
    sendA(1001, "Input.dispatchMouseEvent", { ms: 120 }),
  ]);
  const writeMs = msSince(t);
  chk(
    `intra-tab writes serialize (${writeMs.toFixed(0)}ms, concurrent would be ~120)`,
    writeMs > 200,
    true,
  );

  // Give-up must not corrupt the stream: the abandoned command's answer arrives
  // (700ms) BEFORE the next command's own answer (~905ms). Pairing responses
  // positionally, as v2 did, would hand the stale one to the wrong caller.
  const late = sendA(1001, "Test.late", { ms: 700 });
  chk("abandoned command reports 504", (await late).status, 504);
  const afterLate = await sendA(1001, "Runtime.evaluate", { expression: "x", ms: 400 });
  chkc("next command gets its OWN answer", afterLate.body.result?.result?.value, "shopee-A (mock)");

  // A tab taken away mid-command fails now, not after CMD_TIMEOUT_MS.
  t = now();
  const gone = await sendA(1001, "Test.detach", {});
  const goneMs = msSince(t);
  chk("detached tab fails inflight with 409", gone.status, 409);
  chk(`...promptly (${goneMs.toFixed(0)}ms, timeout would be 500)`, goneMs < 300, true);

  // The daemon↔ext message id is internal plumbing and must not reach a caller.
  chk(
    "a run's answer carries no wire id",
    "id" in (await sendA(1001, "Runtime.evaluate", {})).body,
    false,
  );
  const ver = (await jget("/status")).body;
  chk("status: protocol 8, package 4.0.0", `${ver.protocol} ${ver.version}`, "8 4.0.0");

  // ---- every failure is non-2xx, with a plain-string error and a code beside it ----
  const refused = await sendA(1001, "Bogus.enable", {});
  chk(
    "a CDP method Chrome refuses is 422 CDP_ERROR, not retriable",
    `${refused.status} ${refused.body.code} ${refused.body.retriable}`,
    "422 CDP_ERROR false",
  );
  chk("...its error is a plain string", typeof refused.body.error, "string");
  chkc("...naming the method and Chrome's reason", refused.body.error, "Bogus.enable: ");
  const pageThrew = await sendA(1001, "Runtime.evaluate", { expression: "THROW" });
  chk(
    "a page exception through raw cdp stays a 200 with exceptionDetails",
    `${pageThrew.status} ${pageThrew.body.ok} ${!!pageThrew.body.result?.exceptionDetails}`,
    "200 true true",
  );
  await sendA(1002, "Test.devtools", {});
  await jpost("/run", { browser: "shopee-A", tab: 1002, script: "detach" });
  const busy = await jpost("/run", { browser: "shopee-A", tab: 1002, script: "get title" });
  chk(
    "attaching a tab another debugger holds is 409 DEBUGGER_BUSY",
    `${busy.status} ${busy.body.code}`,
    "409 DEBUGGER_BUSY",
  );
  const h1002 = await handleOf("shopee-A", 1002);
  chk("...and the tab is not left half-attached", (await attachedHandles()).includes(h1002), false);
  chkc(
    "a fresh attach holds the frame its own auto-attach announced, before it answered",
    (await jpost("/run", { browser: "shopee-A", tab: 1002, script: "snap" })).body.text,
    "f1: iframe (example.com)",
  );
  const v7close = await new Promise((resolveClose) => {
    const old = new WebSocket(`ws://127.0.0.1:${PORT}/ext`);
    old.on("open", () =>
      old.send(JSON.stringify({ type: "hello", version: 7, id: "old-ext", label: "", tabs: [] })),
    );
    old.on("close", (code) => resolveClose(code));
    old.on("error", () => resolveClose(-1));
  });
  chk("a v7 extension's hello is closed with 4000, so it stops reconnecting", v7close, 4000);

  // ---- snapshot (one capture per renderer, rendered in the daemon) ----
  /** A `snap` step on one of browser A's tabs: its text. */
  const snapA = async (tab = 1001, extra = {}) =>
    (await jpost("/run", { browser: "shopee-A", tab, steps: [{ cmd: "snap", ...extra }] })).body
      .steps?.[0]?.result?.text;
  chk("snap names the button by its ref", (await snapA()).split("\n")[0], 'e4 button "加入购物车"');
  const scoped = await jpost("/run", { browser: "shopee-A", tab: 1001, script: "snap e999" });
  chk("a scope that is not on the page is 404", scoped.status, 404);
  /** Action steps on one of browser A's tabs, without the settle (the mock page is static). */
  const act = (tab, steps) =>
    jpost("/run", {
      browser: "shopee-A",
      tab,
      steps: steps.map((st) => ({ settle: false, ...st })),
    });
  const clicksA = async (tabId = 1001) =>
    (await sendA(tabId, "Test.clicks", {})).body.result.clicks;
  const actAfterClear = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk("a click by a ref the snap showed runs", actAfterClear.status, 200);
  chk("...and clicks that element", JSON.stringify(await clicksA()), '["add-cart"]');
  chk(
    "...and names it in target, with the fingerprint a cache stores",
    JSON.stringify(actAfterClear.body.steps[0].result.target),
    JSON.stringify({
      ref: "e4",
      tag: "button",
      role: "button",
      name: "加入购物车",
      attrs: { id: "add-cart", type: "submit", class: "btn primary" },
      tagPath: "/html/body/button",
    }),
  );
  chk(
    "a step outcome carries the step as parsed",
    JSON.stringify(actAfterClear.body.steps[0].step),
    JSON.stringify({ cmd: "click", ref: "e4", settle: false }),
  );
  await sendA(1001, "Test.navigate", {});
  await wait(100);
  const fpSnap = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    steps: [{ cmd: "snap", chars: 10, fp: true }],
  });
  const fpResult = fpSnap.body.steps?.[0]?.result;
  chk(
    "snap --fp lists every ref with its fingerprint, out-of-process frames included, past a budget that cut the text",
    `${fpResult?.cut !== null} ${JSON.stringify(fpResult?.refs?.map((r) => [r.ref, r.name, r.tagPath]))}`,
    'true [["e4","加入购物车","/html/body/button"],["f1e4","iframe 里的输入","/html/body/iframe/html/body/input"]]',
  );
  const axSnap = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "snap --ax --fp\nsnap --ax",
  });
  chk(
    "snap --ax: names from Chrome's AX tree (the mock's carry \" (ax)\"), out-of-process frames too, the same refs",
    JSON.stringify(axSnap.body.steps?.[0]?.result?.refs?.map((r) => [r.ref, r.name])),
    '[["e4","加入购物车 (ax)"],["f1e4","iframe 里的输入 (ax)"]]',
  );
  chkc(
    "...and the text shows them",
    axSnap.body.steps?.[1]?.result?.text,
    'button "加入购物车 (ax)"',
  );
  const found = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: '# x\nfind 加入\nfind 加入 --chars 5\nfind "not on this page"',
  });
  const foundLines = found.body.text?.split("\n").filter((l) => /^. find/.test(l));
  chk(
    'find counts every match, also the ones its budget cut (never "0 matches" for a cut one)',
    JSON.stringify(foundLines),
    JSON.stringify([
      "✓ find 加入  1 match",
      "✓ find 加入 --chars 5  1 match, 0 shown (--chars N shows more)",
      '✓ find "not on this page"  0 matches',
    ]),
  );
  chk(
    "...and the result names the control it matched",
    `${found.body.steps?.[0]?.result?.refs} ${found.body.steps?.[0]?.result?.text?.split("  in ")[0]}`,
    '1 e4 button "加入购物车"',
  );
  const oldMax = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "find 加入 --max 5",
  });
  chkc(
    "the old --max is 400 BAD_SCRIPT naming its new spelling and why",
    `${oldMax.status} ${oldMax.body.code} ${oldMax.body.error}`,
    "400 BAD_SCRIPT line 1 col 9: --max is now --chars (a character budget, not a count of items)",
  );
  const stepRef = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "find 加入\nclick $_",
  });
  chkc(
    "a step reference is 400 BAD_SCRIPT in v4: v5 runs them",
    `${stepRef.status} ${stepRef.body.code} ${stepRef.body.error}`,
    "400 BAD_SCRIPT line 2 col 1: $1: step references need v5 (v5/daemon); nothing ran",
  );
  const viaList = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "...and those refs resolve though the text showed none of them",
    `${fpResult?.text?.includes("e4")} ${viaList.status} ${JSON.stringify(await clicksA())}`,
    'false 200 ["add-cart"]',
  );
  chk(
    "...and a plain snap carries no refs list",
    (await jpost("/run", { browser: "shopee-A", tab: 1001, script: "snap" })).body.steps[0].result
      .refs,
    undefined,
  );

  // ---- refs fail closed (page/refs.ts, page/input.ts) ----
  await sendA(1001, "Test.page", { name: "twins" });
  chk(
    "twins get a ref each",
    (await snapA()).split("\n").slice(0, 2).join("\n"),
    'e7 button "购买"\ne8 button "购买"',
  );
  const twin = (await sendA(1001, "Test.insertTwin", { before: 8 })).body.result.backend;
  const onOriginal = await act(1001, [{ cmd: "click", ref: "e8" }]);
  chk(
    "an identical twin inserted before the target: the original is clicked",
    `${onOriginal.status} ${JSON.stringify(await clicksA())}`,
    '200 ["#8"]',
  );
  const unseen = await act(1001, [{ cmd: "click", ref: `e${twin}` }]);
  chk(
    "a ref no snapshot showed is 404 UNKNOWN_REF",
    `${unseen.status} ${unseen.body.code} ${JSON.stringify(await clicksA())}`,
    "404 UNKNOWN_REF []",
  );
  const malformed = await act(1001, [{ cmd: "click", ref: "button 2" }]);
  chk(
    "a malformed ref is 400 BAD_SCRIPT: the run never starts",
    `${malformed.status} ${malformed.body.code} ${JSON.stringify(await clicksA())}`,
    "400 BAD_SCRIPT []",
  );
  const several = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "click --find 购买 --no-settle",
  });
  chk(
    "click --find with several matches is 400 AMBIGUOUS_MATCH and clicks none",
    `${several.status} ${several.body.code} ${several.body.retriable} ${JSON.stringify(await clicksA())}`,
    "400 AMBIGUOUS_MATCH false []",
  );
  chkc(
    "...listing each with its ref",
    several.body.error,
    `3 elements match "购买"; act on one by ref, or narrow it with --role:\n  e7 button "购买"\n  e${twin} button "购买"\n  e8 button "购买"`,
  );
  chk(
    "...and those refs work in the next run, though no snapshot showed the inserted one",
    `${(await act(1001, [{ cmd: "click", ref: `e${twin}` }])).status} ${JSON.stringify(await clicksA())}`,
    `200 ["#${twin}"]`,
  );

  await sendA(1001, "Test.page", { name: "base" });
  const left = await act(1001, [{ cmd: "click", ref: "e8" }]);
  chk(
    "a ref whose node left the page is 409 STALE_REF",
    `${left.status} ${left.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );
  const byFind = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "click --find 加入 --role button --no-settle",
  });
  chk(
    "click --find acts on the one match, with no snapshot first, and says which ref it was",
    `${byFind.status} ${JSON.stringify(await clicksA())} ${byFind.body.text?.split("\n")[0]}`,
    '200 ["add-cart"] ✓ click --find 加入 --role button --no-settle  → e4 button "加入购物车"  dispatched',
  );
  const noMatch = await act(1001, [{ cmd: "click", find: "购买" }]);
  chk(
    "...none is 404 NO_MATCH, retriable (it may not be rendered yet), and clicks nothing",
    `${noMatch.status} ${noMatch.body.code} ${noMatch.body.retriable} ${JSON.stringify(await clicksA())}`,
    "404 NO_MATCH true []",
  );
  chk(
    "...--role narrows it (as a JSON step too)",
    (await act(1001, [{ cmd: "click", find: "加入", role: "link" }])).body.code,
    "NO_MATCH",
  );

  await snapA();
  await sendA(1001, "Test.navigate", {});
  await wait(100);
  const navigated = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "a ref from before a navigation is 409 STALE_REF, though the new page reuses its node id",
    `${navigated.status} ${navigated.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );
  await snapA();
  chk(
    "a fresh snapshot makes the ref good again",
    (await act(1001, [{ cmd: "hover", ref: "e4" }])).status,
    200,
  );

  await sendA(1001, "Test.page", { name: "far" });
  await snapA(1001, { all: true });
  const below = await act(1001, [{ cmd: "click", ref: "e10" }]);
  chk(
    "a button below the fold is scrolled to, hit-tested where Chrome looks, and clicked",
    `${below.status} ${JSON.stringify(await clicksA())}`,
    '200 ["far"]',
  );
  await sendA(1001, "Test.page", { name: "base" });
  await snapA();

  await sendA(1001, "Test.cover", { on: true });
  const tCover = now();
  const obscured = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "a covered element is 409 NOT_INTERACTABLE, retriable, and never clicked",
    `${obscured.status} ${obscured.body.code} ${obscured.body.retriable} ${JSON.stringify(await clicksA())}`,
    "409 NOT_INTERACTABLE true []",
  );
  chkc("...naming what covers it", obscured.body.error, "div#cookie-banner");
  chk("...after waiting out the actionable budget", msSince(tCover) >= 200, true);
  await sendA(1001, "Test.cover", { on: false });

  await sendA(1001, "Test.page", { name: "form" });
  const navRun = await jpost("/run", {
    browser: "shopee-A",
    tab: 1001,
    script: "snap\nclick e9\nhover e9\nget title",
  });
  chk(
    "a navigating click settles past the commit: the next step on its ref is STALE_REF",
    `${navRun.status} ${navRun.body.code} ${JSON.stringify(await clicksA())}`,
    '409 STALE_REF ["submit"]',
  );
  chkc(
    "...the click's receipt says it navigated",
    navRun.body.text,
    '✓ click e9  button "提交"  navigated → https://seller.shopee.tw/portal/product/list',
  );
  chkc(
    "...and the transcript shows the failure and what was skipped",
    navRun.body.text,
    "✗ hover e9: STALE_REF",
  );
  chkc("...", navRun.body.text, "- get title  skipped");
  await sendA(1001, "Test.page", { name: "base" });

  // ---- /run ----
  const run = (script, extra = {}) =>
    jpost("/run", { browser: "shopee-A", tab: 1001, script, ...extra });
  // Each probe is a run, and a run reads its trailer from the page after the probe
  // answered: that one read is the previous probe's, not the script's.
  const received = async () => (await sendA(1001, "Test.received", {})).body.result.received - 1;

  await received();
  const bad = await run("snap\nclick e4\nclick e4 --dubble\nfrobnicate");
  chk(
    "a script that does not parse is 400 BAD_SCRIPT",
    `${bad.status} ${bad.body.code}`,
    "400 BAD_SCRIPT",
  );
  chk(
    "...listing every problem with its line and column",
    JSON.stringify(bad.body.errors?.map((e) => [e.line, e.col])),
    "[[3,10],[4,1]]",
  );
  chk("...and nothing reached the browser, not even the lines before", await received(), 0);
  const noTab = await jpost("/run", { browser: "shopee-A", script: "tabs\nsnap" });
  chk(
    "a tab-scoped step with no current tab is BAD_SCRIPT before anything runs",
    `${noTab.status} ${noTab.body.code} ${noTab.body.errors?.[0]?.line}`,
    "400 BAD_SCRIPT 2",
  );
  chk("...still nothing sent", await received(), 0);
  chk(
    "steps (JSON) go through the same checks",
    (await jpost("/run", { browser: "shopee-A", tab: 1001, steps: [{ cmd: "click", ref: 5 }] }))
      .body.code,
    "BAD_SCRIPT",
  );

  const thrown = await run("eval THROW\nget title");
  chk(
    "eval that throws in the page is 422 PAGE_ERROR",
    `${thrown.status} ${thrown.body.code}`,
    "422 PAGE_ERROR",
  );
  chkc("...with the exception text", thrown.body.error, "Error: mock page blew up");
  chk("...the run's steps ride the error body", thrown.body.steps?.[1]?.skipped, true);
  const raw = await run('cdp Runtime.evaluate {"expression":"THROW"}');
  chk(
    "raw cdp Runtime.evaluate keeps Chrome's answer: a success with exceptionDetails",
    `${raw.status} ${raw.body.steps?.[0]?.result?.result?.exceptionDetails?.text}`,
    "200 Uncaught",
  );

  const unknownRef = await run("snap\nclick e99999\nget title");
  chk(
    "a failing step: the run answers with that step's status and code",
    `${unknownRef.status} ${unknownRef.body.code} ${unknownRef.body.ok}`,
    "404 UNKNOWN_REF false",
  );
  chk(
    "...and the whole transcript: done, failed, skipped, trailer",
    unknownRef.body.text.replace(/\n {2}.*/g, "").replace(/\d+x\d+ y=\S+/, "VP"),
    [
      "✓ snap  VP",
      '✗ click e99999: UNKNOWN_REF "e99999" was never shown for this tab; take a snapshot',
      "- get title  skipped",
      `-- ${hA} shopee-A https://seller.shopee.tw/portal/product/list "shopee-A 賣場"`,
    ].join("\n"),
  );

  await sendA(1001, "Test.page", { name: "settle" });
  const settled = await run("snap\nclick e11\nclick e12\nclick e13\nclick e12 --no-settle");
  const lines = settled.body.text.split("\n").filter((l) => l.startsWith("✓ click"));
  chkc(
    "a click that changes nothing settles quiet",
    lines[0],
    '✓ click e11  button "plain"  quiet  settled',
  );
  chkc(
    "a click that fetches reports its requests",
    lines[1],
    '✓ click e12  button "fetch"  +2 req  settled',
  );
  chk(
    "...and waits for them to finish, then 100ms of quiet",
    settled.body.steps[2].result.settle.ms >= 170,
    true,
  );
  chkc(
    "a click that changes the DOM says so",
    lines[2],
    '✓ click e13  button "mutate"  dom changed  settled',
  );
  chk(
    "--no-settle returns right after dispatch",
    lines[3],
    '✓ click e12 --no-settle  button "fetch"  dispatched',
  );
  chk(
    `a click that requested no navigation pays no 150ms grace (${settled.body.steps[1].result.settle.ms}ms)`,
    settled.body.steps[1].result.settle.ms < 150,
    true,
  );
  await wait(150);
  // Its Page.frameRequestedNavigation arrives only ahead of the tab's next
  // answer (the barrier's), and the navigation starts 120ms in: past the quiet
  // window, so only the barrier tells settle to wait for it.
  const slowNav = await run("snap\nclick e14");
  chkc(
    "a click whose navigation starts 120ms later: navigated →, seen through the barrier",
    slowNav.body.text.split("\n").find((l) => l.startsWith("✓ click e14")) ?? slowNav.body.text,
    "navigated →",
  );
  await wait(100);
  await sendA(1001, "Test.page", { name: "base" });

  // The lease: a run holds its tab; another run's action waits, its reads do not.
  await run("snap");
  const t0 = Date.now();
  const holder = run("click e4\nwait 400").then((r) => ({ r, end: Date.now() - t0 }));
  await wait(100);
  const [reader, writer] = await Promise.all([
    run("snap").then((r) => ({ r, end: Date.now() - t0 })),
    run("click e4 --no-settle").then((r) => ({ r, end: Date.now() - t0 })),
  ]);
  const holding = await holder;
  chk(
    "lease: both runs succeed",
    `${holding.r.status} ${reader.r.status} ${writer.r.status}`,
    "200 200 200",
  );
  chk(
    `lease: another run's read overlaps the holder (read done at ${reader.end}ms, holder at ${holding.end}ms)`,
    reader.end < holding.end - 150,
    true,
  );
  chk(
    `lease: another run's click waits for the holder to end (click done at ${writer.end}ms)`,
    writer.end >= holding.end - 10,
    true,
  );
  const blocker = run("click e4\nwait 1600");
  await wait(100);
  const tBusy = Date.now();
  const busyRun = await run("click e4");
  chk(
    "lease: past the wait budget the click is 409 TAB_BUSY, retriable",
    `${busyRun.status} ${busyRun.body.code} ${busyRun.body.retriable}`,
    "409 TAB_BUSY true",
  );
  chk("...after waiting about BOOEY_LEASE_WAIT_MS (1000)", Date.now() - tBusy >= 900, true);
  await blocker;
  await clicksA();

  // A JS dialog blocks the page: Chrome answers no page command until it closes.
  // A step that needs the page fails at once instead of waiting out the timeout.
  await sendA(1001, "Test.dialog", { type: "confirm", message: "Leave this page?" });
  await wait(50);
  for (const [what, script] of [
    ["get", "get title"],
    ["eval", "eval 1 + 1"],
    ["cdp", 'cdp Runtime.evaluate {"expression":"1"}'],
    ["a click (it never lands, so it is no ✓)", "click e4"],
  ]) {
    const t = Date.now();
    const r = await run(script);
    const ms = Date.now() - t;
    chk(
      `dialog open: ${what} is 409 DIALOG_OPEN, retriable, in ${ms}ms (command timeout 500ms)`,
      `${r.status} ${r.body.code} ${r.body.retriable} ${ms < 200}`,
      "409 DIALOG_OPEN true true",
    );
    if (what === "get") chkc("...naming the dialog", r.body.error, 'confirm "Leave this page?"');
  }
  const answered = await run("dialog dismiss\nget title");
  chk(
    "dialog dismiss answers it, and the page reads again",
    `${answered.status} ${answered.body.steps?.[1]?.result?.value}`,
    "200 shopee-A (mock)",
  );
  chk("...the refused click never landed", JSON.stringify(await clicksA()), "[]");

  // wait: each condition is decided by events, or by one page-side observer.
  const timed = async (p) => {
    const t = Date.now();
    const r = await p;
    return { r, ms: Date.now() - t };
  };
  // Sent on tab 1002's lane: on 1001's it would queue behind the wait's own page-side
  // call (an exclusive command waits for the lane to drain). The mock's page is one.
  const pageLater = (name, ms) => wait(ms).then(() => sendA(1002, "Test.page", { name }));
  let later = pageLater("shifted", 200);
  const appeared = await timed(run("wait --text 限时优惠"));
  await later;
  chk(
    `wait --text resolves when the text appears (${appeared.ms}ms; it appeared at 200ms)`,
    `${appeared.r.status} ${appeared.ms >= 180 && appeared.ms < 450}`,
    "200 true",
  );
  chkc("...and says so", appeared.r.body.text, "✓ wait --text 限时优惠  appeared");
  later = pageLater("base", 150);
  const goneR = await timed(run("wait --gone 限时优惠"));
  await later;
  chk(
    `wait --gone resolves when the text leaves (${goneR.ms}ms; it left at 150ms)`,
    `${goneR.r.status} ${goneR.ms >= 130 && goneR.ms < 400}`,
    "200 true",
  );
  const never = await timed(run("wait --text 永远不会出现 --timeout 300\nget title"));
  chk(
    `wait --text that never appears: 504 WAIT_TIMEOUT, retriable, at its timeout (${never.ms}ms)`,
    `${never.r.status} ${never.r.body.code} ${never.r.body.retriable} ${never.ms >= 280 && never.ms < 800}`,
    "504 WAIT_TIMEOUT true true",
  );
  chkc(
    "...naming what it waited for",
    never.r.body.error,
    '"永远不会出现" did not appear in 300ms',
  );
  chk("...and the step after it is skipped", never.r.body.steps?.[1]?.skipped, true);
  later = wait(150).then(() => sendA(1002, "Test.navigate", { name: "form", tab: 1001 }));
  const rearmed = await timed(run("wait --text 提交 --timeout 2000"));
  await later;
  chk(
    `wait --text re-arms in the new document after a navigation (${rearmed.ms}ms; the old one never answers)`,
    `${rearmed.r.status} ${rearmed.ms >= 130 && rearmed.ms < 600}`,
    "200 true",
  );
  await sendA(1001, "Test.navigate", { name: "base" });
  later = wait(150).then(() => sendA(1002, "Test.navigate", { name: "form", tab: 1001 }));
  const slot = await timed(run("wait --text 提交 --timeout 3000\ncdp Test.received"));
  await later;
  chk(
    `a re-armed wait lets go of the old document's call: the next exclusive step runs at once (${slot.ms}ms; its budget was 3000)`,
    `${slot.r.status} ${slot.ms < 800}`,
    "200 true",
  );
  await sendA(1001, "Test.navigate", { name: "base" });
  later = wait(150).then(() =>
    sendA(1002, "Test.navigate", { name: "form", fromPage: true, tab: 1001 }),
  );
  const destroyed = await timed(run("wait --text 提交 --timeout 2000"));
  await later;
  chk(
    `...also when Chrome refuses the old call "Execution context was destroyed" (${destroyed.ms}ms)`,
    `${destroyed.r.status} ${destroyed.ms >= 130 && destroyed.ms < 600}`,
    "200 true",
  );
  await sendA(1001, "Test.navigate", { name: "base" });

  chk(
    "wait --url resolves at once when the URL already matches",
    (await run("wait --url seller\\.shopee")).status,
    200,
  );
  const noUrl = await run("wait --url /nowhere/ --timeout 200");
  chk(
    "wait --url that never matches: 504 WAIT_TIMEOUT",
    `${noUrl.status} ${noUrl.body.code}`,
    "504 WAIT_TIMEOUT",
  );
  chkc("...saying where the page is", noUrl.body.error, "it is https://seller.shopee.tw/");

  await sendA(1001, "Test.page", { name: "twins" });
  await run("snap");
  await sendA(1001, "Test.page", { name: "base" });
  later = pageLater("twins", 150);
  const back = await timed(run("wait e7"));
  await later;
  chk(
    `wait <ref> resolves when its node is in the page again (${back.ms}ms; back at 150ms)`,
    `${back.r.status} ${back.ms >= 130 && back.ms < 400}`,
    "200 true",
  );
  chkc("...and says visible", back.r.body.text, "✓ wait e7  visible");
  await sendA(1001, "Test.navigate", { name: "base" });
  const staleWait = await run("wait e7 --timeout 300");
  chk(
    "wait <ref> after its document navigated: STALE_REF, not a timeout",
    staleWait.body.code,
    "STALE_REF",
  );

  await sendA(1001, "Test.page", { name: "settle" });
  await run("snap");
  const resp = await run("click e12 --no-settle\nwait --response /api/mock/");
  chk("wait --response finds the response to a request the step before started", resp.status, 200);
  chkc(
    "...naming it",
    resp.body.text,
    "✓ wait --response /api/mock/  200 GET https://seller.shopee.tw/api/mock/",
  );
  chk("...with its body, parsed", resp.body.steps?.[1]?.result?.response?.json?.code, 0);
  later = wait(150).then(() =>
    sendA(1001, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: 168,
      y: 178,
      button: "left",
      clickCount: 1,
    }),
  );
  const lateResp = await timed(run("wait --response /api/mock/ --timeout 2000"));
  await later;
  chk(
    `wait --response as a first step waits for a new one (${lateResp.ms}ms; click at 150ms, 80ms fetch)`,
    `${lateResp.r.status} ${lateResp.ms >= 210 && lateResp.ms < 500}`,
    "200 true",
  );
  const noResp = await run("wait --response /api/none/ --timeout 300");
  chk(
    "wait --response with none: 504 WAIT_TIMEOUT",
    `${noResp.status} ${noResp.body.code}`,
    "504 WAIT_TIMEOUT",
  );
  await wait(150);

  // net: the requests seen since the attach, from the same tracker settle reads.
  const listed = await run("net --filter /api/mock/ --bodies");
  const mockLines = listed.body.text.split("\n").filter((l) => l.startsWith("  MOCK-"));
  chk("net lists the requests a filter matches", listed.status, 200);
  chk(
    "...one line each: id, status, method, type, url, time",
    /^ {2}MOCK-\d+ 200 GET Fetch https:\/\/seller\.shopee\.tw\/api\/mock\/MOCK-\d+ {2}\d+ms$/.test(
      mockLines[0] ?? "",
    ),
    true,
  );
  const ids = listed.body.steps?.[0]?.result?.records?.map((r) => r.requestId) ?? [];
  chk(
    `...every one the clicks started since the attach, none missing (${ids.length})`,
    ids.length >= 4 && ids.join() === ids.map((_, i) => `MOCK-${i + 1}`).join(),
    true,
  );
  chk(
    "...--bodies puts each body under its request",
    listed.body.text.includes('    {"data":{"products":[]},"code":0}'),
    true,
  );
  chk("...and in the result, parsed", listed.body.steps?.[0]?.result?.records?.[0]?.json?.code, 0);
  const firstId = listed.body.steps?.[0]?.result?.records?.[0]?.requestId;
  const one = await run(`net body ${firstId}`);
  chkc("net body <id> prints that body", one.body.text, '  {"data":{"products":[]},"code":0}');
  const unknownReq = await run("net body NOPE-1");
  chk(
    "net body of a request never seen: 404 NOT_FOUND",
    `${unknownReq.status} ${unknownReq.body.code}`,
    "404 NOT_FOUND",
  );
  const cutNet = await run("net --filter /api/mock/ --bodies --chars 120");
  chkc("net over its budget says what it cut", cutNet.body.text, "more chars (--chars N)");
  chk("...and flags it", cutNet.body.steps?.[0]?.result?.cut, true);
  chkc(
    "net without a filter lists every request since the attach",
    (await run("net")).body.text,
    "REQ-001 200 GET XHR https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
  );

  await sendA(1001, "Test.page", { name: "base" });
  await run("snap");
  await clicksA();

  const tabs = await jpost("/run", {
    browser: "shopee-A",
    script: "tab /seller\\.shopee/\nget title",
  });
  chk("tab /re/ makes the one matching tab current", tabs.status, 200);
  const twoMatch = await jpost("/run", { script: "tab /seller\\.shopee/" });
  chk(
    "...and with two browsers that both have one, it is ambiguous",
    `${twoMatch.status} ${twoMatch.body.code}`,
    "400 AMBIGUOUS_TAB",
  );
  const openRun = await jpost("/run", {
    browser: "shopee-A",
    script: "open https://shop.example/\nget url\nclose\ntabs",
  });
  chk("open, read, close in one script", openRun.status, 200);
  chk(
    "...open makes the new tab current",
    /^✓ open https:\/\/shop\.example\/ {2}t\d+ {2}loaded \d+ms$/m.test(openRun.body.text),
    true,
  );
  chk(
    "...and after close there is no current tab",
    openRun.body.text.endsWith("-- no current tab"),
    true,
  );
  const handleA = hA;
  chkc(
    "CLI booey run prints the transcript",
    cli("run", "-t", handleA, "get title"),
    `✓ get title  "shopee-A (mock)"\n-- ${handleA} shopee-A`,
  );
  const cliExit = (...a) => {
    try {
      cli(...a);
      return 0;
    } catch (e) {
      return `${e.status} ${String(e.stdout).split("\n")[0]}${String(e.stderr).split("\n")[0]}`;
    }
  };
  chk(
    "...exits 1 when a step failed",
    cliExit("run", "-t", handleA, "click e99999"),
    '1 ✗ click e99999: UNKNOWN_REF "e99999" was never shown for this tab; take a snapshot',
  );
  chkc(
    "...and 2 when the script does not parse",
    cliExit("run", "-t", handleA, "click"),
    "2 booey: BAD_SCRIPT line 1 col 6",
  );
  let parseErr = "";
  try {
    cli("run", "-t", handleA, "click");
  } catch (e) {
    parseErr = String(e.stderr);
  }
  chk(
    "...printing the problem once",
    parseErr.trim().split("\n").length === 1 && parseErr.includes("line 1 col 6"),
    true,
  );
  const ev = await run("events +console\nevents -console");
  chkc(
    "events +x adds an extra on top of the base",
    ev.body.text,
    "✓ events +console  +Runtime.consoleAPICalled +Runtime.exceptionThrown",
  );
  chkc("...and -x takes it away again", ev.body.text, "✓ events -console  base only");
  chk(
    "events cannot remove a base event",
    (await run("events -Network.requestWillBeSent")).body.code,
    "BAD_SCRIPT",
  );

  chkc(
    "an out-of-process frame's input gets a frame ref",
    await snapA(1002),
    'f1e4 textbox "iframe 里的输入"',
  );
  const inFrame = await act(1002, [{ cmd: "click", ref: "f1e4" }]);
  chk(
    "a click by frame ref lands inside the out-of-process frame",
    `${inFrame.status} ${JSON.stringify(await clicksA(1002))}`,
    '200 ["frame-input"]',
  );
  const filled = await act(1002, [{ cmd: "fill", ref: "f1e4", text: "你好" }]);
  chk(
    "fill focuses, selects all, and inserts the text",
    `${filled.status} ${JSON.stringify((await sendA(1002, "Test.clicks", {})).body.result.typed)}`,
    '200 ["你好"]',
  );

  chk(
    "each action releases the page objects it resolved",
    (await sendA(1002, "Test.objects", {})).body.result.live,
    0,
  );
  const frameUrl = async (script) => {
    const r = await jpost("/run", { browser: "shopee-A", tab: 1002, script });
    return r.body.steps?.[0]?.result?.result?.frameTree?.frame?.url ?? `${r.status} ${r.body.code}`;
  };
  chk(
    "cdp --frame f1 goes to the out-of-process frame's session",
    await frameUrl("cdp --frame f1 Page.getFrameTree"),
    "https://example.com/",
  );
  chk(
    "...and without --frame to the tab's own",
    await frameUrl("cdp Page.getFrameTree"),
    "https://seller.shopee.tw/portal/product/list",
  );
  chk(
    "cdp --frame of a frame never seen is 404 NOT_FOUND",
    await frameUrl("cdp --frame f9 Page.getFrameTree"),
    "404 NOT_FOUND",
  );

  await sendA(1002, "Test.detachSession", {});
  await wait(100);
  chk(
    "cdp --frame of a frame whose session detached is 404 NOT_FOUND",
    await frameUrl("cdp --frame f1 Page.getFrameTree"),
    "404 NOT_FOUND",
  );
  chk(
    "a frame whose session detached (Target.detachedFromTarget) leaves the snapshot",
    (await snapA(1002)).includes("f1:"),
    false,
  );

  // The debugger went away and nothing said so: the command never reached the
  // page, so the daemon re-attaches and sends it once more.
  await sendA(1002, "Test.loseDebugger", {});
  const healedSend = await sendA(1002, "Runtime.evaluate", { expression: "x" });
  chk(
    "a command that finds the debugger gone re-attaches and runs once",
    `${healedSend.status} ${healedSend.body.result?.result?.value}`,
    "200 shopee-A (mock)",
  );

  // ---- tab operations: open / close steps (chrome.tabs, the browser lane) ----
  const handlesA = async () => (await tabsOf("shopee-A")).map((t) => t.tab);
  const opened = await jpost("/run", {
    browser: "shopee-A",
    script: "open https://example.com/new",
  });
  const newTab = opened.body.tab;
  chk("open answers the new tab", newTab.url, "https://example.com/new");
  chk("opened tab appears in tabs", (await handlesA()).includes(newTab.tab), true);
  chk("an opened tab is not its window's active tab", newTab.active, false);
  const activated = await jpost("/run", { browser: "shopee-A", script: `activate ${newTab.tab}` });
  chk("activate answers the tab, now active", activated.body.steps?.[0]?.result?.tab?.active, true);
  const activeLines = (await jpost("/run", { browser: "shopee-A", script: "tabs" })).body.text
    .split("\n")
    .filter((l) => l.includes("*active"));
  chk(
    "tabs then shows only the activated tab as active",
    activeLines.map((l) => l.trim().split(" ")[0]).join(","),
    newTab.tab,
  );
  const reactivated = await jpost("/run", { tab: hA, script: "activate\nget title" });
  chk(
    "activate with no handle selects the current tab and keeps it current",
    `${reactivated.status} ${(await tabsOf("shopee-A")).find((t) => t.tab === hA)?.active}`,
    "200 true",
  );

  const wedged = cdp(undefined, newTab.tab, "Test.noReply");
  await wait(20);
  t = now();
  const closed = await jpost("/run", { tab: newTab.tab, script: "close" });
  chk("close does not queue behind the tab's wedged command", msSince(t) < 250, true);
  chk("close answers the handle it closed", closed.body.steps?.[0]?.result?.closed, newTab.tab);
  chk(
    "a closed tab leaves the attached list at once, before the ext's detached push",
    (await attachedHandles()).includes(newTab.tab),
    false,
  );
  const afterClose = await cdp(undefined, newTab.tab, "Runtime.evaluate");
  chk(
    "a command right after close is 404 UNKNOWN_TAB",
    `${afterClose.status} ${afterClose.body.code}`,
    "404 UNKNOWN_TAB",
  );
  const wedgedR = await wedged;
  chk(
    "closing fails the tab's in-flight command: the tab is gone",
    `${wedgedR.status} ${wedgedR.body.code}`,
    "404 UNKNOWN_TAB",
  );
  chk("closed tab leaves tabs", (await handlesA()).includes(newTab.tab), false);
  const closeUnknown = await jpost("/run", { browser: "shopee-A", script: "close t4242" });
  chk(
    "close of an unknown handle is 404 UNKNOWN_TAB",
    `${closeUnknown.status} ${closeUnknown.body.code} ${closeUnknown.body.retriable}`,
    "404 UNKNOWN_TAB false",
  );
  chk(
    "open without a url is 400 BAD_SCRIPT",
    (await jpost("/run", { browser: "shopee-A", script: "open" })).body.code,
    "BAD_SCRIPT",
  );

  // CLI: one line of sugar per command; -t / -b / --json are the CLI's.
  chkc("CLI sugar eval", cli("eval", "x", "-t", hA), '✓ eval x  "shopee-A (mock)"');
  {
    // macOS takes pipe writes asynchronously: exiting right after console.log
    // kept only the pipe buffer's 64KB of a larger output.
    const out = cli(
      "run",
      "--json",
      "--max-out",
      "400000",
      "-t",
      hA,
      "eval --chars 300000 BIG 200000",
    );
    let parsed = null;
    try {
      parsed = JSON.parse(out);
    } catch {}
    chk(
      "CLI --json output past a pipe's 64KB buffer arrives whole",
      `${out.length > 200000} ${parsed?.ok}`,
      "true true",
    );
  }
  chkc("CLI sugar browsers lists B", cli("browsers"), "shopee-B");
  chkc("CLI sugar snap prints the agent text", cli("snap", "-t", hA), 'e4 button "加入购物车"');
  chkc("CLI sugar click acts on a ref the snap showed", cli("click", "e4", "-t", hA), "✓ click e4");
  chkc(
    "CLI sugar quotes an argument with spaces",
    cli("wait", "--gone", "no such text here", "-t", hA),
    '✓ wait --gone "no such text here"  gone',
  );
  chk(
    "CLI --json prints the RunResult",
    JSON.parse(cli("get", "title", "-t", hA, "--json")).steps[0].result.value,
    "shopee-A (mock)",
  );
  const cliOpen = cli("open", "https://example.com/cli", "-b", "shopee-A");
  const cliHandle = cliOpen.match(/ {2}(t\d+) {2}/)?.[1];
  chkc("CLI sugar open prints the new tab's handle", cliOpen, "✓ open https://example.com/cli  t");
  chkc("CLI sugar close", cli("close", cliHandle), `✓ close ${cliHandle}`);
  chk("CLI close removed the tab", (await handlesA()).includes(cliHandle), false);
  chkc("CLI sugar reload", cli("reload", "-t", hA), "✓ reload");
  chkc("CLI sugar back", cli("back", "-t", hA), "✓ back");
  chkc("CLI sugar forward", cli("forward", "-t", hA), "✓ forward");

  // ---- reconnect: the Browser outlives its link, the Tab its attachment ----
  const page1001 = async () => ({ attached: (await attachedHandles()).includes(hA) });
  const readA = (cursor) =>
    jget(`/events?browser=shopee-A&tab=1001${cursor ? `&cursor=${cursor}` : ""}`).then(
      (r) => r.body,
    );
  /** Drop browser A's link (the mock says hello again) and wait for it to be back. */
  async function reconnectA(params) {
    const r = await sendA(1001, "Test.reconnect", params);
    const back = await pollUntil(async () => {
      return (await connected()).some((b) => b.label === "shopee-A");
    });
    await wait(300); // the reconcile's attach round trip, and the burst it re-emits
    return { r, back };
  }
  await sendA(1001, "Test.page", { name: "base" });
  await snapA();
  await clicksA();
  await wait(300);
  let mark = await readA();

  const gone1 = await reconnectA({ mode: "ws", ms: 400 });
  chk(
    "the command in flight when the link drops fails retriable",
    `${gone1.r.status} ${gone1.r.body.code} ${gone1.r.body.retriable}`,
    "503 EXT_DISCONNECTED true",
  );
  chk("the browser comes back under the same id", !!gone1.back, true);
  const kept = await readA(mark.cursor);
  chk("WS drop with the worker alive keeps the attachment", (await page1001()).attached, true);
  chk("...and the cursor's attachment: no reset", kept.reset, false);
  chk("...and reports the gap as truncated, never as silence", kept.truncated, true);
  chk("...the events after the gap arrive", JSON.stringify(kept.events).includes("REQ-001"), true);
  chk("...reading on from there is whole again", (await readA(kept.cursor)).truncated, false);
  const keptRef = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "...and the refs: a ref from before the drop clicks its element",
    `${keptRef.status} ${JSON.stringify(await clicksA())}`,
    '200 ["add-cart"]',
  );

  const during = sendA(1001, "Test.reconnect", { mode: "ws", ms: 500 });
  await wait(100);
  const whileAway = await sendA(1001, "Runtime.evaluate", {});
  chk(
    "while the link is down the browser is still known: 503 EXT_DISCONNECTED, not 404",
    `${whileAway.status} ${whileAway.body.code}`,
    "503 EXT_DISCONNECTED",
  );
  await during;
  await pollUntil(async () => (await connected()).some((b) => b.label === "shopee-A"));
  await wait(300);

  mark = await readA();
  await reconnectA({ mode: "ws", navigate: "base" });
  const navRef = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "a navigation while the link was down: the ref is STALE_REF, though the node id is reused",
    `${navRef.status} ${navRef.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );
  await snapA();

  mark = await readA();
  await reconnectA({ mode: "sw" });
  const afterSw = await readA(mark.cursor);
  chk(
    "a worker restart that kept the session: the attachment and its cursor stay",
    `${(await page1001()).attached} ${afterSw.reset} ${afterSw.truncated}`,
    "true false true",
  );
  chk(
    "...the filter is installed again, so events flow",
    JSON.stringify(afterSw.events).includes("REQ-001"),
    true,
  );
  const swAttach = await jpost("/run", { browser: "shopee-A", tab: 1001, script: "events +dom" });
  chk("...and attaching it again is no DEBUGGER_BUSY", swAttach.status, 200);

  mark = await readA();
  await reconnectA({ mode: "sw-unprobed" });
  chk(
    "a worker restart that lost track of the session ends the attachment",
    (await page1001()).attached,
    false,
  );
  const reattached = await act(1001, [{ cmd: "click", ref: "e4" }]);
  chk(
    "...the next use re-attaches (adopting the session Chrome kept), and a ref of the same document still clicks",
    `${reattached.status} ${JSON.stringify(await clicksA())}`,
    '200 ["add-cart"]',
  );
  chk(
    "...its log is a new generation: the old cursor reads reset",
    (await readA(mark.cursor)).reset,
    true,
  );

  mark = await readA();
  await reconnectA({ mode: "debugger" });
  chk("the debugger died with the worker: the attachment ends", (await page1001()).attached, false);
  const reborn = await readA(mark.cursor);
  chk(
    "...and the next read attaches afresh: reset, never silence",
    `${reborn.reset} ${(await page1001()).attached}`,
    "true true",
  );

  // same-id reconnect keeps identity (kicks stale, updates label)
  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-A", "shopee-A-renamed"]);
  const renamed = await pollUntil(async () => {
    const bs = await connected();
    return bs.length === 2 && bs.some((b) => b.label === "shopee-A-renamed") ? bs : null;
  });
  chk("still 2 after reconnect", renamed ? renamed.length : -1, 2);
  chkc("label updated", JSON.stringify(renamed || []), "shopee-A-renamed");

  chk("no response in this suite was a 2xx with ok:false", JSON.stringify(okFalse2xx), "[]");

  console.log(`\n===== RESULT PASS=${pass} FAIL=${fail} =====`);
} catch (e) {
  // fetch says only "fetch failed"; the reason (reset, refused) is its cause.
  console.log("HARNESS ERROR:", e.message, e.cause ?? "");
  fail++;
} finally {
  cleanup();
  await wait(100);
  process.exit(fail ? 1 : 0);
}
