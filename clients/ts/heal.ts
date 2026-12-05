/**
 * L3: replay cached actions by element identity. It lives in the client, on top
 * of `/run`; the daemon only reports fingerprints (`snap --fp`, an action's
 * `target`) and never compares two.
 *
 *   import { record, replay, type CachedAction } from "@wuwe1/booey/heal";
 *
 *   const r = await replay(tab, cached);        // zero LLM when every element is found
 *   if (r.needsInference) {
 *     const steps = await myLlm.plan((await tab.snap()).text, instruction);
 *     const done = await tab.run(steps);
 *     if (done.ok) await myCache.set(key, record(done));
 *   } else if (r.migrated) {
 *     await myCache.set(key, r.actions);        // the site moved; the next replay hits exactly
 *   }
 *
 * A cache holds fingerprints, never refs: a ref dies with its document. Each
 * element is found again in three levels:
 *   1. exactly one element with the same elementHash      → act on it
 *   2. else one clear fuzzy winner (score ≥ 0.72, ≥ 0.12   → act on it, migrated
 *      ahead of the next)
 *   3. else needsInference: stop, run nothing more. A tie (identical twins) or a
 *      low score never acts: a wrong click cannot be undone.
 */

import { createHash } from "node:crypto";
import type { Ref } from "../../daemon/page/refs.ts";
import type { ActReceipt, BooeyTab, Fingerprint, RunResult, Step, Target } from "./index.ts";

export type { Fingerprint };

/** The steps a cache can replay: input on one element, or on whatever has focus. */
type ActionCmd =
  | "click"
  | "hover"
  | "fill"
  | "type"
  | "press"
  | "select"
  | "check"
  | "uncheck"
  | "scroll";
const ACTIONS: ReadonlySet<string> = new Set<ActionCmd>([
  "click",
  "hover",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "uncheck",
  "scroll",
]);
type ActionStep = Extract<Step, { cmd: ActionCmd }>;
/** How the step named its element: a ref, or `--find` (with `--role`). The fingerprint replaces both. */
type TargetKey = "ref" | "find" | "role";
type WithoutTarget<T> = T extends unknown ? Omit<T, TargetKey> : never;
export type CachedStep = WithoutTarget<ActionStep>;

export interface CachedAction {
  /** The step without its ref or `--find`: replay names the element by ref. */
  step: CachedStep;
  /** The element it acted on; null when it named none (`press`, `type` into the focus, `scroll down`). */
  fp: Fingerprint | null;
}

export interface ReplayResult {
  /** Every action ran. */
  ok: boolean;
  /** An element was not found unambiguously; the caller infers again with its LLM. */
  needsInference: boolean;
  /** Some element was found by the fuzzy level; write `actions` back. */
  migrated: boolean;
  /** The cache with each acted element's fingerprint as found now. */
  actions: CachedAction[];
  /** One per action that ran, the failed one last. */
  results: RunResult[];
  /** Where and why it stopped. */
  stopped?: { at: number; reason: string };
}

export interface HealOptions {
  /** The lowest fuzzy score that may act. Default 0.72 (npm run calibrate). */
  minScore?: number;
  /** How far the best must lead the next. Default 0.12. */
  minMargin?: number;
}

// ---- identity ----

/**
 * Class substrings that mark a transient UI state; they stay out of the hash so
 * a hover or a loading class does not change who the element is. browser-use's
 * DYNAMIC_CLASS_PATTERNS (views.py:139), matched as substrings.
 */
const DYNAMIC_CLASS_PATTERNS = [
  "focus",
  "hover",
  "active",
  "selected",
  "disabled",
  "animation",
  "transition",
  "loading",
  "open",
  "closed",
  "expanded",
  "collapsed",
  "visible",
  "hidden",
  "pressed",
  "checked",
  "highlighted",
  "current",
  "entering",
  "leaving",
];

function stableClasses(cls: string): string {
  return cls
    .split(/\s+/)
    .filter((c) => c && !DYNAMIC_CLASS_PATTERNS.some((p) => c.toLowerCase().includes(p)))
    .sort()
    .join(" ");
}

/**
 * The exact identity: sha256 of the tag path, the sorted attributes (dynamic
 * classes left out) and the name, first 16 hex. browser-use's compute_stable_hash
 * (views.py:830). Identical twins share it.
 */
export function elementHash(fp: Fingerprint): string {
  const attrs = Object.entries(fp.attrs)
    .map(([k, v]): [string, string] => [k, k === "class" ? stableClasses(v) : v])
    .filter(([k, v]) => k !== "class" || v)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("");
  const name = fp.name ? `|ax_name=${fp.name}` : "";
  return createHash("sha256")
    .update(`${fp.tagPath.slice(1)}|${attrs}${name}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

// ---- the fuzzy level ----
//
// Scrapling's adaptive idea (store a fingerprint, score similarity, write the
// winner back), with role and name as the strongest signals, and much stricter:
// one clear winner or nothing.

/** Sørensen–Dice on character bigrams, in [0, 1]. Close to difflib's ratio. */
export function diceRatio(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const A = grams(a);
  const B = grams(b);
  let overlap = 0;
  let total = 0;
  for (const [g, c] of A) {
    total += c;
    overlap += Math.min(c, B.get(g) ?? 0);
  }
  for (const c of B.values()) total += c;
  return total === 0 ? 0 : (2 * overlap) / total;
}

/** Half key-set similarity, half value similarity over the wanted keys (a lost key scores 0). */
function attrsSimilarity(a: Record<string, string>, b: Record<string, string>): number {
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length === 0 && bk.length === 0) return 1;
  const keySim = diceRatio(ak.join(","), bk.join(","));
  let vs = 0;
  for (const k of ak) vs += k in b ? diceRatio(a[k]!, b[k]!) : 0;
  const valSim = ak.length ? vs / ak.length : keySim;
  return 0.5 * keySim + 0.5 * valSim;
}

/**
 * How much `got` looks like `want`, in [0, 1]. Only the facets `want` has
 * count. The name weighs most; a stable `id` gets its own weight (it holds when
 * the structure is redone); the tag path is compared fuzzily, so a wrapper
 * inserted or removed lowers the score without zeroing it.
 */
export function scoreFingerprint(want: Fingerprint, got: Fingerprint): number {
  const facets: Array<[number, number]> = [[0.15, want.tag === got.tag ? 1 : 0]];
  if (want.role) facets.push([0.1, want.role === got.role ? 1 : 0]);
  if (want.name) facets.push([0.32, diceRatio(want.name, got.name)]);
  if (want.attrs.id) facets.push([0.16, diceRatio(want.attrs.id, got.attrs.id ?? "")]);
  facets.push([0.12, attrsSimilarity(want.attrs, got.attrs)]);
  facets.push([0.15, diceRatio(want.tagPath, got.tagPath)]);
  let num = 0;
  let den = 0;
  for (const [w, v] of facets) {
    num += w * v;
    den += w;
  }
  return num / den;
}

/** Where `want` is among `candidates` (score null: by elementHash), or why it is not anywhere. */
export type Located = { index: number; score: number | null } | { reason: string };

export function locate(
  want: Fingerprint,
  candidates: readonly Fingerprint[],
  opts: HealOptions = {},
): Located {
  const hash = elementHash(want);
  const exact = candidates.flatMap((c, i) => (elementHash(c) === hash ? [i] : []));
  if (exact.length === 1) return { index: exact[0]!, score: null };
  if (exact.length > 1) return { reason: `${exact.length} elements share its identity` };
  const minScore = opts.minScore ?? 0.72;
  const minMargin = opts.minMargin ?? 0.12;
  let best = -1;
  let bestScore = 0;
  let second = 0;
  candidates.forEach((c, i) => {
    const s = scoreFingerprint(want, c);
    if (s > bestScore) {
      second = bestScore;
      bestScore = s;
      best = i;
    } else if (s > second) second = s;
  });
  const r2 = (n: number) => Math.round(n * 100) / 100;
  if (best < 0 || bestScore < minScore)
    return { reason: `nothing close enough (best ${r2(bestScore)} < ${minScore})` };
  if (bestScore - second < minMargin)
    return { reason: `no clear winner (${r2(bestScore)} vs ${r2(second)})` };
  return { index: best, score: r2(bestScore) };
}

// ---- replay and record ----

function withoutRef<T extends { ref?: unknown }>(x: T): Omit<T, "ref"> {
  const { ref: _, ...rest } = x;
  return rest;
}

function withoutTarget(s: ActionStep): CachedStep {
  const { ref: _r, find: _f, role: _o, ...rest } = s as ActionStep & Target;
  return rest as CachedStep;
}

/**
 * Run cached actions in order, each on its element found again (see the top of
 * this file). The page's fingerprints come from one `snap --fp`, taken again
 * after any step that navigated or changed the DOM (or did not say), since that
 * step may have brought the next element in. A step that fails stops the replay
 * with `ok: false` and its run in `results`.
 */
export async function replay(
  tab: BooeyTab,
  actions: readonly CachedAction[],
  opts: HealOptions = {},
): Promise<ReplayResult> {
  const out = [...actions];
  const results: RunResult[] = [];
  let migrated = false;
  let page: Array<{ ref: Ref } & Fingerprint> | null = null;
  const stop = (at: number, reason: string, needsInference: boolean): ReplayResult => ({
    ok: false,
    needsInference,
    migrated,
    actions: out,
    results,
    stopped: { at, reason },
  });
  for (const [at, a] of actions.entries()) {
    let ref: Ref | undefined;
    if (a.fp) {
      page ??= (await tab.do({ cmd: "snap", interactive: true, fp: true })).refs ?? [];
      const found = locate(a.fp, page, opts);
      if ("reason" in found) return stop(at, found.reason, true);
      ref = page[found.index]!.ref;
    }
    const run = await tab.run([{ ...a.step, ...(ref ? { ref } : {}) } as Step]);
    results.push(run);
    const o = run.steps[0];
    if (!o || !("ok" in o) || !o.ok)
      return stop(at, o && "error" in o ? o.error.error : run.text, false);
    const receipt = o.result as ActReceipt;
    if (a.fp && receipt.target) {
      const fp = withoutRef(receipt.target);
      if (elementHash(fp) !== elementHash(a.fp)) migrated = true;
      out[at] = { step: a.step, fp };
    }
    if (!receipt.settle || receipt.settle.navigated || receipt.dom !== false) page = null;
  }
  return { ok: true, needsInference: false, migrated, actions: out, results };
}

/** A run's action steps that succeeded, as cache entries: each step without its ref, with its element's fingerprint. */
export function record(run: RunResult): CachedAction[] {
  const out: CachedAction[] = [];
  for (const o of run.steps) {
    if (!("ok" in o) || !o.ok || !ACTIONS.has(o.step.cmd)) continue;
    const target = (o.result as ActReceipt).target;
    out.push({
      step: withoutTarget(o.step as ActionStep) as CachedStep,
      fp: target ? withoutRef(target) : null,
    });
  }
  return out;
}
