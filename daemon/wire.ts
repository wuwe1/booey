// The daemon ↔ extension wire (protocol v8). See ../docs/SPEC.md.
//
// One union, three readers: the daemon (link.ts, state.ts) and the mock
// (test-mock-ext.ts) import it, and extension/background.js reads it through
// JSDoc types under `// @ts-check`. The constants and the two pure functions the
// extension runs are copied into extension/wire.gen.js by scripts/gen-wire.mjs;
// `npm run gen:check` fails when that copy is stale. So a field renamed here is a
// compile error in all three places, not a silent mismatch.
//
// Functions copied to the extension must stay self-contained: no imports, no
// references to anything else in this module.

export const PROTOCOL_VERSION = 8;
export const DEFAULT_PORT = 9224; // 9223 is the legacy v1 relay's port; keep them separate

/** Chrome's tab id. Unique only within one browser; parsed at the HTTP boundary. */
export type ChromeTabId = number & { readonly __brand: "ChromeTabId" };
export type SessionId = string;

export interface WireTab {
  tab: ChromeTabId;
  url: string;
  title: string;
  /** chrome.tabs status; `unloaded` is a discarded tab. */
  status: "loading" | "complete" | "unloaded";
  /** The selected tab of its window (one per window). */
  active: boolean;
}

/**
 * The compiled event filter. The daemon expands presets and selectors; the
 * extension only matches. `wild` holds domains whose every method passes
 * ("Network" for "Network.*").
 */
export interface WireFilter {
  exact: string[];
  wild: string[];
}

export interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
  /** A flat auto-attached session (an out-of-process frame or a worker). */
  session?: SessionId;
}

/** Daemon → extension. Every command has a numeric `id`; `ping` is the only push. */
export type DaemonCmd =
  | ({ id: number; type: "cdp"; tab: ChromeTabId } & CdpCall)
  /**
   * chrome.debugger.attach, install `filter`, then run every `setup` call at once
   * and answer with one outcome per call, in order. Which domains to enable, focus
   * emulation, auto-attach: all of that is the daemon's policy; the extension
   * executes. An attached tab skips the attach and still installs the filter and
   * runs the setup, so a re-subscription is the same command.
   */
  | { id: number; type: "attach"; tab: ChromeTabId; filter: WireFilter; setup: CdpCall[] }
  | { id: number; type: "detach"; tab: ChromeTabId }
  | { id: number; type: "tabs.list" }
  | { id: number; type: "tabs.open"; url: string }
  | { id: number; type: "tabs.close"; tab: ChromeTabId }
  | { id: number; type: "tabs.activate"; tab: ChromeTabId; focus: boolean };

export type DaemonPush = { type: "ping" };
export type DaemonMsg = DaemonCmd | DaemonPush;

export type CmdType = DaemonCmd["type"];
export type CmdOf<K extends CmdType> = Extract<DaemonCmd, { type: K }>;
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
/** A command as the daemon composes it; the wire id is added at dispatch. */
export type CmdBody<K extends CmdType = CmdType> = WithoutId<CmdOf<K>>;

/** What each command answers with when it succeeds. */
export interface WireResults {
  cdp: unknown;
  attach: { setup: Outcome[] };
  detach: Record<string, never>;
  "tabs.list": { tabs: WireTab[] };
  "tabs.open": { tab: WireTab };
  "tabs.close": Record<string, never>;
  "tabs.activate": { tab: WireTab };
}

/** Who answers the wire: one handler per command, its answer pinned to WireResults. */
export type WireHandlers = {
  [K in CmdType]: (cmd: CmdOf<K>) => Promise<WireResults[K]>;
};

/**
 * A Chrome failure, classified once, in the extension, next to the API that
 * raised it (classifyChromeError). The daemon maps kinds; it never reads Chrome's
 * text.
 */
export type ExtErrKind =
  | "no_tab" //        chrome.tabs: "No tab with id: N."; debugger: "No tab with given id N."
  | "not_attached" //  sendCommand to a tab the debugger is not attached to
  | "debugger_busy" // attach: "already attached", and a probe shows the session is not ours
  | "no_session" //    -32001: no session with that id (the frame went away)
  | "cdp" //           the browser answered with a CDP error {code, message}
  | "chrome" //        anything else a chrome.* API threw
  | "paused"; //       v5: the person paused booey in this browser; the extension refuses

export interface ExtErr {
  kind: ExtErrKind;
  message: string;
  /** The CDP error code (-32000, -32601, ...) when the browser sent one. */
  cdpCode?: number;
}

export type Outcome<T = unknown> = { ok: true; result: T } | { ok: false; err: ExtErr };

export type ExtResponse = { id: number } & Outcome;

/**
 * The version handshake. Its `type` and `version` fields keep the v7 names on
 * purpose: a daemon of any version reads them and closes with 4000 on a
 * mismatch, instead of dropping an unrecognised first message and leaving the
 * extension waiting.
 */
export interface Hello {
  type: "hello";
  version: number;
  /** The persistent per-profile browser id. */
  browser: string;
  label: string;
  tabs: WireTab[];
  /**
   * The debugger sessions this extension holds right now. After a WS drop with
   * the service worker alive, each carries the filter in force. After a service
   * worker restart the sessions survive in Chrome but the filters do not: the
   * extension finds its sessions again by probing and reports them with
   * `filter: null`, and forwards no event until the daemon installs one.
   */
  attached: WireAttached[];
}

export interface WireAttached {
  tab: ChromeTabId;
  filter: WireFilter | null;
}

export interface EventStats {
  /** Passed the filter and went to the daemon. */
  matched: number;
  /** Dropped by the filter before any stringify. */
  filtered: number;
  /** Passed the filter, then shed under WS backpressure. */
  shed: number;
}

export type ExtPush =
  | Hello
  | { type: "event"; tab: ChromeTabId; method: string; params: unknown; session?: SessionId }
  /** The full tab list, debounced; pushed when a tab opens, closes, or changes url, title, or status. */
  | { type: "tabs"; tabs: WireTab[] }
  | { type: "detached"; tab: ChromeTabId; reason: string }
  | { type: "pong"; stats: EventStats };

export type ExtMsg = ExtResponse | ExtPush;

export type ChromeApi = "tabs" | "attach" | "send";

/** Copied into the extension. Does an event pass the tab's filter? */
export function matchesFilter(f: WireFilter, method: string): boolean {
  if (f.exact.includes(method)) return true;
  const dot = method.indexOf(".");
  return dot > 0 && f.wild.includes(method.slice(0, dot));
}

/**
 * Copied into the extension. The only place Chrome's error text is read.
 * chrome.debugger.sendCommand reports a CDP error as the JSON of the error
 * object, for example `{"code":-32601,"message":"'Foo.bar' wasn't found"}`.
 */
export function classifyChromeError(api: ChromeApi, message: string): ExtErr {
  // chrome.tabs says "No tab with id: N."; chrome.debugger says "No tab with given id N.".
  if (message.startsWith("No tab with id") || message.startsWith("No tab with given id"))
    return { kind: "no_tab", message };
  if (api === "attach" && message.includes("already attached"))
    return { kind: "debugger_busy", message };
  if (api === "send" && message.startsWith("Debugger is not attached"))
    return { kind: "not_attached", message };
  if (api === "send" && message.startsWith("{")) {
    let e: { code?: unknown; message?: unknown } | null = null;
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
}
