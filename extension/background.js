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

const PROTOCOL_VERSION = 7;
const DEFAULT_PORT = 9224; // must match daemon/config.mjs; 9223 is the legacy v1 relay
importScripts("port.js"); // resolvePort(config, fallback)
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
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
// Domains that deliver events without an enable call. Target is the one that
// matters here: `Target.enable` does not exist in CDP (-32601), and its events
// flow from Target.setAutoAttach instead. Without this, every sessions:true
// attach reports a failed domain — and `failed` is supposed to mean "you typo'd
// a domain name", so a permanent entry there trains callers to ignore it.
const NO_ENABLE_DOMAINS = new Set(["Target"]);
const HEARTBEAT_PORT = "booey-heartbeat";
const HEARTBEAT_DOC = "offscreen-heartbeat.html";

// ---- identity (persistent, per-profile) ----
let identity = null; // { id, label }

async function ensureIdentity() {
  if (identity) return identity;
  // NOTE: the storage keys keep the legacy `cdpRelay*` names on purpose. They are
  // the persisted browser id + label; renaming them to `booey*` would read empty
  // on every already-installed browser, minting a fresh id and wiping the label —
  // exactly the identity loss the pinned manifest key exists to prevent. The name
  // on disk is invisible; leave it.
  const got = await chrome.storage.local.get(["cdpRelayId", "cdpRelayLabel"]);
  let id = got.cdpRelayId;
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ cdpRelayId: id });
    log("minted new browser id", id);
  }
  identity = { id, label: got.cdpRelayLabel || "" };
  return identity;
}

async function setLabel(label) {
  await ensureIdentity();
  identity.label = String(label || "");
  await chrome.storage.local.set({ cdpRelayLabel: identity.label });
  // Re-hello so the daemon picks up the new label immediately (same id → no kick).
  sendHelloToDaemon();
}

// ---- state ----
const attachedTabs = new Set();        // tabId
let droppedEvents = 0;                 // events shed under WS backpressure
let matchedEvents = 0;                 // events that passed the subscription filter
let filteredEvents = 0;                // events dropped by the filter (the whole point)

// ---- event subscriptions ----
//
// Per tab: the daemon's desired selectors and the compiled match sets. Filtering
// happens in onEvent BEFORE any stringify or send — an event nobody subscribed to
// must cost nothing beyond the listener call itself.
/** @type {Map<number, {daemon:string[], exact:Set<string>, wild:Set<string>, domains:Set<string>}>} */
const subs = new Map();
/** @type {Map<number, Set<string>>} tabId → CDP domains currently enabled on it */
const enabledDomains = new Map();

function subFor(tabId) {
  let e = subs.get(tabId);
  if (!e) {
    e = { daemon: [], exact: new Set(), wild: new Set(), domains: new Set() };
    subs.set(tabId, e);
  }
  return e;
}

function compile(entry) {
  const exact = new Set();
  const wild = new Set();
  const domains = new Set();
  for (const sel of entry.daemon) {
    const dot = sel.indexOf(".");
    const domain = sel.slice(0, dot);
    domains.add(domain);
    if (sel.slice(dot + 1) === "*") wild.add(domain);
    else exact.add(sel);
  }
  entry.exact = exact;
  entry.wild = wild;
  entry.domains = domains;
}

function matches(entry, method) {
  if (entry.exact.has(method)) return true;
  const dot = method.indexOf(".");
  return dot > 0 && entry.wild.has(method.slice(0, dot));
}

/**
 * Bring a tab's enabled CDP domains in line with its subscription. Declarative:
 * we diff the desired set against what is on and emit only the difference, so
 * calling this repeatedly is free and a re-push after reconnect self-heals.
 *
 * Returns which domains failed to enable — that is how a typo'd domain
 * ("Netwrok.*", shaped correctly so the daemon cannot reject it) surfaces as an
 * error instead of as a subscription that silently matches nothing.
 */
async function reconcile(tabId) {
  const entry = subFor(tabId);
  const want = new Set(entry.domains);
  const have = enabledDomains.get(tabId) ?? new Set();
  const failed = [];

  for (const domain of want) {
    if (have.has(domain) || NO_ENABLE_DOMAINS.has(domain)) continue;
    try {
      await sendCdp(tabId, `${domain}.enable`, {});
      have.add(domain);
    } catch (e) {
      failed.push({ domain, message: String(e?.message || e) });
    }
  }
  for (const domain of [...have]) {
    if (want.has(domain)) continue;
    try {
      await sendCdp(tabId, `${domain}.disable`, {});
    } catch {
      // A domain that refuses to disable is not worth failing the call over;
      // the filter still stops its events at the wire.
    }
    have.delete(domain);
  }
  enabledDomains.set(tabId, have);
  return { enabled: [...have].sort(), failed };
}


// ---- daemon WS client ----
let ws = null;
let wsReconnectAttempt = 0;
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
    log("ws ctor threw:", e.message);
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    wsReconnectAttempt = 0;
    log("ws open, sending hello");
    sendHelloToDaemon();
  };
  ws.onmessage = (ev) => handleDaemonMessage(ev.data);
  ws.onerror = (e) => log("ws error", e?.message || "(no message)");
  ws.onclose = (ev) => {
    log(`ws close code=${ev.code} reason=${ev.reason || "(none)"}`);
    if (ev.code === 4000) {
      log("version mismatch, not reconnecting");
      stoppedReconnecting = true;
      return;
    }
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

function sendToDaemon(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    log("ws send failed:", e.message);
    return false;
  }
}

// Events are lossy by nature (the daemon caches them in a bounded ring anyway),
// so when the socket backs up they are the right thing to shed. Command
// responses never go through here — dropping one would hang a caller.
function pushEventToDaemon(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > WS_BUFFER_LIMIT_BYTES) {
    droppedEvents++;
    if (droppedEvents % 500 === 1) {
      log(`ws backpressure (${ws.bufferedAmount} buffered), dropped ${droppedEvents} events so far`);
    }
    return;
  }
  sendToDaemon(msg);
}

async function sendHelloToDaemon() {
  const { id, label } = await ensureIdentity();
  const tabs = await listTabsForDaemon();
  sendToDaemon({ type: "hello", version: PROTOCOL_VERSION, id, label, tabs });
}

async function listTabsForDaemon() {
  const tabs = await new Promise((r) => chrome.tabs.query({}, r));
  return tabs.map(tabInfo);
}

function tabInfo(t) {
  return { tabId: t.id, url: t.url || "", title: t.title || "" };
}

// Coalesced: chrome.tabs.onUpdated fires on every title change, and each push
// costs a full chrome.tabs.query({}) plus a serialization of every tab. One page
// animating its title used to mean a continuous stream of full tab lists.
let tabsChangedTimer = null;
function pushTabsChanged() {
  if (tabsChangedTimer) return;
  tabsChangedTimer = setTimeout(() => {
    tabsChangedTimer = null;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    listTabsForDaemon().then((tabs) => sendToDaemon({ type: "tabs-changed", tabs }));
  }, TABS_CHANGED_DEBOUNCE_MS);
}

// ---- daemon → ext command dispatch ----

// v3: every command carries `id` and its response quotes it. Nothing here awaits
// anything else, so commands the daemon sends concurrently run concurrently —
// chrome.debugger.sendCommand is callback-based and takes as many in flight as
// we give it. Ordering, where it matters, is the daemon's job (see ExtConn lanes).
async function handleDaemonMessage(raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "ping") {
    // Counters ride the existing 25s heartbeat: the filter's whole value is the
    // ratio between these two, and it costs nothing to carry them here.
    sendToDaemon({ type: "pong", stats: { matchedEvents, filteredEvents, droppedEvents } });
    return;
  }
  if (typeof m.id !== "number") {
    log("daemon sent a command with no id, ignoring:", m.type);
    return;
  }
  try {
    sendToDaemon({ id: m.id, ok: true, result: await runCommand(m) });
  } catch (e) {
    sendToDaemon({ id: m.id, ok: false, error: { message: String(e?.message || e) } });
  }
}

async function runCommand(m) {
  switch (m.type) {
    case "tabs.list":
      return { tabs: await listTabsForDaemon() };
    case "tabs.open": {
      // active:false is the point. Chrome activates and foregrounds any tab
      // opened via a page's window.open (it counts as a user gesture), which
      // interrupts whoever is actually using the browser. chrome.tabs.create is
      // an extension API: no debugger attachment needed, and no focus stolen.
      const t = await chrome.tabs.create({ url: m.url, active: false });
      return { tab: tabInfo(t) };
    }
    case "tabs.close":
      // An attached tab also fires chrome.debugger.onDetach (target_closed),
      // which sends the daemon its `detached` push.
      await chrome.tabs.remove(m.tabId);
      return {};
    case "tabs.activate": {
      // Selecting a tab in its window is quiet. Raising the window takes OS focus
      // from whatever the human is doing, so that is opt-in.
      const t = await chrome.tabs.update(m.tabId, { active: true });
      if (m.focus === true) await chrome.windows.update(t.windowId, { focused: true });
      return { tab: tabInfo(t) };
    }
    case "attach": {
      await attach(m.tabId);
      const entry = subFor(m.tabId);
      entry.daemon = Array.isArray(m.events) ? m.events : [];
      compile(entry);
      return await reconcile(m.tabId);
    }
    case "events.set": {
      if (!attachedTabs.has(m.tabId)) throw new Error(`tab ${m.tabId} not attached`);
      const entry = subFor(m.tabId);
      entry.daemon = Array.isArray(m.events) ? m.events : [];
      compile(entry);
      return await reconcile(m.tabId);
    }
    case "detach":
      await detach(m.tabId);
      return {};
    case "cdp":
      return await sendCdp(m.tabId, m.method, m.params || {}, m.sessionId);
    case "snapshot": {
      // 逐 frame 取三棵树，并发发出去。ext 只做 chrome.debugger I/O，不碰语义：
      // 合并、XPath、身份都是 daemon 的活（设计文档 §4 的分工）。
      const frames = Array.isArray(m.frames) ? m.frames : [{ frameOrdinal: 0 }];
      const list = await Promise.all(frames.map(async (f) => {
        // AX 树要先 enable Accessibility（幂等）；失败不致命，getFullAXTree 会兜底。
        await sendCdp(m.tabId, "Accessibility.enable", {}, f.sessionId).catch(() => {});
        const [dom, ax, snapshot] = await Promise.all([
          sendCdp(m.tabId, "DOM.getDocument", { depth: -1, pierce: true }, f.sessionId),
          sendCdp(m.tabId, "Accessibility.getFullAXTree", {}, f.sessionId),
          sendCdp(m.tabId, "DOMSnapshot.captureSnapshot", {
            computedStyles: [],
            includeDOMRects: true,
            includePaintOrder: true,
            includeBlendedBackgroundColors: false,
            includeTextColorOpacities: false,
          }, f.sessionId),
        ]);
        return {
          frameOrdinal: f.frameOrdinal,
          url: (dom && dom.root && dom.root.documentURL) || "",
          dom: dom && dom.root,
          ax,
          snapshot,
        };
      }));
      return { frames: list };
    }
    default:
      throw new Error("unknown command type: " + m.type);
  }
}

// ---- chrome.debugger plumbing ----

function attach(tabId) {
  return new Promise((resolve, reject) => {
    if (attachedTabs.has(tabId)) return resolve();
    chrome.debugger.attach({ tabId }, "1.3", () => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || "";
        if (msg.includes("already attached")) {
          attachedTabs.add(tabId);
          return resolve();
        }
        return reject(msg);
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
}

function detach(tabId) {
  return new Promise((resolve) => {
    if (!attachedTabs.has(tabId)) return resolve();
    chrome.debugger.detach({ tabId }, () => {
      attachedTabs.delete(tabId);
      subs.delete(tabId);
      enabledDomains.delete(tabId);
      resolve();
    });
  });
}

// The first argument is a DebuggerSession, not just a Debuggee: since Chrome 125
// it takes an optional `sessionId` alongside the tabId. That is what lets us
// reach out-of-process iframes — after Target.setAutoAttach{flatten:true}, each
// OOPIF gets its own session, and a command addressed to the tab alone never
// reaches inside it.
function sendCdp(tabId, method, params, sessionId) {
  return new Promise((resolve, reject) => {
    const target = sessionId ? { tabId, sessionId } : { tabId };
    chrome.debugger.sendCommand(target, method, params || {}, (result) => {
      if (chrome.runtime.lastError) return reject(chrome.runtime.lastError.message);
      resolve(result);
    });
  });
}

// ---- event fanout ----

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  // Present when the event came from a flat auto-attached session (an OOPIF or
  // worker) rather than from the tab's own session.
  const sessionId = source.sessionId;
  const entry = subs.get(tabId);
  // Nothing subscribed to this: drop it here, before stringify, send, or store.
  // A domain stays enabled only while something wants it, but Chrome can still
  // deliver events for a domain mid-disable, and enable is per-domain while
  // subscriptions are per-method — so this filter is not redundant with it.
  if (!entry || !matches(entry, method)) {
    filteredEvents++;
    return;
  }
  matchedEvents++;
  pushEventToDaemon({ type: "event", tabId, method, params, ...(sessionId ? { sessionId } : {}) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  attachedTabs.delete(tabId);
  // The domains died with the session. Left in place, a reattach would diff
  // against them and skip the enable calls it needs.
  subs.delete(tabId);
  enabledDomains.delete(tabId);
  log(`debugger detached from tab ${tabId}: ${reason}`);
  sendToDaemon({ type: "detached", tabId, reason: String(reason) });
});

// ---- tabs lifecycle → tabs-changed ----

chrome.tabs.onCreated.addListener(pushTabsChanged);
chrome.tabs.onRemoved.addListener(pushTabsChanged);
chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
  if (changeInfo.url || changeInfo.title) pushTabsChanged();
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
          sendResponse({
            attached: [...attachedTabs],
            matchedEvents,
            filteredEvents,
            droppedEvents,
          });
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
      sendResponse({ ok: false, error: String(e?.message || e) });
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

let heartbeatPort = null;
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
    const msg = String(e?.message || e);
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

function log(...args) {
  console.log("[booey]", ...args);
}

void ensureHeartbeatDocument();
connectDaemon();
log("background loaded, protocol version", PROTOCOL_VERSION);
