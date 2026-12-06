// The kernel's page and tab work over one browser (v5/lang/kernel.ts): capture
// and refs, the settle and its receipt, the new-tab guard, tabs, and `query`.
// run.ts sequences these inside each line's envelope (docs/design.md §5).

import { SETTLE as CAPS, READ_MAX } from "../../daemon/config.ts";
import { BooeyError } from "../../daemon/errors.ts";
import {
  buildPageModel,
  type CaptureInput,
  capturePage,
  type FrameSession,
} from "../../daemon/page/capture.ts";
import { fingerprintOf, parseRef, type ResolvedRef, refOf } from "../../daemon/page/refs.ts";
import { findLines, matchesOf, render } from "../../daemon/page/render.ts";
import type { RefPin, TabId } from "../core/facts.ts";
import { type Stamp, WaitTimeout } from "../core/log.ts";
import { SETTLE, type Settled, type SettleOpts, settled } from "../core/queries.ts";
import type { Tab } from "../core/world.ts";
import type { Browser } from "./browser.ts";
import { ARM, DISARM, GUARD_SRC, WORLD } from "./guard.ts";

export const stamp = (b: Browser): Stamp => ({ seq: b.log.mark(), at: Date.now() });

export function tabOf(b: Browser, tab: TabId): Tab {
  const t = b.world.tabs.get(tab);
  if (!t) throw new BooeyError("UNKNOWN_TAB", `tab ${tab} is gone`);
  return t;
}

/** Settle after an action, within the cap; running out is a fact (`quiet: false`), not an error. */
export async function settle(
  b: Browser,
  tab: TabId,
  marked: Stamp,
  o: Partial<SettleOpts> & { capMs?: number },
): Promise<Settled> {
  try {
    return await b.log.until(
      settled(b.world, tab, marked, { ...SETTLE, ...o }),
      o.capMs ?? CAPS.capMs,
    );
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

export function receipt(s: Settled): string {
  const parts = [
    s.navigated ? `navigated → ${s.navigated}` : "",
    s.requests ? `+${s.requests} req` : "",
    s.dialog ? `dialog open (${s.dialog})` : "",
    s.fileChooser ? `file chooser opened (${s.fileChooser})` : "",
    s.quiet ? "" : "still busy at the cap",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "quiet";
}

// ---- tabs ----

/**
 * `open <url>`: a new tab in the agent window (made on first use, unfocused),
 * attached while still blank, then navigated, so every request of the page is
 * seen. Nothing here takes focus (measured, docs/design.md §2). The mark is
 * just before the navigation.
 */
export async function open(b: Browser, url: string): Promise<{ tab: TabId; marked: Stamp }> {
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
  await b.attach(tab);
  const marked = stamp(b);
  const r = await b.cdp(tab, "Page.navigate", { url });
  if (r?.errorText) throw new BooeyError("NAV_FAILED", `${url}: ${r.errorText}`);
  return { tab, marked };
}

/** `tab <which>`: a handle's tab, or the one tab whose URL or title matches. */
export function pickTab(b: Browser, which: TabId | RegExp | string): TabId {
  if (typeof which === "number") return tabOf(b, which).tab;
  const hit = [...b.world.tabs.values()].filter((t) =>
    typeof which === "string"
      ? t.url.includes(which) || t.title.includes(which)
      : which.test(t.url) || which.test(t.title),
  );
  if (hit.length === 1) return hit[0]!.tab;
  if (!hit.length) throw new BooeyError("UNKNOWN_TAB", `no tab's URL or title matches ${which}`);
  throw new BooeyError(
    "AMBIGUOUS_TAB",
    `${hit.length} tabs match ${which}:\n${hit.map((t) => `  ${t.url} ${JSON.stringify(t.title)}`).join("\n")}`,
  );
}

/** `close`: only a tab booey opened; the person's tabs are theirs. */
export async function close(b: Browser, tab: TabId): Promise<void> {
  if (!tabOf(b, tab).owned)
    throw new BooeyError(
      "BAD_REQUEST",
      "that is the person's tab: booey closes only tabs it opened",
    );
  b.log.append({ k: "asked", what: "close", tab });
  await b.chrome({ api: "tabs.remove", tab });
}

/** `activate`: the front tab of the agent window; never the person's windows, never focus. */
export async function activate(b: Browser, tab: TabId): Promise<void> {
  const t = tabOf(b, tab);
  if (!t.owned || t.window !== b.world.agentWindow)
    throw new BooeyError(
      "BAD_REQUEST",
      "activate switches tabs in the agent window only; the person's windows are left alone",
    );
  b.log.append({ k: "asked", what: "activate", tab });
  await b.chrome({ api: "tabs.activate", tab });
}

// ---- the page model and refs ----

/** One capture of the tab, and how to record which of its nodes got refs. */
async function capture(b: Browser, tab: TabId, ax: boolean) {
  await b.attach(tab);
  const t = tabOf(b, tab);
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
export async function snap(
  b: Browser,
  tab: TabId,
  f: { chars?: number; all?: boolean; interactive?: boolean; ax?: boolean },
): Promise<string> {
  const { model, record } = await capture(b, tab, f.ax === true);
  const out = render(model, {
    ...(f.chars !== undefined ? { budget: f.chars } : {}),
    ...(f.all ? { all: true } : {}),
    ...(f.interactive ? { interactive: true } : {}),
  });
  record(out.shown);
  return out.text;
}

export interface Found {
  text: string;
  refs: string[];
  lines: string[];
  /** How the match is named in an error: `"Add to cart" --role button`. */
  what: string;
}

/**
 * `find`: every visible interactive element whose name, text or value holds the
 * text (matchesOf: the one matching rule), counted and listed.
 */
export async function find(
  b: Browser,
  tab: TabId,
  text: string,
  f: { role?: string; chars?: number },
): Promise<Found> {
  const { model, record } = await capture(b, tab, false);
  const hits = matchesOf(model, text, f.role);
  const refs = record(hits.map((h) => h.index));
  const out = findLines(model, text, f.role, f.chars);
  const note = `${hits.length} match${hits.length === 1 ? "" : "es"}${out.cut ? `, ${hits.length - out.cut.lines} shown (--chars N shows more)` : ""}`;
  return {
    text: `${note}\n${out.text}`,
    refs,
    lines: hits.map((h) => h.line),
    what: `${JSON.stringify(text)}${f.role ? ` --role ${f.role}` : ""}`,
  };
}

/** How many candidates an AMBIGUOUS_MATCH lists. */
const LIST = 10;

/** The one ref of a `find`, or why there is not exactly one. */
export function onlyRef(found: Pick<Found, "refs" | "lines" | "what">): string {
  const { refs, lines, what } = found;
  if (refs.length === 1) return refs[0]!;
  if (!refs.length)
    throw new BooeyError(
      "NO_MATCH",
      `nothing visible and interactive matches ${what}; snap to see the page, or expect text first`,
    );
  const shown = (lines.length ? lines : refs).slice(0, LIST).map((l) => `  ${l}`);
  if (refs.length > LIST) shown.push(`  … ${refs.length - LIST} more`);
  throw new BooeyError(
    "AMBIGUOUS_MATCH",
    `${refs.length} elements match ${what}; act on one by ref, or narrow it with --role:\n${shown.join("\n")}`,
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

/** Whether the ref's document is still the one it was pinned to. */
export function current(b: Browser, tab: TabId, ref: string): boolean {
  const t = b.world.tabs.get(tab);
  const pin = t?.refs.get(ref);
  return !!pin && t?.page.docs.get(pin.frameId) === pin.loader;
}

/** `cdp --frame f1`: the flat session of the tab's frame with that ordinal. */
export function frameSession(b: Browser, tab: TabId, frame: string): string {
  const n = /^f(\d+)$/.exec(frame);
  const t = tabOf(b, tab);
  const id = n ? [...t.ordinals].find(([, o]) => o === Number(n[1]))?.[0] : undefined;
  const s = id === undefined ? undefined : t.page.sessions.get(id)?.session;
  if (!s)
    throw new BooeyError("NOT_FOUND", `${frame}: no such frame in this tab now (snap shows f<n>)`);
  return s;
}

// ---- the new-tab guard (docs/design.md §2) ----

/** Arm the guard in the element's frame; its isolated world's context, or null. */
export async function arm(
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
    return null; // no guard: the invariant still repairs what the action does
  }
}

/** Disarm; the URL a click would have opened in front, or null. */
export async function disarm(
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
export async function openBehind(b: Browser, url: string): Promise<TabId> {
  const w = b.world.agentWindow;
  const t = await b.chrome({ api: "tabs.create", url, ...(w === null ? {} : { window: w }) });
  b.log.append({ k: "owned", tab: t.tab });
  return t.tab;
}

// ---- query: the log and the world, now ----

export type Matcher = { re: string; flags: string } | string | undefined;

export const matches = (m: Matcher, s: string): boolean =>
  m === undefined || (typeof m === "string" ? s.includes(m) : new RegExp(m.re, m.flags).test(s));

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s);

export async function query(
  b: Browser,
  tab: TabId,
  what: string,
  arg: Matcher,
  f: { bodies?: boolean; chars?: number },
  handle: (t: TabId) => string,
): Promise<unknown> {
  const t = tabOf(b, tab);
  const chars = f.chars ?? READ_MAX;
  switch (what) {
    case "url":
      return t.page.url || t.url;
    case "title":
      return t.title;
    case "dialog":
      return t.page.dialog ? { type: t.page.dialog.type, message: t.page.dialog.message } : null;
    case "tabs":
      return [...b.world.tabs.values()].map((x) => ({
        tab: handle(x.tab),
        url: x.url,
        title: x.title,
        active: x.active,
        agent: x.owned,
      }));
    case "body": {
      if (typeof arg !== "string") throw new BooeyError("BAD_REQUEST", "query body <request id>");
      const r = await b.cdp(tab, "Network.getResponseBody", { requestId: arg });
      return r?.base64Encoded
        ? `(base64, ${r.body.length} chars)`
        : cut(String(r?.body ?? ""), chars);
    }
    case "requests": {
      const out = [];
      for (const [id, r] of t.page.requests) {
        if (!matches(arg, r.url)) continue;
        const row: Record<string, unknown> = {
          id,
          method: r.method,
          url: r.url,
          type: r.type,
          ...(r.status !== undefined ? { status: r.status } : {}),
          ...(r.failed ? { failed: true } : {}),
          ...(r.ended === undefined ? { pending: true } : {}),
        };
        if (f.bodies && r.ended !== undefined && !r.failed)
          row.body = await b
            .cdp(tab, "Network.getResponseBody", { requestId: id })
            .then((x) => (x?.base64Encoded ? "(base64)" : cut(String(x?.body ?? ""), chars)))
            .catch((e: Error) => `(no body: ${e.message})`);
        out.push(row);
      }
      return out;
    }
  }
  throw new BooeyError("INTERNAL", `query ${what}`);
}
