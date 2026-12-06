// @ts-check
// booey extension background (docs/design.md §2).
//
// The extension decides nothing. It forwards what Chrome does (CDP events the
// daemon subscribed to, and every tab and window change, each as one fact), it
// runs what the daemon sends (CDP, attach/detach, a closed list of chrome.*
// calls), and it keeps the service worker alive. The daemon owns all policy.
//
// The one exception is the person's off switch. Stop and pause are executed
// here, next to chrome.debugger, so they work when the daemon is hung or gone:
// stop detaches a tab now; pause detaches every tab and refuses every command
// until the person resumes, and survives a worker restart (chrome.storage).
//
// Identity: a persistent random id per profile (chrome.storage.local), minted
// on first run. Every browser runs the same build, so an id never goes in it.

/** @typedef {import("../daemon/wire.ts").DaemonCmd} DaemonCmd */
/** @typedef {import("../daemon/wire.ts").DaemonMsg} DaemonMsg */
/** @typedef {import("../daemon/wire.ts").ExtMsg} ExtMsg */
/** @typedef {import("../daemon/wire.ts").ExtErr} ExtErr */
/** @typedef {import("../daemon/wire.ts").ChromeCall} ChromeCall */
/** @typedef {import("../daemon/wire.ts").ChromeFact} ChromeFact */
/** @typedef {import("../daemon/wire.ts").CdpCall} CdpCall */
/** @typedef {import("../daemon/wire.ts").Outcome} Outcome */
/** @typedef {import("../daemon/wire.ts").WireFilter} WireFilter */
/** @typedef {import("../core/facts.ts").TabInfo} TabInfo */
/** @typedef {import("../core/facts.ts").WindowInfo} WindowInfo */

importScripts("wire.gen.js", "port.js");
const RECONNECT_BASE_MS = 1_000; // RECONNECT_MAX_MS comes from wire.gen.js: the daemon waits that long for a browser
const WS_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024; // above this, shed CDP events (never answers or chrome facts)
const KEEPALIVE_ALARM = "booey-keepalive";
const KEEPALIVE_PERIOD_MIN = 0.5; // Chrome's floor
const HEARTBEAT_PORT = "booey-heartbeat";
const HEARTBEAT_DOC = "offscreen-heartbeat.html";

// ---- identity ----
/** @type {{ id: string, label: string } | null} */
let identity = null;

async function ensureIdentity() {
  if (identity) return identity;
  // The legacy key names are the persisted identity of every installed browser: keep them.
  const got = await chrome.storage.local.get(["cdpRelayId", "cdpRelayLabel"]);
  let id = /** @type {string | undefined} */ (got.cdpRelayId);
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ cdpRelayId: id });
  }
  identity = { id, label: String(got.cdpRelayLabel || "") };
  return identity;
}

/** @param {unknown} label */
async function setLabel(label) {
  const me = await ensureIdentity();
  me.label = String(label || "");
  await chrome.storage.local.set({ cdpRelayLabel: me.label });
  sendHello();
}

// ---- the person's off switch ----
let paused = false;
const pausedLoaded = chrome.storage.local.get("booeyPaused").then((g) => {
  paused = g.booeyPaused === true;
});

/** @param {boolean} on */
async function setPaused(on) {
  paused = on;
  await chrome.storage.local.set({ booeyPaused: on });
  if (on) await Promise.all([...attachedTabs].map((tab) => stopTab(tab)));
  send({ type: "paused", paused: on });
  showLink(linkState);
}

/** The person stops booey on one tab: detach now, and tell the daemon why. @param {number} tab */
async function stopTab(tab) {
  await detach(tab);
  send({ type: "chrome", fact: { k: "debugger.detached", tab, reason: "stopped by the person", byPerson: true } });
}

// ---- state ----
/** Tabs this extension holds a debugger session on (found again after a worker restart). */
const attachedTabs = /** @type {Set<number>} */ (new Set());
/** tabId → the daemon's event filter, checked before anything is stringified. */
const filters = /** @type {Map<number, WireFilter>} */ (new Map());

// ---- daemon link ----
/** @type {WebSocket | null} */
let ws = null;
let attempt = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let reconnectTimer = null;
let stopped = false; // protocol mismatch (4000): never redial

let port = DEFAULT_PORT;
const portReady = fetch(chrome.runtime.getURL("booey.json"))
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null)
  .then((config) => {
    port = resolvePort(config, DEFAULT_PORT);
  });

/** @typedef {"up" | "down" | "stopped"} LinkState */
/** @type {LinkState} */
let linkState = "down";
const iconSet = (/** @type {string} */ name) => ({ 16: `icons/${name}-16.png`, 32: `icons/${name}-32.png` });

/** The toolbar button says whether booey can act here, and what to do if not. @param {LinkState} state */
async function showLink(state) {
  linkState = state;
  const off = paused || state !== "up";
  const title = paused
    ? "Booey: paused in this browser (open to resume)"
    : state === "up"
      ? `Booey: connected to the daemon on :${port}`
      : state === "stopped"
        ? "Booey: the daemon speaks another protocol version; reload this extension (booey doctor)"
        : `Booey: no daemon on :${port}, retrying (any booey command starts one)`;
  await chrome.action.setIcon({ path: iconSet(off ? "icon-off" : "icon") });
  await chrome.action.setBadgeText({ text: paused ? "II" : state === "stopped" ? "!" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: paused ? "#888" : "#d93025" });
  await chrome.action.setTitle({ title });
}
const setLink = (/** @type {LinkState} */ s) => void showLink(s).catch(() => {});

async function connect() {
  if (stopped) return;
  await portReady;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ext`);
  } catch {
    setLink("down");
    return scheduleReconnect();
  }
  ws.onopen = () => {
    attempt = 0;
    setLink("up");
    sendHello();
  };
  ws.onmessage = (ev) => onDaemon(ev.data);
  ws.onclose = (ev) => {
    if (ev.code === 4000) {
      stopped = true;
      return setLink("stopped");
    }
    setLink("down");
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt++, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === KEEPALIVE_ALARM && !stopped && (!ws || ws.readyState >= WebSocket.CLOSING)) connect();
});

/** @param {ExtMsg} msg */
function send(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {}
}

async function sendHello() {
  const { id, label } = await ensureIdentity();
  await Promise.all([ownSessionsFound, pausedLoaded]);
  const wins = await chrome.windows.getAll({ populate: true });
  /** @type {WindowInfo[]} */
  const windows = wins.map((w) => ({ window: w.id ?? -1, type: w.type ?? "normal", focused: w.focused }));
  const tabs = wins.flatMap((w) => (w.tabs ?? []).map(tabInfo));
  send({ type: "hello", version: PROTOCOL_VERSION, browser: id, label, windows, tabs, attached: [...attachedTabs], paused });
}

/** @param {chrome.tabs.Tab} t @returns {TabInfo} */
function tabInfo(t) {
  return {
    tab: t.id ?? -1,
    window: t.windowId,
    active: t.active,
    url: t.url || t.pendingUrl || "",
    title: t.title || "",
    ...(t.openerTabId !== undefined ? { opener: t.openerTabId } : {}),
  };
}

// ---- commands ----

/** @param {unknown} e @returns {ExtErr} */
function asExtErr(e) {
  const x = /** @type {Partial<ExtErr> | null} */ (e);
  if (x && typeof x.kind === "string" && typeof x.message === "string") return /** @type {ExtErr} */ (x);
  return { kind: "chrome", message: e instanceof Error ? e.message : String(e) };
}

/** @param {string} raw */
async function onDaemon(raw) {
  /** @type {DaemonMsg} */
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "ping") return send({ type: "pong" });
  try {
    if (paused) throw /** @type {ExtErr} */ ({ kind: "paused", message: "the person paused booey in this browser" });
    send({ id: m.id, ok: true, result: await COMMANDS[m.type](/** @type {never} */ (m)) });
  } catch (e) {
    send({ id: m.id, ok: false, err: asExtErr(e) });
  }
}

/** @type {import("../daemon/wire.ts").WireHandlers} */
const COMMANDS = {
  cdp: (m) => sendCdp(m.tab, m),
  attach: async (m) => {
    await attach(m.tab);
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
  chrome: (m) => chromeCall(m.call),
};

/**
 * The closed list of chrome.* calls. None takes focus: a tab opens inactive, a
 * window unfocused (measured, docs/design.md §2). Only `tabs.activate`
 * and `windows.focus` change what the person sees, and only a step asks for them.
 * @param {ChromeCall} c
 */
async function chromeCall(c) {
  try {
    switch (c.api) {
      case "tabs.create":
        return tabInfo(await chrome.tabs.create({ url: c.url, active: false, ...(c.window !== undefined ? { windowId: c.window } : {}) }));
      case "tabs.activate":
        await chrome.tabs.update(c.tab, { active: true });
        return {};
      case "tabs.remove":
        await chrome.tabs.remove(c.tab);
        return {};
      case "windows.create": {
        const w = await chrome.windows.create({ url: c.url, focused: false });
        const t = w?.tabs?.[0];
        if (!w?.id || !t) throw new Error("windows.create returned no window");
        return { window: w.id, tab: tabInfo(t) };
      }
      case "windows.focus":
        await chrome.windows.update(c.window, { focused: true });
        return {};
    }
  } catch (e) {
    throw classifyChromeError("tabs", e instanceof Error ? e.message : String(e));
  }
}

// ---- chrome.debugger ----

/** @param {number} tabId @returns {Promise<void>} */
function attach(tabId) {
  return new Promise((resolve, reject) => {
    if (attachedTabs.has(tabId)) return resolve();
    chrome.debugger.attach({ tabId }, "1.3", async () => {
      const err = chrome.runtime.lastError;
      if (err) {
        const e = classifyChromeError("attach", err.message || "");
        // "already attached" is our own session from before a worker restart (measured).
        if (e.kind !== "debugger_busy" || !(await ownsSession(tabId))) return reject(e);
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
}

/** sendCommand reaches only a session this extension owns. @param {number} tabId @returns {Promise<boolean>} */
function ownsSession(tabId) {
  return new Promise((resolve) =>
    chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "0" }, () => resolve(!chrome.runtime.lastError)),
  );
}

async function findOwnSessions() {
  const targets = await chrome.debugger.getTargets();
  const tabs = targets.filter((t) => t.attached && t.tabId !== undefined).map((t) => t.tabId ?? -1);
  for (const id of tabs) if (await ownsSession(id)) attachedTabs.add(id);
}
const ownSessionsFound = findOwnSessions().catch(() => {});

/** @param {number} tabId @returns {Promise<void>} */
function detach(tabId) {
  return new Promise((resolve) => {
    filters.delete(tabId);
    if (!attachedTabs.has(tabId)) return resolve();
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError;
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

/** @param {number} tabId @param {CdpCall} call @returns {Promise<unknown>} */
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

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tab = source.tabId;
  if (tab === undefined) return;
  const filter = filters.get(tab);
  if (!filter || !matchesFilter(filter, method)) return;
  if (ws && ws.bufferedAmount > WS_BUFFER_LIMIT_BYTES) return;
  const session = /** @type {chrome.debugger.DebuggerSession} */ (source).sessionId;
  send({ type: "event", tab, method, params, ...(session ? { session } : {}) });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tab = source.tabId;
  if (tab === undefined) return;
  attachedTabs.delete(tab);
  filters.delete(tab);
  send({ type: "chrome", fact: { k: "debugger.detached", tab, reason: String(reason) } });
});

// ---- tabs and windows: every change is a fact ----

const fact = (/** @type {ChromeFact} */ f) => send({ type: "chrome", fact: f });
chrome.tabs.onCreated.addListener((t) => fact({ k: "tab.created", ...tabInfo(t) }));
chrome.tabs.onRemoved.addListener((tab) => fact({ k: "tab.removed", tab }));
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => fact({ k: "tab.activated", tab: tabId, window: windowId }));
chrome.tabs.onUpdated.addListener((tab, c) => {
  if (c.url !== undefined || c.title !== undefined)
    fact({ k: "tab.updated", tab, ...(c.url !== undefined ? { url: c.url } : {}), ...(c.title !== undefined ? { title: c.title } : {}) });
});
chrome.tabs.onAttached.addListener((tab, { newWindowId }) => fact({ k: "tab.moved", tab, window: newWindowId }));
chrome.windows.onCreated.addListener((w) => fact({ k: "window.created", window: w.id ?? -1, type: w.type ?? "normal" }));
chrome.windows.onRemoved.addListener((window) => fact({ k: "window.removed", window }));
chrome.windows.onFocusChanged.addListener((window) =>
  fact({ k: "window.focused", window: window === chrome.windows.WINDOW_ID_NONE ? null : window }),
);

// ---- popup ----

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg.type) {
      case "state": {
        const { id, label } = await ensureIdentity();
        await pausedLoaded;
        return reply({ id, label, port, link: linkState, paused, attached: [...attachedTabs], version: PROTOCOL_VERSION });
      }
      case "set-label":
        await setLabel(msg.label);
        return reply({ ok: true });
      case "pause":
        await setPaused(msg.on === true);
        return reply({ ok: true });
      case "stop":
        await Promise.all((msg.tab === undefined ? [...attachedTabs] : [msg.tab]).map((t) => stopTab(t)));
        return reply({ ok: true });
      default:
        return reply({ error: `unknown message: ${msg.type}` });
    }
  })().catch((e) => reply({ error: String(e) }));
  return true;
});

// ---- service worker keep-alive ----
// An MV3 worker dies after about 30s idle. The offscreen document's 1s port
// message prevents that; the daemon's 25s ping and chrome.alarms (Chrome clamps
// the period to 30s) only shorten an outage after it. Keep all three.

async function ensureHeartbeat() {
  if (!chrome.offscreen || !chrome.runtime.getContexts) return;
  try {
    const url = chrome.runtime.getURL(HEARTBEAT_DOC);
    const have = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [url] });
    if (have.length === 0)
      await chrome.offscreen.createDocument({
        url: HEARTBEAT_DOC,
        reasons: ["BLOBS"],
        justification: "Keep the service worker alive for long-running debugger sessions.",
      });
  } catch {}
}
chrome.runtime.onConnect.addListener((p) => {
  if (p.name === HEARTBEAT_PORT) p.onMessage.addListener(() => {});
});
chrome.runtime.onStartup.addListener(() => void ensureHeartbeat());

void ensureHeartbeat();
// Draw whatever the link is by now: the socket may have opened first.
void pausedLoaded.then(() => setLink(linkState));
connect();
