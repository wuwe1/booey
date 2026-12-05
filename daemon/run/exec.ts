// exec — runs a checked Step[] against the registry: one function per command
// (EXEC, total over Step["cmd"]), a script-local current tab, one lease per
// run, and a settle after every action.
//
// A run holds every tab it acts on (sched.ts lease) from its first exclusive
// command there until it ends, so no other caller's action lands between its
// click and its next step; reads from others still overlap. The run stops at the
// first failure; nothing is retried after it was dispatched to the page.

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONABLE_MS, expandSelector, READ_MAX, SETTLE, WAIT_TIMEOUT_MS } from "../config.ts";
import { BooeyError, type ErrorBody, isCdpRefusal } from "../errors.ts";
import type { NetRecord } from "../events.ts";
import type { CdpCall } from "../page/capture.ts";
import * as input from "../page/input.ts";
import type { ResolvedRef } from "../page/refs.ts";
import {
  dialogOpenError,
  type Mark,
  PAGE_EXPR,
  type PageWatch,
  type SettleReceipt,
  settleAfter,
  waitIdle,
  waitLoad,
} from "../page/settle.ts";
import { responseMiss, responseSince, textWaitExpr, until, WAIT_FN } from "../page/wait.ts";
import type { Lease, Order } from "../sched.ts";
import { type Attachment, noBrowser, type Registry, type Tab } from "../state.ts";
import type {
  ActReceipt,
  ResponseBody,
  SettleFlags,
  StepCmd,
  StepOf,
  StepResults,
  TabHandle,
  TabSummary,
  Target,
  WaitCond,
} from "./ast.ts";

export interface Ctx {
  registry: Registry;
  lease: Lease;
  /** The run's default browser for open, tabs, and tab /re/. */
  browser: string | undefined;
  current: Tab | null;
  /** Every tab the run used: the lease is let go on each when it ends. */
  touched: Set<Tab>;
  signal: AbortSignal;
  /** When the previous step began (this one's start for the first): `wait --response` looks from here. */
  since: number;
}

/** One step's outcome: the structured result, and what the transcript prints for it. */
export interface Done<R = unknown> {
  result: R;
  /** After the echoed command on the ✓ line. */
  note?: string;
  /** Indented lines under it. */
  body?: string;
}

export function summary(tab: Tab): TabSummary {
  return {
    tab: tab.handle,
    browser: tab.browser.name,
    url: tab.info.url,
    title: tab.info.title,
    status: tab.info.status,
    active: tab.info.active,
    attached: tab.attachment !== null,
  };
}

const q = (s: string) => JSON.stringify(s);
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    const stop = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener("abort", stop, { once: true });
  });

function use(ctx: Ctx): Tab {
  const tab = ctx.current;
  if (!tab) throw new BooeyError("UNKNOWN_TAB", "no current tab: it was closed earlier in the run");
  ctx.touched.add(tab);
  return tab;
}

function handleOf(ctx: Ctx, h: TabHandle): Tab {
  const tab = ctx.registry.handles.get(h);
  if (!tab) throw new BooeyError("UNKNOWN_TAB", `no tab ${h}; list tabs again`);
  return tab;
}

/** CDP on the tab under the run's lease; `order` marks a daemon-authored read as shared. */
function cdpOf(tab: Tab, lease: Lease, order?: Order): CdpCall {
  return (method, params, sessionId) =>
    tab.cdp(method, params as Record<string, unknown>, {
      lease,
      ...(order ? { order } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
}

let nextGroup = 1;

/**
 * The remote objects DOM.resolveNode makes inside `fn` go in a group of their
 * own, released after: Chrome holds them until then.
 */
async function withGroup<T>(cdp: CdpCall, fn: (cdp: CdpCall) => Promise<T>): Promise<T> {
  const objectGroup = `booey-run-${nextGroup++}`;
  const used = new Set<string | undefined>();
  const grouped: CdpCall = (method, params, sessionId) => {
    if (method !== "DOM.resolveNode") return cdp(method, params, sessionId);
    used.add(sessionId);
    return cdp(method, { ...params, objectGroup }, sessionId);
  };
  try {
    return await fn(grouped);
  } finally {
    await Promise.all(
      [...used].map((s) => cdp("Runtime.releaseObjectGroup", { objectGroup }, s).catch(() => {})),
    );
  }
}

/** A daemon-authored expression in the main world, by value, shared. */
async function evalRead(tab: Tab, lease: Lease, expression: string): Promise<unknown> {
  const r = (await tab.cdp(
    "Runtime.evaluate",
    { expression, returnByValue: true },
    { lease, order: "shared" },
  )) as { result?: { value?: unknown } };
  return r?.result?.value;
}

/** Text cut to `max` characters, the cut said in words. */
function capped(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  return {
    text: `${text.slice(0, max)}\n… ${text.length - max} more chars (--chars N)`,
    cut: true,
  };
}

/** A value on the ✓ line when it is short and one line, else under it. */
function shown(text: string): Pick<Done, "note" | "body"> {
  return text.length <= 200 && !text.includes("\n") ? { note: text } : { body: text };
}

/**
 * Resolves when a JS dialog opens on the page (it blocks the input that opened
 * it). One already open when it is called does not count.
 */
async function dialogOpens(w: PageWatch, stop: { done: boolean }): Promise<void> {
  const open = w.dialog;
  while ((!w.dialog || w.dialog === open) && !stop.done) await w.pulse.next(1000);
}

// ---- actions ----

/** The step's element: its ref, or the one element `--find` matches (Tab.locate). */
async function elementOf(tab: Tab, s: Target): Promise<ResolvedRef> {
  const ref = s.find === undefined ? s.ref : await tab.locate(s.find, s.role);
  return tab.refs.resolve(ref, (t) => tab.sessionOf(t));
}

function describe(el: ResolvedRef | null): ActReceipt["target"] | undefined {
  return el ? { ref: el.ref, ...el.fp } : undefined;
}

function outcome(r: ActReceipt): string {
  const s = r.settle;
  if (!s) return "dispatched";
  if (s.dialog)
    return `dialog open: ${s.dialog.type} ${q(s.dialog.message)}; answer with dialog accept|dismiss`;
  const parts: string[] = [];
  if (s.navigated)
    parts.push(`navigated${s.navigated.sameDocument ? " in page" : ""} → ${s.navigated.url}`);
  if (s.requests) parts.push(`+${s.requests} req`);
  if (r.dom) parts.push("dom changed");
  if (!s.quiet) parts.push(`still busy at the ${s.ms}ms cap`);
  else if (!parts.length) parts.push("quiet");
  return `${parts.join(", ")}  ${s.navigated ? "" : "settled "}${s.ms}ms`;
}

/**
 * An input step: resolve the ref, mark, dispatch, barrier, settle. A dialog the
 * input opens ends the dispatch: Chrome answers that input only once the dialog
 * closes. `expectNav`: the step navigates by itself (goto, back, forward, reload).
 * `resolved`: the step's element, when the caller already looked it up.
 */
async function act(
  ctx: Ctx,
  s: SettleFlags & Target,
  perform: (cdp: CdpCall, el: ResolvedRef | null) => Promise<void>,
  expectNav = false,
  resolved?: ResolvedRef,
): Promise<Done<ActReceipt>> {
  const tab = use(ctx);
  await tab.ready();
  const att = tab.attachment!;
  const el =
    resolved ?? (s.ref !== undefined || s.find !== undefined ? await elementOf(tab, s) : null);
  const w = att.watch;
  const settles = s.settle !== false;
  // An open dialog blocks the page: an evaluate would get no answer until it closes.
  const before =
    settles && !w.dialog ? await evalRead(tab, ctx.lease, PAGE_EXPR.arm).catch(() => null) : null;
  const mark: Mark = w.mark();
  const stop = { done: false };
  const dispatch = withGroup(cdpOf(tab, ctx.lease), (cdp) => perform(cdp, el));
  dispatch.catch(() => {});
  try {
    await Promise.race([dispatch, dialogOpens(w, stop).then(() => undefined)]);
  } finally {
    stop.done = true;
  }
  const dispatched = Date.now();
  // The input's answer can arrive before the Page.frameRequestedNavigation its
  // handler caused (Chromium; Playwright's inputActionEpilogue). One more
  // renderer round trip on the session lines them up, so settle knows whether
  // a navigation was asked for and skips the grace when none was. Skipped
  // under a dialog, which holds Page.enable until it closes.
  if (settles && !w.dialog) await cdpOf(tab, ctx.lease)("Page.enable", {}).catch(() => {});
  const settle = settles
    ? await settleAfter(
        w,
        mark,
        {
          ...SETTLE,
          capMs: typeof s.settle === "number" ? s.settle : SETTLE.capMs,
          expectNav,
          dispatched,
        },
        ctx.signal,
      )
    : null;
  let dom: boolean | null = null;
  if (settle && !settle.dialog && !settle.navigated && typeof before === "number" && before >= 0) {
    const after = await evalRead(tab, ctx.lease, PAGE_EXPR.read).catch(() => null);
    if (typeof after === "number" && after >= 0) dom = after > before;
  }
  const r: ActReceipt = { ...(el ? { target: describe(el) } : {}), settle, dom };
  // Found by --find: say which ref it was, so the next step can use it.
  const picked = s.find !== undefined && r.target ? `→ ${r.target.ref} ` : "";
  const what = r.target ? `${picked}${r.target.role || r.target.tag} ${q(r.target.name)}  ` : "";
  return { result: r, note: `${what}${outcome(r)}` };
}

async function history(cdp: CdpCall, delta: -1 | 1): Promise<void> {
  const h = await cdp("Page.getNavigationHistory", {});
  const entry = h?.entries?.[h.currentIndex + delta];
  if (!entry)
    throw new BooeyError("NOT_FOUND", `no ${delta < 0 ? "previous" : "next"} page in history`);
  await cdp("Page.navigateToHistoryEntry", { entryId: entry.id });
}

async function setChecked(
  ctx: Ctx,
  s: StepOf<"check" | "uncheck">,
  on: boolean,
): Promise<Done<ActReceipt>> {
  const tab = use(ctx);
  await tab.ready();
  const el = await elementOf(tab, s);
  const read = () =>
    withGroup(cdpOf(tab, ctx.lease, "shared"), (cdp) =>
      input.callOn(cdp, el, input.PAGE_FN.checked),
    );
  if ((await read()) === on)
    return {
      result: { target: describe(el), settle: null, dom: null },
      note: `already ${on ? "checked" : "unchecked"}`,
    };
  const click = (cdp: CdpCall) => input.click(cdp, el, { waitMs: ACTIONABLE_MS });
  const done = await act(ctx, s, click, false, el);
  if (done.result.settle?.dialog) return done;
  if ((await read()) !== on)
    throw new BooeyError(
      "NOT_INTERACTABLE",
      `${el.ref} did not become ${on ? "checked" : "unchecked"} when clicked`,
    );
  return done;
}

async function scrollPage(cdp: CdpCall, dir: "up" | "down", px: number | undefined): Promise<void> {
  const m = await cdp("Page.getLayoutMetrics", {});
  const vp = m?.cssLayoutViewport ?? m?.layoutViewport ?? { clientWidth: 800, clientHeight: 600 };
  const dy = (px ?? vp.clientHeight) * (dir === "up" ? -1 : 1);
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: vp.clientWidth / 2,
    y: vp.clientHeight / 2,
    deltaX: 0,
    deltaY: dy,
  });
}

// ---- waits ----

type Body = ResponseBody;

async function bodyOf(tab: Tab, lease: Ctx["lease"], rec: NetRecord, max: number): Promise<Body> {
  try {
    const r = (await tab.cdp(
      "Network.getResponseBody",
      { requestId: rec.requestId },
      { lease, order: "shared", ...(rec.sessionId ? { sessionId: rec.sessionId } : {}) },
    )) as { body?: string; base64Encoded?: boolean };
    const raw = String(r?.body ?? "");
    const base64 = r?.base64Encoded === true;
    const { text, cut } = capped(raw, max);
    let json: unknown;
    if (!base64 && !cut)
      try {
        json = JSON.parse(raw);
      } catch {
        /* not JSON */
      }
    return { body: text, base64, cut, ...(json === undefined ? {} : { json }) };
  } catch (e) {
    if (!isCdpRefusal(e)) throw e;
    return { body: null, base64: false, cut: false, error: e.message };
  }
}

/** How a body reads in the transcript. */
function bodyText(b: Body, requestId: string): string {
  if (b.body === null) return `(no body: ${b.error})`;
  if (b.base64)
    return `(binary body, ${b.body.length} base64 chars; net body ${requestId} --chars N)`;
  return b.body;
}

/** A request on one line: id, status, method, type, url, how long. */
function requestLine(r: NetRecord): string {
  const state = r.failed
    ? `failed ${r.failed}`
    : r.finishedAt === undefined
      ? "pending"
      : String(r.status ?? "-");
  const took = r.finishedAt === undefined ? "" : `  ${r.finishedAt - r.startedAt}ms`;
  return `${r.requestId} ${state} ${r.method} ${r.type} ${r.url}${took}`;
}

/** The tab's page watch, read fresh (a gap replaces it), while this attachment lasts. */
function watchOf(tab: Tab, att: Attachment): () => PageWatch {
  return () => {
    if (tab.attachment !== att)
      throw new BooeyError("TAB_DETACHED", `tab ${tab.handle} was detached during the wait`);
    return att.watch;
  };
}

const REARM = Symbol("rearm");

/**
 * One page-side wait: `arm(left)` sends the page's promise with the time left
 * as its call budget. When its document goes away Chrome either never answers
 * the call (measured after Page.navigate) or refuses it with "Execution context
 * was destroyed" just before the commit event (measured after a script set
 * location.href): a main-frame commit re-arms it in the new document either
 * way. `check` runs on every event and may throw (a ref that went stale).
 * Each call gets a signal that aborts once its round is over, so a call Chrome
 * will never answer stops holding the tab's lane. Whether the condition held in
 * time.
 */
async function pageWait(
  tab: Tab,
  att: Attachment,
  deadline: number,
  arm: (left: number, signal: AbortSignal) => Promise<unknown>,
  check: () => void = () => {},
): Promise<boolean> {
  const watch = watchOf(tab, att);
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const seen = watch().commits;
    const started = watch().starts;
    const stop = { done: false };
    const quit = new AbortController();
    const call = arm(left, quit.signal);
    call.catch(() => {});
    try {
      const v = await Promise.race([
        call.then((r) => {
          if (typeof r === "boolean") return r;
          throw new BooeyError("PAGE_ERROR", "the page broke the wait (no true/false came back)");
        }),
        dialogOpens(watch(), stop).then(() => {
          const d = watch().dialog;
          if (d) throw dialogOpenError("wait", d);
          return false;
        }),
        until(
          watch,
          (w) => {
            check();
            return w.commits !== seen ? REARM : null;
          },
          deadline,
          quit.signal,
        ).then((x) => x ?? false),
      ]);
      if (v !== REARM) return v;
    } catch (e) {
      if (e instanceof BooeyError && e.code === "TIMEOUT") return false;
      const navigating = watch().starts !== started || watch().commits !== seen;
      if (!isCdpRefusal(e) || !navigating) throw e;
      const committed = until(watch, (w) => (w.commits !== seen ? true : null), deadline);
      if (!(await committed)) return false;
    } finally {
      stop.done = true;
      quit.abort();
    }
  }
}

type WaitKind = WaitCond extends infer C ? (C extends unknown ? keyof C : never) : never;
type CondOf<K extends WaitKind> = Extract<WaitCond, Record<K, unknown>>;
interface WaitOpts {
  t0: number;
  deadline: number;
  timeout: number;
  max: number;
}
type Wait<K extends WaitKind> = (
  ctx: Ctx,
  cond: CondOf<K>,
  o: WaitOpts,
) => Promise<Done<StepResults["wait"]>>;

const timedOut = (message: string) => new BooeyError("WAIT_TIMEOUT", message);

/** One function per condition (total over WaitCond). */
const WAITS: { [K in WaitKind]: Wait<K> } = {
  async ms(ctx, { ms }, o) {
    await sleep(ms, ctx.signal);
    return { result: { ms: Date.now() - o.t0 }, note: `${Date.now() - o.t0}ms` };
  },
  async idle(ctx, _cond, o) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const r = await waitIdle(att.watch, { quietMs: SETTLE.quietMs, capMs: o.timeout }, ctx.signal);
    if (!r.quiet) {
      const busy = att.watch.loading ? "the page is still loading" : "requests are still in flight";
      throw timedOut(`not idle after ${o.timeout}ms: ${busy}`);
    }
    return { result: { ms: r.ms }, note: `idle ${r.ms}ms` };
  },
  async url(ctx, { url }, o) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const re = new RegExp(url);
    const hit = await until(
      watchOf(tab, att),
      (w) => (re.test(w.url) ? w.url : null),
      o.deadline,
      ctx.signal,
    );
    if (hit === null)
      throw timedOut(`the URL did not match /${url}/ in ${o.timeout}ms; it is ${att.watch.url}`);
    const ms = Date.now() - o.t0;
    return { result: { ms, url: hit }, note: `${hit}  ${ms}ms` };
  },
  async response(ctx, { response }, o) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const re = new RegExp(response);
    const since = ctx.since;
    const rec = await until(
      watchOf(tab, att),
      (w) => responseSince(w, re, since),
      o.deadline,
      ctx.signal,
    );
    if (!rec)
      throw timedOut(
        `no response matching /${response}/ in ${o.timeout}ms${responseMiss(att.watch, re, since)}`,
      );
    const body = await bodyOf(tab, ctx.lease, rec, o.max);
    const ms = Date.now() - o.t0;
    return {
      result: { ms, response: { ...rec, ...body } },
      note: `${rec.status ?? "-"} ${rec.method} ${rec.url}  ${ms}ms`,
      body: bodyText(body, rec.requestId),
    };
  },
  async text(ctx, { text }, o) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const ok = await pageWait(tab, att, o.deadline, (left, signal) =>
      evalWait(tab, ctx.lease, textWaitExpr(text, false, left + 1000), left, signal),
    );
    if (!ok) throw timedOut(`${q(text)} did not appear in ${o.timeout}ms`);
    const ms = Date.now() - o.t0;
    return { result: { ms }, note: `appeared ${ms}ms` };
  },
  async gone(ctx, { gone }, o) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const ok = await pageWait(tab, att, o.deadline, (left, signal) =>
      evalWait(tab, ctx.lease, textWaitExpr(gone, true, left + 1000), left, signal),
    );
    if (!ok) throw timedOut(`${q(gone)} was still on the page after ${o.timeout}ms`);
    const ms = Date.now() - o.t0;
    return { result: { ms }, note: `gone ${ms}ms` };
  },
  async ref(ctx, { ref }, o) {
    const tab = use(ctx);
    await tab.ready();
    const att = tab.attachment!;
    const resolve = () => tab.refs.resolve(ref, (t) => tab.sessionOf(t));
    const ok = await pageWait(
      tab,
      att,
      o.deadline,
      (left, signal) => {
        const el = resolve();
        const cdp: CdpCall = (method, params, sessionId) =>
          tab.cdp(method, params as Record<string, unknown>, {
            lease: ctx.lease,
            order: "shared",
            timeoutMs: left,
            signal,
            ...(sessionId ? { sessionId } : {}),
          });
        return withGroup(cdp, (c) =>
          input.callOn(c, el, WAIT_FN.shown, [left + 1000], { awaitPromise: true }),
        );
      },
      () => void resolve(),
    );
    if (!ok) throw timedOut(`${ref} did not become visible in ${o.timeout}ms`);
    const ms = Date.now() - o.t0;
    return { result: { ms }, note: `visible ${ms}ms` };
  },
};

/** A page-side wait's evaluate: shared, by value, with the time left as its budget. */
async function evalWait(
  tab: Tab,
  lease: Ctx["lease"],
  expression: string,
  left: number,
  signal: AbortSignal,
) {
  const r = (await tab.cdp(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    { lease, order: "shared", timeoutMs: left, signal },
  )) as { result?: { value?: unknown }; exceptionDetails?: unknown };
  return r?.exceptionDetails ? undefined : r?.result?.value;
}

// ---- tabs ----

async function openTab(
  ctx: Ctx,
  url: string,
  browser: string | undefined,
  wait: boolean,
): Promise<Done<StepResults["open"]>> {
  const b = ctx.registry.resolve(browser ?? ctx.browser);
  const { tab: info } = await b.openTab(url);
  const tab = ctx.registry.handles.get(info.handle)!;
  ctx.current = tab;
  ctx.touched.add(tab);
  if (!wait) return { result: { tab: summary(tab), loadMs: null }, note: tab.handle };
  const t0 = Date.now();
  const att = await tab.ensureAttached();
  const loaded = await waitLoad(att.watch, WAIT_TIMEOUT_MS, ctx.signal);
  const ms = Date.now() - t0;
  return {
    result: { tab: summary(tab), loadMs: loaded ? ms : null },
    note: `${tab.handle}  ${loaded ? `loaded ${ms}ms` : `still loading after ${ms}ms`}`,
  };
}

function tabLine(t: TabSummary): string {
  return `${t.tab} ${t.browser} ${t.url} ${q(t.title)}${t.active ? " *active" : ""}${t.attached ? " *attached" : ""}`;
}

async function tabsOf(ctx: Ctx, browser: string | undefined): Promise<Tab[]> {
  const sel = browser ?? ctx.browser;
  const browsers = sel ? [ctx.registry.resolve(sel)] : ctx.registry.connected();
  if (!browsers.length) throw noBrowser();
  await Promise.all(browsers.map((b) => b.listTabs(true)));
  return browsers.flatMap((b) => [...b.tabs.values()]);
}

// ---- the table ----

type Exec<K extends StepCmd> = (ctx: Ctx, s: StepOf<K>) => Promise<Done<StepResults[K]>>;

export const EXEC: { [K in StepCmd]: Exec<K> } = {
  async browsers(ctx) {
    const browsers = [...ctx.registry.browsers.values()].map((b) => ({
      id: b.id,
      label: b.label,
      connected: b.connected,
      tabs: b.tabs.size,
    }));
    const body = browsers
      .map(
        (b) =>
          `${b.label || "(no label)"} ${b.id} ${b.tabs} tabs${b.connected ? "" : " (disconnected)"}`,
      )
      .join("\n");
    return { result: { browsers }, note: `${browsers.length}`, ...(body ? { body } : {}) };
  },
  async tabs(ctx, s) {
    const tabs = (await tabsOf(ctx, s.browser)).map(summary);
    return { result: { tabs }, note: `${tabs.length}`, body: tabs.map(tabLine).join("\n") };
  },
  async tab(ctx, s) {
    if (s.tab) {
      ctx.current = handleOf(ctx, s.tab);
      return {
        result: { tab: summary(ctx.current), opened: false },
        note: tabLine(summary(ctx.current)),
      };
    }
    const re = new RegExp(s.url!);
    const hits = (await tabsOf(ctx, s.browser)).filter((t) => re.test(t.info.url));
    if (hits.length > 1)
      throw new BooeyError(
        "AMBIGUOUS_TAB",
        `${hits.length} tabs match /${s.url}/: ${hits.map((t) => `${t.handle} ${t.info.url}`).join(", ")}`,
      );
    if (hits.length === 1) {
      ctx.current = hits[0]!;
      return {
        result: { tab: summary(hits[0]!), opened: false },
        note: tabLine(summary(hits[0]!)),
      };
    }
    if (!s.open)
      throw new BooeyError("UNKNOWN_TAB", `no tab matches /${s.url}/ (add --open <url>)`);
    const opened = await openTab(ctx, s.open, s.browser, true);
    return { ...opened, result: { ...opened.result, opened: true } };
  },
  open: (ctx, s) => openTab(ctx, s.url, s.browser, s.wait !== false),
  async close(ctx, s) {
    const tab = s.tab ? handleOf(ctx, s.tab) : use(ctx);
    await tab.browser.closeTab(tab);
    ctx.touched.delete(tab);
    if (ctx.current === tab) ctx.current = null;
    return { result: { closed: tab.handle }, note: tab.handle };
  },
  async activate(ctx, s) {
    const tab = s.tab ? handleOf(ctx, s.tab) : use(ctx);
    await tab.browser.activateTab(tab, s.focus === true);
    ctx.current = tab;
    ctx.touched.add(tab);
    return { result: { tab: summary(tab) }, note: tabLine(summary(tab)) };
  },
  goto: (ctx, s) =>
    act(
      ctx,
      s,
      async (cdp) => {
        const r = await cdp("Page.navigate", { url: s.url });
        if (r?.errorText) throw new BooeyError("NAV_FAILED", `${s.url}: ${r.errorText}`);
      },
      true,
    ),
  back: (ctx, s) => act(ctx, s, (cdp) => history(cdp, -1), true),
  forward: (ctx, s) => act(ctx, s, (cdp) => history(cdp, 1), true),
  reload: (ctx, s) => act(ctx, s, async (cdp) => void (await cdp("Page.reload", {})), true),
  async snap(ctx, s) {
    const snap = await use(ctx).snapshot({
      ...(s.ref ? { scope: s.ref } : {}),
      ...(s.chars ? { max: s.chars } : {}),
      ...(s.all ? { all: true } : {}),
      ...(s.interactive ? { interactive: true } : {}),
      ...(s.new ? { new: true } : {}),
      ...(s.fp ? { fp: true } : {}),
      ...(s.ax ? { ax: true } : {}),
    });
    const v = snap.viewport;
    return {
      result: {
        text: snap.text,
        cut: snap.cut,
        url: snap.url,
        title: snap.title,
        ...(snap.refs ? { refs: snap.refs } : {}),
      },
      note: `${v.w}x${v.h} y=${Math.round(v.scrollY)}/${Math.round(v.contentH)}`,
      body: snap.text,
    };
  },
  async find(ctx, s) {
    const f = await use(ctx).find(s.text, s.role, s.chars);
    // Count every match, not only the ones the budget let through: "0 matches"
    // for a match the budget cut read as "not on the page".
    const total = f.refs + (f.cut?.lines ?? 0);
    const note = `${total} match${total === 1 ? "" : "es"}${f.cut ? `, ${f.refs} shown (--chars N shows more)` : ""}`;
    return { result: f, note, body: f.text };
  },
  async get(ctx, s) {
    const tab = use(ctx);
    await tab.ready();
    let value: unknown;
    if (s.what === "url" || s.what === "title")
      value = await evalRead(tab, ctx.lease, s.what === "url" ? "location.href" : "document.title");
    else if (s.ref) {
      const el = tab.refs.resolve(s.ref, (t) => tab.sessionOf(t));
      value = await withGroup(cdpOf(tab, ctx.lease, "shared"), (cdp) =>
        input.callOn(
          cdp,
          el,
          input.PAGE_FN[s.what as "text"],
          s.name === undefined ? [] : [s.name],
        ),
      );
    } else if (s.what === "attr") throw new BooeyError("BAD_REQUEST", "get attr needs a ref");
    else
      value = await evalRead(
        tab,
        ctx.lease,
        {
          text: "document.body?document.body.innerText:''",
          html: "document.documentElement.outerHTML",
          value: "(e=>e&&'value' in e?String(e.value):null)(document.activeElement)",
        }[s.what],
      );
    if (value == null) return { result: { value: null, cut: false }, note: "null" };
    const { text, cut } = capped(String(value), s.chars ?? READ_MAX);
    return { result: { value: text, cut }, ...shown(cut ? text : q(text)) };
  },
  click: (ctx, s) =>
    act(ctx, s, (cdp, el) =>
      input.click(cdp, el!, {
        waitMs: ACTIONABLE_MS,
        ...(s.double ? { double: true } : {}),
        ...(s.right ? { right: true } : {}),
      }),
    ),
  hover: (ctx, s) => act(ctx, s, (cdp, el) => input.hover(cdp, el!, { waitMs: ACTIONABLE_MS })),
  fill: (ctx, s) =>
    act(ctx, s, async (cdp, el) => {
      await input.fill(cdp, el!, s.text);
      if (s.submit) await input.press(cdp, null, "Enter");
    }),
  type: (ctx, s) => act(ctx, s, (cdp, el) => input.typeText(cdp, el, s.text)),
  press: (ctx, s) => act(ctx, s, (cdp) => input.press(cdp, null, s.key)),
  select: (ctx, s) => act(ctx, s, (cdp, el) => input.selectOption(cdp, el!, s.option)),
  check: (ctx, s) => setChecked(ctx, s, true),
  uncheck: (ctx, s) => setChecked(ctx, s, false),
  scroll: (ctx, s) =>
    act(ctx, s, (cdp, el) => (el ? input.scrollTo(cdp, el) : scrollPage(cdp, s.dir!, s.px))),
  async dialog(ctx, s) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const open = att.watch.dialog;
    if (!open) throw new BooeyError("NO_DIALOG", "no JS dialog is open on this tab");
    const done = await act(ctx, s, async (cdp) => {
      await cdp("Page.handleJavaScriptDialog", {
        accept: s.accept,
        ...(s.text === undefined ? {} : { promptText: s.text }),
      });
    });
    return { ...done, result: { type: open.type, message: open.message, ...done.result } };
  },
  wait(ctx, s) {
    const t0 = Date.now();
    const timeout = s.timeout ?? WAIT_TIMEOUT_MS;
    const kind = Object.keys(s.cond)[0] as WaitKind;
    const run = WAITS[kind] as Wait<WaitKind>;
    return run(ctx, s.cond as never, {
      t0,
      deadline: t0 + timeout,
      timeout,
      max: s.chars ?? READ_MAX,
    });
  },
  async net(ctx, s) {
    const tab = use(ctx);
    const att = await tab.ensureAttached();
    const net = att.watch.net;
    const max = s.chars ?? READ_MAX;
    if ("body" in s) {
      const rec = net.records.get(s.body);
      if (!rec)
        throw new BooeyError(
          "NOT_FOUND",
          `no request ${s.body} among the ${net.records.size} seen since the attach; list them with net`,
        );
      const b = await bodyOf(tab, ctx.lease, rec, max);
      return {
        result: { requestId: rec.requestId, ...b },
        note: requestLine(rec),
        body: bodyText(b, rec.requestId),
      };
    }
    const re = s.filter === undefined ? null : new RegExp(s.filter);
    const recs = [...net.records.values()].filter((r) => !re || re.test(r.url));
    const bodies = await Promise.all(
      recs.map((r) =>
        s.bodies && r.finishedAt !== undefined && !r.failed ? bodyOf(tab, ctx.lease, r, max) : null,
      ),
    );
    const lines: string[] = [];
    if (net.dropped) lines.push(`… ${net.dropped} older requests not kept (only the last 500 are)`);
    recs.forEach((r, i) => {
      lines.push(requestLine(r));
      const b = bodies[i];
      if (b)
        lines.push(
          ...bodyText(b, r.requestId)
            .split("\n")
            .map((l) => `  ${l}`),
        );
    });
    const { text, cut } = capped(lines.join("\n"), max);
    return {
      result: {
        records: recs.map((r, i) => ({ ...r, ...(bodies[i] ?? {}) })),
        cut,
        dropped: net.dropped,
      },
      note: `${recs.length} request${recs.length === 1 ? "" : "s"}`,
      ...(text ? { body: text } : {}),
    };
  },
  async eval(ctx, s) {
    const tab = use(ctx);
    const r = (await tab.cdp(
      "Runtime.evaluate",
      { expression: s.js, returnByValue: true, awaitPromise: true, replMode: true },
      { lease: ctx.lease },
    )) as { result?: { type?: string; value?: unknown }; exceptionDetails?: any };
    if (r?.exceptionDetails) {
      const d = r.exceptionDetails;
      const msg = String(d.exception?.description ?? d.exception?.value ?? d.text ?? "exception");
      throw new BooeyError("PAGE_ERROR", msg.length > 1000 ? `${msg.slice(0, 1000)}…` : msg);
    }
    const v = r?.result;
    const json = v?.type === "undefined" ? "undefined" : (JSON.stringify(v?.value) ?? "undefined");
    const { text, cut } = capped(json, s.chars ?? READ_MAX);
    return { result: { value: cut ? text : v?.value, cut }, ...shown(text) };
  },
  async shot(ctx, s) {
    const tab = use(ctx);
    await tab.ready();
    const cdp = cdpOf(tab, ctx.lease);
    let clip: object | undefined;
    if (s.ref) {
      const el = tab.refs.resolve(s.ref, (t) => tab.sessionOf(t));
      if (el.session)
        throw new BooeyError(
          "BAD_REQUEST",
          "shot of an element in a cross-site frame is not supported; shot the page",
        );
      await input.scrollTo(cdp, el);
      const [{ quads }, m] = await Promise.all([
        cdp("DOM.getContentQuads", { backendNodeId: el.node }),
        cdp("Page.getLayoutMetrics", {}),
      ]);
      const quad: number[] | undefined = quads?.[0];
      if (!quad) throw new BooeyError("NOT_INTERACTABLE", `${s.ref} has no box to shoot`);
      const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
      const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
      const vv = m?.cssVisualViewport ?? { pageX: 0, pageY: 0 };
      clip = {
        x: Math.min(...xs) + vv.pageX,
        y: Math.min(...ys) + vv.pageY,
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
        scale: 1,
      };
    }
    const r = await cdp("Page.captureScreenshot", {
      format: "png",
      ...(s.full ? { captureBeyondViewport: true } : {}),
      ...(clip ? { clip } : {}),
    });
    const png = Buffer.from(String(r?.data ?? ""), "base64");
    const path = s.out ?? join(tmpdir(), `booey-${tab.handle}-${Date.now()}.png`);
    await writeFile(path, png);
    const w = png.length >= 24 ? png.readUInt32BE(16) : 0;
    const h = png.length >= 24 ? png.readUInt32BE(20) : 0;
    return { result: { path, w, h }, note: `${path} ${w}x${h}` };
  },
  async events(ctx, s) {
    const tab = use(ctx);
    await tab.ensureAttached();
    const minus = new Set((s.remove ?? []).flatMap((x) => expandSelector(x) as string[]));
    const plus = (s.add ?? []).flatMap((x) => expandSelector(x) as string[]);
    const next = [...new Set([...tab.extras(), ...plus])].filter((x) => !minus.has(x));
    const sub = await tab.attach(next);
    const extra = tab.extras();
    return {
      result: { extra, failed: sub.failed ?? [] },
      note: `${extra.length ? extra.map((x) => `+${x}`).join(" ") : "base only"}${sub.failed?.length ? `; refused: ${sub.failed.map((f) => f.domain).join(", ")}` : ""}`,
    };
  },
  async cdp(ctx, s) {
    const tab = use(ctx);
    let sessionId: string | undefined;
    if (s.frame !== undefined) {
      await tab.ready();
      const targetId = tab.refs.frameTarget(s.frame);
      sessionId = (targetId && tab.sessionOf(targetId)) || undefined;
      if (!sessionId)
        throw new BooeyError(
          "NOT_FOUND",
          `f${s.frame} is not an out-of-process frame of this tab now; take a snapshot`,
        );
    }
    const result = await tab.cdp(s.method, s.params ?? {}, {
      lease: ctx.lease,
      ...(sessionId ? { sessionId } : {}),
    });
    const json = JSON.stringify(result) ?? "undefined";
    const { text } = capped(json, READ_MAX);
    return { result: { result }, ...shown(text) };
  },
  async detach(ctx) {
    await use(ctx).detach();
    return { result: {} };
  },
};

/** A thrown error as the body a failed step carries. */
export function errorBody(e: unknown): ErrorBody {
  const err =
    e instanceof BooeyError ? e : new BooeyError("INTERNAL", (e as Error)?.message || String(e));
  return err.body();
}
