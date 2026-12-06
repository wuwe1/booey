// The daemon ↔ extension wire of v5 (protocol 9). See docs/design.md §3.
//
// What changed from v4 (daemon/wire.ts): the extension reports what Chrome does
// to tabs and windows as it happens (`chrome` pushes, each one a fact), instead
// of a debounced full tab list; and the daemon reaches chrome.tabs / chrome.windows
// through one `chrome` command with a closed list of calls. The extension still
// decides nothing: it forwards, it executes, and it holds the person's off switch
// (pause), which is the one thing that must work when the daemon does not.
//
// The constants and the two pure functions are copied into
// v5/extension/wire.gen.js by scripts/gen-wire.mjs (`npm run gen`).

import type { CdpCall, ExtErr, Outcome, WireFilter } from "../daemon/wire.ts";
import type { TabInfo, WindowInfo } from "./core/facts.ts";

export { classifyChromeError, matchesFilter } from "../daemon/wire.ts";
export type { CdpCall, ExtErr, Outcome, WireFilter };

export const PROTOCOL_VERSION = 9;
/** v5 runs beside v4 (9224) while it is built; it takes 9224 at the switch. */
export const DEFAULT_PORT = 9225;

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
