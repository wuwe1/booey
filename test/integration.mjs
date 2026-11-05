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
  });
  if (!(await pollUntil(async () => (await jget("/status")).status === 200)))
    throw new Error("daemon never came up");

  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-A", "shopee-A"]);
  spawnNode(["daemon/test-mock-ext.ts", String(PORT), "browser-B", "shopee-B"]);
  if (!(await pollUntil(async () => (await jget("/browsers")).body.browsers.length === 2)))
    throw new Error("two browsers never registered");

  // discovery
  const browsers = (await jget("/browsers")).body.browsers;
  chk("browsers count=2", browsers.length, 2);
  chkc("has shopee-A", JSON.stringify(browsers), "shopee-A");
  chkc("has shopee-B", JSON.stringify(browsers), "shopee-B");

  // addressing
  await jpost("/attach", { browser: "shopee-A", tabId: 1001, events: ["net"] });
  await jpost("/attach", { browser: "shopee-B", tabId: 1002 });
  const evalReq = (tabId, browser) =>
    jpost("/send", { browser, tabId, method: "Runtime.evaluate", params: { expression: "x" } });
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
  const amb = await jpost("/send", { tabId: 1001, method: "Runtime.evaluate", params: {} });
  chk("ambiguous status 400", amb.status, 400);
  chkc("ambiguous msg", amb.body.error, "specify browser");
  chk(
    "unknown status 404",
    (await jpost("/send", { browser: "nope", tabId: 1001, method: "Runtime.evaluate", params: {} }))
      .status,
    404,
  );
  const firstUse = await jpost("/send", {
    browser: "shopee-B",
    tabId: 1001,
    method: "Page.reload",
    params: {},
  });
  chk("a command on a tab nobody attached attaches it on first use", firstUse.status, 200);
  chk(
    "...with the default subscription",
    (await jget("/page?browser=shopee-B&tabId=1001")).body.events.includes("Page.loadEventFired"),
    true,
  );

  // tabs per browser
  chkc("tabs A", JSON.stringify((await jget("/tabs?browser=shopee-A")).body.tabs), "shopee-A");
  chkc("tabs B", JSON.stringify((await jget("/tabs?browser=shopee-B")).body.tabs), "shopee-B");

  // tab handles: daemon-issued, unique across browsers, enough to name a tab alone
  const listA = (await jget("/tabs?browser=shopee-A")).body.tabs;
  const listB = (await jget("/tabs?browser=shopee-B")).body.tabs;
  chk(
    "every listed tab carries a handle and a status",
    [...listA, ...listB].every((t) => /^t\d+$/.test(t.handle) && t.status === "complete"),
    true,
  );
  chk(
    "handles are unique across browsers",
    new Set([...listA, ...listB].map((t) => t.handle)).size,
    listA.length + listB.length,
  );
  const handleB = listB.find((t) => t.tabId === 1001).handle;
  chkc(
    "a handle names its tab with no browser selector, with two browsers connected",
    (await jpost("/send", { tabId: handleB, method: "Runtime.evaluate", params: {} })).body.result
      ?.result?.value,
    "shopee-B (mock)",
  );
  chk(
    "...and the same handle again later",
    (await jget("/tabs?browser=shopee-B")).body.tabs.find((t) => t.tabId === 1001).handle,
    handleB,
  );
  chk(
    "an unknown handle is 404 UNKNOWN_TAB",
    (await jpost("/send", { tabId: "t9999", method: "Runtime.evaluate" })).body.code,
    "UNKNOWN_TAB",
  );

  // event cache isolation
  await wait(350); // mock pushes events 200ms after attach
  const evA = (await jget("/events?browser=shopee-A&tabId=1001")).body;
  chkc("A has REQ-001", JSON.stringify(evA.events), "REQ-001");
  chk(
    "B's tab 1001 holds none of A's events",
    JSON.stringify((await jget("/events?browser=shopee-B&tabId=1001")).body.events).includes(
      "REQ-001",
    ),
    false,
  );

  // ---- v4: event subscriptions ----

  // Subscribed to `net` — the 3 aggregator methods arrive...
  chk("net preset delivers 3 events", evA.events.length, 3);
  // ...and Network.dataReceived, which no preset covers, is dropped at the ext.
  chk(
    "unsubscribed method never crosses the wire",
    JSON.stringify(evA.events).includes("dataReceived"),
    false,
  );
  // Page.loadEventFired is not in `net` either, so it is absent too.
  chk(
    "only subscribed domains delivered",
    JSON.stringify(evA.events).includes("loadEventFired"),
    false,
  );

  // Default subscription is `nav`: attaching without asking gets no Network at all.
  await jpost("/attach", { browser: "shopee-B", tabId: 1001 });
  await wait(350);
  const defB = (await jget("/events?browser=shopee-B&tabId=1001")).body;
  chk("default attach yields Page lifecycle only", defB.events.length, 1);
  chkc("...and it is loadEventFired", JSON.stringify(defB.events), "loadEventFired");
  chk(
    "default subscription is nav",
    JSON.stringify(
      (await jget("/events/subscribe?browser=shopee-B&tabId=1001")).body.events,
    ).includes("Network."),
    false,
  );

  // Bad selectors are rejected loudly rather than subscribing to nothing.
  const badSel = await jpost("/events/subscribe", {
    browser: "shopee-B",
    tabId: 1001,
    events: ["bogus-preset"],
  });
  chk("bad selector status 400", badSel.status, 400);
  chkc("bad selector message names the presets", badSel.body.error, "preset");

  // A well-shaped but nonexistent domain can only be caught by the browser.
  const badDom = await jpost("/events/subscribe", {
    browser: "shopee-B",
    tabId: 1001,
    events: ["Bogus.*"],
  });
  chkc("unknown domain reported as failed", JSON.stringify(badDom.body.result?.failed), "Bogus");

  // Cursor: a second burst is readable incrementally, without re-reading the first.
  chk(
    "a cursor names the boot, the attachment, and the last seq",
    /^\w+\.\d+\.3$/.test(evA.cursor),
    true,
  );
  await jpost("/events/subscribe", { browser: "shopee-A", tabId: 1001, events: ["net"] });
  await wait(350);
  const inc = (await jget(`/events?browser=shopee-A&tabId=1001&cursor=${evA.cursor}`)).body;
  chk("a cursor returns only the new events", inc.events.length, 3);
  chk("...starting at seq 4", inc.events[0].seq, 4);
  chk("an incremental pull is not truncated", inc.truncated, false);
  chk("...nor reset", inc.reset, false);

  // The same log read whole: cap is 4, six events were pushed, so it has holes
  // and says so instead of quietly returning a short list.
  const full = (await jget("/events?browser=shopee-A&tabId=1001")).body;
  chk("a whole read of an overwritten ring reports truncation", full.truncated, true);
  chk("...holding the newest four", full.events.map((e) => e.seq).join(), "3,4,5,6");

  // Subscription state survives being asked for.
  chkc(
    "subscription is readable",
    JSON.stringify((await jget("/events/subscribe?browser=shopee-A&tabId=1001")).body.events),
    "Network.responseReceived",
  );

  // `net list --filter` filters requests by URL, which is what a caller means.
  const netList = (...a) => JSON.parse(cli("net", "1001", "list", ...a, "--browser", "shopee-A"));
  const byUrl = netList("--filter", "get_product_extensive");
  chk(
    "CLI net list --filter matches the request URL",
    byUrl.requests.length === 1 && byUrl.requests[0].url.includes("get_product_extensive"),
    true,
  );
  chk(
    "...and drops requests whose URL does not match",
    netList("--filter", "no-such-api").requests.length,
    0,
  );
  const held = (await jget("/events?browser=shopee-A&tabId=1001")).body;
  const sent = held.events.findLast((e) => e.method === "Network.requestWillBeSent");
  const afterSent = `${held.cursor.split(".").slice(0, 2).join(".")}.${sent.seq}`;
  chk(
    "CLI net list takes the URL from the response when requestWillBeSent is not in view",
    netList("--cursor", afterSent).requests[0]?.url,
    "https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
  );

  // An event that lands for a tab nobody attached (a late one, after a detach)
  // must not bring that tab's state back.
  await jget("/tabs?browser=shopee-A"); // the daemon knows tab 1999 (only tabs.list has it)
  for (const ev of [
    {
      method: "Target.attachedToTarget",
      params: { sessionId: "S-STRAY", targetInfo: { targetId: "T-STRAY", type: "iframe" } },
    },
    { method: "Page.frameNavigated", params: {} },
  ])
    await jpost("/send", {
      browser: "shopee-A",
      tabId: 1001,
      method: "Test.strayEvent",
      params: { tabId: 1999, ...ev },
    });
  await wait(100);
  const stray = (await jget("/page?browser=shopee-A&tabId=1999")).body;
  chk(
    "a stray event does not attach the tab or move its revision",
    `${stray.attached} ${stray.revision}`,
    "false 0",
  );
  chk(
    "...nor open a session pool",
    (await jget("/sessions?browser=shopee-A&tabId=1999")).body.sessions.length,
    0,
  );
  chk(
    "a tab the browser does not have is 404 UNKNOWN_TAB, not a zero-filled answer",
    `${(await jget("/page?browser=shopee-A&tabId=4242")).status} ${(await jget("/events?browser=shopee-A&tabId=4242")).body.code}`,
    "404 UNKNOWN_TAB",
  );

  // A cursor must stay honest across a reattach, which starts a new log.
  const evB = (q) => jget(`/events?browser=shopee-B&tabId=1002${q}`).then((r) => r.body);
  await jpost("/events/subscribe", { browser: "shopee-B", tabId: 1002, events: ["nav"] });
  await wait(350);
  const beforeReset = await evB("");
  chk("two bursts held before the re-attach", beforeReset.events.length, 2);
  await jpost("/detach", { browser: "shopee-B", tabId: 1002 });
  await jpost("/attach", { browser: "shopee-B", tabId: 1002 });
  await jpost("/events/subscribe", { browser: "shopee-B", tabId: 1002, events: ["nav"] });
  await wait(350);
  // The new log holds as many events as the old cursor had read, so only the
  // generation tells the two apart.
  const caughtUp = await evB(`&cursor=${beforeReset.cursor}`);
  chk("a cursor from before a re-attach reads reset, never silence", caughtUp.reset, true);
  chk("...and gets everything the new attachment holds", caughtUp.events.length, 2);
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
    (await jget("/events?browser=shopee-B&tabId=1002&cursor=x")).status,
    400,
  );

  // concurrency
  const [ra, rb] = await Promise.all([evalReq(1001, "shopee-A"), evalReq(1002, "shopee-B")]);
  chkc("parallel A", ra.body.result.result.value, "shopee-A (mock)");
  chkc("parallel B", rb.body.result.result.value, "shopee-B (mock)");

  // status
  const st = (await jget("/status")).body;
  chk("status browserCount", st.browserCount, 2);
  chk("status browsers carry subscriptions", typeof st.browsers[0].subscriptions, "object");

  // ---- v3: message ids, per-tab lanes, give-up semantics ----
  const now = () => process.hrtime.bigint();
  const msSince = (t) => Number(process.hrtime.bigint() - t) / 1e6;
  const sendA = (tabId, method, params, extra = {}) =>
    jpost("/send", { browser: "shopee-A", tabId, method, params, ...extra });

  await jpost("/attach", { browser: "shopee-A", tabId: 1002 });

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

  // The `ordered` override forces a read to serialize too.
  t = now();
  await Promise.all([
    sendA(1001, "Accessibility.getFullAXTree", { ms: 120 }, { ordered: true }),
    sendA(1001, "Accessibility.getFullAXTree", { ms: 120 }, { ordered: true }),
  ]);
  const forcedMs = msSince(t);
  chk(`ordered:true override serializes (${forcedMs.toFixed(0)}ms)`, forcedMs > 200, true);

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
  await jpost("/attach", { browser: "shopee-A", tabId: 1001 });

  chk(
    "status reports inflight count",
    typeof (await jget("/status")).body.browsers[0].inflight,
    "number",
  );
  // The daemon↔ext message id is internal plumbing and must not reach a caller.
  chk(
    "send response carries no wire id",
    "id" in (await sendA(1001, "Runtime.evaluate", {})).body,
    false,
  );
  chk("status version", (await jget("/status")).body.version, 8);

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
    "a page exception through /send stays a 200 with exceptionDetails",
    `${pageThrew.status} ${pageThrew.body.ok} ${!!pageThrew.body.result?.exceptionDetails}`,
    "200 true true",
  );
  await sendA(1002, "Test.devtools", {});
  await jpost("/detach", { browser: "shopee-A", tabId: 1002 });
  const busy = await jpost("/attach", { browser: "shopee-A", tabId: 1002 });
  chk(
    "attaching a tab another debugger holds is 409 DEBUGGER_BUSY",
    `${busy.status} ${busy.body.code}`,
    "409 DEBUGGER_BUSY",
  );
  chk(
    "...and the tab is not left half-attached",
    (await jget("/page?browser=shopee-A&tabId=1002")).body.attached,
    false,
  );
  const freshSessions = await jpost("/attach", {
    browser: "shopee-A",
    tabId: 1002,
    sessions: true,
  });
  chk(
    "a fresh attach with sessions holds the frame its own setup announced, before it answered",
    freshSessions.body.result?.sessions?.length,
    1,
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
  const snap = await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });
  chk("snapshot ok", snap.body.ok, true);
  chk("snapshot text names the button by its ref", snap.body.result.text, 'e4 button "加入购物车"');
  chk(
    "GET /snapshot (the snapshot cache) is gone",
    (await jget("/snapshot?browser=shopee-A&tabId=1001")).status,
    404,
  );
  const scoped = await jpost("/snapshot", { browser: "shopee-A", tabId: 1001, scope: "e999" });
  chk("a scope that is not on the page is 404", scoped.status, 404);
  await sendA(1001, "Test.dirty", {});
  await wait(100);
  const revBeforeClear = (await jget("/page?browser=shopee-A&tabId=1001")).body.revision;
  chk("revision moved before the clear", revBeforeClear > 0, true);
  await jpost("/events/clear", { browser: "shopee-A", tabId: 1001 });
  chk(
    "events/clear empties the event cache",
    (await jget("/events?browser=shopee-A&tabId=1001")).body.events.length,
    0,
  );
  chk(
    "events/clear keeps the page revision",
    (await jget("/page?browser=shopee-A&tabId=1001")).body.revision,
    revBeforeClear,
  );
  const act = (tabId, actions) => jpost("/act", { browser: "shopee-A", tabId, actions });
  const clicksA = async (tabId = 1001) =>
    (await sendA(tabId, "Test.clicks", {})).body.result.clicks;
  const actAfterClear = await act(1001, [{ ref: "e4", method: "click" }]);
  chk("events/clear keeps the refs: act by ref still runs", actAfterClear.status, 200);
  chk("act by ref clicks that element", JSON.stringify(await clicksA()), '["add-cart"]');
  chk("...and names it in target", actAfterClear.body.result.results[0].target.ref, "e4");

  // ---- refs fail closed (page/refs.ts, page/input.ts) ----
  await sendA(1001, "Test.page", { name: "twins" });
  chk(
    "twins get a ref each",
    (await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 })).body.result.text,
    'e7 button "购买"\ne8 button "购买"',
  );
  const twin = (await sendA(1001, "Test.insertTwin", { before: 8 })).body.result.backend;
  const onOriginal = await act(1001, [{ ref: "e8", method: "click" }]);
  chk(
    "an identical twin inserted before the target: the original is clicked",
    `${onOriginal.status} ${JSON.stringify(await clicksA())}`,
    '200 ["#8"]',
  );
  const unseen = await act(1001, [{ ref: `e${twin}`, method: "click" }]);
  chk(
    "a ref no snapshot showed is 404 UNKNOWN_REF",
    `${unseen.status} ${unseen.body.code} ${JSON.stringify(await clicksA())}`,
    "404 UNKNOWN_REF []",
  );
  const malformed = await act(1001, [{ ref: "button 2", method: "click" }]);
  chk(
    "a malformed ref is 404 UNKNOWN_REF",
    `${malformed.status} ${malformed.body.code}`,
    "404 UNKNOWN_REF",
  );

  await sendA(1001, "Test.page", { name: "base" });
  const left = await act(1001, [{ ref: "e8", method: "click" }]);
  chk(
    "a ref whose node left the page is 409 STALE_REF",
    `${left.status} ${left.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );

  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });
  await sendA(1001, "Test.navigate", {});
  await wait(100);
  const navigated = await act(1001, [{ ref: "e4", method: "click" }]);
  chk(
    "a ref from before a navigation is 409 STALE_REF, though the new page reuses its node id",
    `${navigated.status} ${navigated.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });
  chk(
    "a fresh snapshot makes the ref good again",
    (await act(1001, [{ ref: "e4", method: "hover" }])).status,
    200,
  );

  await sendA(1001, "Test.page", { name: "far" });
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001, all: true });
  const below = await act(1001, [{ ref: "e10", method: "click" }]);
  chk(
    "a button below the fold is scrolled to, hit-tested where Chrome looks, and clicked",
    `${below.status} ${JSON.stringify(await clicksA())}`,
    '200 ["far"]',
  );
  await sendA(1001, "Test.page", { name: "base" });
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });

  await sendA(1001, "Test.cover", { on: true });
  const tCover = now();
  const obscured = await act(1001, [{ ref: "e4", method: "click" }]);
  chk(
    "a covered element is 409 NOT_INTERACTABLE, retriable, and never clicked",
    `${obscured.status} ${obscured.body.code} ${obscured.body.retriable} ${JSON.stringify(await clicksA())}`,
    "409 NOT_INTERACTABLE true []",
  );
  chkc("...naming what covers it", obscured.body.error, "div#cookie-banner");
  chk("...after waiting out the actionable budget", msSince(tCover) >= 200, true);
  await sendA(1001, "Test.cover", { on: false });

  await sendA(1001, "Test.page", { name: "form" });
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });
  const batch = await act(1001, [
    { ref: "e9", method: "click" },
    { ref: "e9", method: "hover" },
  ]);
  chk(
    "a navigating click: the next action on its ref is STALE_REF",
    `${batch.status} ${batch.body.code} ${JSON.stringify(await clicksA())}`,
    '409 STALE_REF ["submit"]',
  );
  chk(
    "...and the error carries the action that ran",
    JSON.stringify(batch.body.results?.map((r) => [r.method, r.ok])),
    '[["click",true]]',
  );
  await sendA(1001, "Test.page", { name: "base" });

  await jpost("/attach", { browser: "shopee-A", tabId: 1002, sessions: true });
  await wait(250);
  chkc(
    "an out-of-process frame's input gets a frame ref",
    (await jpost("/snapshot", { browser: "shopee-A", tabId: 1002 })).body.result.text,
    'f1e4 textbox "iframe 里的输入"',
  );
  const inFrame = await act(1002, [{ ref: "f1e4", method: "click" }]);
  chk(
    "a click by frame ref lands inside the out-of-process frame",
    `${inFrame.status} ${JSON.stringify(await clicksA(1002))}`,
    '200 ["frame-input"]',
  );
  const filled = await act(1002, [{ ref: "f1e4", method: "fill", args: ["你好"] }]);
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

  // The debugger went away and nothing said so: the command never reached the
  // page, so the daemon re-attaches and sends it once more.
  await sendA(1002, "Test.loseDebugger", {});
  const healedSend = await sendA(1002, "Runtime.evaluate", { expression: "x" });
  chk(
    "a command that finds the debugger gone re-attaches and runs once",
    `${healedSend.status} ${healedSend.body.result?.result?.value}`,
    "200 shopee-A (mock)",
  );

  // ---- v7: tab operations ----
  const tabIdsA = async () => (await jget("/tabs?browser=shopee-A")).body.tabs.map((t) => t.tabId);
  const opened = await jpost("/tabs/open", { browser: "shopee-A", url: "https://example.com/new" });
  const newTab = opened.body.result.tab;
  chk("tabs/open answers the new tab", newTab.url, "https://example.com/new");
  chk("opened tab appears in /tabs", (await tabIdsA()).includes(newTab.tabId), true);
  const activated = await jpost("/tabs/activate", { browser: "shopee-A", tabId: newTab.tabId });
  chk("tabs/activate returns the tab", activated.body.result.tab.tabId, newTab.tabId);

  await jpost("/attach", { browser: "shopee-A", tabId: newTab.tabId });
  const wedged = sendA(newTab.tabId, "Test.noReply", {});
  await wait(20);
  t = now();
  const closed = await jpost("/tabs/close", { browser: "shopee-A", tabId: newTab.tabId });
  chk("tabs/close does not queue behind the tab's wedged command", msSince(t) < 250, true);
  chk("tabs/close answers {ok:true}", JSON.stringify(closed.body), '{"ok":true}');
  const browserA = (await jget("/browsers")).body.browsers.find((b) => b.label === "shopee-A");
  chk(
    "a closed tab leaves the attached list at once, before the ext's detached push",
    browserA.attached.includes(newTab.tabId),
    false,
  );
  const afterClose = await sendA(newTab.tabId, "Runtime.evaluate", {});
  chk(
    "send right after close is 404 UNKNOWN_TAB",
    `${afterClose.status} ${afterClose.body.code}`,
    "404 UNKNOWN_TAB",
  );
  const wedgedR = await wedged;
  chk(
    "closing fails the tab's in-flight command: the tab is gone",
    `${wedgedR.status} ${wedgedR.body.code}`,
    "404 UNKNOWN_TAB",
  );
  chk("closed tab leaves /tabs", (await tabIdsA()).includes(newTab.tabId), false);
  for (const op of ["close", "activate"]) {
    const r = await jpost(`/tabs/${op}`, { browser: "shopee-A", tabId: 4242 });
    chk(
      `tabs/${op} of an unknown id is 404 UNKNOWN_TAB`,
      `${r.status} ${r.body.code} ${r.body.retriable}`,
      "404 UNKNOWN_TAB false",
    );
  }
  chk(
    "tabs/open without url is 400",
    (await jpost("/tabs/open", { browser: "shopee-A" })).status,
    400,
  );
  chk(
    "/open-tab is gone",
    (await jpost("/open-tab", { browser: "shopee-A", url: "https://example.com/" })).status,
    404,
  );

  // CLI layer
  chkc("CLI eval A", cli("eval", "1001", "x", "--browser", "shopee-A"), "shopee-A (mock)");
  chkc("CLI browsers lists B", cli("browsers"), "shopee-B");

  // CLI L2/L3: snapshot prints the agent text; act clicks a ref it showed.
  chkc(
    "CLI snapshot prints the agent text",
    cli("snapshot", "1001", "--browser", "shopee-A"),
    'e4 button "加入购物车"',
  );
  chkc("CLI page shows revision", cli("page", "1001", "--browser", "shopee-A"), "revision");
  chkc("CLI act clicks by ref", cli("act", "1001", "e4 click", "--browser", "shopee-A"), "click");

  const cliTab = JSON.parse(cli("open", "https://example.com/cli", "--browser", "shopee-A"));
  chk("CLI open prints the new tab", cliTab.url, "https://example.com/cli");
  chkc(
    "CLI activate prints the tab",
    cli("activate", String(cliTab.tabId), "--focus", "--browser", "shopee-A"),
    `"tabId":${cliTab.tabId}`,
  );
  chkc("CLI close", cli("close", String(cliTab.tabId), "--browser", "shopee-A"), '"ok":true');
  chk("CLI close removed the tab", (await tabIdsA()).includes(cliTab.tabId), false);
  chkc(
    "CLI reload sends Page.reload",
    cli("reload", "1001", "--browser", "shopee-A"),
    "Page.reload",
  );
  chkc(
    "CLI back goes to the previous history entry",
    cli("back", "1001", "--browser", "shopee-A"),
    '"sawEntryId":11',
  );
  chkc(
    "CLI forward goes to the next history entry",
    cli("forward", "1001", "--browser", "shopee-A"),
    '"sawEntryId":13',
  );

  // ---- reconnect: the Browser outlives its link, the Tab its attachment ----
  const page1001 = () => jget("/page?browser=shopee-A&tabId=1001").then((r) => r.body);
  const readA = (cursor) =>
    jget(`/events?browser=shopee-A&tabId=1001${cursor ? `&cursor=${cursor}` : ""}`).then(
      (r) => r.body,
    );
  /** Drop browser A's link (the mock says hello again) and wait for it to be back. */
  async function reconnectA(params) {
    const r = await sendA(1001, "Test.reconnect", params);
    const back = await pollUntil(async () => {
      const bs = (await jget("/browsers")).body.browsers;
      return bs.some((b) => b.label === "shopee-A");
    });
    await wait(300); // the reconcile's attach round trip, and the burst it re-emits
    return { r, back };
  }
  await sendA(1001, "Test.page", { name: "base" });
  await jpost("/attach", { browser: "shopee-A", tabId: 1001, events: ["net"] });
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });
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
  const keptRef = await act(1001, [{ ref: "e4", method: "click" }]);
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
  await pollUntil(async () =>
    (await jget("/browsers")).body.browsers.some((b) => b.label === "shopee-A"),
  );
  await wait(300);

  mark = await readA();
  await reconnectA({ mode: "ws", navigate: "base" });
  const navRef = await act(1001, [{ ref: "e4", method: "click" }]);
  chk(
    "a navigation while the link was down: the ref is STALE_REF, though the node id is reused",
    `${navRef.status} ${navRef.body.code} ${JSON.stringify(await clicksA())}`,
    "409 STALE_REF []",
  );
  await jpost("/snapshot", { browser: "shopee-A", tabId: 1001 });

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
  const swAttach = await jpost("/attach", { browser: "shopee-A", tabId: 1001, events: ["net"] });
  chk("...and attaching it again is no DEBUGGER_BUSY", swAttach.status, 200);

  mark = await readA();
  await reconnectA({ mode: "sw-unprobed" });
  chk(
    "a worker restart that lost track of the session ends the attachment",
    (await page1001()).attached,
    false,
  );
  const reattached = await act(1001, [{ ref: "e4", method: "click" }]);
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
    const bs = (await jget("/browsers")).body.browsers;
    return bs.length === 2 && bs.some((b) => b.label === "shopee-A-renamed") ? bs : null;
  });
  chk("still 2 after reconnect", renamed ? renamed.length : -1, 2);
  chkc("label updated", JSON.stringify(renamed || []), "shopee-A-renamed");

  chk("no response in this suite was a 2xx with ok:false", JSON.stringify(okFalse2xx), "[]");

  console.log(`\n===== RESULT PASS=${pass} FAIL=${fail} =====`);
} catch (e) {
  console.log("HARNESS ERROR:", e.message);
  fail++;
} finally {
  cleanup();
  await wait(100);
  process.exit(fail ? 1 : 0);
}
