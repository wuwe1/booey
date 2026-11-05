// How each wire command is scheduled, as data, and the lanes that hold them.
//
//   scope "tab"      the tab's lane: ordered against that tab's other commands
//   scope "browser"  the browser's lane: chrome.tabs work, never behind a tab
//   order "exclusive"  holds its lane alone: waits for it to drain, blocks what follows
//   order "shared"     overlaps other shared commands (up to MAX_INFLIGHT_PER_TAB)
//
// A CDP command is exclusive unless CDP_READS lists it, so the default is the
// safe one. Do not add a shared or global queue across lanes.

import type { BooeyError } from "./errors.ts";
import type { CmdBody, CmdType, Outcome } from "./wire.ts";

export type Order = "exclusive" | "shared";
export type LaneScope = "tab" | "browser";
export interface Sched {
  scope: LaneScope;
  order: Order;
}

/**
 * CDP methods safe to overlap within one tab: pure reads with no focus, input,
 * navigation, or dialog effect. A snapshot sends one capture per renderer at
 * once; serializing them would cost one full relay round trip each.
 */
export const CDP_READS: ReadonlySet<string> = new Set([
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Accessibility.getRootAXNode",
  "Accessibility.queryAXTree",
  "Browser.getVersion",
  "CSS.getComputedStyleForNode",
  "CSS.getInlineStylesForNode",
  "CSS.getMatchedStylesForNode",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getDocument",
  "DOM.getFrameOwner",
  "DOM.getNodeForLocation",
  "DOM.getOuterHTML",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "DOMSnapshot.captureSnapshot",
  "Network.getCookies",
  "Network.getRequestPostData",
  "Network.getResponseBody",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.getResourceTree",
  "Runtime.getProperties",
  "Target.getTargetInfo",
  "Target.getTargets",
]);

const TAB_EXCLUSIVE: Sched = { scope: "tab", order: "exclusive" };
/**
 * tabs.* go through chrome.tabs, never the tab's debugger session, so they ride
 * the browser lane even when they name a tab: a close must not queue behind a
 * wedged command in that tab.
 */
const BROWSER_SHARED: Sched = { scope: "browser", order: "shared" };

/** Total over the wire's commands: a command without an entry does not compile. */
const WIRE_SCHED: { [K in CmdType]: Sched | ((cmd: CmdBody<K>) => Sched) } = {
  cdp: (cmd) => ({ scope: "tab", order: CDP_READS.has(cmd.method) ? "shared" : "exclusive" }),
  attach: TAB_EXCLUSIVE,
  detach: TAB_EXCLUSIVE,
  "tabs.list": BROWSER_SHARED,
  "tabs.open": BROWSER_SHARED,
  "tabs.close": BROWSER_SHARED,
  "tabs.activate": BROWSER_SHARED,
};

/** `order` overrides the table's order (POST /send's `ordered`); the scope never moves. */
export function classify(cmd: CmdBody, order?: Order): Sched {
  const entry = WIRE_SCHED[cmd.type] as Sched | ((c: CmdBody) => Sched);
  const s = typeof entry === "function" ? entry(cmd) : entry;
  return order ? { scope: s.scope, order } : s;
}

/** A command waiting for its lane. */
export interface Queued {
  body: CmdBody;
  exclusive: boolean;
  timeoutMs: number;
  /** The extension answered (either way). */
  resolve: (o: Outcome) => void;
  /** No answer: timeout, link gone, tab detached. */
  reject: (e: BooeyError) => void;
}

/**
 * One queue per tab (on the Tab) and one per browser (on the Browser). A lane
 * outlives any one link: a reconnect swaps the link under it. The counters move
 * only in Link.dispatch and Link.settle.
 */
export interface Lane {
  queue: Queued[];
  inflight: number;
  exclusive: boolean;
}

export function newLane(): Lane {
  return { queue: [], inflight: 0, exclusive: false };
}
