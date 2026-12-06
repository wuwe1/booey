// The v5 steps (docs/design.md §5, §6).
// Each is a composition of the three primitives over one browser: read the
// world, mark, send, and wait on the log until a query holds. A receipt is the
// query "what happened since the mark".

import { ACTIONABLE_MS, SETTLE as V4_SETTLE, WAIT_TIMEOUT_MS } from "../../daemon/config.ts";
import { BooeyError, isCdpRefusal } from "../../daemon/errors.ts";
import {
  buildPageModel,
  type CaptureInput,
  type CdpCall,
  capturePage,
  type FrameSession,
} from "../../daemon/page/capture.ts";
import * as input from "../../daemon/page/input.ts";
import { fingerprintOf, parseRef, type ResolvedRef, refOf } from "../../daemon/page/refs.ts";
import { findLines, matchesOf, render } from "../../daemon/page/render.ts";
import { textWaitExpr } from "../../daemon/page/wait.ts";
import type { StepOf, WaitCond } from "../../daemon/run/ast.ts";
import type { RefPin, TabId } from "../core/facts.ts";
import { type Stamp, WaitTimeout } from "../core/log.ts";
import { SETTLE, type Settled, type SettleOpts, settled } from "../core/queries.ts";
import type { Browser } from "./browser.ts";
import { ARM, DISARM, GUARD_SRC, WORLD } from "./guard.ts";

export interface Ctx {
  browser: Browser;
  tab: TabId | null;
  /** When the previous step began: `wait --response` looks at requests after it. */
  prevMark: number;
  /** The handle (t3) callers use for a tab. */
  handle: (tab: TabId) => string;
}

const tabOf = (ctx: Ctx): TabId => {
  if (ctx.tab === null) throw new BooeyError("BAD_SCRIPT", "no current tab");
  return ctx.tab;
};

/** Settle after an action, within the cap; running out is a fact (`quiet: false`), not an error. */
async function settle(
  b: Browser,
  tab: TabId,
  marked: Stamp,
  o: Partial<SettleOpts> & { capMs?: number },
): Promise<Settled> {
  const test = settled(b.world, tab, marked, { ...SETTLE, ...o });
  try {
    return await b.log.until(test, o.capMs ?? V4_SETTLE.capMs);
  } catch (e) {
    if (!(e instanceof WaitTimeout)) throw e;
    const p = b.world.tabs.get(tab)?.page;
    let requests = 0;
    for (const r of p?.requests.values() ?? []) if (r.started > marked.seq) requests++;
    return {
      ...(p && p.committed > marked.seq ? { navigated: p.url } : {}),
      requests,
      quiet: false,
    };
  }
}

function receipt(s: Settled): string {
  const parts = [
    s.navigated ? `navigated → ${s.navigated}` : "",
    s.requests ? `+${s.requests} req` : "",
    s.dialog ? `dialog open (${s.dialog})` : "",
    s.fileChooser ? `file chooser opened (${s.fileChooser}; upload is not in v5 yet)` : "",
    s.quiet ? "" : "still busy at the cap",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "quiet";
}

const stamp = (b: Browser): Stamp => ({ seq: b.log.mark(), at: Date.now() });

/**
 * `open <url>`: a new tab in the agent window (made on first use, unfocused),
 * attached while still blank, then navigated, so every request of the page is
 * seen. Nothing here takes focus (measured, docs/design.md §2).
 */
export async function open(ctx: Ctx, s: StepOf<"open">): Promise<string> {
  const b = ctx.browser;
  const w = b.world.agentWindow;
  let tab: TabId;
  if (w === null) {
    const r = await b.chrome({ api: "windows.create", url: "about:blank" });
    b.log.append({ k: "owned", window: r.window, tab: r.tab.tab });
    tab = r.tab.tab;
  } else {
    const t = await b.chrome({ api: "tabs.create", url: "about:blank", window: w });
    b.log.append({ k: "owned", tab: t.tab });
    tab = t.tab;
  }
  ctx.tab = tab;
  await b.attach(tab);
  const marked = stamp(b);
  const r = await b.cdp(tab, "Page.navigate", { url: s.url });
  if (r?.errorText) throw new BooeyError("NAV_FAILED", `${s.url}: ${r.errorText}`);
  if (s.wait === false) return `tab ${tab}`;
  const done = await settle(b, tab, marked, { expectNav: true, capMs: WAIT_TIMEOUT_MS });
  return `tab ${tab} ${receipt(done)}`;
}

/** `snap`: capture, render, and record which refs the text showed (a fact: the ref projection reads it). */
/** One capture of the tab, and how to record which of its nodes got refs. */
async function capture(ctx: Ctx, ax: boolean) {
  const b = ctx.browser;
  const tab = tabOf(ctx);
  await b.attach(tab);
  const t = b.world.tabs.get(tab);
  if (!t) throw new BooeyError("UNKNOWN_TAB", `tab ${tab} is gone`);
  const before = new Map(t.page.docs);
  const ordinals: Record<string, number> = {};
  let next = Math.max(0, ...t.ordinals.values()) + 1;
  const frames: FrameSession[] = [...t.page.sessions].map(([frameId, f]) => {
    const ordinal = t.ordinals.get(frameId) ?? next++;
    ordinals[frameId] = ordinal;
    return { frameId, sessionId: f.session, url: f.url, ordinal };
  });
  const input: CaptureInput = await capturePage(b.cdpOf(tab), frames, { ax });
  const model = buildPageModel(input);
  const sessionOf = new Map(frames.map((f) => [f.ordinal, f.sessionId]));
  /** The refs these nodes now have, recorded as a fact (the ref projection reads it). */
  const record = (shown: number[]): string[] => {
    const refs: RefPin[] = [];
    for (const i of shown) {
      const n = model.nodes[i];
      if (!n) continue;
      // Pinned to the document as it stood before the capture was sent: a
      // navigation racing the capture leaves the ref stale, never wrong.
      const loader = before.get(n.frameId) ?? input.loaders?.[n.frameId];
      if (!loader) continue;
      refs.push({
        ref: refOf(n),
        node: n.node,
        frameId: n.frameId,
        loader,
        session: n.frame === 0 ? null : (sessionOf.get(n.frame) ?? null),
        fp: fingerprintOf(model, i),
      });
    }
    b.log.append({ k: "frames", tab, loaders: input.loaders ?? {} });
    b.log.append({ k: "snap", tab, refs, ordinals });
    return refs.map((r) => r.ref);
  };
  return { model, record };
}

/** `snap`: capture, render, and record which refs the text showed. */
export async function snap(ctx: Ctx, s: StepOf<"snap">): Promise<string> {
  const { model, record } = await capture(ctx, s.ax === true);
  const out = render(model, {
    ...(s.chars !== undefined ? { budget: s.chars } : {}),
    ...(s.all ? { all: true } : {}),
    ...(s.interactive ? { interactive: true } : {}),
  });
  record(out.shown);
  return out.text;
}

/**
 * `find`: every visible interactive element whose name, text or value holds the
 * text (matchesOf: the one matching rule). Its result is the refs of all of
 * them, counted and listed; a later step's `$N` takes it only if it is one.
 */
export async function find(ctx: Ctx, s: StepOf<"find">): Promise<{ text: string; refs: string[] }> {
  const { model, record } = await capture(ctx, false);
  const hits = matchesOf(model, s.text, s.role);
  const refs = record(hits.map((h) => h.index));
  const out = findLines(model, s.text, s.role, s.chars);
  const note = `${hits.length} match${hits.length === 1 ? "" : "es"}${out.cut ? `, ${hits.length - out.cut.lines} shown (--chars N shows more)` : ""}`;
  return { text: `${note}\n${out.text}`, refs };
}

/** How many candidates an AMBIGUOUS_MATCH lists. */
const LIST = 10;

/** The one ref of a `find` result, or why there is not exactly one. */
export function onlyRef(refs: string[], what: string, lines?: string[]): string {
  if (refs.length === 1) return refs[0]!;
  if (!refs.length)
    throw new BooeyError(
      "NO_MATCH",
      `nothing visible and interactive matches ${what}; snap to see the page, or wait --text first`,
    );
  const shown = (lines ?? refs).slice(0, LIST).map((l) => `  ${l}`);
  if (refs.length > LIST) shown.push(`  … ${refs.length - LIST} more`);
  throw new BooeyError(
    "AMBIGUOUS_MATCH",
    `${refs.length} elements match ${what}; act on one by ref, or narrow it with --role:\n${shown.join("\n")}`,
  );
}

/** `--find`: the same rule as `find` then `$_`, in one step. */
async function locate(ctx: Ctx, text: string, role: string | undefined): Promise<string> {
  const { model, record } = await capture(ctx, false);
  const hits = matchesOf(model, text, role);
  const refs = record(hits.map((h) => h.index));
  return onlyRef(
    refs,
    `${JSON.stringify(text)}${role ? ` --role ${role}` : ""}`,
    hits.map((h) => h.line),
  );
}

/** A ref, through the projection: never shown → UNKNOWN_REF; its document replaced → STALE_REF. */
export function resolve(b: Browser, tab: TabId, ref: string): ResolvedRef {
  const t = b.world.tabs.get(tab);
  const pin = t?.refs.get(ref);
  if (!t || !pin || !parseRef(ref))
    throw new BooeyError("UNKNOWN_REF", `${ref}: no snapshot of this tab showed it; snap first`);
  if (t.page.docs.get(pin.frameId) !== pin.loader)
    throw new BooeyError(
      "STALE_REF",
      `${ref}: its document was replaced (a navigation); snap again`,
    );
  return {
    ref: pin.ref as ResolvedRef["ref"],
    node: pin.node,
    session: pin.session,
    oopif: pin.session ? pin.frameId : null,
    fp: pin.fp,
  };
}

/** `click <ref>`: hit-tested input on the element, then settle; the receipt says what followed. */
type Perform = (cdp: CdpCall, el: ResolvedRef | null) => Promise<void>;

/** The step's element: its ref (a `$N` run.ts already bound), or `--find`'s one match; null if it names none. */
async function target(
  ctx: Ctx,
  s: { ref?: string; find?: string; role?: string },
): Promise<{ ref: string; el: ResolvedRef } | null> {
  const ref = s.find !== undefined ? await locate(ctx, s.find, s.role) : s.ref;
  if (ref === undefined) return null;
  if (ref.startsWith("$")) throw new BooeyError("INTERNAL", `unbound step reference ${ref}`);
  return { ref, el: resolve(ctx.browser, tabOf(ctx), ref) };
}

/**
 * An input step: find the element, arm the new-tab guard (`guard`: the action
 * can click), mark, dispatch, disarm, barrier, settle; the receipt is what
 * happened since the mark. A dialog the input opens ends the dispatch: Chrome
 * answers that input only once the dialog closes.
 */
async function act(
  ctx: Ctx,
  s: { ref?: string; find?: string; role?: string; settle?: number | false },
  perform: Perform,
  o: { guard?: boolean; found?: { ref: string; el: ResolvedRef } | null } = {},
): Promise<string> {
  const b = ctx.browser;
  const tab = tabOf(ctx);
  await b.attach(tab);
  const found = o.found !== undefined ? o.found : await target(ctx, s);
  const el = found?.el ?? null;
  const t = b.world.tabs.get(tab);
  const frameId = found ? t?.refs.get(found.ref)?.frameId : t?.page.main;
  const session = el?.session ?? null;
  const guard =
    o.guard && frameId !== undefined && !t?.page.dialog
      ? await arm(b, tab, frameId, session)
      : null;
  const marked = stamp(b);
  const stop = new AbortController();
  const dispatch = input.withGroup(b.cdpOf(tab), (cdp) => perform(cdp, el));
  dispatch.catch(() => {});
  const dialog = b.log
    .until(
      () => {
        const d = b.world.tabs.get(tab)?.page.dialog;
        return d && d.seq > marked.seq ? true : undefined;
      },
      ACT_MS,
      stop.signal,
    )
    .catch(() => false);
  let opened: string | null = null;
  try {
    await Promise.race([dispatch, dialog]);
  } finally {
    stop.abort();
    if (guard !== null && !b.world.tabs.get(tab)?.page.dialog)
      opened = await disarm(b, tab, guard, session);
  }
  const background = opened === null ? "" : await openBehind(ctx, opened);
  const which = s.find !== undefined && found ? `${found.ref} ` : "";
  if (s.settle === false) return which + ["dispatched", background].filter(Boolean).join(", ");
  // The input's answer can beat the navigation request it caused; one round
  // trip on the tab's session brings it in first (Playwright's inputActionEpilogue).
  if (!b.world.tabs.get(tab)?.page.dialog) await b.cdp(tab, "Page.enable").catch(() => {});
  const done = await settle(
    b,
    tab,
    marked,
    typeof s.settle === "number" ? { capMs: s.settle } : {},
  );
  return which + [receipt(done), background].filter(Boolean).join(", ");
}

/** How long an input may take to be answered before a dialog it opened counts as its end. */
const ACT_MS = 60_000;

export const click = (ctx: Ctx, s: StepOf<"click">) =>
  act(
    ctx,
    s,
    (cdp, el) =>
      input.click(cdp, el!, {
        waitMs: ACTIONABLE_MS,
        ...(s.double ? { double: true } : {}),
        ...(s.right ? { right: true } : {}),
      }),
    { guard: true },
  );

export const hover = (ctx: Ctx, s: StepOf<"hover">) =>
  act(ctx, s, (cdp, el) => input.hover(cdp, el!, { waitMs: ACTIONABLE_MS }));

export const fill = (ctx: Ctx, s: StepOf<"fill">) =>
  act(
    ctx,
    s,
    async (cdp, el) => {
      await input.fill(cdp, el!, s.text);
      if (s.submit) await input.press(cdp, null, "Enter");
    },
    { guard: s.submit === true },
  );

export const type = (ctx: Ctx, s: StepOf<"type">) =>
  act(ctx, s, (cdp, el) => input.typeText(cdp, el, s.text));

export const press = (ctx: Ctx, s: StepOf<"press">) =>
  act(ctx, s, (cdp) => input.press(cdp, null, s.key), { guard: true });

export const select = (ctx: Ctx, s: StepOf<"select">) =>
  act(ctx, s, (cdp, el) => input.selectOption(cdp, el!, s.option));

export const scroll = (ctx: Ctx, s: StepOf<"scroll">) =>
  act(ctx, s, (cdp, el) => (el ? input.scrollTo(cdp, el) : input.scrollPage(cdp, s.dir!, s.px)));

/** `check` / `uncheck`: click only if it is not already so, then make sure it became so. */
async function setChecked(ctx: Ctx, s: StepOf<"check" | "uncheck">, on: boolean): Promise<string> {
  const b = ctx.browser;
  await b.attach(tabOf(ctx));
  const found = await target(ctx, s);
  if (!found) throw new BooeyError("INTERNAL", `${s.cmd}: no target`);
  const read = () =>
    input.withGroup(b.cdpOf(tabOf(ctx)), (cdp) =>
      input.callOn(cdp, found.el, input.PAGE_FN.checked),
    );
  const which = s.find !== undefined ? `${found.ref} ` : "";
  if ((await read()) === on) return `${which}already ${on ? "checked" : "unchecked"}`;
  const done = await act(ctx, s, (cdp, el) => input.click(cdp, el!, { waitMs: ACTIONABLE_MS }), {
    guard: true,
    found,
  });
  if (b.world.tabs.get(tabOf(ctx))?.page.dialog) return done;
  if ((await read()) !== on)
    throw new BooeyError(
      "NOT_INTERACTABLE",
      `${found.ref} did not become ${on ? "checked" : "unchecked"} when clicked`,
    );
  return done;
}

export const check = (ctx: Ctx, s: StepOf<"check">) => setChecked(ctx, s, true);
export const uncheck = (ctx: Ctx, s: StepOf<"uncheck">) => setChecked(ctx, s, false);

/** Arm the new-tab guard in the element's frame; its isolated world's context, or null. */
async function arm(
  b: Browser,
  tab: TabId,
  frameId: string,
  session: string | null,
): Promise<number | null> {
  try {
    const world = await b.cdp(
      tab,
      "Page.createIsolatedWorld",
      { frameId, worldName: WORLD },
      session ?? undefined,
    );
    const contextId = world?.executionContextId as number;
    const eval_ = (expression: string) =>
      b.cdp(
        tab,
        "Runtime.evaluate",
        { expression, contextId, returnByValue: true },
        session ?? undefined,
      );
    // A document from before the attach has no guard yet: install it here.
    if ((await eval_(ARM))?.result?.value !== true) {
      await eval_(GUARD_SRC);
      await eval_(ARM);
    }
    return contextId;
  } catch {
    return null; // no guard: the invariant still repairs what the click does
  }
}

async function disarm(
  b: Browser,
  tab: TabId,
  contextId: number,
  session: string | null,
): Promise<string | null> {
  const r = await b
    .cdp(
      tab,
      "Runtime.evaluate",
      { expression: DISARM, contextId, returnByValue: true },
      session ?? undefined,
    )
    .catch(() => null);
  const url = r?.result?.value;
  return typeof url === "string" ? url : null;
}

/** What the page would have opened in front, opened behind: an agent tab, inactive. */
async function openBehind(ctx: Ctx, url: string): Promise<string> {
  const b = ctx.browser;
  const w = b.world.agentWindow;
  const t = await b.chrome({ api: "tabs.create", url, ...(w === null ? {} : { window: w }) });
  b.log.append({ k: "owned", tab: t.tab });
  return `opened ${url} behind, in ${ctx.handle(t.tab)}`;
}

/** `wait`: a condition over the log (url, response, idle) or one page-side observer (text, gone). */
export async function wait(ctx: Ctx, s: StepOf<"wait">): Promise<string> {
  const b = ctx.browser;
  const tab = tabOf(ctx);
  await b.attach(tab);
  const ms = s.timeout ?? WAIT_TIMEOUT_MS;
  const c: WaitCond = s.cond;
  const timeout = (what: string) =>
    new BooeyError("WAIT_TIMEOUT", `wait ${what}: not within ${ms}ms`);
  const page = () => b.world.tabs.get(tab)?.page;
  if ("ms" in c) {
    await new Promise((r) => setTimeout(r, c.ms));
    return `waited ${c.ms}ms`;
  }
  if ("idle" in c) {
    const done = await b.log
      .until(
        settled(b.world, tab, { seq: b.log.mark(), at: Date.now() }, { ...SETTLE, quietMs: 500 }),
        ms,
      )
      .catch((e) => {
        throw e instanceof WaitTimeout ? timeout("--idle") : e;
      });
    return done.quiet ? "idle" : "busy";
  }
  if ("url" in c) {
    const re = new RegExp(c.url);
    const url = await b.log
      .until(() => {
        const u = page()?.url ?? "";
        return re.test(u) ? u : undefined;
      }, ms)
      .catch((e) => {
        throw e instanceof WaitTimeout ? timeout(`--url ${c.url}`) : e;
      });
    return url;
  }
  if ("response" in c) {
    const re = new RegExp(c.response);
    const since = ctx.prevMark;
    const r = await b.log
      .until(() => {
        for (const r of page()?.requests.values() ?? [])
          if (r.started > since && r.ended !== undefined && !r.failed && re.test(r.url)) return r;
        return undefined;
      }, ms)
      .catch((e) => {
        throw e instanceof WaitTimeout ? timeout(`--response ${c.response}`) : e;
      });
    return `${r.status ?? ""} ${r.method} ${r.url}`.trim();
  }
  if ("text" in c || "gone" in c) {
    const want = "text" in c ? c.text : c.gone;
    const gone = "gone" in c;
    // One page-side MutationObserver, awaited by one call. Chrome never answers
    // it once its document is gone, so a main-frame commit starts it over.
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw timeout(gone ? `--gone ${want}` : `--text ${want}`);
      const commit = page()?.committed ?? 0;
      const call = b.cdp(tab, "Runtime.evaluate", {
        expression: textWaitExpr(want, gone, left),
        awaitPromise: true,
        returnByValue: true,
      });
      const moved = b.log
        .until(() => {
          if (!b.world.tabs.get(tab)?.attached) return "detached";
          return (page()?.committed ?? 0) > commit ? "moved" : undefined;
        }, left)
        .catch(() => "timeout");
      const what = gone ? `--gone ${want}` : `--text ${want}`;
      const r = await Promise.race([
        call.then(
          (v) => ({ v }),
          // Only Chrome refusing the call means the document is going; a detach,
          // a dropped link or a pause ends the wait.
          (e) => (isCdpRefusal(e) ? { v: null } : Promise.reject(e)),
        ),
        moved,
      ]);
      if (typeof r === "string") {
        if (r === "moved") continue;
        if (r === "detached")
          throw new BooeyError("TAB_DETACHED", "the tab's debugger session ended");
        throw timeout(what);
      }
      const value = r.v?.result?.value;
      if (value === true)
        return gone ? `${JSON.stringify(want)} gone` : `${JSON.stringify(want)} shown`;
      if (value === false) throw timeout(what);
      // Refused ("Execution context was destroyed"): the document is going; wait for the next one.
      const next = await moved;
      if (next === "detached")
        throw new BooeyError("TAB_DETACHED", "the tab's debugger session ended");
      if (next === "timeout") throw timeout(what);
    }
  }
  throw new BooeyError("BAD_SCRIPT", `wait ${Object.keys(c)[0]} is not in v5 yet`);
}

export const STEPS = {
  open,
  snap,
  find,
  click,
  hover,
  fill,
  type,
  press,
  select,
  check,
  uncheck,
  scroll,
  wait,
} as const;
export type V5Cmd = keyof typeof STEPS;
