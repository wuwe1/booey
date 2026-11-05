// Condition waits for the `wait` step, decided without polling.
//
//   --url / --response   event-driven: re-checked on the page watch's pulse,
//                        which every event of the attachment fires
//   --text / --gone / <ref>  page-side: one MutationObserver promise in the
//                        page, awaited by one Runtime.evaluate (or
//                        callFunctionOn) with awaitPromise; the daemon's call
//                        budget is the deadline, and a page timer only frees
//                        the observer if nobody is waiting any more
//
// "Text appears" means document.body.innerText of the main frame contains the
// string (case-sensitive): rendered text, so display:none and visibility:hidden
// text does not count, and text inside iframes or shadow roots is not seen. An
// element (`wait <ref>`, in any frame) is visible when it is attached, has a
// non-empty box and is not visibility:hidden, the way Playwright defines it.

import type { NetRecord } from "../events.ts";
import type { PageWatch } from "./settle.ts";

/**
 * Page-side wait functions, sent by identity so the mock can answer each one.
 * Both resolve true once their condition holds, and false when `backstop` ms
 * pass first (only so an abandoned observer does not live forever).
 */
export const WAIT_FN = {
  /** Called with (want, gone, backstop): body text contains `want` (gone: no longer does). */
  text: "function(want,gone,backstop){const has=()=>(document.body?document.body.innerText:'').includes(want);if(has()!==gone)return true;return new Promise((resolve)=>{const done=(v)=>{mo.disconnect();clearTimeout(t);resolve(v)};const mo=new MutationObserver(()=>{if(has()!==gone)done(true)});const t=setTimeout(()=>done(false),backstop);mo.observe(document,{subtree:true,childList:true,characterData:true,attributes:true})})}",
  /** Called on an element with (backstop): it is attached and visible. */
  shown:
    "function(backstop){const el=this;const ok=()=>{if(!el.isConnected)return false;const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(el).visibility!=='hidden'};if(ok())return true;return new Promise((resolve)=>{const done=(v)=>{mo.disconnect();clearTimeout(t);resolve(v)};const mo=new MutationObserver(()=>{if(ok())done(true)});const t=setTimeout(()=>done(false),backstop);mo.observe(el.ownerDocument,{subtree:true,childList:true,characterData:true,attributes:true})})}",
} as const;

/** The expression that runs WAIT_FN.text in the main world. */
export function textWaitExpr(want: string, gone: boolean, backstopMs: number): string {
  return `(${WAIT_FN.text})(${JSON.stringify(want)},${gone},${Math.round(backstopMs)})`;
}

/**
 * Re-checks `test` on every event of the attachment until it answers non-null,
 * or until the deadline or an abort: then null. `watch` is read each time,
 * because a reconnect gap replaces the page watch.
 */
export async function until<T>(
  watch: () => PageWatch,
  test: (w: PageWatch) => T | null,
  deadline: number,
  signal?: AbortSignal,
): Promise<T | null> {
  for (;;) {
    const w = watch();
    const v = test(w);
    if (v !== null) return v;
    const left = deadline - Date.now();
    if (left <= 0 || signal?.aborted) return null;
    await w.pulse.next(left, signal);
  }
}

/**
 * The first finished, successful response whose URL matches `re`, to a request
 * that started at or after `since` (daemon time).
 */
export function responseSince(w: PageWatch, re: RegExp, since: number): NetRecord | null {
  for (const r of w.net.records.values())
    if (r.startedAt >= since && r.finishedAt !== undefined && !r.failed && re.test(r.url)) return r;
  return null;
}

/** Why no response came: the matching requests that failed, or are still in flight. */
export function responseMiss(w: PageWatch, re: RegExp, since: number): string {
  let pending = 0;
  const failed: string[] = [];
  for (const r of w.net.records.values()) {
    if (r.startedAt < since || !re.test(r.url)) continue;
    if (r.failed) failed.push(r.failed);
    else if (r.finishedAt === undefined) pending++;
  }
  const parts: string[] = [];
  if (failed.length)
    parts.push(`${failed.length} matching request(s) failed: ${failed.join(", ")}`);
  if (pending) parts.push(`${pending} still in flight`);
  return parts.length ? `; ${parts.join("; ")}` : "";
}
