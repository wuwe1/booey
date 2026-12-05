// The daemon's state: Registry → Browser → Tab → Attachment. Each layer lives
// exactly as long as the thing it models, and each piece of state has one owner.
//
//   Registry    every link, every browser by id, every tab by handle
//   Browser     outlives its link (one WS): a same-id reconnect swaps the link
//   Tab         outlives its attachment: handle, lane, refs
//   Attachment  exists only while the debugger is attached: subscription,
//               domains, event log, page watch (settle), out-of-process sessions
//
// What survives what:
//
//                    WS drop, SW alive   SW restart, session kept   debugger lost   daemon restart
//   Tab + handle     kept                kept                       kept            new handles
//   RefTable         kept (frames re-read on every reconnect and attach; a ref whose
//                    document is still loaded works again)                          empty
//   Attachment       kept                kept (filter re-pushed)    ended           adopted
//   EventLog         kept, gap marked    kept, gap marked           next use: new gen  new boot
//   in flight        failed, retriable on every link loss
//
// The extension reports its live debugger sessions in `hello.attached`, and
// planReconcile (pure) turns that into keep / end / adopt. "Detached" is
// exactly `tab.attachment = null`.

import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import {
  BROWSER_GRACE_MS,
  CMD_TIMEOUT_MS,
  compileFilter,
  domainsOf,
  EVENT_CACHE_CAP,
  expandEventSelectors,
  extrasOf,
  FIRST_BROWSER_MS,
  FIRST_BROWSER_WINDOW_MS,
  MAX_INFLIGHT_PER_TAB,
} from "./config.ts";
import { BooeyError, fromExtErr } from "./errors.ts";
import { EventLog, Pulse } from "./events.ts";
import { Link } from "./link.ts";
import {
  buildPageModel,
  type CdpCall,
  capturePage,
  type FrameSession,
  loadersOf,
  type PageModel,
} from "./page/capture.ts";
import {
  type Fingerprint,
  fingerprintOf,
  parseRef,
  type Ref,
  RefTable,
  refOf,
} from "./page/refs.ts";
import { findLines, matchesOf, type Rendered, render } from "./page/render.ts";
import { dialogOpenError, PAGE_EXPR, PageWatch } from "./page/settle.ts";
import type { TabHandle } from "./run/ast.ts";
import {
  ANSWERS_DURING_DIALOG,
  classify,
  type Lane,
  type Lease,
  newLane,
  type Order,
  type Queued,
} from "./sched.ts";
import {
  type ChromeTabId,
  type CmdBody,
  type EventStats,
  type ExtErr,
  type ExtPush,
  type Hello,
  type Outcome,
  PROTOCOL_VERSION,
  type WireAttached,
  type CdpCall as WireCall,
  type WireFilter,
  type WireResults,
  type WireTab,
} from "./wire.ts";

const HANDLE_RE = /^t\d+$/;

/** No browser is connected: say what fixes it. */
export function noBrowser(): BooeyError {
  return new BooeyError(
    "NO_BROWSER",
    "no browser connected: load the extension (`booey ext path`, then chrome://extensions → " +
      "Load unpacked) in a logged-in browser profile; if it is loaded, open its popup or run " +
      "`booey doctor` (a version mismatch stops it reconnecting)",
  );
}

/** Every fresh attachment: a background tab then takes input like a focused one. */
const FOCUS_EMULATION: WireCall = {
  method: "Emulation.setFocusEmulationEnabled",
  params: { enabled: true },
};

/** Read with every attach and every reconnect: the documents refs are pinned to. */
const FRAME_TREE: WireCall = { method: "Page.getFrameTree" };

/**
 * Read with the frame tree: whether a load is in progress and when the page's
 * last request ended, which settle cannot learn from events that fired before
 * the attach. Sent after Page.enable on the same session, so a load that ends
 * later is reported.
 */
const LOAD_STATE: WireCall = {
  method: "Runtime.evaluate",
  params: { expression: PAGE_EXPR.loadState, returnByValue: true },
};

/**
 * Flat auto-attach, so out-of-process iframes become addressable sessions.
 * Pausing every new target until we release it would hold up page loads the
 * caller never asked us to inspect, so `waitForDebuggerOnStart` is off.
 */
const AUTO_ATTACH: WireCall = {
  method: "Target.setAutoAttach",
  params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
};

// ---- HTTP shapes ----

export interface TabInfo {
  tabId: number;
  handle: TabHandle;
  url: string;
  title: string;
  status: WireTab["status"];
}

/** What an attach installed: the selectors, and the domains Chrome refused. */
export interface Subscription {
  events: string[];
  enabled?: string[];
  failed?: { domain: string; message: string }[];
}

/** One flat auto-attached target: an OOPIF or worker. Keyed on targetId. */
export interface SessionInfo {
  sessionId: string;
  targetId: string;
  type: string;
  url: string;
  openedAt: number;
}

export interface SnapshotOpts {
  /** Roles and names from Chrome's accessibility tree, not derived (capture.ts AxNames). */
  ax?: boolean;
  /** A ref (`e88`, `f1e33`): render only that element's subtree. */
  scope?: string;
  /** Character budget. */
  max?: number;
  all?: boolean;
  interactive?: boolean;
  /** Only nodes absent from the previous snapshot of their document. */
  new?: boolean;
  /**
   * Also show every node that can carry a ref in the scope (interactive, or a
   * landmark), whatever the text budget kept, each with its fingerprint. A heal
   * needs the whole set: a twin the budget left out would make a match look unique.
   */
  fp?: boolean;
}

/** What a `snap` answers. */
export interface Snapshot {
  url: string;
  title: string;
  viewport: PageModel["viewport"];
  text: string;
  cut: Rendered["cut"];
  /** With `fp`. */
  refs?: Array<{ ref: Ref } & Fingerprint>;
}

/** What `find` answers. */
export interface Found {
  text: string;
  refs: number;
  cut: { lines: number; hint: string } | null;
}

/** A capture, and the documents its refs are pinned to (see RefTable.pins). */
interface Captured {
  model: PageModel;
  pins: Map<string, string>;
}

export interface CallOpts {
  order?: Order;
  timeoutMs?: number;
  /** The run this command belongs to (sched.ts leases). */
  lease?: Lease;
  /** Aborted: the caller stopped waiting, so the command leaves its lane (queued or in flight). */
  signal?: AbortSignal;
}

// ---- reconcile (pure) ----

export interface ReconcilePlan {
  /** Attached on both sides: mark a log gap, re-install the filter, re-read the frames. */
  keep: ChromeTabId[];
  /** The daemon had it attached, the extension does not (its debugger session died). */
  end: ChromeTabId[];
  /** The extension holds a session the daemon has no attachment for (the daemon restarted). */
  adopt: WireAttached[];
}

/**
 * What `hello.attached` means for one browser's attachments.
 * @param ours the tabs the daemon has an attachment on
 * @param theirs the debugger sessions the extension reports
 */
export function planReconcile(
  ours: ReadonlySet<ChromeTabId>,
  theirs: readonly WireAttached[],
): ReconcilePlan {
  const reported = new Set(theirs.map((a) => a.tab));
  return {
    keep: [...ours].filter((tab) => reported.has(tab)),
    end: [...ours].filter((tab) => !reported.has(tab)),
    adopt: theirs.filter((a) => !ours.has(a.tab)),
  };
}

/** A compiled filter back to the selectors it came from. */
function selectorsOf(f: WireFilter): string[] {
  return [...f.exact, ...f.wild.map((d) => `${d}.*`)].sort();
}

function budget(timeoutMs: number | undefined): number {
  return timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : CMD_TIMEOUT_MS;
}

/** Whether node `i` is `scope` or inside it. */
function within(model: PageModel, i: number, scope: number | undefined): boolean {
  if (scope === undefined) return true;
  for (let k = i; k >= 0; k = model.nodes[k]!.parent) if (k === scope) return true;
  return false;
}

/** The model index a scope ref names; 404 when that element is not on the page. */
function scopeIndex(model: PageModel, ref: string): number {
  const at = parseRef(ref);
  if (!at)
    throw new BooeyError(
      "BAD_REQUEST",
      `bad scope ${JSON.stringify(ref)}; expected a ref like e88 or f1e33`,
    );
  const i = model.nodes.findIndex((n) => n.frame === at.frame && n.node === at.node);
  if (i < 0)
    throw new BooeyError("NOT_FOUND", `scope ${ref} is not on the page; take a new snapshot`);
  return i;
}

// ---- Attachment ----

/** Everything that exists only while the debugger is attached. Dropped whole. */
export interface Attachment {
  /** The expanded selector list in force. One owner per tab, last writer wins. */
  selectors: string[];
  /** The CDP domains enabled on the tab's session. */
  domains: Set<string>;
  /** Its generation is the attachment's: a cursor never reads across a re-attach. */
  readonly log: EventLog;
  /** Load state, navigations, requests in flight, dialog: what settle reads. Replaced after a gap. */
  watch: PageWatch;
  /**
   * targetId → session. Keyed on targetId, not sessionId: the sessionId is
   * reissued on reattach, the targetId keeps naming the same live frame. Neither
   * survives a reload (the frame is replaced).
   */
  readonly sessions: Map<string, SessionInfo>;
}

// ---- Tab ----

export class Tab {
  readonly handle: TabHandle;
  readonly browser: Browser;
  readonly id: ChromeTabId;
  /** Written only by the extension's tab lists and tabs.* answers. */
  info: WireTab;
  readonly lane: Lane = newLane();
  /** Frames, ordinals, and the refs snapshots showed. Outlives attachments. */
  readonly refs = new RefTable();
  attachment: Attachment | null = null;
  /** An attach in flight, shared by concurrent first users. */
  private attaching: Promise<Subscription> | null = null;
  /** Settles once the frame table was re-read after a reconnect; refs resolve after it. */
  framesReady: Promise<void> = Promise.resolve();

  constructor(browser: Browser, info: WireTab, handle: TabHandle) {
    this.browser = browser;
    this.id = info.tab;
    this.info = info;
    this.handle = handle;
  }

  get registry(): Registry {
    return this.browser.registry;
  }

  view(): TabInfo {
    const { url, title, status } = this.info;
    return { tabId: this.id, handle: this.handle, url, title, status };
  }

  // ---- attachment lifecycle ----

  /** Attached, or attached now with the base subscription. Concurrent callers share one attach. */
  async ensureAttached(): Promise<Attachment> {
    if (this.attachment) return this.attachment;
    await (this.attaching ?? this.open(expandEventSelectors(null)));
    if (!this.attachment)
      throw new BooeyError("TAB_DETACHED", `tab ${this.id} was detached while attaching`);
    return this.attachment;
  }

  /**
   * Attach (if needed) and set the extra events the caller asked for, on top of
   * BASE_EVENTS. Without `extra` an attached tab keeps what it has.
   */
  async attach(extra: unknown): Promise<Subscription> {
    if (this.attaching) await this.attaching.catch(() => {});
    const selectors = expandEventSelectors(extra);
    const att = this.attachment;
    if (att) {
      if (extra != null) return this.subscribe(att, selectors, false);
      return { events: att.selectors };
    }
    return this.open(selectors);
  }

  /** The extra events in force (selectors, presets expanded). */
  extras(): string[] {
    return extrasOf(this.attachment?.selectors ?? []);
  }

  /** A new attachment, marked before the wire attach goes out (see begin). */
  private open(selectors: string[]): Promise<Subscription> {
    const att = this.begin(selectors, new Set());
    const p: Promise<Subscription> = this.subscribe(att, selectors, true)
      .catch((e) => {
        if (this.attachment === att) this.attachment = null;
        throw e;
      })
      .finally(() => {
        if (this.attaching === p) this.attaching = null;
      });
    this.attaching = p;
    return p;
  }

  /**
   * Install a new attachment. It is in place before the wire attach goes out:
   * the setup's own events (an auto-attached frame's Target.attachedToTarget)
   * arrive ahead of its answer, and an event for an unattached tab is dropped.
   */
  private begin(selectors: string[], domains: Set<string>): Attachment {
    const att: Attachment = {
      selectors,
      domains,
      log: new EventLog(this.registry.newGen(), EVENT_CACHE_CAP),
      watch: new PageWatch(),
      sessions: new Map(),
    };
    this.refs.forgetFrames();
    this.attachment = att;
    return att;
  }

  /**
   * One `attach` round trip: the extension attaches if it has not (idempotent),
   * installs the compiled filter, and runs every setup call at once. The daemon
   * owns the domains: the setup enables what the subscription now needs and
   * disables what it no longer does. A refused enable is a typo'd domain, so it
   * comes back in `failed` instead of failing the attach.
   * @param fresh a new attachment: also focus emulation, flat auto-attach (out-of-process
   *   frames become sessions), the frame tree and the load state.
   */
  private async subscribe(
    att: Attachment,
    selectors: string[],
    fresh: boolean,
  ): Promise<Subscription> {
    const have = att.domains;
    const want = domainsOf(selectors);
    const enable = [...want].filter((d) => !have.has(d)).sort();
    const disable = [...have].filter((d) => !want.has(d)).sort();
    const tail = fresh ? [FOCUS_EMULATION, AUTO_ATTACH, FRAME_TREE, LOAD_STATE] : [];
    const setup: WireCall[] = [
      ...enable.map((d) => ({ method: `${d}.enable` })),
      ...disable.map((d) => ({ method: `${d}.disable` })),
      ...tail,
    ];
    const r = await this.browser.call({
      type: "attach",
      tab: this.id,
      filter: compileFilter(selectors),
      setup,
    });
    const now = new Set([...have].filter((d) => want.has(d)));
    const failed: { domain: string; message: string }[] = [];
    enable.forEach((d, i) => {
      const o = r.setup[i];
      if (o?.ok) now.add(d);
      else failed.push({ domain: d, message: o ? o.err.message : "no answer" });
    });
    att.domains = now;
    att.selectors = selectors;
    const at = (call: WireCall) => r.setup[enable.length + disable.length + tail.indexOf(call)];
    if (fresh) this.seedWatch(att.watch, at(FRAME_TREE), at(LOAD_STATE));
    for (const [i, call] of tail.entries()) {
      const o = r.setup[enable.length + disable.length + i];
      if (!o || o.ok) continue;
      // Without auto-attach there are no sessions, so that one fails the call.
      if (call === AUTO_ATTACH) throw fromExtErr(o.err, call.method);
      this.log(`${call.method} on tab ${this.id}: ${o.err.message}`);
    }
    return { events: selectors, enabled: [...now].sort(), failed };
  }

  /** What a setup's frame tree and load state say: the frames refs pin to, and the page's state. */
  private seedWatch(watch: PageWatch, tree?: Outcome, ready?: Outcome): void {
    const frameTree = tree?.ok ? (tree.result as any)?.frameTree : undefined;
    if (frameTree) this.refs.seed(loadersOf(frameTree, {}));
    const state = ready?.ok ? (ready.result as any)?.result?.value : undefined;
    watch.seed(frameTree?.frame, state, this.info.status === "loading");
  }

  async detach(): Promise<void> {
    if (this.attaching) await this.attaching.catch(() => {});
    if (!this.attachment) return;
    try {
      await this.browser.call({ type: "detach", tab: this.id });
    } finally {
      this.end();
    }
  }

  /** The one way an attachment ends. Idempotent. */
  end(): void {
    if (!this.attachment) return;
    this.attachment.log.end();
    this.attachment = null;
    this.refs.forgetFrames();
  }

  /** The browser took the debugger away: end, and fail this tab's commands now. */
  detachedByBrowser(reason: string): void {
    this.end();
    this.browser.failLane(this.lane, "TAB_DETACHED", reason);
  }

  /**
   * The link dropped and came back with the session alive. Events may have been
   * lost meanwhile (a gap in the log; the page watch starts over), the filter may
   * be gone (a service worker restart), and the frames may have navigated: one
   * attach round trip re-installs the filter, re-reads every frame tree and the
   * load state.
   */
  keepAcrossGap(): void {
    const att = this.attachment;
    if (!att) return;
    att.log.gap();
    att.watch = new PageWatch();
    this.refs.forgetFrames();
    const frames = [...att.sessions.values()].filter((s) => s.type === "iframe");
    const setup = [
      LOAD_STATE,
      FRAME_TREE,
      ...frames.map((s) => ({ ...FRAME_TREE, session: s.sessionId })),
    ];
    this.framesReady = this.browser
      .call({ type: "attach", tab: this.id, filter: compileFilter(att.selectors), setup })
      .then((r) => {
        this.seedWatch(att.watch, r.setup[1], r.setup[0]);
        r.setup.forEach((o, i) => {
          if (i < 2) return;
          if (o.ok) this.refs.seed(loadersOf((o.result as any)?.frameTree, {}));
          else this.sessionGone(att, frames[i - 2]!.targetId);
        });
      })
      .catch((e) => this.log(`re-reading frames of tab ${this.id}: ${(e as Error).message}`));
  }

  /**
   * The extension holds a session this daemon never attached (the daemon
   * restarted). Take it over with a new generation, keeping the extras its
   * filter carries. Its domains were enabled by whoever installed `filter`.
   */
  adopt(filter: WireFilter | null): void {
    const theirs = filter ? selectorsOf(filter) : [];
    const selectors = expandEventSelectors(extrasOf(theirs));
    const att = this.begin(selectors, domainsOf(theirs));
    this.framesReady = this.subscribe(att, selectors, true).then(
      () => {},
      (e) => {
        if (this.attachment === att) this.attachment = null;
        this.log(`adopting tab ${this.id}: ${(e as Error).message}`);
      },
    );
  }

  // ---- commands ----

  /**
   * One CDP command on the tab (or a frame's session). Attaches on first use.
   * `not_attached` means the command never reached the page (the debugger went
   * away unannounced), so it re-attaches and tries once more: a retry before
   * dispatch, never after. While a JS dialog is open, a command Chrome would
   * not answer until it closes fails at once (DIALOG_OPEN, sched.ts).
   */
  async cdp(
    method: string,
    params?: Record<string, unknown>,
    opts: CallOpts & { sessionId?: string } = {},
  ): Promise<unknown> {
    const body: CmdBody<"cdp"> = {
      type: "cdp",
      tab: this.id,
      method,
      params: params ?? {},
      ...(opts.sessionId ? { session: opts.sessionId } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      const att = await this.ensureAttached();
      const dialog = opts.sessionId ? null : att.watch.dialog;
      if (dialog && !ANSWERS_DURING_DIALOG.has(method)) throw dialogOpenError(method, dialog);
      const o = await this.browser.request(body, opts);
      if (o.ok) return o.result;
      if (o.err.kind === "not_attached" && attempt === 0) {
        if (this.attachment === att) this.end();
        continue;
      }
      throw this.browser.failure(o.err, body);
    }
  }

  /** Fire one command nobody waits on; a failure is logged, not thrown. */
  private background(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.cdp(method, params, sessionId ? { sessionId } : {}).catch((e) =>
      this.log(`${method} on tab ${this.id}: ${(e as Error).message}`),
    );
  }

  /** CDP on this tab for page/*; Chrome's refusals throw (isCdpRefusal). */
  cdpCall(lease?: Lease): CdpCall {
    return (method, params, sessionId) =>
      this.cdp(method, params as Record<string, unknown>, {
        ...(sessionId ? { sessionId } : {}),
        ...(lease ? { lease } : {}),
      });
  }

  /** Attached and the frame table current: what resolving a ref needs. */
  async ready(): Promise<void> {
    await this.ensureAttached();
    await this.framesReady;
  }

  // ---- out-of-process sessions ----

  sessionOf(targetId: string): string | null {
    return this.attachment?.sessions.get(targetId)?.sessionId ?? null;
  }

  sessionList(): SessionInfo[] {
    return [...(this.attachment?.sessions.values() ?? [])];
  }

  private sessionGone(att: Attachment, targetId: string): void {
    att.sessions.delete(targetId);
    this.refs.frameGone(targetId);
  }

  /** The pool follows Target events, so it reflects the browser rather than a guess. */
  private trackSession(att: Attachment, method: string, params: any): void {
    if (!method.startsWith("Target.") || !params) return;
    if (method === "Target.attachedToTarget") {
      const info = params.targetInfo || {};
      if (!params.sessionId || !info.targetId) return;
      att.sessions.set(info.targetId, {
        sessionId: params.sessionId,
        targetId: info.targetId,
        type: info.type || "",
        url: info.url || "",
        openedAt: Date.now(),
      });
      // Its frameNavigated events come only from its own session (measured), and
      // a ref into it goes stale on them; its requests count toward settle.
      if (info.type === "iframe") {
        this.background("Page.enable", {}, params.sessionId);
        this.background("Network.enable", {}, params.sessionId);
      }
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const targetId =
        params.targetId ??
        [...att.sessions.values()].find((x) => x.sessionId === params.sessionId)?.targetId;
      if (targetId) this.sessionGone(att, targetId);
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const info = params.targetInfo || {};
      const existing = att.sessions.get(info.targetId);
      if (existing) existing.url = info.url || existing.url;
    }
  }

  // ---- events ----

  onEvent(method: string, params: unknown, sessionId?: string): void {
    // Per-tab state lives exactly as long as the attachment. An event can still be
    // on the wire after a detach; it must not bring that state back.
    const att = this.attachment;
    if (!att) return;
    const p = params as any;
    this.trackSession(att, method, p);
    if (method === "Page.frameNavigated" && p?.frame?.id && p.frame.loaderId)
      this.refs.frameNavigated(p.frame.id, p.frame.loaderId);
    att.log.push({ method, params, ts: Date.now(), ...(sessionId ? { sessionId } : {}) });
    att.watch.fold(method, p, sessionId);
  }

  // ---- page model ----

  /**
   * One capture per renderer (the tab, plus each out-of-process frame in the
   * session pool), merged into a PageModel. The pins are read before the capture
   * is sent.
   */
  async capture(opts: { ax?: boolean } = {}): Promise<Captured> {
    await this.ready();
    const before = new Map(this.refs.frames);
    const frames: FrameSession[] = [];
    for (const s of this.sessionList()) {
      if (s.type !== "iframe" && s.type !== "frame") continue; // workers have no DOM
      frames.push({
        frameId: s.targetId,
        sessionId: s.sessionId,
        ordinal: this.refs.ordinal(s.targetId),
        url: s.url,
      });
    }
    const input = await capturePage(this.cdpCall(), frames, opts);
    return { model: buildPageModel(input), pins: this.refs.pins(before, input.loaders ?? {}) };
  }

  /** Capture, render, and record the refs the text shows (page/refs.ts). */
  async snapshot(opts: SnapshotOpts = {}): Promise<Snapshot> {
    const { model, pins } = await this.capture({ ax: opts.ax === true });
    const scope = opts.scope === undefined ? undefined : scopeIndex(model, opts.scope);
    const r = render(model, {
      ...(scope === undefined ? {} : { scope }),
      ...(opts.max === undefined ? {} : { budget: opts.max }),
      ...(opts.new ? { isNew: this.refs.isNewer(model, pins) } : {}),
      all: opts.all === true,
      interactive: opts.interactive === true,
    });
    const listed = opts.fp
      ? model.nodes.flatMap((n, i) =>
          (n.interactive || n.landmark) && within(model, i, scope) ? [i] : [],
        )
      : [];
    this.refs.remember(model, pins, [...r.shown, ...listed]);
    this.refs.markSeen(model, pins);
    return {
      url: model.url,
      title: model.title,
      viewport: model.viewport,
      text: r.text,
      cut: r.cut,
      ...(opts.fp
        ? { refs: listed.map((i) => ({ ref: refOf(model.nodes[i]!), ...fingerprintOf(model, i) })) }
        : {}),
    };
  }

  /** Interactive elements whose name, text or value contains `text`; their refs are shown. */
  async find(text: string, role: string | undefined, max: number | undefined): Promise<Found> {
    const { model, pins } = await this.capture();
    const r = findLines(model, text, role, max);
    this.refs.remember(model, pins, r.shown);
    return { text: r.text, refs: r.shown.length, cut: r.cut };
  }

  /**
   * An action's `--find`: the one element `find` would list, by ref. Every match
   * is remembered, so the refs an AMBIGUOUS_MATCH lists work in the next step.
   */
  async locate(text: string, role: string | undefined): Promise<Ref> {
    const { model, pins } = await this.capture();
    const hits = matchesOf(model, text, role);
    this.refs.remember(
      model,
      pins,
      hits.map((h) => h.index),
    );
    if (hits.length === 1) return refOf(model.nodes[hits[0]!.index]!);
    const what = `${JSON.stringify(text)}${role ? ` --role ${role}` : ""}`;
    if (!hits.length)
      throw new BooeyError(
        "NO_MATCH",
        `nothing visible and interactive matches ${what}; snap to see the page, or wait --text first`,
      );
    const shown = hits.slice(0, LOCATE_LIST).map((h) => `  ${h.line}`);
    if (hits.length > LOCATE_LIST) shown.push(`  … ${hits.length - LOCATE_LIST} more`);
    throw new BooeyError(
      "AMBIGUOUS_MATCH",
      `${hits.length} elements match ${what}; act on one by ref, or narrow it with --role:\n${shown.join("\n")}`,
    );
  }

  private log(msg: string): void {
    this.registry.log(`[${this.browser.name}] ${msg}`);
  }
}

/** How many candidates an AMBIGUOUS_MATCH lists. */
const LOCATE_LIST = 10;

// ---- Browser ----

export class Browser {
  readonly id: string;
  readonly registry: Registry;
  label = "";
  /** The live socket, or null while disconnected (state kept for BROWSER_GRACE_MS). */
  link: Link | null = null;
  /** In the order the extension last listed them. */
  tabs = new Map<ChromeTabId, Tab>();
  /** Browser-scoped commands (tabs.*). */
  readonly lane: Lane = newLane();
  stats: EventStats | null = null;
  private grace: ReturnType<typeof setTimeout> | null = null;

  constructor(registry: Registry, id: string) {
    this.registry = registry;
    this.id = id;
  }

  get name(): string {
    return this.label || this.id;
  }

  get connected(): boolean {
    return this.link !== null && !this.link.closed;
  }

  // ---- commands ----

  /**
   * Queue a command on its lane and resolve with the extension's answer, either
   * way. No answer (timeout, link gone, tab detached) rejects.
   */
  request<B extends CmdBody>(
    body: B,
    opts: CallOpts = {},
  ): Promise<Outcome<WireResults[B["type"]]>> {
    return new Promise((resolve, reject) => {
      const sched = classify(body, opts.order);
      const lane =
        sched.scope === "browser"
          ? this.lane
          : this.tabs.get((body as { tab: ChromeTabId }).tab)?.lane;
      if (!lane)
        return reject(new BooeyError("UNKNOWN_TAB", `no tab ${(body as { tab: number }).tab}`));
      const q: Queued = {
        body,
        exclusive: sched.order === "exclusive",
        lease: opts.lease ?? null,
        timeoutMs: budget(opts.timeoutMs),
        ...(opts.signal ? { signal: opts.signal } : {}),
        resolve: resolve as (o: Outcome) => void,
        reject,
      };
      opts.signal?.addEventListener(
        "abort",
        () => {
          const at = lane.queue.indexOf(q);
          if (at < 0) return;
          lane.queue.splice(at, 1);
          clearTimeout(q.busy);
          reject(new BooeyError("TIMEOUT", "abandoned before it was sent"));
        },
        { once: true },
      );
      lane.queue.push(q);
      this.pump(lane);
    });
  }

  /** request(), with a refusal thrown as its daemon error. */
  async call<B extends CmdBody>(body: B, opts: CallOpts = {}): Promise<WireResults[B["type"]]> {
    const o = await this.request(body, opts);
    if (o.ok) return o.result;
    throw this.failure(o.err, body);
  }

  /** An extension error as a daemon error. A tab Chrome no longer has is forgotten here. */
  failure(err: ExtErr, body: CmdBody): BooeyError {
    if (err.kind === "no_tab" && "tab" in body) this.forget(body.tab, `tab ${body.tab} is gone`);
    return fromExtErr(err, body.type === "cdp" ? body.method : body.type);
  }

  /** Dispatch down the live link, or fail the queue: there is nowhere to send it. */
  pump(lane: Lane): void {
    if (this.link && !this.link.closed) {
      this.link.pump(lane, MAX_INFLIGHT_PER_TAB);
      return;
    }
    for (const q of lane.queue.splice(0))
      q.reject(new BooeyError("EXT_DISCONNECTED", `browser ${this.name} is disconnected`));
  }

  /** Fail a lane's queued and in-flight commands, leaving the other lanes running. */
  failLane(lane: Lane, code: "TAB_DETACHED" | "UNKNOWN_TAB", reason: string): void {
    for (const q of lane.queue.splice(0)) q.reject(new BooeyError(code, reason));
    this.link?.failLane(lane, code, reason);
  }

  // ---- tabs ----

  /** A tab by Chrome id. One unknown here may be moments old: the list is read again first. */
  async tab(id: ChromeTabId): Promise<Tab> {
    const known = this.tabs.get(id);
    if (known) return known;
    await this.listTabs(true);
    const t = this.tabs.get(id);
    if (!t) throw new BooeyError("UNKNOWN_TAB", `no tab ${id} in browser ${this.name}`);
    return t;
  }

  /** Add or update one tab from what the extension reported. */
  track(w: WireTab): Tab {
    const t = this.tabs.get(w.tab);
    if (t) {
      t.info = w;
      return t;
    }
    const tab = new Tab(this, w, this.registry.issueHandle());
    this.tabs.set(w.tab, tab);
    this.registry.handles.set(tab.handle, tab);
    return tab;
  }

  /** A full tab list: tabs it lacks are closed. */
  syncTabs(list: WireTab[]): void {
    const listed = new Set(list.map((w) => w.tab));
    for (const id of [...this.tabs.keys()])
      if (!listed.has(id)) this.forget(id, `tab ${id} closed`);
    const next = new Map<ChromeTabId, Tab>();
    for (const w of list) next.set(w.tab, this.track(w));
    this.tabs = next;
  }

  /** The tab is gone: its handle, its attachment, and its commands with it. */
  forget(id: ChromeTabId, reason: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);
    this.registry.handles.delete(tab.handle);
    tab.end();
    this.failLane(tab.lane, "UNKNOWN_TAB", reason);
  }

  /** @param fresh false: the list the extension last pushed, no round trip. */
  async listTabs(fresh = true): Promise<TabInfo[]> {
    if (fresh) this.syncTabs((await this.call({ type: "tabs.list" })).tabs);
    return [...this.tabs.values()].map((t) => t.view());
  }

  /**
   * Open a background tab. `active: false` is the point: Chrome foregrounds any
   * tab a user gesture opens, which interrupts the person using the browser.
   */
  async openTab(url: string): Promise<{ tab: TabInfo }> {
    const r = await this.call({ type: "tabs.open", url });
    return { tab: this.track(r.tab).view() };
  }

  /**
   * Forgets the tab on success instead of waiting for the extension's `detached`
   * push. Chrome does not order that push against this answer, so a caller's
   * next command could otherwise still find the tab attached.
   */
  async activateTab(tab: Tab, focus: boolean): Promise<void> {
    this.track((await this.call({ type: "tabs.activate", tab: tab.id, focus })).tab);
  }

  async closeTab(tab: Tab): Promise<void> {
    await this.call({ type: "tabs.close", tab: tab.id });
    this.forget(tab.id, `tab ${tab.id} closed`);
  }

  // ---- link ----

  /** A new link said hello (or the same link said it again, after a label edit). */
  bind(link: Link, hello: Hello): void {
    const old = this.link;
    this.link = link;
    link.browser = this;
    this.label = typeof hello.label === "string" ? hello.label : "";
    if (this.grace) clearTimeout(this.grace);
    this.grace = null;
    if (old && old !== link) {
      this.registry.log(
        `replacing stale link for browser ${this.id} (${this.label || "no label"})`,
      );
      old.close(4002, "replaced");
    }
    this.syncTabs(Array.isArray(hello.tabs) ? hello.tabs : []);
    if (old !== link) this.reconcile(Array.isArray(hello.attached) ? hello.attached : []);
  }

  /** Apply what the extension's live debugger sessions say about our attachments. */
  private reconcile(attached: WireAttached[]): void {
    const ours = new Set([...this.tabs.values()].filter((t) => t.attachment).map((t) => t.id));
    const plan = planReconcile(ours, attached);
    for (const id of plan.keep) this.tabs.get(id)?.keepAcrossGap();
    for (const id of plan.end) this.tabs.get(id)?.end();
    for (const a of plan.adopt) this.tabs.get(a.tab)?.adopt(a.filter);
    if (plan.keep.length + plan.end.length + plan.adopt.length > 0)
      this.registry.log(
        `[${this.name}] reconciled: keep ${plan.keep.length}, end ${plan.end.length}, adopt ${plan.adopt.length}`,
      );
  }

  /** The link closed with no replacement. Keep the state a while; the browser may come back. */
  linkLost(): void {
    this.link = null;
    this.pump(this.lane);
    for (const t of this.tabs.values()) this.pump(t.lane);
    this.grace = setTimeout(() => this.registry.drop(this), BROWSER_GRACE_MS);
    this.grace.unref?.();
  }

  onPush(m: Exclude<ExtPush, Hello>): void {
    switch (m.type) {
      case "tabs":
        this.syncTabs(Array.isArray(m.tabs) ? m.tabs : []);
        return;
      case "event":
        this.tabs.get(m.tab)?.onEvent(m.method, m.params, m.session);
        return;
      case "detached":
        this.registry.log(`[${this.name}] tab ${m.tab} detached: ${m.reason || "unknown"}`);
        this.tabs.get(m.tab)?.detachedByBrowser(`tab ${m.tab} detached: ${m.reason || "unknown"}`);
        return;
      case "pong":
        // matched/filtered is the subscription filter's whole justification; keep it visible.
        if (m.stats && typeof m.stats === "object") this.stats = m.stats;
        return;
      default:
        this.registry.log(`[${this.name}] unknown push type: ${(m as { type: string }).type}`);
    }
  }

  dispose(): void {
    if (this.grace) clearTimeout(this.grace);
  }
}

// ---- Registry ----

export class Registry {
  /** Random per daemon start; part of every event cursor. */
  readonly boot = randomBytes(4).toString("hex");
  readonly browsers = new Map<string, Browser>();
  /** Every socket, helloed or not (the heartbeat iterates this). */
  readonly links = new Set<Link>();
  readonly handles = new Map<TabHandle, Tab>();
  readonly startedAt = Date.now();
  /** Fires on every hello: a browser joined (or came back). */
  readonly joined = new Pulse();
  readonly log: (...a: unknown[]) => void;
  private nextHandle = 1;
  private nextGen = 1;

  constructor(log: (...a: unknown[]) => void) {
    this.log = log;
  }

  accept(ws: WebSocket): Link {
    const link = new Link(ws, {
      onPush: (l, m) => this.onPush(l, m),
      onClose: (l) => this.onClose(l),
      log: this.log,
    });
    this.links.add(link);
    return link;
  }

  issueHandle(): TabHandle {
    return `t${this.nextHandle++}`;
  }

  newGen(): number {
    return this.nextGen++;
  }

  private onPush(link: Link, m: ExtPush): void {
    if (m.type === "hello") {
      this.onHello(link, m);
      return;
    }
    const b = link.browser;
    // A replaced link can still deliver a frame or two before it closes.
    if (b && b.link === link) b.onPush(m);
  }

  /** A v7 extension's hello reaches here too (same `type`/`version`) and gets 4000. */
  private onHello(link: Link, m: Hello): void {
    if (m.version !== PROTOCOL_VERSION) {
      this.log(`hello version mismatch: got ${m.version}, want ${PROTOCOL_VERSION}; closing`);
      link.close(4000, "version mismatch");
      return;
    }
    if (typeof m.browser !== "string" || !m.browser) {
      this.log("hello missing browser id; closing");
      link.close(4000, "missing id");
      return;
    }
    let b = this.browsers.get(m.browser);
    if (!b) {
      b = new Browser(this, m.browser);
      this.browsers.set(m.browser, b);
    }
    const again = b.link === link;
    b.bind(link, m);
    this.joined.fire();
    this.log(`[${b.name}] hello ok (${b.tabs.size} tabs)${again ? " [re-hello]" : ""}`);
  }

  private onClose(link: Link): void {
    this.links.delete(link);
    const b = link.browser;
    if (b && b.link === link) b.linkLost();
  }

  /** A browser that stayed away past its grace period. */
  drop(b: Browser): void {
    if (b.connected || this.browsers.get(b.id) !== b) return;
    this.browsers.delete(b.id);
    for (const t of b.tabs.values()) this.handles.delete(t.handle);
    this.log(`[${b.name}] dropped after ${BROWSER_GRACE_MS}ms disconnected`);
  }

  connected(): Browser[] {
    return [...this.browsers.values()].filter((b) => b.connected);
  }

  /**
   * Right after a start (an auto-start, typically) the browsers are still
   * dialing in: wait for the first one, up to FIRST_BROWSER_MS. A daemon up
   * longer than FIRST_BROWSER_WINDOW_MS answers at once either way.
   */
  async firstBrowser(): Promise<void> {
    if (Date.now() - this.startedAt > FIRST_BROWSER_WINDOW_MS) return;
    const deadline = Date.now() + FIRST_BROWSER_MS;
    while (!this.connected().length && Date.now() < deadline)
      await this.joined.next(deadline - Date.now());
  }

  /**
   * Resolve a selector to one browser. Omitted: the one connected browser. By id
   * or label, a disconnected browser still in its grace period counts: its
   * commands then fail EXT_DISCONNECTED (retriable), not UNKNOWN_BROWSER.
   * @throws 503 none / 404 unknown / 400 ambiguous
   */
  resolve(selector: string | null | undefined): Browser {
    if (selector == null || selector === "") {
      const ready = this.connected();
      if (ready.length === 1) return ready[0]!;
      if (ready.length === 0) throw noBrowser();
      const names = ready.map((b) => b.name).join(", ");
      throw new BooeyError(
        "AMBIGUOUS_BROWSER",
        `${ready.length} browsers connected (${names}); specify browser=<id|label>`,
      );
    }
    const byId = this.browsers.get(selector);
    if (byId) return byId;
    const byLabel = [...this.browsers.values()].filter((b) => b.label === selector);
    if (byLabel.length === 1) return byLabel[0]!;
    if (byLabel.length > 1)
      throw new BooeyError(
        "AMBIGUOUS_BROWSER",
        `ambiguous label "${selector}" (${byLabel.length} matches); use the browser id`,
      );
    throw new BooeyError("UNKNOWN_BROWSER", `no browser matching "${selector}"`);
  }

  /**
   * The HTTP parse boundary for a tab: a handle (`t7`, no browser needed) or a
   * Chrome tab id in the selected browser.
   */
  async tab(selector: string | null | undefined, raw: unknown): Promise<Tab> {
    if (typeof raw === "string" && HANDLE_RE.test(raw)) {
      const t = this.handles.get(raw as TabHandle);
      if (!t) throw new BooeyError("UNKNOWN_TAB", `no tab ${raw}; list tabs again`);
      return t;
    }
    const n = typeof raw === "string" && raw !== "" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isInteger(n))
      throw new BooeyError("BAD_REQUEST", "tabId must be a tab id or a handle like t7");
    return this.resolve(selector).tab(n as ChromeTabId);
  }

  close(): void {
    for (const link of this.links) link.close(1001, "daemon closing");
    for (const b of this.browsers.values()) b.dispose();
  }
}
