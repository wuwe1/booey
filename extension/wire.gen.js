// GENERATED from daemon/wire.ts by scripts/gen-wire.mjs. Do not edit: change
// wire.ts and run `npm run gen`. `npm run gen:check` fails when this is stale.

/** @type {typeof import("../daemon/wire.ts").PROTOCOL_VERSION} */
const PROTOCOL_VERSION = 9;

/** @type {typeof import("../daemon/wire.ts").DEFAULT_PORT} */
const DEFAULT_PORT = 9225;

/** @type {typeof import("../daemon/wire.ts").RECONNECT_MAX_MS} */
const RECONNECT_MAX_MS = 5000;

/** @type {typeof import("../daemon/wire.ts").matchesFilter} */
const matchesFilter = function matchesFilter(f, method) {
  if (f.exact.includes(method)) return true;
  const dot = method.indexOf(".");
  return dot > 0 && f.wild.includes(method.slice(0, dot));
};

/** @type {typeof import("../daemon/wire.ts").classifyChromeError} */
const classifyChromeError = function classifyChromeError(api, message) {
  // chrome.tabs says "No tab with id: N."; chrome.debugger says "No tab with given id N.".
  if (message.startsWith("No tab with id") || message.startsWith("No tab with given id"))
    return { kind: "no_tab", message };
  if (api === "attach" && message.includes("already attached"))
    return { kind: "debugger_busy", message };
  if (api === "send" && message.startsWith("Debugger is not attached"))
    return { kind: "not_attached", message };
  if (api === "send" && message.startsWith("{")) {
    let e = null;
    try {
      e = JSON.parse(message);
    } catch {
      e = null;
    }
    if (e && typeof e.code === "number") {
      const text = typeof e.message === "string" ? e.message : message;
      const kind = e.code === -32001 ? "no_session" : "cdp";
      return { kind, message: text, cdpCode: e.code };
    }
  }
  return { kind: "chrome", message };
};
