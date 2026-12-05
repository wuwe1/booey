// settle — what an action did to the page, decided daemon-side from events the
// attachment already receives (BASE_EVENTS). No client polling.
//
// After an action: if the action asked for a navigation (goto, back, reload) or
// the page requested one (Page.frameRequestedNavigation, seen by the barrier the
// action sends after its input), wait up to navGraceMs for it to start; if one
// started, wait for its load; then wait until neither the load nor any request
// has been going for quietMs. An action that requested none pays no grace. All of it within capMs; running out is a fact (`quiet: false`),
// not a failure. These are browser-process events, so a throttled background
// tab cannot stall it.
//
// `wait --idle` is the same loop with no action: no grace, and the quiet window
// may have begun before the call (the daemon has watched the tab since attach),
// the way Playwright's networkidle resolves at once when already reached.

import { BooeyError } from "../errors.ts";
import { NetTracker, Pulse } from "../events.ts";

/**
 * Expressions the daemon evaluates in the main world, named so the mock answers
 * each by identity. All are reads, so they run shared (sched.ts) and never wait
 * behind another run's lease. `arm` installs one MutationObserver counter per
 * document (idempotent) and answers the count; `read` answers it, or -1 in a
 * document never armed. `where` is the trailer's URL and title.
 */
export const PAGE_EXPR = {
  /**
   * The load state, and how long ago (page time) the page's last request ended:
   * the later of every resource's responseEnd and the document's load. null
   * when the resource timing buffer is full (250 by default), since later
   * requests are then missing from it.
   */
  loadState:
    '[document.readyState,(()=>{const r=performance.getEntriesByType("resource");if(r.length>=250)return null;let e=0;for(const x of r)e=Math.max(e,x.responseEnd||x.startTime);const n=performance.getEntriesByType("navigation")[0];if(n)e=Math.max(e,n.loadEventEnd||n.responseEnd);return performance.now()-e})()]',
  arm: '(()=>{const k=Symbol.for("booey.mutations");let p=globalThis[k];if(!p){p={n:0};new MutationObserver((r)=>{p.n+=r.length}).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});Object.defineProperty(globalThis,k,{value:p})}return p.n})()',
  read: 'globalThis[Symbol.for("booey.mutations")]?.n??-1',
  where: "[location.href,document.title]",
} as const;

export interface Dialog {
  type: string;
  message: string;
  url: string;
}

/** What blocks `what` while `d` is open, said so the caller knows how to unblock it. */
export function dialogOpenError(what: string, d: Dialog): BooeyError {
  const msg = d.message.length > 200 ? `${d.message.slice(0, 200)}…` : d.message;
  return new BooeyError(
    "DIALOG_OPEN",
    `${what}: a JS ${d.type} ${JSON.stringify(msg)} blocks the page; answer it with dialog accept|dismiss`,
  );
}

/** Counters a settle compares against, taken before the action is dispatched. */
export interface Mark {
  at: number;
  requested: number;
  starts: number;
  commits: number;
  sameDoc: number;
  requests: number;
}

export interface SettleReceipt {
  /** A main-frame navigation started or committed during the settle. */
  navigated: { url: string; sameDocument: boolean } | null;
  /** Requests started since the mark. */
  requests: number;
  /** Set when the page opened a JS dialog (it blocks the page until answered). */
  dialog: Dialog | null;
  /** false: capMs ran out with a load or a request still going. */
  quiet: boolean;
  ms: number;
}

export interface SettleOpts {
  capMs: number;
  quietMs: number;
  navGraceMs: number;
}

/**
 * One attachment's view of its page, folded from base events: the main frame's
 * load state and navigations, the requests in flight, an open dialog. Created
 * with the attachment and dropped with it.
 */
export class PageWatch {
  readonly pulse = new Pulse();
  readonly net = new NetTracker();
  /**
   * The earliest moment the page is known quiet from. Requests that start
   * before Network.enable takes effect pass unseen, so it is never earlier than
   * the attach setup's answer (seed), unless the page's own resource timing says
   * when its last request ended.
   */
  quietFrom = Date.now();
  mainFrame: string | null = null;
  loading = false;
  /**
   * When the main frame's load last ended. A load is not quiet, so a quiet
   * window never begins before it: an attach that lands after the document's
   * own request saw no request at all, only the load ending.
   */
  loadEnded = 0;
  /** Main-frame navigations the page asked for in this tab (Page.frameRequestedNavigation). */
  requested = 0;
  /** Main-frame navigations: started, committed, within the document. */
  starts = 0;
  commits = 0;
  sameDoc = 0;
  /** Main-frame DOMContentLoaded events: a page-side wait re-arms in a new document after one. */
  contentLoaded = 0;
  url = "";
  dialog: Dialog | null = null;

  /**
   * What the attach setup read: the frame tree's root and PAGE_EXPR.loadState.
   * A freshly opened tab still shows its initial about:blank, whose readyState
   * is "complete", until the URL it was opened with commits: that blank document
   * counts as loading while Chrome reports the tab loading. A loaded page whose
   * last request ended before the attach was already quiet then, so `wait
   * --idle` need not wait out a quiet window that began before it looked. The
   * quiet window starts no earlier than that last request: dating it from the
   * attach's start would count a slow attach round trip as quiet.
   */
  seed(
    root: { id?: string; url?: string } | undefined,
    loadState: unknown,
    tabLoading: boolean,
  ): void {
    if (root?.id) this.mainFrame = root.id;
    if (root?.url && !this.url) this.url = root.url;
    const now = Date.now();
    this.quietFrom = now;
    if (!Array.isArray(loadState) || typeof loadState[0] !== "string") return;
    const initial = !root?.url || root.url === "about:blank";
    this.loading = loadState[0] !== "complete" || (tabLoading && initial);
    const ago = loadState[1];
    if (!this.loading && typeof ago === "number" && ago >= 0) this.quietFrom = now - ago;
  }

  fold(method: string, p: any, sessionId?: string): void {
    const now = Date.now();
    if (method.startsWith("Network.")) this.net.fold(method, p, now, sessionId);
    else if (!sessionId) this.foldPage(method, p ?? {});
    this.pulse.fire();
  }

  private isMain(frameId: unknown): boolean {
    return this.mainFrame === null || frameId === this.mainFrame;
  }

  private foldPage(method: string, p: any): void {
    switch (method) {
      case "Page.frameRequestedNavigation":
        // A new tab or a download is not this tab's navigation.
        if (!this.isMain(p.frameId) || (p.disposition && p.disposition !== "currentTab")) return;
        this.requested++;
        return;
      case "Page.frameStartedLoading":
        if (!this.isMain(p.frameId)) return;
        this.loading = true;
        this.starts++;
        return;
      case "Page.frameNavigated": {
        const f = p.frame;
        if (!f || f.parentId) return;
        this.mainFrame = f.id ?? this.mainFrame;
        this.url = f.url ?? this.url;
        this.commits++;
        if (f.loaderId) this.net.documentChanged(f.loaderId);
        return;
      }
      case "Page.navigatedWithinDocument":
        if (!this.isMain(p.frameId)) return;
        this.url = p.url ?? this.url;
        this.sameDoc++;
        return;
      case "Page.domContentEventFired":
        this.contentLoaded++;
        return;
      case "Page.loadEventFired":
        this.loaded();
        return;
      case "Page.frameStoppedLoading":
        if (this.isMain(p.frameId)) this.loaded();
        return;
      case "Page.javascriptDialogOpening":
        this.dialog = {
          type: String(p.type ?? "alert"),
          message: String(p.message ?? ""),
          url: String(p.url ?? ""),
        };
        return;
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        return;
    }
  }

  private loaded(): void {
    if (this.loading) this.loadEnded = Date.now();
    this.loading = false;
  }

  mark(): Mark {
    return {
      at: Date.now(),
      requested: this.requested,
      starts: this.starts,
      commits: this.commits,
      sameDoc: this.sameDoc,
      requests: this.net.started,
    };
  }
}

const aborted = (signal?: AbortSignal) => signal?.aborted === true;

/**
 * The one settle loop. `quietFrom` is the earliest moment the quiet window may
 * have begun; `graceMs` how long to give a navigation to start once one is
 * expected (`expectNav`) or the page requested one since the mark.
 */
async function settle(
  w: PageWatch,
  mark: Mark,
  o: {
    /** When the wait began: the action's dispatch ended. Grace and `ms` count from it. */
    from: number;
    quietFrom: number;
    countFrom: number;
    graceMs: number;
    expectNav: boolean;
    quietMs: number;
    capMs: number;
  },
  signal?: AbortSignal,
): Promise<SettleReceipt> {
  const t0 = o.from;
  const deadline = t0 + o.capMs;
  let quiet = true;
  for (;;) {
    const now = Date.now();
    const started = w.starts > mark.starts || w.commits > mark.commits || w.sameDoc > mark.sameDoc;
    const pending = o.expectNav || w.requested > mark.requested;
    const graceEnd = started || !pending ? 0 : t0 + o.graceMs;
    const quietAt = Math.max(w.net.lastActivity, w.loadEnded, o.quietFrom) + o.quietMs;
    const busy = w.loading || w.net.busySince(o.countFrom);
    if (w.dialog) break;
    if (!busy && now >= graceEnd && now >= quietAt) break;
    if (now >= deadline || aborted(signal)) {
      quiet = false;
      break;
    }
    const until = busy ? deadline : Math.min(deadline, Math.max(graceEnd, quietAt));
    await w.pulse.next(until - now);
  }
  // A commit is a new document. Chrome also reports a history.pushState as a
  // start (measured), so a start counts as a new document only when no
  // same-document navigation explains it.
  const navigated =
    w.commits > mark.commits
      ? { url: w.url, sameDocument: false }
      : w.sameDoc > mark.sameDoc
        ? { url: w.url, sameDocument: true }
        : w.starts > mark.starts
          ? { url: w.url, sameDocument: false }
          : null;
  return {
    navigated,
    requests: w.net.started - mark.requests,
    dialog: w.dialog,
    quiet,
    ms: Date.now() - t0,
  };
}

/**
 * After an action dispatched with `mark` taken just before it, and its barrier
 * answered. Grace, quiet window and `ms` count from `dispatched`, the moment its
 * dispatch ended: the barrier's round trip is part of the wait, not before it. Only requests started after the mark keep it busy: a long poll the
 * page had open before the action is not the action's doing. `expectNav`: the
 * action itself navigates (goto, back, forward, reload), so its start gets the
 * grace even before any event says so.
 */
export function settleAfter(
  w: PageWatch,
  mark: Mark,
  o: SettleOpts & { expectNav: boolean; dispatched: number },
  signal?: AbortSignal,
): Promise<SettleReceipt> {
  const { navGraceMs: graceMs, quietMs, capMs, expectNav, dispatched: from } = o;
  return settle(
    w,
    mark,
    { from, quietFrom: from, countFrom: mark.requests, graceMs, expectNav, quietMs, capMs },
    signal,
  );
}

/**
 * `wait --idle`: no load in progress and no request in flight for quietMs. The
 * window may have begun before the call (the tab is watched from attach on, and
 * its resource timing covers the time before), the way Playwright's networkidle
 * answers at once when already reached.
 */
export function waitIdle(
  w: PageWatch,
  o: { quietMs: number; capMs: number },
  signal?: AbortSignal,
): Promise<SettleReceipt> {
  return settle(
    w,
    w.mark(),
    { from: Date.now(), quietFrom: w.quietFrom, countFrom: 0, graceMs: 0, expectNav: false, ...o },
    signal,
  );
}

/** Until the main frame's load ended (or capMs). Whether it did. */
export async function waitLoad(
  w: PageWatch,
  capMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + capMs;
  while (w.loading) {
    const left = deadline - Date.now();
    if (left <= 0 || aborted(signal)) return false;
    await w.pulse.next(left);
  }
  return true;
}
