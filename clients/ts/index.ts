/**
 * booey typed client.
 *
 * The daemon's HTTP surface is the contract (see ../../docs/SPEC.md); this is
 * the supported way to speak it. It lives in this repo, not in each consumer,
 * so a protocol change updates the client in the same commit that breaks it.
 *
 *   caller ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
 *
 * Only the first hop is ours. The daemon binds 127.0.0.1 and has no auth
 * (same-host trust).
 *
 * The shape of this API is deliberately not "a CDP client". What a consumer
 * actually wants from an already-logged-in browser is: find the tab, run this
 * code in it, read what came back. `send()` is the escape hatch for the rest.
 */

import type { ActionDraft, ActionMethod, ActionResult } from "../../daemon/actions.ts";
import type { ErrorCode } from "../../daemon/errors.ts";
import type { ElementFingerprint, NodeRecord, Snapshot } from "../../daemon/page-model.ts";

export type { ActionDraft, ActionMethod, ActionResult, ElementFingerprint, NodeRecord, Snapshot };

// ---- errors ----

/**
 * Machine-readable failure classes. Branch on these, never on message text:
 * messages get reworded, and a caller that regex-matches them breaks silently
 * when they do. The daemon's codes are its ERRORS table (daemon/errors.ts); two
 * more are the client's own.
 */
export type RelayErrorCode =
  | ErrorCode
  | "UNREACHABLE" // the daemon itself isn't answering
  | "NAV_FAILED"; // Page.navigate answered with an errorText (net::ERR_*)

/** A transport / daemon / debugger failure. Distinct from a page-level error. */
export class RelayError extends Error {
  readonly code: RelayErrorCode;
  readonly retriable: boolean;
  readonly status?: number;
  /** `act()` only: the actions that ran before the one that failed. */
  results?: ActionResult[];
  /** `run()` only: the whole transcript of a run whose step failed. */
  run?: RunResult;

  constructor(
    message: string,
    code: RelayErrorCode = "INTERNAL",
    retriable = false,
    status?: number,
  ) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    this.retriable = retriable;
    this.status = status;
  }
}

/**
 * The page's own JavaScript threw. This is a business outcome, not an
 * infrastructure failure — the relay worked perfectly and the page said no.
 * Keeping the two apart is the difference between "retry" and "fix the script".
 */
export class PageJsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageJsError";
  }
}

const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "UNREACHABLE",
  "NO_BROWSER",
  "UNKNOWN_BROWSER",
  "EXT_DISCONNECTED",
  "TAB_DETACHED",
  "TIMEOUT",
]);

/** True when the browser link is the problem, rather than the page or the call. */
export function isRelayConnectionFailure(error: unknown): boolean {
  return error instanceof RelayError && CONNECTION_CODES.has(error.code);
}

// ---- types ----

export interface TabInfo {
  tabId: number;
  /**
   * The daemon's handle for the tab (`t7`): unique across browsers, stable while
   * the tab and the daemon live. The HTTP routes take it in place of `tabId`.
   */
  handle: string;
  url: string;
  title: string;
  status: "loading" | "complete" | "unloaded";
}

/**
 * Same shape as BrowserInfo in daemon/state.ts. Importing it from there would
 * pull the daemon and the `ws` types into this entry's .d.ts graph.
 */
export interface BrowserInfo {
  id: string;
  label: string;
  attached: number[];
  tabCount: number;
  inflight: number;
  subscriptions: Record<string, string[]>;
  stats: { matchedEvents: number; filteredEvents: number; droppedEvents: number } | null;
}

/** A preset name, or a raw `Domain.method` / `Domain.*` selector. */
/**
 * An extra on top of the events every attachment always carries (Page
 * lifecycle and dialogs, Network, Target): a preset name, or a raw
 * `Domain.method` / `Domain.*` selector.
 */
export type EventSelector = "console" | "dom" | "ws" | (string & {});

/** A flat auto-attached target: an out-of-process iframe, or a worker. */
export interface Session {
  /** The frame's current address. Reissued on reattach — do not persist it. */
  sessionId: string;
  /**
   * Names the same live frame across a reattach, so key in-flight state on this
   * rather than on sessionId. It does **not** survive the frame being destroyed:
   * a reload replaces the target and changes this too. Neither id is a durable
   * handle on "that iframe" across navigation.
   */
  targetId: string;
  type: string;
  url: string;
  openedAt: number;
}

export interface Subscription {
  /** The expanded selector list now in force. */
  events: string[];
  /** CDP domains actually enabled on the tab. */
  enabled: string[];
  /** Domains the browser refused — almost always a typo'd domain name. */
  failed: Array<{ domain: string; message: string }>;
}

/** One step of a /run, as the daemon reports it. */
export type RunStep =
  | { i: number; line: number; cmd: string; ok: true; ms: number; result: unknown }
  | {
      i: number;
      line: number;
      cmd: string;
      ok: false;
      ms: number;
      error: { error: string; code: RelayErrorCode; retriable: boolean };
    }
  | { i: number; line: number; cmd: string; skipped: true };

/** What POST /run answers: each step, the run's current tab at the end, and the transcript. */
export interface RunResult {
  ok: boolean;
  steps: RunStep[];
  tab: { tab: string; browser: string; url: string; title: string; attached: boolean } | null;
  text: string;
}

export interface RelayEvent {
  seq: number;
  method: string;
  params: unknown;
  ts: number;
  /** Set when the event came from an out-of-process frame's or a worker's session. */
  sessionId?: string;
}

export interface PageState {
  tabId: number;
  handle: string;
  attached: boolean;
  /** Selectors in force. */
  events: string[];
  url: string;
}

/**
 * 一个可缓存、可重放的动作：存元素身份（elementHash + 指纹），从不存 ref——ref 只在
 * 给出它的那个文档里有效。重放时直接当 ActionDraft 发。
 */
export interface CachedAction {
  method: ActionMethod;
  args: string[];
  elementHash: string;
  fingerprint: ElementFingerprint;
  description?: string;
}

export interface EventPage {
  events: RelayEvent[];
  /** Pass as `cursor` next time to read only what is new. */
  cursor: string;
  /** Events after your cursor are gone (the ring overwrote them, or a dropped link lost them). */
  truncated: boolean;
  /** Your cursor is from another attachment or daemon boot: this is everything held. */
  reset: boolean;
}

export interface RelayOptions {
  /** Daemon base URL. Default: $BOOEY_URL, else http://127.0.0.1:9224 */
  base?: string;
  /** Target browser: its id or its label. Optional when only one is connected. */
  browser?: string;
  /** Client-side cap on a single HTTP request. Separate from the command budget. */
  timeoutMs?: number;
  /** Runs before every request. A lease holder can throw here to stop the call. */
  beforeRequest?: () => void;
}

// ---- client ----

const DEFAULT_BASE = "http://127.0.0.1:9224";

export class RelayClient {
  private readonly base: string;
  private readonly browser?: string;
  private readonly timeoutMs?: number;
  private readonly beforeRequest?: () => void;

  constructor(opts: RelayOptions = {}) {
    this.base = opts.base ?? process.env.BOOEY_URL ?? DEFAULT_BASE;
    this.browser = opts.browser ?? process.env.BOOEY_BROWSER ?? undefined;
    this.timeoutMs = opts.timeoutMs;
    this.beforeRequest = opts.beforeRequest;
  }

  /** The browser selector this client is pinned to, if any. */
  selector(): string | undefined {
    return this.browser;
  }

  private async req<T>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    this.beforeRequest?.();
    // The browser selector rides the query string on GET and the body on POST.
    let url = this.base + path;
    let payload = body;
    if (this.browser) {
      if (method === "GET")
        url += `${path.includes("?") ? "&" : "?"}browser=${encodeURIComponent(this.browser)}`;
      else payload = { browser: this.browser, ...body };
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: payload ? { "content-type": "application/json" } : undefined,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: this.timeoutMs ? AbortSignal.timeout(this.timeoutMs) : undefined,
      });
    } catch (e) {
      throw new RelayError(
        `daemon unreachable at ${this.base} (${(e as Error).message})`,
        "UNREACHABLE",
        true,
      );
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RelayError(
        `daemon ${res.status}: ${text.slice(0, 200)}`,
        "INTERNAL",
        false,
        res.status,
      );
    }
    if (!res.ok) {
      const e = json as {
        error?: string;
        code?: RelayErrorCode;
        retriable?: boolean;
        results?: ActionResult[];
      };
      const err = new RelayError(
        e.error ?? res.statusText,
        e.code ?? "INTERNAL",
        e.retriable ?? false,
        res.status,
      );
      if (Array.isArray(e.results)) err.results = e.results;
      if (Array.isArray((json as RunResult).steps)) err.run = json as RunResult;
      throw err;
    }
    return json as T;
  }

  /** POST /send. A refusal arrives as a non-2xx (CDP_ERROR) and throws in req(). */
  private async cdp<T>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    opts: { ordered?: boolean; timeoutMs?: number; sessionId?: string } = {},
  ): Promise<T> {
    const r = await this.req<{ ok: true; result: T }>("POST", "/send", {
      tabId,
      method,
      params: params ?? {},
      ...(opts.ordered === undefined ? {} : { ordered: opts.ordered }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
    });
    return r.result;
  }

  // ---- discovery ----

  async browsers(): Promise<BrowserInfo[]> {
    return (await this.req<{ browsers: BrowserInfo[] }>("GET", "/browsers")).browsers;
  }

  /**
   * @param opts.fresh false reads the snapshot the extension pushes on every tab
   *   change instead of round-tripping to it. Up to one debounce interval stale,
   *   one fewer round-trip — the right default for "is the site already open".
   */
  async tabs(opts: { fresh?: boolean } = {}): Promise<TabInfo[]> {
    const path = opts.fresh === false ? "/tabs?fresh=0" : "/tabs";
    return (await this.req<{ tabs: TabInfo[] }>("GET", path)).tabs;
  }

  /** First tab whose URL matches. Checks the pushed snapshot before asking. */
  async findTab(urlRe: RegExp): Promise<TabInfo> {
    const cached = await this.tabs({ fresh: false });
    const hit = cached.find((t) => urlRe.test(t.url));
    if (hit) return hit;
    // Not in the snapshot: a tab opened moments ago may not have been pushed yet.
    const fresh = await this.tabs();
    const freshHit = fresh.find((t) => urlRe.test(t.url));
    if (!freshHit)
      throw new RelayError(
        `no tab matching ${urlRe} — open the site and log in first`,
        "NOT_FOUND",
        false,
      );
    return freshHit;
  }

  /**
   * Open a tab in the background.
   *
   * Goes through the extension's chrome.tabs.create, not a page's window.open:
   * Chrome foregrounds anything opened by a user gesture, which interrupts
   * whoever is using the browser. The new tab inherits the profile's cookies —
   * that is why "already logged in" survives.
   */
  async openTab(url: string, opts: { timeoutMs?: number } = {}): Promise<TabInfo> {
    const r = await this.req<{ ok: true; result: { tab: TabInfo } }>("POST", "/tabs/open", { url });
    const tab = r.result?.tab;
    if (!tab) throw new RelayError(`tabs/open returned no tab for ${url}`, "INTERNAL", false);

    // chrome.tabs.create answers before Chrome knows the tab's URL. The tab list
    // usually has it a moment later; when it does not, the daemon waits for the
    // commit event (which attaches the tab), and a timeout leaves the blank tab.
    const seen = (await this.tabs()).find((t) => t.tabId === tab.tabId);
    if (!seen)
      throw new RelayError(`tab ${tab.tabId} vanished right after opening ${url}`, "NOT_FOUND");
    if (seen.url && seen.url !== "about:blank") return seen;
    const run = await this.run(
      [{ cmd: "wait", cond: { url: "^(?!about:blank$)." }, timeout: opts.timeoutMs ?? 15_000 }],
      { tab: tab.handle },
    );
    const step = run.steps[0];
    if (step && "ok" in step && step.ok)
      return { ...tab, url: run.tab?.url ?? tab.url, title: run.tab?.title ?? tab.title };
    if (step && "error" in step && step.error.code === "WAIT_TIMEOUT") return tab;
    throw this._runError(run);
  }

  async findOrOpenTab(urlRe: RegExp, openUrl: string): Promise<TabInfo> {
    try {
      return await this.findTab(urlRe);
    } catch {
      return await this.openTab(openUrl);
    }
  }

  /** Close a tab. An attached tab is detached with it. */
  async closeTab(tabId: number): Promise<void> {
    await this.req("POST", "/tabs/close", { tabId });
  }

  /**
   * Make a tab the selected one in its window.
   *
   * @param opts.focus also raise the window. Off by default, because it takes OS
   *   focus from whoever is using the browser.
   */
  async activateTab(tabId: number, opts: { focus?: boolean } = {}): Promise<TabInfo> {
    const r = await this.req<{ ok: true; result: { tab: TabInfo } }>("POST", "/tabs/activate", {
      tabId,
      ...(opts.focus === undefined ? {} : { focus: opts.focus }),
    });
    return r.result.tab;
  }

  // ---- attachment ----

  /**
   * Attach the debugger and set the tab's extra events. Every call that needs
   * the debugger attaches on first use, and every attachment always carries
   * Page lifecycle and dialogs, Network and Target events (so request capture
   * and settle never go blind), so this is only for adding extras such as
   * `console`. Extras are not retroactive: add them before the traffic.
   */
  async attach(tabId: number, opts: { events?: EventSelector[] } = {}): Promise<Subscription> {
    const r = await this.req<{ ok: true; result: Subscription }>("POST", "/attach", {
      tabId,
      ...(opts.events ? { events: opts.events } : {}),
    });
    return r.result;
  }

  /**
   * Out-of-process iframes and workers attached to this tab.
   *
   * A tab-scoped attachment cannot see inside a cross-**site** iframe — Chrome
   * puts it in its own process, and `DOM.getDocument` on the tab returns the host
   * page only. Pass the `sessionId` from here to `send()` to reach inside it.
   *
   * Note cross-*origin* is not enough: site isolation works on scheme + eTLD+1,
   * so `a.example.com` inside `example.com` stays in the same process and never
   * shows up here. Its content is already in the tab's own DOM tree.
   *
   * Every attachment auto-attaches them (flat sessions).
   */
  async sessions(tabId: number): Promise<Session[]> {
    return (await this.req<{ sessions: Session[] }>("GET", `/sessions?tabId=${tabId}`)).sessions;
  }

  async detach(tabId: number): Promise<void> {
    await this.req("POST", "/detach", { tabId });
  }

  // ---- running code in the page ----

  /**
   * Evaluate an expression in the page's MAIN world and return its value.
   *
   * chrome.debugger's Runtime.evaluate is privileged: it ignores the page's CSP.
   * That is the reason this whole design exists rather than content-script
   * injection.
   *
   * A page-level exception raises PageJsError; anything else raises RelayError.
   */
  async eval<T>(
    tabId: number,
    expression: string,
    opts: { awaitPromise?: boolean; userGesture?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const result = await this.cdp<{
      result?: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      tabId,
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: opts.awaitPromise ?? false,
        userGesture: opts.userGesture ?? false,
      },
      { timeoutMs: opts.timeoutMs },
    );
    const ex = result.exceptionDetails;
    if (ex) throw new PageJsError(ex.exception?.description ?? ex.text);
    return result.result?.value as T;
  }

  /**
   * Ship a function from your own source into the page and call it there.
   *
   * `fn.toString()` is the mechanism, so **fn must be self-contained**: imports,
   * module constants, and closure variables are all free variables once it lands
   * in the page, and become ReferenceErrors. Pass everything through `args`,
   * which are JSON-serialized into the call.
   */
  async evalFn<A extends readonly unknown[], R>(
    tabId: number,
    fn: (...args: A) => R,
    ...args: A
  ): Promise<Awaited<R>> {
    const call = `(${fn.toString()})(${args.map((a) => JSON.stringify(a) ?? "undefined").join(",")})`;
    // Whether fn returns a promise can't be decided statically, so always await;
    // awaitPromise is a no-op for a plain value.
    return await this.eval<Awaited<R>>(tabId, call, { awaitPromise: true });
  }

  /**
   * Navigate via CDP rather than by setting location.href in the old page.
   * Page.navigate does not need the page's main thread, which matters when the
   * page you are leaving is the one that is wedged. Does not wait for load.
   */
  async navigate(tabId: number, url: string): Promise<void> {
    const r = await this.cdp<{ errorText?: string }>(tabId, "Page.navigate", { url });
    if (r.errorText) throw new RelayError(`Page.navigate: ${r.errorText}`, "NAV_FAILED", true);
  }

  /** PNG bytes, base64-decoded. */
  async screenshot(tabId: number): Promise<Uint8Array> {
    const r = await this.cdp<{ data: string }>(tabId, "Page.captureScreenshot");
    return Uint8Array.from(Buffer.from(r.data, "base64"));
  }

  // ---- events ----

  /** Set the tab's extra events (the base events stay). Last writer wins; no refcounting. */
  async subscribe(tabId: number, events: EventSelector[]): Promise<Subscription> {
    const r = await this.req<{ ok: true; result: Subscription }>("POST", "/events/subscribe", {
      tabId,
      events,
    });
    return r.result;
  }

  async subscription(tabId: number): Promise<string[]> {
    return (await this.req<{ events: string[] }>("GET", `/events/subscribe?tabId=${tabId}`)).events;
  }

  /**
   * Read cached events (attaching the tab on first use). Pass the previous
   * page's `cursor` back to get only what is new. **Check `truncated` and
   * `reset`**: they are the only thing separating "nothing happened" from "you
   * missed it" and "you are reading another attachment's log".
   *
   * @param opts.wait long-poll: with nothing new, the daemon holds the request
   *   until an event lands (one `filter` takes) or `wait` ms pass (at most 30000)
   */
  async readEvents(
    tabId: number,
    opts: { cursor?: string; filter?: string | RegExp; wait?: number } = {},
  ): Promise<EventPage> {
    const parts = [`tabId=${tabId}`];
    if (opts.cursor) parts.push(`cursor=${encodeURIComponent(opts.cursor)}`);
    if (opts.wait) parts.push(`wait=${Math.round(opts.wait)}`);
    if (opts.filter) {
      const re = typeof opts.filter === "string" ? opts.filter : opts.filter.source;
      parts.push(`filter=${encodeURIComponent(re)}`);
    }
    return await this.req<EventPage>("GET", `/events?${parts.join("&")}`);
  }

  async clearEvents(tabId: number): Promise<void> {
    await this.req("POST", "/events/clear", { tabId });
  }

  // ---- page ----

  /** What the daemon knows about this tab: handle, attached, the events in force, url. */
  async page(tabId: number): Promise<PageState> {
    return await this.req<PageState>("GET", `/page?tabId=${tabId}`);
  }

  /**
   * POST /run: a script (one command per line) or already-parsed steps,
   * against `tab` (a handle like `t7`, or a tab id in this client's browser).
   * A step failure comes back as data (`ok: false`, the failed step's error,
   * later steps skipped); only a request the daemon refused outright (a parse
   * error, an unknown tab) throws.
   */
  async run(
    script: string | object[],
    opts: { tab?: string | number; timeoutMs?: number } = {},
  ): Promise<RunResult> {
    try {
      return await this.req<RunResult>("POST", "/run", {
        ...(typeof script === "string" ? { script } : { steps: script }),
        ...(opts.tab === undefined ? {} : { tab: opts.tab }),
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      });
    } catch (e) {
      if (e instanceof RelayError && e.run) return e.run;
      throw e;
    }
  }

  /**
   * The page as text an agent reads: interactive elements carry a ref
   * (`e1847`, `f1e33` inside an out-of-process frame), headings, landmarks and
   * visible text give context. Viewport first, inside a character budget
   * (default 6000); a cut is always printed.
   *
   * @param opts.scope a ref: only that element's subtree
   * @param opts.max   character budget (at most 60000)
   * @param opts.all   document order to 60000 characters, no viewport priority
   * @param opts.interactive only interactive lines and the landmarks around them
   * @param opts.new   only nodes the previous snapshot of their document did not have
   *
   * A ref works in `act()` only after a snapshot showed it, and only while its
   * frame holds the same document.
   */
  async snapshot(
    tabId: number,
    opts: {
      scope?: string;
      max?: number;
      all?: boolean;
      interactive?: boolean;
      new?: boolean;
    } = {},
  ): Promise<Snapshot> {
    const r = await this.req<{ ok: true; result: Snapshot }>("POST", "/snapshot", {
      tabId,
      ...opts,
    });
    return r.result;
  }

  /**
   * 执行一批动作（设计文档 §6）。每个动作用快照里的 ref 指名元素：
   * `{ ref: "e52", method: "click" }`。ref 失效时不猜：从没给出过 → `UNKNOWN_REF`，
   * 页面已导航或元素已不在 → `STALE_REF`，元素没有盒子或被遮住 → `NOT_INTERACTABLE`
   * （都抛 RelayError，`results` 是它之前已执行的动作）。
   *
   * 重放缓存的动作不给 ref，给 `elementHash` + `fingerprint`：daemon 现拍一次快照，
   * elementHash 唯一命中就执行；否则按指纹模糊找回（`healMethod:"fuzzy"`，带
   * `relocated` 供迁移缓存）；再不行 `needsInference`。第一个没成功的动作之后的
   * 动作都带 `skipped: true`。每个执行了的结果带 `target`（落到的元素的 ref 和身份）。
   * 多数情况用 `agent()` 编排器更省事。
   */
  async act(tabId: number, drafts: ActionDraft[]): Promise<ActionResult[]> {
    const r = await this.req<{ ok: true; result: { results: ActionResult[] } }>("POST", "/act", {
      tabId,
      actions: drafts,
    });
    return r.result.results;
  }

  /**
   * Wait until the page is idle: no load in progress and no request in flight
   * for 100ms (`wait --idle`, decided in the daemon from the events it already
   * receives; nothing polls). It sees requests from attach on, so a page that
   * is already idle answers at once. WebSocket/EventSource requests never
   * finish, so they are excluded, and a navigation retires the old document's
   * requests.
   *
   * Returns `quiet: false` if `timeoutMs` ran out while the page was still busy.
   * A page that never settles is a real answer, not an error.
   */
  async settled(
    tabId: number,
    opts: { timeoutMs?: number } = {},
  ): Promise<{ quiet: boolean; ms: number }> {
    const t0 = Date.now();
    const r = await this.run(
      [{ cmd: "wait", cond: { idle: true }, timeout: opts.timeoutMs ?? 10_000 }],
      {
        tab: tabId,
      },
    );
    const step = r.steps[0];
    if (step && "ok" in step && step.ok)
      return { quiet: true, ms: (step.result as { ms: number }).ms };
    if (step && "ok" in step && step.error.code === "WAIT_TIMEOUT")
      return { quiet: false, ms: Date.now() - t0 };
    const err =
      step && "error" in step
        ? step.error
        : { error: r.text, code: "INTERNAL" as const, retriable: false };
    throw new RelayError(err.error, err.code, err.retriable);
  }

  /**
   * Wait until a selector matches in the page, then return `true`.
   *
   * One shared `Runtime.evaluate` awaits a MutationObserver promise in the page
   * (nothing polls, and other callers' reads keep running); the daemon's
   * command budget is the deadline. With `visible: true` it also requires a
   * non-zero box. It throws a `RelayError` with code `WAIT_TIMEOUT` if the
   * selector does not match within `timeoutMs`, a navigation meanwhile included
   * (Chrome never answers the old document's promise).
   */
  async waitForSelector(
    tabId: number,
    selector: string,
    opts: { timeoutMs?: number; visible?: boolean } = {},
  ): Promise<true> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const visible = opts.visible ?? false;
    const expression =
      `new Promise((resolve) => { const ok = () => { const el = document.querySelector(${JSON.stringify(selector)});` +
      ` if (!el) return false; if (!${visible}) return true; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };` +
      " if (ok()) return resolve(true); const done = (v) => { mo.disconnect(); clearTimeout(t); resolve(v); };" +
      " const mo = new MutationObserver(() => { if (ok()) done(true); });" +
      ` const t = setTimeout(() => done(false), ${timeoutMs + 1_000});` +
      " mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); })";
    const timedOut = () =>
      new RelayError(`waitForSelector timed out: ${selector}`, "WAIT_TIMEOUT", true);
    let r: { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    try {
      r = await this.send(
        tabId,
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        { ordered: false, timeoutMs },
      );
    } catch (e) {
      if (e instanceof RelayError && e.code === "TIMEOUT") throw timedOut();
      throw e;
    }
    if (r.exceptionDetails) throw new PageJsError(r.exceptionDetails.text ?? "exception");
    if (r.result?.value === false) throw timedOut();
    return true;
  }

  /**
   * Wait for the next network response whose URL matches, and return it with
   * its body (`json` when it parses): `/run` `wait --response`, decided in the
   * daemon from the Network events it always records. "Next" means a request
   * that starts after this call; to catch one your own action starts, put both
   * in one `run()` (`click e5` then `wait --response re`). Only `urlRe.source`
   * crosses the wire, so regex flags are ignored.
   *
   * For a page whose data arrives over an API, this is more durable than reading
   * the rendered DOM: the API shape outlives a visual redesign.
   */
  async waitForResponse(
    tabId: number,
    urlRe: RegExp,
    opts: { timeoutMs?: number } = {},
  ): Promise<CapturedResponse> {
    const [r] = await this._steps(tabId, [
      {
        cmd: "wait",
        cond: { response: urlRe.source },
        timeout: opts.timeoutMs ?? 10_000,
        max: BODY_MAX,
      },
    ]);
    return capturedOf((r as { response: DaemonRecord }).response);
  }

  /**
   * Every matching response since the tab was attached, with its body, once
   * the page is network-idle (`wait --idle`, then `net --filter --bodies`). A
   * page that never goes idle within `timeoutMs` is read as it is then. A
   * response whose body Chrome no longer holds (an earlier document's) is left
   * out. Only `urlRe.source` crosses the wire.
   */
  async captureResponses(
    tabId: number,
    urlRe: RegExp,
    opts: { timeoutMs?: number } = {},
  ): Promise<CapturedResponse[]> {
    const net = { cmd: "net", filter: urlRe.source, bodies: true, max: BODY_MAX };
    let run = await this.run(
      [{ cmd: "wait", cond: { idle: true }, timeout: opts.timeoutMs ?? 15_000 }, net],
      { tab: tabId },
    );
    const idle = run.steps[0];
    if (idle && "error" in idle && idle.error.code === "WAIT_TIMEOUT")
      run = await this.run([net], { tab: tabId });
    if (!run.ok) throw this._runError(run);
    const listed = run.steps.at(-1) as { result: { records: DaemonRecord[] } };
    return listed.result.records.filter((r) => r.body != null).map(capturedOf);
  }

  /**
   * Attach a tab, run `fn`, and detach afterwards — but only detach if this call
   * attached it. If the tab was already attached, leave it as found. `target` is a
   * URL regex (found, or opened when `openUrl` is set), a tabId, or a TabInfo.
   */
  async withTab<T>(
    target: RegExp | number | TabInfo,
    fn: (tab: TabInfo) => Promise<T>,
    opts: { events?: EventSelector[]; openUrl?: string } = {},
  ): Promise<T> {
    const { tab, opened } = await this._resolveTab(target, opts.openUrl);
    const wasAttached =
      !opened && ((await this.page(tab.tabId).catch(() => null))?.attached ?? false);
    await this.attach(tab.tabId, opts.events ? { events: opts.events } : {});
    try {
      return await fn(tab);
    } finally {
      if (!wasAttached) await this.detach(tab.tabId).catch(() => {});
    }
  }

  /** The tab `target` names; `opened` when this call opened it (openTab attaches). */
  private async _resolveTab(
    target: RegExp | number | TabInfo,
    openUrl?: string,
  ): Promise<{ tab: TabInfo; opened: boolean }> {
    if (typeof target === "number") {
      const found =
        (await this.tabs({ fresh: false })).find((t) => t.tabId === target) ??
        (await this.tabs()).find((t) => t.tabId === target);
      if (!found) throw new RelayError(`no tab ${target}`, "UNKNOWN_TAB", false, 404);
      return { tab: found, opened: false };
    }
    if (target instanceof RegExp) {
      try {
        return { tab: await this.findTab(target), opened: false };
      } catch (e) {
        if (!openUrl || !(e instanceof RelayError) || e.code !== "NOT_FOUND") throw e;
        return { tab: await this.openTab(openUrl), opened: true };
      }
    }
    return { tab: target, opened: false };
  }

  /** Steps through /run on one tab; the first failed step thrown as a RelayError. */
  private async _steps(
    tab: string | number,
    steps: object[],
    timeoutMs?: number,
  ): Promise<unknown[]> {
    const run = await this.run(steps, { tab, ...(timeoutMs ? { timeoutMs } : {}) });
    if (!run.ok) throw this._runError(run);
    return run.steps.map((s) => ("result" in s ? s.result : undefined));
  }

  /** A failed run's first failed step as a RelayError, the run attached. */
  private _runError(run: RunResult): RelayError {
    const bad = run.steps.find((s) => "error" in s);
    const e =
      bad && "error" in bad
        ? new RelayError(bad.error.error, bad.error.code, bad.error.retriable)
        : new RelayError(run.text, "INTERNAL", false);
    e.run = run;
    return e;
  }

  // ---- escape hatch ----

  /**
   * Send any CDP command. Everything above is a shortcut over this.
   *
   * @param opts.ordered take the tab exclusively (default: decided by method —
   *   pure reads overlap, everything else serializes)
   * @param opts.timeoutMs override the daemon's command budget for this one call
   * @param opts.sessionId address a flat auto-attached session (an out-of-process
   *   iframe or a worker) instead of the tab's own session. Get one from a
   *   Target.attachedToTarget event after Target.setAutoAttach({flatten:true}).
   */
  async send<T = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    opts: { ordered?: boolean; timeoutMs?: number; sessionId?: string } = {},
  ): Promise<T> {
    return await this.cdp<T>(tabId, method, params, opts);
  }

  // ---- orchestration ----

  /**
   * The self-maintaining action loop, with your LLM and your cache injected.
   *
   * Booey owns the ceremony (snapshot → infer → act → heal → migrate cache); you
   * own the brain (`llm`) and the storage (`cache`). Neither ever enters the
   * daemon — this is a client-side convenience over the three bare layers.
   *
   *   const agent = relay.agent({ llm, cache });
   *   await agent.do(tabId, "把第一个商品加入购物车");
   */
  agent(opts: AgentOptions): BooeyAgent {
    return new BooeyAgent(this, opts);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- orchestration: the self-maintaining action loop ----

/** 你注入的脑子：看带索引的页面文本，决定要执行的动作。 */
export interface AgentLLM {
  infer(ctx: {
    instruction: string;
    /** 给 LLM 读的快照文本（`e52 button "Add to cart"`；动作用其中的 ref 指名元素）。 */
    text: string;
    url: string;
    snapshot: Snapshot;
  }): Promise<ActionDraft[]> | ActionDraft[];
}

/** 你注入的存储：命中就重放，不命中/失配就重新推理再写回。可同步可异步。 */
export interface ActionCache {
  get(key: string): Promise<CachedAction[] | null> | CachedAction[] | null;
  set(key: string, actions: CachedAction[]): Promise<void> | void;
}

export interface AgentOptions {
  llm: AgentLLM;
  cache?: ActionCache;
  /** 覆盖默认 key 推导（默认 `cacheKey(归一化URL, instruction)`）。 */
  keyFor?: (ctx: { url: string; instruction: string }) => string;
}

/** 一批动作结果的汇总——省得调用方自己遍历看那几个标志。 */
export interface ActSummary {
  allOk: boolean;
  ran: number;
  healed: { fuzzy: number };
  needsInference: boolean;
}

export interface AgentOutcome {
  ok: boolean;
  results: ActionResult[];
  /** 本次执行的动作（可缓存形态，指纹齐全、已应用迁移）。 */
  actions: CachedAction[];
  /** 命中缓存并重放（零 LLM）。 */
  fromCache: boolean;
  /** 走了快照 + LLM 推理。 */
  reinferred: boolean;
  summary: ActSummary;
}

/** URL 里这些 query 参数易变（会话/时间戳/签名），不进缓存 key。 */
const VOLATILE_QUERY = new Set([
  "token",
  "session",
  "sessionid",
  "sid",
  "ts",
  "timestamp",
  "_",
  "sig",
  "signature",
  "nonce",
  "t",
]);

/** 归一化 URL：去 hash、去易变 query、排序剩余 query——让 key 跨会话稳定。 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const keep = [...u.searchParams.entries()]
      .filter(([k]) => !VOLATILE_QUERY.has(k.toLowerCase()))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const qs = keep.map(([k, v]) => `${k}=${v}`).join("&");
    return u.origin + u.pathname + (qs ? `?${qs}` : "");
  } catch {
    return raw;
  }
}

/** 缓存 key = 归一化URL + instruction。不含结构指纹——改版靠愈合扛。 */
export function cacheKey(url: string, instruction: string): string {
  return `${normalizeUrl(url)}\n${instruction.trim()}`;
}

/** 把一批结果压成一个好用的汇总。 */
export function summarizeActions(results: ActionResult[]): ActSummary {
  let fuzzy = 0;
  let needsInference = false;
  let allOk = true;
  let ran = 0;
  for (const r of results) {
    if (!r.skipped) ran++;
    if (r.healMethod === "fuzzy") fuzzy++;
    if (r.needsInference) needsInference = true;
    if (!r.ok) allOk = false;
  }
  return { allOk, ran, healed: { fuzzy }, needsInference };
}

const EMPTY_FINGERPRINT: ElementFingerprint = {
  tag: "",
  role: "",
  name: "",
  attrs: {},
  tagPath: "",
  parentBranchHash: "",
};

function cachedToDraft(a: CachedAction): ActionDraft {
  return {
    method: a.method,
    args: a.args,
    elementHash: a.elementHash,
    fingerprint: a.fingerprint,
    ...(a.description ? { description: a.description } : {}),
  };
}

/** 把 LLM 的草稿 + 结果（`target` 是动作落到的元素），解析成可缓存的完整动作。 */
function buildCached(drafts: ActionDraft[], results: ActionResult[]): CachedAction[] {
  return drafts.map((d, i) => {
    const t = results[i]?.target;
    return {
      method: d.method,
      args: d.args ?? [],
      elementHash: t?.elementHash ?? d.elementHash ?? "",
      fingerprint: t?.fingerprint ?? d.fingerprint ?? EMPTY_FINGERPRINT,
      ...(d.description ? { description: d.description } : {}),
    };
  });
}

/** 应用 relocated 到缓存动作；没有任何迁移则返回 null（不必写回）。 */
function applyRelocations(cached: CachedAction[], results: ActionResult[]): CachedAction[] | null {
  let changed = false;
  const out = cached.map((a, i) => {
    const r = results[i];
    if (r?.relocated) {
      changed = true;
      return {
        ...a,
        elementHash: r.relocated.elementHash,
        fingerprint: r.relocated.fingerprint,
      };
    }
    return a;
  });
  return changed ? out : null;
}

export class BooeyAgent {
  private readonly relay: RelayClient;
  private readonly opts: AgentOptions;

  constructor(relay: RelayClient, opts: AgentOptions) {
    this.relay = relay;
    this.opts = opts;
  }

  /**
   * 执行一句自然语言任务，自带长寿链:
   *   命中缓存 → 重放（按身份找回元素，零 LLM）→ relocated 则迁移缓存
   *   未命中/需重推 → 快照 → llm.infer → 执行 → 写回缓存
   */
  async do(tabId: number, instruction: string): Promise<AgentOutcome> {
    const { llm, cache } = this.opts;
    const url = (await this.relay.page(tabId)).url;
    const key = (this.opts.keyFor ?? (({ url: u, instruction: i }) => cacheKey(u, i)))({
      url,
      instruction,
    });

    // 1. 命中缓存 → 直接重放（零 LLM；daemon 每个动作现拍一次快照按身份找回元素）。
    if (cache) {
      const cached = await cache.get(key);
      if (cached && cached.length > 0) {
        const results = await this.relay.act(tabId, cached.map(cachedToDraft));
        const summary = summarizeActions(results);
        if (!summary.needsInference) {
          const migrated = applyRelocations(cached, results);
          if (migrated) await cache.set(key, migrated);
          return {
            ok: summary.allOk,
            results,
            actions: migrated ?? cached,
            fromCache: true,
            reinferred: false,
            summary,
          };
        }
        // needsInference → 落到重新推理。
      }
    }

    // 2. 未命中 / 重放要求重推 → 快照 + 推理 + 执行 + 写回。
    const snapshot = await this.relay.snapshot(tabId);
    const drafts = await llm.infer({
      instruction,
      text: snapshot.text,
      url,
      snapshot,
    });
    const results = await this.relay.act(tabId, drafts);
    const summary = summarizeActions(results);
    const actions = buildCached(drafts, results);
    if (cache && summary.allOk) await cache.set(key, actions);
    return { ok: summary.allOk, results, actions, fromCache: false, reinferred: true, summary };
  }
}

// ---- L1 ergonomics: network capture ----

/** A captured network response, with its body (and `json` when it parses). */
export interface CapturedResponse {
  requestId: string;
  url: string;
  method: string;
  status: number;
  mimeType: string;
  body: string;
  json?: unknown;
  base64Encoded: boolean;
}

/** Response bodies the client asks the daemon for whole (the step's own default is 4000 chars). */
const BODY_MAX = 50_000_000;

/** A request record as `wait --response` and `net --bodies` answer it. */
interface DaemonRecord {
  requestId: string;
  url: string;
  method: string;
  status?: number;
  mimeType?: string;
  body: string | null;
  base64: boolean;
  json?: unknown;
}

function capturedOf(r: DaemonRecord): CapturedResponse {
  return {
    requestId: r.requestId,
    url: r.url,
    method: r.method,
    status: r.status ?? 0,
    mimeType: r.mimeType ?? "",
    body: r.body ?? "",
    base64Encoded: r.base64,
    ...(r.json === undefined ? {} : { json: r.json }),
  };
}
