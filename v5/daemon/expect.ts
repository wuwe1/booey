// `expect` (docs/design.md §8): a value is checked once; a state is checked,
// then re-checked on each change until its window ends; an event holds if it
// happened since the mark, or once it does. Nothing polls: the log's `until`
// for the world, one page-side observer for the DOM, re-armed on a commit.
// A pass says whether it held at once; a failure is EXPECT_FAILED with what was
// expected, the window, and the closest thing seen.

import { isDeepStrictEqual } from "node:util";
import { BooeyError, isCdpRefusal } from "../../daemon/errors.ts";
import * as input from "../../daemon/page/input.ts";
import type { ResolvedRef } from "../../daemon/page/refs.ts";
import type { TabId } from "../core/facts.ts";
import { WaitTimeout } from "../core/log.ts";
import type { Request } from "../core/world.ts";
import type { Pred } from "../lang/predicate.ts";
import type { Browser } from "./browser.ts";
import { current, matches } from "./ops.ts";

/** A state's or an event's window when the line gives no --within. */
export const EXPECT_MS = 5_000;

/** Page-side: once, later, or [no, what was seen] at the backstop. */
const FN = {
  text: "function(want,not,backstop){const ok=()=>(document.body?document.body.innerText:'').includes(want)!==not;if(ok())return['once'];return new Promise((res)=>{const done=(v)=>{mo.disconnect();clearTimeout(t);res(v)};const mo=new MutationObserver(()=>{if(ok())done(['later'])});const t=setTimeout(()=>done(['no']),backstop);mo.observe(document,{subtree:true,childList:true,characterData:true,attributes:true})})}",
  el: "function(is,want,not,backstop){const el=this;const vis=()=>{if(!el.isConnected)return false;const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(el).visibility!=='hidden'};const now=()=>{switch(is){case'visible':return vis();case'hidden':return !vis();case'checked':return !!el.checked;case'unchecked':return !el.checked;case'enabled':return !el.matches(':disabled');case'disabled':return el.matches(':disabled');case'focused':return el.matches(':focus');case'value':return String(el.value??'')===want}return false};const seen=()=>is==='value'?JSON.stringify(String(el.value??'')):String(now());const ok=()=>now()!==not;if(ok())return['once'];const doc=el.ownerDocument;const evs=['input','change','focusin','focusout'];return new Promise((res)=>{const check=()=>{if(ok())done(['later'])};const done=(v)=>{mo.disconnect();for(const e of evs)doc.removeEventListener(e,check,true);clearTimeout(t);res(v)};const mo=new MutationObserver(check);for(const e of evs)doc.addEventListener(e,check,true);const t=setTimeout(()=>done(['no',seen()]),backstop);mo.observe(doc,{subtree:true,childList:true,characterData:true,attributes:true})})}",
} as const;

export interface ExpectIn {
  b: Browser;
  tab: TabId | null;
  pred: Pred;
  within?: number;
  /** The window's start: a seq (the previous action's mark, or --since's step). */
  since: number;
  /** The value of `$N` for a value predicate. */
  value?: unknown;
  /** The element of an element state. */
  el?: { ref: string; at: ResolvedRef };
}

const failed = (msg: string) => new BooeyError("EXPECT_FAILED", msg);
const show = (v: unknown) =>
  typeof v === "string" ? JSON.stringify(v) : (JSON.stringify(v) ?? "nothing");
const showM = (m: { re: string; flags: string } | { sub: string }) =>
  "sub" in m ? JSON.stringify(m.sub) : `/${m.re}/${m.flags}`;
const asMatcher = (m?: { re: string; flags: string } | { sub: string }) =>
  m === undefined ? undefined : "sub" in m ? m.sub : m;

/** Checks the predicate; resolves with how it held ("at once", "after 320ms"). */
export async function expect(x: ExpectIn): Promise<string> {
  const p = x.pred;
  if (p.kind === "value") return value(p, x.value);
  const ms = x.within ?? EXPECT_MS;
  const t0 = Date.now();
  const held = (once: boolean) => (once ? "held at once" : `held after ${Date.now() - t0}ms`);
  if (p.kind === "event") {
    const [once, what] = await event(x, p, ms);
    return what ? `${held(once)}: ${what}` : held(once);
  }
  if (p.what === "url" || p.what === "title") return held(await urlOrTitle(x, p, ms));
  if (p.what === "text") return held(await text(x, p, ms));
  return held(await element(x, p as Extract<Pred, { what: "el" | "value" }>, ms));
}

function value(p: Extract<Pred, { kind: "value" }>, v: unknown): string {
  if (p.op === "=" && isDeepStrictEqual(v, p.want)) return "held";
  if (p.op === "~" && matches(asMatcher(p.want), typeof v === "string" ? v : JSON.stringify(v)))
    return "held";
  if (p.op === "count" && Array.isArray(v) && v.length === p.want) return "held";
  const want = p.op === "=" ? show(p.want) : p.op === "~" ? showM(p.want) : String(p.want);
  const got = p.op === "count" ? `${Array.isArray(v) ? v.length : "not a list"}` : show(v);
  throw failed(`expected ${p.op} ${want}, got ${got}`);
}

const tabNeeded = (x: ExpectIn): TabId => {
  if (x.tab === null) throw new BooeyError("INTERNAL", "expect: no tab");
  return x.tab;
};

async function urlOrTitle(
  x: ExpectIn,
  p: Extract<Pred, { kind: "state"; what: "url" | "title" }>,
  ms: number,
): Promise<boolean> {
  const tab = tabNeeded(x);
  const now = () => {
    const t = x.b.world.tabs.get(tab);
    return p.what === "url" ? ((t?.page.url || t?.url) ?? "") : (t?.title ?? "");
  };
  const ok = () => matches(asMatcher(p.match), now()) !== p.not;
  if (ok()) return true;
  try {
    await x.b.log.until(() => (ok() ? true : undefined), ms);
    return false;
  } catch (e) {
    if (!(e instanceof WaitTimeout)) throw e;
    throw failed(
      `${p.what} ${p.not ? "still matches" : "did not match"} ${showM(p.match)} within ${ms}ms; it is ${JSON.stringify(now())}`,
    );
  }
}

/**
 * Text in the main frame's rendered body: one page-side observer, awaited by one
 * call. Chrome never answers it once its document is gone, so a main-frame
 * commit arms it again in the new document.
 */
async function text(
  x: ExpectIn,
  p: Extract<Pred, { kind: "state"; what: "text" }>,
  ms: number,
): Promise<boolean> {
  const b = x.b;
  const tab = tabNeeded(x);
  const page = () => b.world.tabs.get(tab)?.page;
  const deadline = Date.now() + ms;
  let once = true;
  const miss = () =>
    failed(
      `text ${JSON.stringify(p.text)} ${p.not ? "was still on the page" : "did not appear"} within ${ms}ms (window: the main frame's rendered text)`,
    );
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw miss();
    const commit = page()?.committed ?? 0;
    const call = b.cdp(tab, "Runtime.evaluate", {
      expression: `(${FN.text})(${JSON.stringify(p.text)},${p.not},${Math.round(left)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    const moved = b.log
      .until(() => {
        if (!b.world.tabs.get(tab)?.attached) return "detached";
        return (page()?.committed ?? 0) > commit ? "moved" : undefined;
      }, left)
      .catch(() => "timeout");
    const r = await Promise.race([
      // Only Chrome refusing the call means the document is going; a detach,
      // a dropped link or a pause ends the wait.
      call.then(
        (v) => ({ v }),
        (e) => (isCdpRefusal(e) ? { v: null } : Promise.reject(e)),
      ),
      moved,
    ]);
    const next = typeof r === "string" ? r : r.v === null ? await moved : null;
    if (next === "detached")
      throw new BooeyError("TAB_DETACHED", "the tab's debugger session ended");
    if (next === "timeout") throw miss();
    if (next === "moved") {
      once = false;
      continue;
    }
    const v = (r as { v: { result?: { value?: string[] } } }).v?.result?.value;
    if (v?.[0] === "once") return once;
    if (v?.[0] === "later") return false;
    throw miss();
  }
}

/** An element's state: one observer on its document (mutations, input, change, focus). */
async function element(
  x: ExpectIn,
  p: Extract<Pred, { kind: "state"; what: "el" | "value" }>,
  ms: number,
): Promise<boolean> {
  const b = x.b;
  const tab = tabNeeded(x);
  const el = x.el;
  if (!el) throw new BooeyError("INTERNAL", "expect: no element");
  const is = p.what === "value" ? "value" : p.is;
  const want = p.what === "value" ? p.want : "";
  const stop = new AbortController();
  const stale = b.log
    .until(() => (current(b, tab, el.ref) ? undefined : true), ms + 1000, stop.signal)
    .then(
      () => "stale" as const,
      () => "never" as const,
    );
  try {
    const r = await Promise.race([
      input.withGroup(b.cdpOf(tab), (cdp) =>
        input.callOn(cdp, el.at, FN.el, [is, want, p.not, ms], { awaitPromise: true }),
      ),
      stale.then((s) => (s === "stale" ? s : new Promise<never>(() => {}))),
    ]);
    if (r === "stale")
      throw new BooeyError("STALE_REF", `${el.ref}: its document was replaced while expect waited`);
    const v = r as [string, string?];
    if (v[0] === "once") return true;
    if (v[0] === "later") return false;
    const what =
      p.what === "value" ? `value ${JSON.stringify(want)}` : `${p.not ? "not " : ""}${is}`;
    throw failed(
      `${el.ref} was not ${what} within ${ms}ms; ${p.what === "value" ? `its value is ${v[1]}` : `${is} is ${v[1]}`}`,
    );
  } finally {
    stop.abort();
  }
}

/** An event since the window's start: in the world for requests and commits, in the log for the rest. */
async function event(
  x: ExpectIn,
  p: Extract<Pred, { kind: "event" }>,
  ms: number,
): Promise<[boolean, string?]> {
  const b = x.b;
  const tab = tabNeeded(x);
  const m = asMatcher(p.match);
  const window = () =>
    b.log.mark() > x.since ? `seq ${x.since + 1}–${b.log.mark()}` : `nothing after seq ${x.since}`;
  const reqs = (): Request[] => {
    const out: Request[] = [];
    for (const r of b.world.tabs.get(tab)?.page.requests.values() ?? [])
      if (r.started > x.since) out.push(r);
    return out;
  };
  const statusOk = (r: Request) =>
    p.status === undefined ||
    (r.status !== undefined &&
      (p.status.endsWith("xx")
        ? Math.floor(r.status / 100) === Number(p.status[0])
        : r.status === Number(p.status)));
  // Facts the world does not keep (an answered dialog, a tab's opening): read
  // from the log, from the window's start, a cursor at a time.
  let cursor = x.since;
  const dialogs: string[] = [];
  const opened: TabId[] = [];
  const scan = () => {
    const { facts, truncated } = b.log.since(cursor);
    if (truncated)
      throw failed(
        `the window (${window()}) is no longer all in the log; expect sooner after the action`,
      );
    for (const f of facts) {
      if (
        f.k === "cdp" &&
        f.tab === tab &&
        !f.session &&
        f.method === "Page.javascriptDialogOpening"
      )
        dialogs.push(String(f.params.message ?? ""));
      if (f.k === "tab.created") opened.push(f.tab);
    }
    cursor = b.log.mark();
  };
  const hit = (): string | undefined => {
    switch (p.what) {
      case "request":
        return reqs().find((r) => matches(m, r.url))?.url;
      case "response": {
        const r = reqs().find(
          (r) => r.ended !== undefined && !r.failed && matches(m, r.url) && statusOk(r),
        );
        return r && `${r.status} ${r.method} ${r.url}`;
      }
      case "navigated": {
        const pg = b.world.tabs.get(tab)?.page;
        return pg && pg.committed > x.since && matches(m, pg.url) ? pg.url : undefined;
      }
      case "dialog":
        scan();
        return dialogs.find((d) => matches(m, d));
      case "opened":
        scan();
        return opened.map((id) => b.world.tabs.get(id)?.url ?? "").find((u) => matches(m, u));
    }
  };
  const named = `${p.what}${p.match ? ` ${showM(p.match)}` : ""}${p.status ? ` status ${p.status}` : ""}`;
  const first = hit();
  if (p.no) {
    if (first !== undefined) throw failed(`no ${named}: one happened in ${window()}: ${first}`);
    return [true];
  }
  if (first !== undefined) return [true, first];
  try {
    return [false, await b.log.until(() => hit(), ms)];
  } catch (e) {
    if (!(e instanceof WaitTimeout)) throw e;
    throw failed(
      `${named} did not happen within ${ms}ms (${window()}); ${closest(p.what, reqs(), b, tab)}`,
    );
  }
}

/** The closest thing seen, for a failure report. */
function closest(what: string, reqs: Request[], b: Browser, tab: TabId): string {
  if (what === "request" || what === "response") {
    if (!reqs.length) return "no request started in it";
    const shown = reqs
      .slice(-5)
      .map((r) => `${r.status ?? (r.failed ? "failed" : "pending")} ${r.method} ${r.url}`);
    return `${reqs.length} request${reqs.length === 1 ? "" : "s"} in it, the last: ${shown.join("; ")}`;
  }
  if (what === "navigated")
    return `the url is ${JSON.stringify(b.world.tabs.get(tab)?.page.url ?? "")}`;
  return `none in it`;
}
