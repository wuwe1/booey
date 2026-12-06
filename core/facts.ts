// The facts of one browser (docs/design.md §3). Three sources:
//   Chrome, through the extension: CDP events, chrome.tabs / chrome.windows events
//   the link: up (with what the browser holds now) and down
//   booey itself: what it asked Chrome to do, what a snapshot showed, a step's
//     start and end, a repair it made
// A fact records what happened, never what to do about it.

import type { Fingerprint } from "../daemon/page/refs.ts";

export type TabId = number;
export type WindowId = number;

/** A tab as chrome.tabs reports it. */
export interface TabInfo {
  tab: TabId;
  window: WindowId;
  active: boolean;
  url: string;
  title: string;
  opener?: TabId;
}

export interface WindowInfo {
  window: WindowId;
  type: string;
  focused: boolean;
}

/** One ref a snapshot showed: the element and the document it belongs to. */
export interface RefPin {
  ref: string;
  /** backendNodeId */
  node: number;
  frameId: string;
  /** The frame's loaderId when the capture was sent. */
  loader: string;
  /** Flat session of an out-of-process frame; null for the tab's own renderer. */
  session: string | null;
  /** What the element was, for a receipt and for a caller that matches elements itself (snap --fp). */
  fp: Fingerprint;
}

export type Fact =
  // ---- Chrome ----
  | { k: "cdp"; tab: TabId; session?: string; method: string; params: Record<string, unknown> }
  | ({ k: "tab.created" } & TabInfo)
  | { k: "tab.removed"; tab: TabId }
  | { k: "tab.activated"; tab: TabId; window: WindowId }
  | { k: "tab.updated"; tab: TabId; url?: string; title?: string }
  | { k: "tab.moved"; tab: TabId; window: WindowId }
  | { k: "window.created"; window: WindowId; type: string }
  | { k: "window.removed"; window: WindowId }
  /** null: no Chrome window has focus (another app does). */
  | { k: "window.focused"; window: WindowId | null }
  | { k: "debugger.detached"; tab: TabId; reason: string; byPerson?: true }
  /** frameId → loaderId from Page.getFrameTree on a session (read at attach and before a capture). */
  | {
      k: "frames";
      tab: TabId;
      session?: string;
      main?: string;
      loaders: Record<string, string>;
      /** The main document's readyState, read with the tree at attach. */
      readyState?: string;
    }
  // ---- the link ----
  | { k: "link.up"; windows: WindowInfo[]; tabs: TabInfo[]; attached: TabId[] }
  | { k: "link.down" }
  // ---- booey ----
  /** booey attached its debugger session (base events flow from here on). */
  | { k: "attached"; tab: TabId }
  /** booey asked for this tab or window change; the invariant never undoes these. */
  | { k: "asked"; what: "activate" | "focus" | "open" | "close"; tab?: TabId; window?: WindowId }
  /** A tab or window booey opened for an agent (the answer to its own request). */
  | { k: "owned"; tab?: TabId; window?: WindowId }
  | { k: "snap"; tab: TabId; refs: RefPin[]; ordinals: Record<string, number> }
  | {
      k: "step";
      run: number;
      tab?: TabId;
      line: number;
      text: string;
      phase: "start" | "end";
      ok?: boolean;
      note?: string;
    }
  /** booey undid a change it did not ask for. */
  | { k: "repaired"; what: string };

export type FactKind = Fact["k"];
