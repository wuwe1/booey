// @ts-check
// booey extension background — see ../docs/SPEC.md for protocol.
//
// The daemon (WS at ws://127.0.0.1:<port>/ext) is the sole debugger consumer: it
// attaches tabs, subscribes events, and drives chrome.debugger. The popup is only
// a status/identity panel — it reads the browser id, daemon connection state, and
// event counters, and sets the label; it does not attach or inspect traffic (real
// DevTools and the CLI do that better). Its messages are the small read-only API
// at the bottom of this file.
//
// IDENTITY (multi-browser): this build is installed unchanged in every browser.
// Each profile mints a persistent random id in chrome.storage.local on first run;
// since storage is per-profile, two browsers running the same build get distinct
// ids automatically. The id (+ optional user label) is sent in hello, letting one
// daemon address multiple browsers. Do NOT bake an id into the build — the
// extension build id is identical across browsers and can't tell them apart.
//
// THE WIRE is daemon/wire.ts. Message shapes are checked against it (the JSDoc
// types below, `npm run typecheck`); PROTOCOL_VERSION, DEFAULT_PORT, the event
// filter, and the Chrome-error classifier come from wire.gen.js, generated from it.

/** @typedef {import("../daemon/wire.ts").DaemonCmd} DaemonCmd */
/** @typedef {import("../daemon/wire.ts").DaemonMsg} DaemonMsg */
/** @typedef {import("../daemon/wire.ts").ExtMsg} ExtMsg */
/** @typedef {import("../daemon/wire.ts").ExtErr} ExtErr */
/** @typedef {import("../daemon/wire.ts").ChromeApi} ChromeApi */
/** @typedef {import("../daemon/wire.ts").CdpCall} CdpCall */
/** @typedef {import("../daemon/wire.ts").Outcome} Outcome */
/** @typedef {import("../daemon/wire.ts").WireFilter} WireFilter */
/** @typedef {import("../daemon/wire.ts").WireTab} WireTab */
/** @typedef {import("../daemon/wire.ts").ChromeTabId} ChromeTabId */

importScripts("wire.gen.js", "port.js"); // the wire constants + filter + classifier; resolvePort
const RECONNECT_BASE_MS = 1_000;
// Short, because the CLI starts a daemon on first use and waits for the browsers to dial in.
const RECONNECT_MAX_MS = 5_000;
const TABS_CHANGED_DEBOUNCE_MS = 150;
const WS_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024; // above this, shed events (never responses)

// MV3 SW lifecycle: the SW dies after ~30s idle, and setTimeout/setInterval do
// not survive that. Three overlapping mechanisms, weakest last:
//
//   1. offscreen heartbeat — an offscreen document holds a runtime Port and
//      posts on it every second. Port traffic resets the idle timer, so the SW
//      never starts the countdown. This is prevention.
//   2. daemon → ext ping every 25s — same effect while a daemon is connected.
//   3. chrome.alarms — resurrection, not prevention: it wakes a SW that already
//      died so it can reconnect. NOTE Chrome clamps alarm periods to a 30s
//      minimum, so asking for less does not get you less; the old 0.4min/"24s"
//      comment here was wrong. Recovery latency is therefore up to ~30s, which
//      is precisely why (1) exists.
const KEEPALIVE_ALARM = "booey-keepalive";
const KEEPALIVE_PERIOD_MIN = 0.5; // 30s — Chrome's floor; asking for less is ignored
const HEARTBEAT_PORT = "booey-heartbeat";
const HEARTBEAT_DOC = "offscreen-heartbeat.html";

// ---- identity (persistent, per-profile) ----
/** @type {{ id: string, label: string } | null} */
let identity = null;

/** @returns {Promise<{ id: string, label: string }>} */
async function ensureIdentity() {
  if (identity) return identity;
  // NOTE: the storage keys keep the legacy `cdpRelay*` names on purpose. They are
  // the persisted browser id + label; renaming them to `booey*` would read empty
  // on every already-installed browser, minting a fresh id and wiping the label —
  // exactly the identity loss the pinned manifest key exists to prevent. The name
  // on disk is invisible; leave it.
  const got = await chrome.storage.local.get(["cdpRelayId", "cdpRelayLabel"]);
  let id = /** @type {string | undefined} */ (got.cdpRelayId);
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ cdpRelayId: id });
    log("minted new browser id", id);
  }
  identity = { id, label: String(got.cdpRelayLabel || "") };
  return identity;
}

/** @param {unknown} label */
async function setLabel(label) {
  const me = await ensureIdentity();
  me.label = String(label || "");
  await chrome.storage.local.set({ cdpRelayLabel: me.label });
  // Re-hello so the daemon picks up the new label immediately (same id → no kick).
  sendHelloToDaemon();
}

// ---- state ----
/**
 * The tabs this extension holds a debugger session on. A service worker restart
 * empties it, but Chrome keeps the sessions (measured on real Chromium: the
 * session, its enabled domains, and its events all carry on into the new
 * worker). findOwnSessions() fills it again before the first hello.
 * @type {Set<number>}
 */
const attachedTabs = new Set();
/**
 * tabId → the filter the daemon installed with `attach`. Checked in onEvent
 * BEFORE any stringify or send: an event nobody subscribed to costs one lookup.
 * Which domains are enabled is the daemon's business, not this file's.
 * @type {Map<number, WireFilter>}
 */
const filters = new Map();
const stats = { matched: 0, filtered: 0, shed: 0 };

// ---- daemon WS client ----
/** @type {WebSocket | null} */
let ws = null;
let wsReconnectAttempt = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let wsReconnectTimer = null;
let stoppedReconnecting = false;       // version mismatch → permanent stop

// Optional `booey.json` next to this file overrides DEFAULT_PORT (see port.js).
// Absent in a normal install: the fetch fails and we keep DEFAULT_PORT. It is
// read once per SW start; the SW restarts often, so an edit lands soon enough.
let configuredPort = DEFAULT_PORT;
let portLoaded = false;
const portReady = fetch(chrome.runtime.getURL("booey.json"))
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null)
  .then((config) => {
    configuredPort = resolvePort(config, DEFAULT_PORT);
    portLoaded = true;
  });

function daemonPort() {
  return configuredPort;
}

// ---- toolbar button: the daemon link at a glance ----
//
// A grey icon says no daemon is connected; a red "!" says the extension gave up
// (4000: the daemon speaks another protocol version), which only a reload of
// this extension undoes. The title says which, and what to do. The greyed PNGs
// are `npm run icons` output, named icon-off-<size>.png (scripts/gen-icons.mjs).

/** @typedef {"up" | "down" | "stopped"} LinkState */

/** @param {string} name */
const iconSet = (name) => ({ 16: `icons/${name}-16.png`, 32: `icons/${name}-32.png` });

/**
 * Shows the link state on the toolbar button. Resolves once Chrome took all
 * three; rejects when it refused one (a missing icon file, say).
 * @param {LinkState} state
 */
function showLink(state) {
  const port = daemonPort();
  const look = {
    up: { icon: "icon", badge: "", title: `Booey: connected to the daemon on :${port}` },
    down: {
      icon: "icon-off",
      badge: "",
      title: `Booey: no daemon on :${port}, retrying (any booey command starts one)`,
    },
    stopped: {
      icon: "icon-off",
      badge: "!",
      title: "Booey: the daemon speaks another protocol version; reload this extension (booey doctor)",
    },
  }[state];
  return Promise.all([
    chrome.action.setIcon({ path: iconSet(look.icon) }),
    chrome.action.setBadgeText({ text: look.badge }),
    chrome.action.setBadgeBackgroundColor({ color: "#FF5A5F" }),
    chrome.action.setTitle({ title: look.title }),
  ]);
}

/** @param {LinkState} state */
function setLink(state) {
  showLink(state).catch((e) => log("toolbar button not updated:", errorText(e)));
}

function connectDaemon() {
  if (stoppedReconnecting) return;
  if (!portLoaded) {
    // Never dial before we know the port: a wrong first dial would hit 9224.
    portReady.then(connectDaemon);
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const port = daemonPort();
  const url = `ws://127.0.0.1:${port}/ext`;
  log(`connecting to daemon ${url}`);
  try {
    ws = new WebSocket(url);
  } catch (e) {
    log("ws ctor threw:", errorText(e));
    setLink("down");
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    wsReconnectAttempt = 0;
    setLink("up");
    log("ws open, sending hello");
    sendHelloToDaemon();
  };
  ws.onmessage = (ev) => handleDaemonMessage(ev.data);
  ws.onerror = () => log("ws error");
  ws.onclose = (ev) => {
    log(`ws close code=${ev.code} reason=${ev.reason || "(none)"}`);
    if (ev.code === 4000) {
      log("version mismatch, not reconnecting");
      stoppedReconnecting = true;
      setLink("stopped");
      return;
    }
    setLink("down");
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (wsReconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** wsReconnectAttempt, RECONNECT_MAX_MS);
  wsReconnectAttempt++;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectDaemon();
  }, delay);
}

// chrome.alarms keep-alive: fires on schedule even after SW death, resurrecting
// the SW so it can reconnect. Covers the case where both the offscreen heartbeat
// and the daemon ping are gone (daemon down, offscreen creation failed).
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (stoppedReconnecting) return;
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    log("alarm tick: ws not open, attempting reconnect");
    connectDaemon();
  }
});

/** @param {ExtMsg} msg */
function sendToDaemon(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    log("ws send failed:", errorText(e));
    return false;
  }
}

// Events are lossy by nature (the daemon caches them in a bounded ring anyway),
// so when the socket backs up they are the right thing to shed. Command
// responses never go through here — dropping one would hang a caller.
/** @param {ExtMsg} msg */
function pushEventToDaemon(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > WS_BUFFER_LIMIT_BYTES) {
    stats.shed++;
    if (stats.shed % 500 === 1) {
      log(`ws backpressure (${ws.bufferedAmount} buffered), shed ${stats.shed} events so far`);
    }
    return;
  }
  sendToDaemon(msg);
}

async function sendHelloToDaemon() {
  const { id, label } = await ensureIdentity();
  const tabs = await listTabsForDaemon();
  await ownSessionsFound;
  // A session found again after a worker restart has no filter until the daemon
  // installs one; until then its events are dropped.
  const attached = [...attachedTabs].map((tab) => ({
    tab: /** @type {ChromeTabId} */ (tab),
    filter: filters.get(tab) ?? null,
  }));
  sendToDaemon({ type: "hello", version: PROTOCOL_VERSION, browser: id, label, tabs, attached });
}

/** @returns {Promise<WireTab[]>} */
async function listTabsForDaemon() {
  return (await chrome.tabs.query({})).map(tabInfo);
}

/**
 * @param {chrome.tabs.Tab} t
 * @returns {WireTab}
 */
function tabInfo(t) {
  return {
    tab: /** @type {ChromeTabId} */ (t.id ?? chrome.tabs.TAB_ID_NONE),
    url: t.url || "",
    title: t.title || "",
    status: t.status === "loading" ? "loading" : t.status === "unloaded" ? "unloaded" : "complete",
    active: t.active === true,
  };
}

// Coalesced: chrome.tabs.onUpdated fires on every title change, and each push
// costs a full chrome.tabs.query({}) plus a serialization of every tab. One page
// animating its title used to mean a continuous stream of full tab lists.
/** @type {ReturnType<typeof setTimeout> | null} */
let tabsChangedTimer = null;
function pushTabsChanged() {
  if (tabsChangedTimer) return;
  tabsChangedTimer = setTimeout(() => {
    tabsChangedTimer = null;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    listTabsForDaemon().then((tabs) => sendToDaemon({ type: "tabs", tabs }));
  }, TABS_CHANGED_DEBOUNCE_MS);
}

// ---- errors ----

/** @param {unknown} e */
function errorText(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Already classified (debugger calls reject with an ExtErr), or something else
 * that threw.
 * @param {unknown} e
 * @returns {ExtErr}
 */
function asExtErr(e) {
  const x = /** @type {Partial<ExtErr> | null} */ (e);
  if (x && typeof x.kind === "string" && typeof x.message === "string")
    return /** @type {ExtErr} */ (x);
  return { kind: "chrome", message: errorText(e) };
}

/**
 * A promise-returning chrome.* call whose failure comes back classified.
 * @template T
 * @param {ChromeApi} api
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function chromeCall(api, fn) {
  try {
    return await fn();
  } catch (e) {
    throw classifyChromeError(api, errorText(e));
  }
}

// ---- daemon → ext command dispatch ----

// Every command carries `id` and its response quotes it. Nothing here awaits
// anything else, so commands the daemon sends concurrently run concurrently —
// chrome.debugger.sendCommand is callback-based and takes as many in flight as
// we give it. Ordering, where it matters, is the daemon's job (its lanes, sched.ts).
/** @param {string} raw */
async function handleDaemonMessage(raw) {
  /** @type {DaemonMsg} */
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "ping") {
    // Counters ride the existing 25s heartbeat: the filter's whole value is the
    // ratio between matched and filtered, and it costs nothing to carry them here.
    sendToDaemon({ type: "pong", stats: { ...stats } });
    return;
  }
  if (typeof m.id !== "number") {
    log("daemon sent a command with no id, ignoring:", m.type);
    return;
  }
  try {
    sendToDaemon({ id: m.id, ok: true, result: await runCommand(m) });
  } catch (e) {
    sendToDaemon({ id: m.id, ok: false, err: asExtErr(e) });
  }
}

/**
 * One handler per command. The type is total over the wire's commands and pins
 * each handler's answer to WireResults, so a new command or a changed answer is a
 * compile error here.
 * @type {import("../daemon/wire.ts").WireHandlers}
 */
const COMMANDS = {
  "tabs.list": async () => ({ tabs: await chromeCall("tabs", listTabsForDaemon) }),
  // active:false is the point. Chrome activates and foregrounds any tab opened
  // via a page's window.open (it counts as a user gesture), which interrupts
  // whoever is actually using the browser. chrome.tabs.create is an extension
  // API: no debugger attachment needed, and no focus stolen.
  "tabs.open": async (m) => ({
    tab: tabInfo(await chromeCall("tabs", () => chrome.tabs.create({ url: m.url, active: false }))),
  }),
  // An attached tab also fires chrome.debugger.onDetach (target_closed), which
  // sends the daemon its `detached` push.
  "tabs.close": async (m) => {
    await chromeCall("tabs", () => chrome.tabs.remove(m.tab));
    return {};
  },
  // Selecting a tab in its window is quiet. Raising the window takes OS focus
  // from whatever the human is doing, so that is opt-in.
  "tabs.activate": async (m) => {
    const t = await chromeCall("tabs", async () => {
      const tab = await chrome.tabs.update(m.tab, { active: true });
      if (!tab) throw new Error(`No tab with id: ${m.tab}.`);
      if (m.focus) await chrome.windows.update(tab.windowId, { focused: true });
      return tab;
    });
    return { tab: tabInfo(t) };
  },
  attach: async (m) => {
    await attach(m.tab);
    // Installed before the setup runs, so the events the setup triggers (an
    // auto-attached frame's Target.attachedToTarget) already pass or drop by it.
    filters.set(m.tab, m.filter);
    const setup = await Promise.all(
      m.setup.map((call) =>
        sendCdp(m.tab, call).then(
          (result) => /** @type {Outcome} */ ({ ok: true, result }),
          (e) => /** @type {Outcome} */ ({ ok: false, err: asExtErr(e) }),
        ),
      ),
    );
    return { setup };
  },
  detach: async (m) => {
    await detach(m.tab);
    return {};
  },
  cdp: (m) => sendCdp(m.tab, m),
};

/**
 * @param {DaemonCmd} m
 * @returns {Promise<unknown>}
 */
function runCommand(m) {
  const handler = /** @type {(m: DaemonCmd) => Promise<unknown>} */ (COMMANDS[m.type]);
  return handler(m);
}

// ---- chrome.debugger plumbing ----

/**
 * Chrome answers "Another debugger is already attached" when this extension
 * already holds a session on the tab (measured): after a worker restart the set
 * above forgot it. A probe tells ours from anyone else's; ours is taken back,
 * anything else is `debugger_busy`.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
function attach(tabId) {
  return new Promise((resolve, reject) => {
    if (attachedTabs.has(tabId)) return resolve();
    chrome.debugger.attach({ tabId }, "1.3", async () => {
      const err = chrome.runtime.lastError;
      if (err) {
        const e = classifyChromeError("attach", err.message || "");
        if (e.kind !== "debugger_busy" || !(await ownsSession(tabId))) return reject(e);
        log(`tab ${tabId}: taking back our session from before a worker restart`);
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
}

/**
 * Does this extension hold the tab's debugger session? sendCommand reaches only
 * a session the calling extension owns, so a harmless command answers that.
 * @param {number} tabId
 * @returns {Promise<boolean>}
 */
function ownsSession(tabId) {
  return new Promise((resolve) =>
    chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "0" }, () =>
      resolve(!chrome.runtime.lastError),
    ),
  );
}

/**
 * On worker start: the sessions Chrome kept for us across a restart. getTargets
 * marks a tab attached whoever holds it, so each candidate is probed.
 */
async function findOwnSessions() {
  const targets = await chrome.debugger.getTargets();
  const tabs = targets.filter((t) => t.attached && t.tabId !== undefined).map((t) => t.tabId ?? -1);
  const owned = await Promise.all(tabs.map(async (id) => ((await ownsSession(id)) ? id : null)));
  for (const id of owned) if (id !== null) attachedTabs.add(id);
  if (attachedTabs.size) log(`found our debugger sessions again: ${[...attachedTabs].join(", ")}`);
}

const ownSessionsFound = findOwnSessions().catch((e) => log("finding our sessions:", errorText(e)));

/**
 * @param {number} tabId
 * @returns {Promise<void>}
 */
function detach(tabId) {
  return new Promise((resolve) => {
    filters.delete(tabId);
    if (!attachedTabs.has(tabId)) return resolve();
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError; // detaching a tab Chrome already detached is fine
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

// The first argument is a DebuggerSession, not just a Debuggee: since Chrome 125
// it takes an optional `sessionId` alongside the tabId. That is what lets us
// reach out-of-process iframes — after Target.setAutoAttach{flatten:true}, each
// OOPIF gets its own session, and a command addressed to the tab alone never
// reaches inside it.
/**
 * @param {number} tabId
 * @param {CdpCall} call
 * @returns {Promise<unknown>}
 */
function sendCdp(tabId, call) {
  return new Promise((resolve, reject) => {
    const target = call.session ? { tabId, sessionId: call.session } : { tabId };
    chrome.debugger.sendCommand(target, call.method, call.params || {}, (result) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(classifyChromeError("send", err.message || ""));
      resolve(result);
    });
  });
}

// ---- event fanout ----

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  // Present when the event came from a flat auto-attached session (an OOPIF or
  // worker) rather than from the tab's own session.
  const session = /** @type {chrome.debugger.DebuggerSession} */ (source).sessionId;
  const filter = filters.get(tabId);
  // Nothing subscribed to this: drop it here, before stringify, send, or store.
  // Enable is per domain while subscriptions are per method, so Chrome delivers
  // events nobody asked for; this filter is what keeps them off the wire.
  if (!filter || !matchesFilter(filter, method)) {
    stats.filtered++;
    return;
  }
  stats.matched++;
  const tab = /** @type {ChromeTabId} */ (tabId);
  pushEventToDaemon({ type: "event", tab, method, params, ...(session ? { session } : {}) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  attachedTabs.delete(tabId);
  filters.delete(tabId);
  log(`debugger detached from tab ${tabId}: ${reason}`);
  sendToDaemon({ type: "detached", tab: /** @type {ChromeTabId} */ (tabId), reason: String(reason) });
});

// ---- tabs lifecycle → the `tabs` push ----

chrome.tabs.onCreated.addListener(pushTabsChanged);
chrome.tabs.onRemoved.addListener(pushTabsChanged);
chrome.tabs.onActivated.addListener(pushTabsChanged);
chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.status) pushTabsChanged();
});

// ---- popup message API ----
//
// Read-only status + identity, plus the label setter and a manual reconnect. The
// popup is not a debugger consumer; it never attaches tabs or sends CDP.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "get-identity": {
          const { id, label } = await ensureIdentity();
          sendResponse({ id, label });
          break;
        }
        case "set-label":
          await setLabel(msg.label);
          sendResponse({ ok: true });
          break;
        case "daemon-status":
          sendResponse({
            wsState: ws ? ws.readyState : -1,
            wsConnected: !!(ws && ws.readyState === WebSocket.OPEN),
            port: daemonPort(),
            version: PROTOCOL_VERSION,
            stoppedReconnecting,
          });
          break;
        case "status":
          sendResponse({ attached: [...attachedTabs], ...stats });
          break;
        case "reconnect-daemon":
          stoppedReconnecting = false;
          wsReconnectAttempt = 0;
          if (ws) try { ws.close(); } catch {}
          connectDaemon();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ error: "unknown message type: " + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: errorText(e) });
    }
  })();
  return true; // async response
});

// ---- offscreen heartbeat (SW keep-alive) ----
//
// The offscreen document opens a Port and posts on it once a second. Receiving
// the message is itself the wake signal — the SW never has to do anything with
// it. Prevention beats the alarm's resurrection: a dead SW is a service gap of
// up to Chrome's 30s alarm floor, and reconnect on top of that.

/** @type {chrome.runtime.Port | null} */
let heartbeatPort = null;
/** @type {Promise<void> | null} */
let creatingHeartbeatDoc = null;

async function ensureHeartbeatDocument() {
  // chrome.offscreen is Chrome 109+, chrome.runtime.getContexts 116+. Below
  // either, fall back to the alarm + daemon ping and say so once.
  if (!chrome.offscreen || !chrome.runtime.getContexts) {
    log("offscreen API unavailable; SW keep-alive falls back to alarms + daemon ping");
    return;
  }
  try {
    const url = chrome.runtime.getURL(HEARTBEAT_DOC);
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    if (existing.length > 0) return;
    creatingHeartbeatDoc ??= chrome.offscreen
      .createDocument({
        url: HEARTBEAT_DOC,
        reasons: ["BLOBS"],
        justification: "Keep the service worker alive for long-running debugger sessions.",
      })
      .finally(() => {
        creatingHeartbeatDoc = null;
      });
    await creatingHeartbeatDoc;
  } catch (e) {
    // Racing with another creation attempt is fine; anything else is worth seeing.
    // Never throw: this runs unawaited at bootstrap and a rejection here would be
    // an unhandled rejection in the SW, not a failure anyone can act on.
    const msg = errorText(e);
    if (!msg.includes("Only a single offscreen document")) {
      log("offscreen heartbeat unavailable:", msg);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== HEARTBEAT_PORT) return;
  heartbeatPort = port;
  port.onMessage.addListener(() => {
    // Arrival is the wake signal; there is nothing to read.
  });
  port.onDisconnect.addListener(() => {
    if (heartbeatPort === port) heartbeatPort = null;
  });
});

chrome.runtime.onStartup.addListener(() => void ensureHeartbeatDocument());

// ---- bootstrap ----

/** @param {...unknown} args */
function log(...args) {
  console.log("[booey]", ...args);
}

void ensureHeartbeatDocument();
// Grey until the link is up. Registered on portReady before connectDaemon's own
// wait, so it runs first and never paints over an "up" (the title needs the port).
portReady.then(() => setLink("down"));
connectDaemon();
log("background loaded, protocol version", PROTOCOL_VERSION);
