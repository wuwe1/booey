// The daemon ↔ extension wire (protocol 9). See docs/design.md §3 and docs/SPEC.md.
//
// One union, two readers: the daemon imports it, and extension/background.js
// reads it through JSDoc types under `// @ts-check`. The extension reports what
// Chrome does to tabs and windows as it happens (`chrome` pushes, each one a
// fact), and the daemon reaches chrome.tabs / chrome.windows through one
// `chrome` command with a closed list of calls. The extension decides nothing:
// it forwards, it executes, and it holds the person's off switch (pause), which
// is the one thing that must work when the daemon does not.
//
// The constants and the two pure functions are copied into
// extension/wire.gen.js by scripts/gen-wire.mjs (`npm run gen`); `npm run
// gen:check` fails when that copy is stale. A function copied there must stay
// self-contained: no imports, no references to anything else in this module.

import type { TabInfo, WindowInfo } from "../core/facts.ts";

export const PROTOCOL_VERSION = 9;
export const DEFAULT_PORT = 9225;
/** The extension redials a lost daemon at least this often (backoff from 1s). */
export const RECONNECT_MAX_MS = 5_000;

export type SessionId = string;

/**
 * The compiled event filter. The daemon compiles it; the extension only matches. `wild` holds domains whose every method passes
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

export interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
  /** A flat auto-attached session (an out-of-process frame or a worker). */
  session?: SessionId;
}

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
  | "paused"; //       the person paused booey in this browser; the extension refuses

export interface ExtErr {
  kind: ExtErrKind;
  message: string;
  /** The CDP error code (-32000, -32601, ...) when the browser sent one. */
  cdpCode?: number;
}

export type Outcome<T = unknown> = { ok: true; result: T } | { ok: false; err: ExtErr };

/**
 * The chrome.* calls the daemon may make. Nothing here can take focus unless the
 * step asked for it: tabs open inactive, windows open unfocused (measured, docs/design.md §2).
 */
export type ChromeCall =
  | { api: "tabs.create"; url: string; window?: number }
  | { api: "tabs.activate"; tab: number }
  | { api: "tabs.remove"; tab: number }
  | { api: "windows.create"; url: string }
  | { api: "windows.focus"; window: number };

export interface ChromeResults {
  "tabs.create": TabInfo;
  "tabs.activate": Record<string, never>;
  "tabs.remove": Record<string, never>;
  "windows.create": { window: number; tab: TabInfo };
  "windows.focus": Record<string, never>;
}

export type DaemonCmd =
  | ({ id: number; type: "cdp"; tab: number } & CdpCall)
  /** chrome.debugger.attach (if not yet), install `filter`, then run every `setup` call at once. */
  | { id: number; type: "attach"; tab: number; filter: WireFilter; setup: CdpCall[] }
  | { id: number; type: "detach"; tab: number }
  | { id: number; type: "chrome"; call: ChromeCall };

export type DaemonMsg = DaemonCmd | { type: "ping" };

export interface WireResults {
  cdp: unknown;
  attach: { setup: Outcome[] };
  detach: Record<string, never>;
  chrome: unknown;
}

export type WireHandlers = {
  [K in DaemonCmd["type"]]: (cmd: Extract<DaemonCmd, { type: K }>) => Promise<WireResults[K]>;
};

/** What Chrome did to tabs and windows; each becomes the fact of the same `k`. */
export type ChromeFact =
  | ({ k: "tab.created" } & TabInfo)
  | { k: "tab.removed"; tab: number }
  | { k: "tab.activated"; tab: number; window: number }
  | { k: "tab.updated"; tab: number; url?: string; title?: string }
  | { k: "tab.moved"; tab: number; window: number }
  | { k: "window.created"; window: number; type: string }
  | { k: "window.removed"; window: number }
  | { k: "window.focused"; window: number | null }
  | { k: "debugger.detached"; tab: number; reason: string; byPerson?: true };

export interface Hello {
  type: "hello";
  version: number;
  browser: string;
  label: string;
  windows: WindowInfo[];
  tabs: TabInfo[];
  /** The debugger sessions this extension holds (found again after a worker restart). */
  attached: number[];
  /** The person paused booey in this browser (popup): every command is refused. */
  paused: boolean;
}

export type ExtMsg =
  | ({ id: number } & Outcome)
  | Hello
  | { type: "event"; tab: number; method: string; params: unknown; session?: string }
  | { type: "chrome"; fact: ChromeFact }
  | { type: "paused"; paused: boolean }
  | { type: "pong" };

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
