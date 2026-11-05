// ExtConn — one connected browser extension (one browser profile).
//
// Owns everything that used to be daemon-global single-ext state, now scoped
// per connection so multiple browsers run concurrently:
//   - the WS to this ext
//   - identity {id, label} from hello
//   - per-conn command scheduler (message id ↔ waiter, per-tab lanes)
//   - attachedTabs + per-tab event cache (ring buffers)
//
// CONCURRENCY (protocol v3)
// Every command carries a message id and responses quote it, so more than one
// command can be in flight at a time. Three levels:
//
//   between browsers  parallel  — separate ExtConns, always was
//   between tabs      parallel  — separate lanes, new in v3
//   within one tab    depends   — ordered commands serialize, reads overlap
//
// v2 kept exactly one command in flight per browser and paired responses
// positionally. That capped a browser at one round-trip at a time and, worse,
// mis-paired: a command abandoned on timeout still got an answer later, which
// then resolved the *next* command's waiter and shifted every response after it
// by one. Ids remove the failure mode outright — an answer for a retired id has
// nowhere to land and is dropped.

import type { WebSocket } from "ws";
import {
  CMD_TIMEOUT_MS,
  compileFilter,
  DEFAULT_EVENTS,
  DIRTY_EVENT_METHODS,
  domainsOf,
  EVENT_CACHE_CAP,
  expandEventSelectors,
  MAX_INFLIGHT_PER_TAB,
} from "./config.ts";
import { BooeyError, fromExtErr } from "./errors.ts";
import {
  buildPageModel,
  type CdpCall,
  capturePage,
  type FrameSession,
  type PageModel,
} from "./page/capture.ts";
import { parseRef, type RefIdentity, RefTable } from "./page/refs.ts";
import { render } from "./page/render.ts";
import { fingerprintOf, nodeRecords, type Snapshot } from "./page-model.ts";
import { RingBuffer } from "./ring-buffer.ts";
import { classify, type Order } from "./sched.ts";
import {
  type CmdBody,
  type DaemonCmd,
  type EventStats,
  type ExtMsg,
  type ExtPush,
  type Hello,
  PROTOCOL_VERSION,
  type CdpCall as WireCall,
  type WireResults,
  type WireTab,
} from "./wire.ts";

/** Lane key for commands that address the browser rather than a tab. */
const BROWSER_LANE = "browser";

/** Every attach: a background tab then takes input like a focused one. */
const FOCUS_EMULATION: WireCall = {
  method: "Emulation.setFocusEmulationEnabled",
  params: { enabled: true },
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

/** The HTTP shape of a tab (the wire calls the id `tab`). */
export interface TabInfo {
  tabId: number;
  url: string;
  title: string;
}

const tabInfo = (t: WireTab): TabInfo => ({ tabId: t.tab, url: t.url, title: t.title });

/** What /attach and /events/subscribe answer. */
export interface Subscription {
  events: string[];
  enabled?: string[];
  failed?: { domain: string; message: string }[];
  sessions?: SessionInfo[];
}

export interface PageStateEntry {
  revision: number;
  lastDirty: { method: string; ts: number } | null;
}

export interface PageInfo {
  tabId: number;
  attached: boolean;
  revision: number;
  lastDirty: { method: string; ts: number } | null;
  events: string[];
  url: string;
}

/** One flat auto-attached target: an OOPIF or worker. Keyed on targetId. */
export interface SessionInfo {
  sessionId: string;
  targetId: string;
  type: string;
  url: string;
  openedAt: number;
}

export interface CachedEvent {
  method: string;
  params: any;
  ts: number;
  sessionId?: string;
}

/** A command's waiter: promise resolve/reject + its lane + ordering + timer. */
export interface Waiter {
  lane: Lane;
  exclusive: boolean;
  /** Names the command in an error message: the CDP method, else the command type. */
  what: string;
  resolve: (value: any) => void;
  reject: (reason: BooeyError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface QueueEntry {
  id: number;
  msg: DaemonCmd;
  exclusive: boolean;
  timeoutMs: number;
  resolve: (value: any) => void;
  reject: (reason: BooeyError) => void;
}

export interface Lane {
  key: number | string;
  inflight: Set<number>;
  exclusiveInflight: boolean;
  queue: QueueEntry[];
}

export interface SnapshotOpts {
  /** A ref (`e88`, `f1e33`): render only that element's subtree. */
  scope?: string;
  /** Character budget. */
  max?: number;
  all?: boolean;
  interactive?: boolean;
  /** Only nodes absent from the previous snapshot of their document. */
  new?: boolean;
}

/** A capture, and the documents its refs are pinned to (see RefTable.pins). */
export interface Captured {
  model: PageModel;
  pins: Map<string, string>;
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

export class ExtConn {
  ws: WebSocket;
  /** Assigned on hello. */
  id: string | null;
  label: string;
  helloed: boolean;
  lastSeen: number;
  /** The tab list the extension last pushed (or answered tabs.list with). */
  tabs: WireTab[];
  attachedTabs: Set<number>;
  nextMsgId: number;
  /** In-flight commands across every lane, keyed by wire message id. */
  inflight: Map<number, Waiter>;
  /** tabId (or BROWSER_LANE) → lane. */
  lanes: Map<number | string, Lane>;
  /** tabId → event ring buffer. */
  events: Map<number, RingBuffer>;
  /**
   * tabId → the last seq of that tab's previous ring. A new ring continues from
   * it, so a tab's seq is monotonic for the life of this connection and a cursor
   * from before a reset can never read as "nothing missed".
   */
  eventSeqFloor: Map<number, number>;
  /**
   * tabId → the expanded selector list in force for that tab. One owner per tab,
   * last writer wins: no refcounting, because a tab already has a single owner
   * for everything else that matters (focus, navigation, dialogs).
   */
  subscriptions: Map<number, string[]>;
  /**
   * tabId → the CDP domains this daemon enabled on it. The daemon owns domains:
   * it diffs this against a new subscription and sends the `X.enable` /
   * `X.disable` calls in `attach.setup`. Dies with the attachment.
   */
  domains: Map<number, Set<string>>;
  /** Last stats from a pong. */
  stats: EventStats | null;
  /**
   * tabId → { revision, lastDirty }. `revision` is monotonic and bumped by any
   * event in DIRTY_EVENT_METHODS.
   *
   * Monotonic counter rather than a boolean dirty flag on purpose: a flag needs
   * someone to clear it, and the moment two callers share a tab there is no
   * answer to who that is. A counter is read-and-compare — every caller keeps
   * its own baseline and nobody can clear anyone else's.
   */
  pageState: Map<number, PageStateEntry>;
  /**
   * tabId → targetId → session. Keyed on **targetId, not sessionId**: the
   * sessionId is reissued every time the debugger reattaches, while the targetId
   * keeps naming the same live frame. The sessionId is that frame's current
   * address, not its identity.
   *
   * Neither survives a reload: the frame is destroyed and a new one is created,
   * so both ids change (measured — targetId B359EA19D0 → 2B3BA7C45B across one
   * Page.reload). "Stable across reattach" is not "stable across navigation";
   * nothing here is a durable handle on a frame.
   */
  sessions: Map<number, Map<string, SessionInfo>>;
  /** tabId → its frames' documents, frame ordinals, and the refs snapshots showed. */
  refs: Map<number, RefTable>;

  _onHello: (c: ExtConn) => void;
  _onClose: (c: ExtConn) => void;
  _log: (...a: any[]) => void;
  _closed: boolean;

  constructor(
    ws: WebSocket,
    hooks: {
      onHello: (c: ExtConn) => void;
      onClose: (c: ExtConn) => void;
      log: (...a: any[]) => void;
    },
  ) {
    const { onHello, onClose, log } = hooks;
    this.ws = ws;
    this.id = null;
    this.label = "";
    this.helloed = false;
    this.lastSeen = Date.now();
    this.tabs = [];
    this.attachedTabs = new Set();
    this.nextMsgId = 1;
    this.inflight = new Map();
    this.lanes = new Map();
    this.events = new Map();
    this.eventSeqFloor = new Map();
    this.subscriptions = new Map();
    this.domains = new Map();
    this.stats = null;
    this.pageState = new Map();
    this.sessions = new Map();
    this.refs = new Map();

    this._onHello = onHello;
    this._onClose = onClose;
    this._log = log;
    this._closed = false;

    ws.on("message", (data) => this._onMessage(data.toString("utf8")));
    ws.on("close", () => this._handleClose());
    ws.on("error", (e) => log(`[${this.name}] ws error: ${e.message}`));
  }

  /** Human-friendly handle for logs: label, else id, else pending. */
  get name(): string {
    return this.label || this.id || "(pending)";
  }

  send(msg: DaemonCmd | { type: "ping" }): void {
    this.ws.send(JSON.stringify(msg));
  }

  // ---- command scheduler ----

  /**
   * Send a command to the ext and resolve with its answer; a failure rejects
   * with a BooeyError (the extension's ExtErr mapped by kind).
   *
   * Where it queues comes from sched.ts: its lane (the tab's, or the browser's
   * for chrome.tabs work) and its order. An exclusive command holds its lane: it
   * waits for the lane to drain, and nothing starts behind it until it answers.
   * That is the default for CDP, because input dispatch, navigation, focus, and
   * dialogs are all tab-scoped. Shared commands (pure reads) overlap up to
   * MAX_INFLIGHT_PER_TAB.
   *
   * @param body the wire command (without an id — one is added here)
   * @param opts.order override the table's order for this one command
   * @param opts.timeoutMs override CMD_TIMEOUT_MS for this one command
   */
  call<B extends CmdBody>(
    body: B,
    opts: { order?: Order; timeoutMs?: number } = {},
  ): Promise<WireResults[B["type"]]> {
    return new Promise((resolve, reject) => {
      if (!this.helloed) return reject(new BooeyError("EXT_NOT_READY", "extension not ready"));
      const id = this.nextMsgId++;
      const sched = classify(body, opts.order);
      const lane = this._lane(
        sched.scope === "browser" ? BROWSER_LANE : (body as { tab: number }).tab,
      );
      const budget =
        opts.timeoutMs != null && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : CMD_TIMEOUT_MS;
      const msg = { ...body, id } as DaemonCmd;
      const exclusive = sched.order === "exclusive";
      lane.queue.push({ id, msg, exclusive, timeoutMs: budget, resolve, reject });
      this._pumpLane(lane);
    });
  }

  _lane(key: number | string): Lane {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { key, inflight: new Set(), exclusiveInflight: false, queue: [] };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  _pumpLane(lane: Lane): void {
    if (this._closed) return;
    while (lane.queue.length > 0) {
      if (lane.exclusiveInflight) return; // an exclusive command owns the lane
      const head = lane.queue[0]!;
      if (head.exclusive) {
        if (lane.inflight.size > 0) return; // let the reads finish first
        lane.queue.shift();
        this._dispatch(lane, head);
        return; // exclusive: nothing else starts behind it
      }
      if (lane.inflight.size >= MAX_INFLIGHT_PER_TAB) return;
      lane.queue.shift();
      this._dispatch(lane, head);
    }
    this._reapLane(lane);
  }

  _dispatch(lane: Lane, entry: QueueEntry): void {
    const { id, msg, exclusive, timeoutMs, resolve, reject } = entry;
    const what = msg.type === "cdp" ? msg.method : msg.type;
    const timer = setTimeout(() => {
      // The ext has no cancel; it may still answer this id later. Retiring the id
      // here means that answer lands nowhere, which is exactly what we want.
      this._settle(id, (w) =>
        w.reject(new BooeyError("TIMEOUT", `${what}: timeout after ${timeoutMs}ms`)),
      );
    }, timeoutMs);
    this.inflight.set(id, { lane, exclusive, what, resolve, reject, timer });
    lane.inflight.add(id);
    if (exclusive) lane.exclusiveInflight = true;
    try {
      this.send(msg);
    } catch (e) {
      this._settle(id, (w) =>
        w.reject(
          new BooeyError("EXT_DISCONNECTED", `extension send failed: ${(e as Error).message}`),
        ),
      );
    }
  }

  /**
   * Retire one in-flight id, run `finish` on its waiter, and refill its lane.
   * Every exit path for a command goes through here. Unknown ids are a no-op, so
   * a late or duplicated response is harmless.
   */
  _settle(id: number, finish: (w: Waiter) => void): boolean {
    const w = this.inflight.get(id);
    if (!w) return false;
    this.inflight.delete(id);
    clearTimeout(w.timer);
    w.lane.inflight.delete(id);
    if (w.exclusive) w.lane.exclusiveInflight = false;
    finish(w);
    this._pumpLane(w.lane);
    return true;
  }

  /** Drop a lane once it holds nothing, so tab churn doesn't grow the map. */
  _reapLane(lane: Lane): void {
    if (lane.queue.length === 0 && lane.inflight.size === 0) this.lanes.delete(lane.key);
  }

  // ---- high-level operations (keep the HTTP layer thin) ----

  /**
   * @param tabId
   * @param events selectors or preset names; null → DEFAULT_EVENTS
   * @param sessions also flat auto-attach, so out-of-process iframes become
   *   addressable. Implies the `targets` preset — without those events the pool
   *   cannot be maintained, and a caller asking for sessions but not getting
   *   Target events would silently get an empty pool.
   */
  async attach(tabId: number, events: string[] | null, sessions = false): Promise<Subscription> {
    const requested = events ?? null;
    const withTargets = sessions ? [...(requested ?? DEFAULT_EVENTS), "targets"] : requested;
    const selectors = expandEventSelectors(withTargets);
    if (this.attachedTabs.has(tabId)) {
      // Already attached: honour the subscription the caller just asked for
      // rather than silently keeping whatever the first attach set up.
      if (requested != null || sessions) return this.subscribe(tabId, selectors, sessions);
      return { events: this.subscriptions.get(tabId) ?? selectors };
    }
    // Marked attached before the command goes out: the setup's own events (an
    // auto-attached frame's Target.attachedToTarget) arrive ahead of its answer,
    // and an event for an unattached tab is dropped.
    this.clearTabCache(tabId);
    this.attachedTabs.add(tabId);
    return this.subscribe(tabId, selectors, sessions, true);
  }

  /**
   * Replace a tab's event subscription wholesale. Declarative on purpose: the
   * daemon pushes the desired end state, so a reconnect is repaired by
   * re-pushing rather than by replaying a history of changes.
   */
  async setEvents(tabId: number, events: string[]): Promise<Subscription> {
    if (!this.attachedTabs.has(tabId))
      throw new BooeyError("TAB_NOT_ATTACHED", `tab ${tabId} not attached`);
    return this.subscribe(tabId, expandEventSelectors(events), false);
  }

  /**
   * One `attach` round trip: the extension attaches if it has not (idempotent),
   * installs the compiled filter, and runs every setup call at once. The daemon
   * owns the domains: the setup enables what the subscription now needs and
   * disables what it no longer does. A refused enable is a typo'd domain, so it
   * comes back in `failed` instead of failing the attach.
   *
   * @param fresh a new attachment: it also turns on focus emulation, and if the
   *   wire attach fails the tab is forgotten again.
   */
  async subscribe(
    tabId: number,
    selectors: string[],
    sessions: boolean,
    fresh = false,
  ): Promise<Subscription> {
    const have = this.domains.get(tabId) ?? new Set<string>();
    const want = domainsOf(selectors);
    const enable = [...want].filter((d) => !have.has(d)).sort();
    const disable = [...have].filter((d) => !want.has(d)).sort();
    const tail = [...(fresh ? [FOCUS_EMULATION] : []), ...(sessions ? [AUTO_ATTACH] : [])];
    const setup: WireCall[] = [
      ...enable.map((d) => ({ method: `${d}.enable` })),
      ...disable.map((d) => ({ method: `${d}.disable` })),
      ...tail,
    ];
    let r: WireResults["attach"];
    try {
      r = await this.call({ type: "attach", tab: tabId, filter: compileFilter(selectors), setup });
    } catch (e) {
      if (fresh) {
        this.attachedTabs.delete(tabId);
        this.clearTabCache(tabId);
      }
      throw e;
    }
    const now = new Set([...have].filter((d) => want.has(d)));
    const failed: { domain: string; message: string }[] = [];
    enable.forEach((d, i) => {
      const o = r.setup[i];
      if (o?.ok) now.add(d);
      else failed.push({ domain: d, message: o ? o.err.message : "no answer" });
    });
    this.domains.set(tabId, now);
    this.subscriptions.set(tabId, selectors);
    // The tab is attached and subscribed whatever these answered. Focus emulation
    // failing is worth a log line; auto-attach failing means no sessions, so it
    // fails the call.
    for (const [i, call] of tail.entries()) {
      const o = r.setup[enable.length + disable.length + i];
      if (!o || o.ok) continue;
      if (call === AUTO_ATTACH) throw fromExtErr(o.err, call.method);
      this._log(`[${this.name}] ${call.method} on tab ${tabId}: ${o.err.message}`);
    }
    return {
      events: selectors,
      enabled: [...now].sort(),
      failed,
      ...(sessions ? { sessions: this.sessionList(tabId) } : {}),
    };
  }

  subscription(tabId: number): string[] {
    return this.subscriptions.get(tabId) ?? [];
  }

  async detach(tabId: number): Promise<void> {
    if (!this.attachedTabs.has(tabId)) return;
    try {
      await this.call({ type: "detach", tab: tabId });
    } finally {
      this.attachedTabs.delete(tabId);
      this.subscriptions.delete(tabId);
      this.clearTabCache(tabId);
    }
  }

  /**
   * @param opts.order override the sched.ts classification
   * @param opts.timeoutMs override the daemon-wide command timeout
   * @param opts.sessionId address a flat auto-attached session (an OOPIF or
   *   worker) instead of the tab's own session
   */
  async sendCdp(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    opts: { order?: Order; timeoutMs?: number; sessionId?: string } = {},
  ): Promise<unknown> {
    if (!this.attachedTabs.has(tabId))
      throw new BooeyError("TAB_NOT_ATTACHED", `tab ${tabId} not attached`);
    // Lane is still the tab: an OOPIF's session shares the tab's focus, dialogs,
    // and navigation, so ordering has to be decided at tab granularity.
    return this.call(
      {
        type: "cdp",
        tab: tabId,
        method,
        params: params ?? {},
        ...(opts.sessionId ? { session: opts.sessionId } : {}),
      },
      opts,
    );
  }

  /** Fire one command nobody waits on; a failure is logged, not thrown. */
  background(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    this.sendCdp(tabId, method, params, sessionId ? { sessionId } : {}).catch((e) =>
      this._log(`[${this.name}] ${method} on tab ${tabId}: ${(e as Error).message}`),
    );
  }

  /** CDP on one tab; Chrome's refusals throw (isCdpRefusal). */
  cdpCall(tabId: number): CdpCall {
    return (method, params, sessionId) =>
      this.sendCdp(
        tabId,
        method,
        params as Record<string, unknown>,
        sessionId ? { sessionId } : {},
      );
  }

  refTable(tabId: number): RefTable {
    let t = this.refs.get(tabId);
    if (!t) {
      t = new RefTable();
      this.refs.set(tabId, t);
    }
    return t;
  }

  /** The live flat session of an out-of-process frame, by targetId. */
  sessionOf(tabId: number, targetId: string): string | null {
    return this.sessions.get(tabId)?.get(targetId)?.sessionId ?? null;
  }

  // ---- tab operations (chrome.tabs; no debugger, no attach) ----

  /**
   * Open a background tab. CDP has no browser-level target creation available to
   * us — the ext attaches per tab, so `Target.createTarget` is out of reach — but
   * `chrome.tabs.create` is an extension API and needs no debugger attachment.
   *
   * `active: false` is the whole point: Chrome activates and foregrounds any tab
   * opened by a user gesture, which interrupts someone actually using the
   * browser.
   */
  async openTab(url: string): Promise<{ tab: TabInfo }> {
    const r = await this.call({ type: "tabs.open", url });
    return { tab: tabInfo(r.tab) };
  }

  /**
   * Drops the tab's state here on success instead of waiting for the ext's
   * `detached` push. Chrome does not order that push against this answer, so a
   * caller's next command could otherwise still see the tab as attached.
   */
  async closeTab(tabId: number): Promise<void> {
    await this.call({ type: "tabs.close", tab: tabId });
    this.dropTab(tabId, `tab ${tabId} closed`);
  }

  /** `focus` also raises the window, which takes OS focus from the human. */
  async activateTab(tabId: number, focus: boolean): Promise<{ tab: TabInfo }> {
    const r = await this.call({ type: "tabs.activate", tab: tabId, focus });
    return { tab: tabInfo(r.tab) };
  }

  /** @param fresh false: the list the extension last pushed, no round trip. */
  async listTabs(fresh = true): Promise<TabInfo[]> {
    if (fresh) this.tabs = (await this.call({ type: "tabs.list" })).tabs;
    return this.tabs.map(tabInfo);
  }

  // ---- inbound message dispatch ----

  /** Decode one frame from the extension: the wire boundary. */
  _onMessage(raw: string): void {
    let m: ExtMsg;
    try {
      m = JSON.parse(raw);
    } catch {
      this._log(`[${this.name}] non-json from ext, ignoring`);
      return;
    }
    this.lastSeen = Date.now();
    // A response carries a numeric `id`; a push carries `type` and no numeric id.
    if ("id" in m && typeof m.id === "number") {
      const r = m;
      // The wire id pairs the answer with its waiter and goes no further.
      const finish = (w: Waiter) =>
        r.ok === true
          ? w.resolve(r.result)
          : w.reject(fromExtErr(r.err ?? { kind: "chrome", message: "malformed answer" }, w.what));
      if (!this._settle(r.id, finish))
        this._log(`[${this.name}] response for retired id ${r.id} — dropping`);
      return;
    }
    if ("type" in m && typeof m.type === "string") {
      this._handlePush(m as ExtPush);
      return;
    }
    this._log(`[${this.name}] message with neither id nor type — dropping`);
  }

  _handlePush(m: ExtPush): void {
    switch (m.type) {
      case "hello":
        this._handleHello(m);
        return;
      case "tabs":
        this.tabs = Array.isArray(m.tabs) ? m.tabs : [];
        return;
      case "event": {
        // Per-tab state lives exactly as long as the attachment. An event can
        // still be on the wire after a detach; it must not bring that state back.
        if (!this.attachedTabs.has(m.tab)) return;
        const params = m.params as any;
        this._trackSession(m.tab, m.method, params);
        if (m.method === "Page.frameNavigated" && params?.frame?.id && params.frame.loaderId)
          this.refTable(m.tab).frameNavigated(params.frame.id, params.frame.loaderId);
        const ev: CachedEvent = { method: m.method, params, ts: Date.now() };
        if (m.session) ev.sessionId = m.session; // came from an OOPIF/worker session
        this.cacheEvent(m.tab, ev);
        if (DIRTY_EVENT_METHODS.has(m.method)) this.bumpRevision(m.tab, m.method, ev.ts);
        return;
      }
      case "detached":
        if (typeof m.tab === "number")
          this.dropTab(m.tab, `tab ${m.tab} detached: ${m.reason || "unknown"}`);
        return;
      case "pong":
        // The ext rides its event counters on the heartbeat. matched/filtered is
        // the subscription filter's whole justification, so keep it visible.
        if (m.stats && typeof m.stats === "object") this.stats = m.stats;
        return;
      default:
        this._log(`[${this.name}] unknown push type: ${(m as { type: string }).type}`);
    }
  }

  /** A v7 extension's hello reaches here too (same `type`/`version`) and gets 4000. */
  _handleHello(m: Hello): void {
    if (m.version !== PROTOCOL_VERSION) {
      this._log(
        `[${this.name}] hello version mismatch: got ${m.version}, want ${PROTOCOL_VERSION}; closing`,
      );
      this.close(4000, "version mismatch");
      return;
    }
    if (typeof m.browser !== "string" || !m.browser) {
      this._log(`[${this.name}] hello missing browser id; closing`);
      this.close(4000, "missing id");
      return;
    }
    this.id = m.browser;
    this.label = typeof m.label === "string" ? m.label : "";
    this.tabs = Array.isArray(m.tabs) ? m.tabs : [];
    const wasHelloed = this.helloed;
    this.helloed = true;
    this._log(
      `[${this.name}] hello ok (${this.tabs.length} tabs)${wasHelloed ? " [re-hello]" : ""}`,
    );
    this._onHello(this); // registry registers under this.id (may kick a same-id stale conn)
  }

  // ---- session pool (out-of-process iframes, workers) ----
  //
  // Fed entirely by Target events, the way browser-use's SessionManager is: the
  // pool then reflects browser reality rather than a list we tried to keep in
  // step by hand. Nothing here polls.

  _trackSession(tabId: number, method: string, params: any): void {
    if (!method.startsWith("Target.") || !params) return;
    if (method === "Target.attachedToTarget") {
      const info = params.targetInfo || {};
      if (!params.sessionId || !info.targetId) return;
      const pool = this.sessions.get(tabId) ?? new Map<string, SessionInfo>();
      pool.set(info.targetId, {
        sessionId: params.sessionId,
        targetId: info.targetId,
        type: info.type || "",
        url: info.url || "",
        openedAt: Date.now(),
      });
      this.sessions.set(tabId, pool);
      // Its frameNavigated events come only from its own session (measured), and
      // a ref into it goes stale on them.
      if (info.type === "iframe") this.background(tabId, "Page.enable", {}, params.sessionId);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const pool = this.sessions.get(tabId);
      if (!pool) return;
      // detachedFromTarget carries sessionId and (usually) targetId. Fall back to
      // a sessionId scan so a payload without targetId still evicts.
      const targetId =
        params.targetId ??
        [...pool.values()].find((x) => x.sessionId === params.sessionId)?.targetId;
      if (targetId) {
        pool.delete(targetId);
        this.refTable(tabId).frameGone(targetId);
      }
      if (pool.size === 0) this.sessions.delete(tabId);
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const info = params.targetInfo || {};
      const existing = this.sessions.get(tabId)?.get(info.targetId);
      if (existing) existing.url = info.url || existing.url; // a frame navigated
    }
  }

  sessionList(tabId: number): SessionInfo[] {
    return [...(this.sessions.get(tabId)?.values() ?? [])];
  }

  /**
   * Turn on flat auto-attach for a tab. Idempotent — Target.setAutoAttach is,
   * and re-sending it is how a caller repairs the pool after a reload.
   */
  async enableSessions(tabId: number): Promise<{ sessions: SessionInfo[] }> {
    await this.sendCdp(tabId, AUTO_ATTACH.method, AUTO_ATTACH.params);
    return { sessions: this.sessionList(tabId) };
  }

  // ---- page model (snapshot) ----

  /**
   * One capture per renderer (the tab, plus each out-of-process frame in the
   * session pool), merged into a PageModel. The extension only relays the CDP
   * calls; see page/capture.ts. The pins are read before the capture is sent.
   */
  async capturePage(tabId: number): Promise<Captured> {
    if (!this.attachedTabs.has(tabId))
      throw new BooeyError("TAB_NOT_ATTACHED", `tab ${tabId} not attached`);
    const table = this.refTable(tabId);
    const before = new Map(table.frames);
    const frames: FrameSession[] = [];
    for (const s of this.sessions.get(tabId)?.values() ?? []) {
      // Workers have no DOM; only frames are captured.
      if (s.type !== "iframe" && s.type !== "frame") continue;
      frames.push({
        frameId: s.targetId,
        sessionId: s.sessionId,
        ordinal: table.ordinal(s.targetId),
        url: s.url,
      });
    }
    const input = await capturePage(this.cdpCall(tabId), frames);
    return { model: buildPageModel(input), pins: table.pins(before, input.loaders ?? {}) };
  }

  /** Capture, render, and record the refs the text shows (page/refs.ts). */
  async snapshot(tabId: number, opts: SnapshotOpts = {}): Promise<Snapshot> {
    const { model, pins } = await this.capturePage(tabId);
    const table = this.refTable(tabId);
    const scope = opts.scope === undefined ? undefined : scopeIndex(model, opts.scope);
    const r = render(model, {
      ...(scope === undefined ? {} : { scope }),
      ...(opts.max === undefined ? {} : { budget: opts.max }),
      ...(opts.new ? { isNew: table.isNewer(model, pins) } : {}),
      all: opts.all === true,
      interactive: opts.interactive === true,
    });
    const ids = new Map<number, RefIdentity>();
    for (const rec of nodeRecords(model, new Set(r.shown)))
      ids.set(rec.index, { elementHash: rec.elementHash, fingerprint: fingerprintOf(rec) });
    table.remember(model, pins, r.shown, ids);
    table.markSeen(model, pins);
    const snapshot: Snapshot = {
      url: model.url,
      title: model.title,
      viewport: model.viewport,
      frames: model.frames.map((f) => ({ ordinal: f.ordinal, url: f.url })),
      text: r.text,
      cut: r.cut,
    };
    return snapshot;
  }

  // ---- page revision ----

  bumpRevision(tabId: number, method: string, ts: number): void {
    const st = this.pageState.get(tabId) ?? { revision: 0, lastDirty: null };
    st.revision++;
    st.lastDirty = { method, ts };
    this.pageState.set(tabId, st);
  }

  page(tabId: number): PageInfo {
    const st = this.pageState.get(tabId) ?? { revision: 0, lastDirty: null };
    const tab = this.tabs.find((t) => t.tab === tabId);
    return {
      tabId,
      attached: this.attachedTabs.has(tabId),
      revision: st.revision,
      lastDirty: st.lastDirty,
      events: this.subscription(tabId),
      url: tab?.url ?? "",
    };
  }

  // ---- event cache (per tab) ----

  cacheEvent(tabId: number, ev: CachedEvent): void {
    let rb = this.events.get(tabId);
    if (!rb) {
      rb = new RingBuffer(EVENT_CACHE_CAP, this.eventSeqFloor.get(tabId) ?? 0);
      this.events.set(tabId, rb);
    }
    rb.push(ev);
  }

  /**
   * Incremental read. `since` is a previous read's `nextSeq`; 0 pulls everything
   * still held. `truncated` says the ring overwrote events the caller had not
   * seen yet — the difference between "nothing happened" and "you missed it".
   */
  readEvents(
    tabId: number,
    { since = 0, filterRe = null }: { since?: number; filterRe?: RegExp | null } = {},
  ): { events: any[]; nextSeq: number; dropped: number; truncated: boolean } {
    // No ring yet answers exactly like an empty ring at the floor.
    const rb = this.events.get(tabId) ?? new RingBuffer(1, this.eventSeqFloor.get(tabId) ?? 0);
    return rb.readSince(since, filterRe ? (e) => filterRe.test(e.method) : undefined);
  }

  /** `POST /events/clear`: the event cache only. The page model is not an event. */
  clearEvents(tabId: number): void {
    const rb = this.events.get(tabId);
    if (rb) this.eventSeqFloor.set(tabId, rb.pushed);
    this.events.delete(tabId);
  }

  clearTabCache(tabId: number): void {
    this.clearEvents(tabId);
    // The revision counts changes to a page we were watching. Detaching or
    // re-attaching ends that observation, so the count starts over rather than
    // letting a stale baseline look valid across the gap.
    this.pageState.delete(tabId);
    // Sessions and enabled domains die with the attachment; keeping them would
    // hand out sessionIds the browser has already invalidated, and skip enables
    // a reattach needs.
    this.sessions.delete(tabId);
    this.domains.delete(tabId);
    // Unobserved while detached, the frame table cannot be trusted afterwards;
    // the refs pinned to it go with it (an old ref then reads UNKNOWN_REF).
    this.refs.delete(tabId);
  }

  // ---- lifecycle ----

  /** Forget an attachment the browser ended. Idempotent. */
  dropTab(tabId: number, reason: string): void {
    this.attachedTabs.delete(tabId);
    this.clearTabCache(tabId);
    this.subscriptions.delete(tabId);
    this._log(`[${this.name}] ${reason}`);
    // Fail this tab's work now rather than letting each command sit out its
    // full CMD_TIMEOUT_MS. chrome.debugger does answer these (with an error)
    // once it notices, but that can be seconds — and a caller waiting 30s on
    // a tab the browser already took away learns nothing by waiting.
    this.failTab(tabId, reason);
  }

  /**
   * Fail every command belonging to one tab, leaving the other lanes running.
   */
  failTab(tabId: number, reason: string): void {
    const lane = this.lanes.get(tabId);
    if (!lane) return;
    const queued = lane.queue.splice(0);
    for (const e of queued) e.reject(new BooeyError("TAB_DETACHED", reason));
    for (const id of [...lane.inflight])
      this._settle(id, (w) => w.reject(new BooeyError("TAB_DETACHED", reason)));
    this._reapLane(lane);
  }

  /** Reject every queued + in-flight command. Idempotent. */
  failAll(reason: string): void {
    // Drain the queues first: settling an in-flight command pumps its lane, and a
    // lane with work left would happily dispatch it down a connection we are in
    // the middle of tearing down.
    for (const lane of this.lanes.values()) {
      const queued = lane.queue.splice(0);
      for (const e of queued) e.reject(new BooeyError("EXT_DISCONNECTED", reason));
    }
    for (const id of [...this.inflight.keys()])
      this._settle(id, (w) => w.reject(new BooeyError("EXT_DISCONNECTED", reason)));
    this.lanes.clear();
  }

  /** Actively close this connection. */
  close(code: number, reason: string): void {
    this.failAll(reason || "closed");
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  _handleClose(): void {
    if (this._closed) return;
    this._closed = true;
    this._log(`[${this.name}] disconnected`);
    this.failAll("ext disconnected");
    this._onClose(this);
  }
}
