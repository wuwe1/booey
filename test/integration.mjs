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

  // addressing (eval via /send requires attach first)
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
  chk(
    "not-attached status 409",
    (await jpost("/send", { browser: "shopee-B", tabId: 1001, method: "Page.reload", params: {} }))
      .status,
    409,
  );

  // tabs per browser
  chkc("tabs A", JSON.stringify((await jget("/tabs?browser=shopee-A")).body.tabs), "shopee-A");
  chkc("tabs B", JSON.stringify((await jget("/tabs?browser=shopee-B")).body.tabs), "shopee-B");

  // event cache isolation
  await wait(350); // mock pushes events 200ms after attach
  const evA = (await jget("/events?browser=shopee-A&tabId=1001")).body;
  chkc("A has REQ-001", JSON.stringify(evA.events), "REQ-001");
  chk("B 1001 empty", (await jget("/events?browser=shopee-B&tabId=1001")).body.events.length, 0);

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
  chk("first pull nextSeq", evA.nextSeq, 3);
  await jpost("/events/subscribe", { browser: "shopee-A", tabId: 1001, events: ["net"] });
  await wait(350);
  const inc = (await jget(`/events?browser=shopee-A&tabId=1001&since=${evA.nextSeq}`)).body;
  chk("since cursor returns only the new events", inc.events.length, 3);
  chk("since cursor starts at seq 4", inc.events[0].seq, 4);
  chk("incremental pull is not truncated", inc.truncated, false);

  // Same buffer read from 0: cap is 4, six events were pushed, so it has holes
  // and says so instead of quietly returning a short list.
  const full = (await jget("/events?browser=shopee-A&tabId=1001")).body;
  chk("full pull reports truncation", full.truncated, true);
  chk("full pull reports how many were lost", full.dropped, 2);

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
  const held = (await jget("/events?browser=shopee-A&tabId=1001")).body.events;
  const sent = held.findLast((e) => e.method === "Network.requestWillBeSent");
  chk(
    "CLI net list takes the URL from the response when requestWillBeSent is not in view",
    netList("--since", String(sent.seq)).requests[0]?.url,
    "https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
  );

  // An event that lands for a tab nobody attached (a late one, after a detach)
  // must not bring that tab's state back.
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
  chk(
    "stray event for an unattached tab is not cached",
    (await jget("/events?browser=shopee-A&tabId=1999")).body.events.length,
    0,
  );
  chk(
    "...does not open a session pool",
    (await jget("/sessions?browser=shopee-A&tabId=1999")).body.sessions.length,
    0,
  );
  chk(
    "...does not move a revision",
    (await jget("/page?browser=shopee-A&tabId=1999")).body.revision,
    0,
  );

  // A cursor must stay honest across a reattach, which replaces the ring.
  const evB = (q) => jget(`/events?browser=shopee-B&tabId=1002${q}`).then((r) => r.body);
  await jpost("/events/subscribe", { browser: "shopee-B", tabId: 1002, events: ["nav"] });
  await wait(350);
  const beforeReset = await evB("");
  chk("two bursts held before the reset", beforeReset.nextSeq, 2);
  await jpost("/detach", { browser: "shopee-B", tabId: 1002 });
  await jpost("/attach", { browser: "shopee-B", tabId: 1002 });
  await wait(350);
  const caughtUp = await evB(`&since=${beforeReset.nextSeq}`);
  chk("a caught-up cursor sees the post-reattach event", caughtUp.events.length, 1);
  chk("...not reported as a loss", caughtUp.truncated, false);
  chk(
    "a cursor with unread events before the reattach is told they are gone",
    (await evB(`&since=${beforeReset.nextSeq - 1}`)).truncated,
    true,
  );
  chk(
    "a cursor from another timeline (ahead of nextSeq) reads as truncated",
    (await evB("&since=100")).truncated,
    true,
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
    (await sendA(1002, "Runtime.evaluate", {})).body.code,
    "TAB_NOT_ATTACHED",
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
  const afterClose = await sendA(newTab.tabId, "Runtime.evaluate", {});
  chk(
    "send right after close is 409 TAB_NOT_ATTACHED, before the ext's detached push",
    `${afterClose.status} ${afterClose.body.code}`,
    "409 TAB_NOT_ATTACHED",
  );
  const browserA = (await jget("/browsers")).body.browsers.find((b) => b.label === "shopee-A");
  chk("closed tab leaves the attached list", browserA.attached.includes(newTab.tabId), false);
  const wedgedR = await wedged;
  chk(
    "closing fails the tab's in-flight command as detached",
    `${wedgedR.status} ${wedgedR.body.code}`,
    "409 TAB_DETACHED",
  );
  chk("closed tab leaves /tabs", (await tabIdsA()).includes(newTab.tabId), false);
  for (const op of ["close", "activate"]) {
    const r = await jpost(`/tabs/${op}`, { browser: "shopee-A", tabId: 4242 });
    chk(
      `tabs/${op} of an unknown id is 404 TAB_NOT_FOUND`,
      `${r.status} ${r.body.code} ${r.body.retriable}`,
      "404 TAB_NOT_FOUND false",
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
