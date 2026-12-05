// How each wire command is scheduled, as data, and the lanes that hold them.
//
//   scope "tab"      the tab's lane: ordered against that tab's other commands
//   scope "browser"  the browser's lane: chrome.tabs work, never behind a tab
//   order "exclusive"  holds its lane alone: waits for it to drain, blocks what follows
//   order "shared"     overlaps other shared commands (up to MAX_INFLIGHT_PER_TAB)
//
// A CDP command is exclusive unless CDP_READS lists it, so the default is the
// safe one. Do not add a shared or global queue across lanes.
//
// A lease is one /run's hold on a tab: while it is held, another caller's
// exclusive CDP commands wait (up to LEASE_WAIT_MS, then TAB_BUSY), so nothing
// lands between the run's click and its next step. Shared reads from anyone
// still go, between the holder's commands.

import { LEASE_WAIT_MS } from "./config.ts";
import { BooeyError } from "./errors.ts";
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

/**
 * CDP commands Chrome answers while a JS dialog blocks the page. Measured on
 * Chromium with an alert open: these answer at once; Runtime.*, DOM.*,
 * DOMSnapshot, Page.getFrameTree, Page.getLayoutMetrics, Page.captureScreenshot,
 * Network.getResponseBody, Input.insertText, every X.enable and even
 * Browser.getVersion get no answer until it closes. Tab.cdp refuses anything
 * else on the tab's own session with DIALOG_OPEN instead of letting it wait out
 * the command timeout. Page.navigate and Page.reload dismiss the dialog.
 * test:e2e measures it again on every run ("dialog probe") and fails, printing
 * the set Chrome now answers, when this table and Chrome disagree.
 */
export const ANSWERS_DURING_DIALOG: ReadonlySet<string> = new Set([
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Network.getCookies",
  "Page.bringToFront",
  "Page.getNavigationHistory",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Page.reload",
]);

const TAB_EXCLUSIVE: Sched = { scope: "tab", order: "exclusive" };
/**
 * tabs.* go through chrome.tabs, never the tab's debugger session, so they ride
 * the browser lane even when they name a tab: a close must not queue behind a
 * wedged command in that tab.
 */
const BROWSER_SHARED: Sched = { scope: "browser", order: "shared" };

/**
 * CDP commands that answer what blocks the tab's lane. While a JS dialog is
 * open, the input that opened it gets no answer until the dialog closes, so an
 * answer queued behind it on the tab lane would wait for itself. These ride the
 * browser lane.
 */
const UNBLOCKERS: ReadonlySet<string> = new Set(["Page.handleJavaScriptDialog"]);

/** Total over the wire's commands: a command without an entry does not compile. */
const WIRE_SCHED: { [K in CmdType]: Sched | ((cmd: CmdBody<K>) => Sched) } = {
  cdp: (cmd) =>
    UNBLOCKERS.has(cmd.method)
      ? BROWSER_SHARED
      : { scope: "tab", order: CDP_READS.has(cmd.method) ? "shared" : "exclusive" },
  attach: TAB_EXCLUSIVE,
  detach: TAB_EXCLUSIVE,
  "tabs.list": BROWSER_SHARED,
  "tabs.open": BROWSER_SHARED,
  "tabs.close": BROWSER_SHARED,
  "tabs.activate": BROWSER_SHARED,
};

/** `order` overrides the table's order (a daemon-authored read runs shared); the scope never moves. */
export function classify(cmd: CmdBody, order?: Order): Sched {
  const entry = WIRE_SCHED[cmd.type] as Sched | ((c: CmdBody) => Sched);
  const s = typeof entry === "function" ? entry(cmd) : entry;
  return order ? { scope: s.scope, order } : s;
}

/** One run's hold on the lanes it acts on. Dead once the run ended: its stragglers lose any claim. */
export interface Lease {
  readonly id: number;
  alive: boolean;
}

/** A command waiting for its lane. */
export interface Queued {
  body: CmdBody;
  exclusive: boolean;
  /** The run it belongs to; null for a caller outside any run. */
  lease: Lease | null;
  /** Started when a lease first holds it back; fires TAB_BUSY. */
  busy?: ReturnType<typeof setTimeout>;
  timeoutMs: number;
  /** Its caller stopped waiting: dropped from the queue, or retired in flight (Link). */
  signal?: AbortSignal;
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
  /** The run holding this lane, or null. Never a dead lease. */
  lease: Lease | null;
}

export function newLane(): Lane {
  return { queue: [], inflight: 0, exclusive: false, lease: null };
}

/** Hold the lane for `lease` if nobody does. Whether `lease` holds it now. */
export function tryLease(lane: Lane, lease: Lease): boolean {
  if (!lane.lease && lease.alive) lane.lease = lease;
  return lane.lease === lease;
}

/** Let go of the lane if `lease` holds it. The caller pumps the lane after. */
export function releaseLease(lane: Lane, lease: Lease): void {
  if (lane.lease === lease) lane.lease = null;
}

/**
 * Whether a lease holds `q` back: an exclusive CDP command while another run
 * holds the lane. `attach` is never held back: on an attached tab it only
 * re-installs the subscription, and a run's own first use attaches through it.
 */
function leasedAway(lane: Lane, q: Queued): boolean {
  return q.exclusive && q.body.type === "cdp" && lane.lease !== null && lane.lease !== q.lease;
}

function holdBack(lane: Lane, q: Queued): void {
  if (q.busy) return;
  q.busy = setTimeout(() => {
    const at = lane.queue.indexOf(q);
    if (at < 0) return;
    lane.queue.splice(at, 1);
    const what = q.body.type === "cdp" ? q.body.method : q.body.type;
    q.reject(
      new BooeyError(
        "TAB_BUSY",
        `${what}: another run holds this tab; waited ${LEASE_WAIT_MS}ms for it to finish`,
      ),
    );
  }, LEASE_WAIT_MS);
}

/**
 * The next command the lane's rules let go now, taken off the queue; null when
 * none may. An exclusive command goes alone, shared ones up to `maxShared`, in
 * queue order, except that a command a lease holds back is stepped over.
 */
export function takeNext(lane: Lane, maxShared: number): Queued | null {
  if (lane.exclusive) return null;
  for (let i = 0; i < lane.queue.length; i++) {
    const q = lane.queue[i]!;
    if (leasedAway(lane, q)) {
      holdBack(lane, q);
      continue;
    }
    if (q.exclusive ? lane.inflight > 0 : lane.inflight >= maxShared) return null;
    lane.queue.splice(i, 1);
    clearTimeout(q.busy);
    if (q.exclusive && q.lease?.alive && !lane.lease) lane.lease = q.lease;
    return q;
  }
  return null;
}
