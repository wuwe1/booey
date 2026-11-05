// act — L3 actions over one tab (设计文档 §6): resolve each action's element,
// heal a cached identity, then node-addressed input (page/input.ts).
//
// An action names its element by ref (from a snapshot of the page as it is now)
// or, replaying a cached action, by elementHash + fingerprint. A ref resolves only
// through the tab's RefTable and fails closed (UNKNOWN_REF / STALE_REF). A cached
// identity is looked up in a fresh capture: a unique elementHash match, else the
// fuzzy fingerprint level, else needsInference. Either way the input lands on a
// backendNodeId, never on a position or a path.
//
// Only depends on one tab's capabilities (ActTab); the router binds them.

import { ACTION_METHODS, type ActionDraft, type ActionResult } from "./actions.ts";
import { BooeyError } from "./errors.ts";
import type { CdpCall } from "./page/capture.ts";
import * as input from "./page/input.ts";
import { type RefIdentity, type RefTable, type ResolvedRef, refOf } from "./page/refs.ts";
import { fingerprintOf, fuzzyRelocate, nodeRecords } from "./page-model.ts";
import type { Captured } from "./state.ts";

/** What L3 needs from one tab. */
export interface ActTab {
  /** Attached (on first use) and the frame table current, so refs can resolve. */
  ready(): Promise<void>;
  cdp: CdpCall;
  refs: RefTable;
  sessionOf(targetId: string): string | null;
  /** A fresh capture of the whole page. */
  capture(): Promise<Captured>;
  /** How long a pointer action waits for its element to become hittable. */
  actionableMs: number;
}

/** Methods that act on nothing in particular when no element is named. */
const ELEMENTLESS = new Set(["press", "type"]);

/**
 * Runs the actions in order and stops at the first that does not succeed; every
 * later action is answered `skipped`. A thrown error (a ref that fails closed,
 * NOT_INTERACTABLE, Chrome refusing the input, a detached tab) ends the request
 * with its own status; it carries `results` for the actions that ran before it.
 */
export async function act(tab: ActTab, drafts: ActionDraft[]): Promise<ActionResult[]> {
  const unknown = drafts.find((d) => !(ACTION_METHODS as readonly string[]).includes(d?.method));
  if (unknown)
    throw new BooeyError("BAD_REQUEST", `unknown action method ${JSON.stringify(unknown?.method)}`);
  const unnamed = drafts.find(
    (d) => d.ref === undefined && !d.elementHash && !d.fingerprint && !ELEMENTLESS.has(d.method),
  );
  if (unnamed)
    throw new BooeyError("BAD_REQUEST", `${unnamed.method} needs a ref (or a cached elementHash)`);
  await tab.ready();
  const results: ActionResult[] = [];
  let skip: string | null = null;
  for (const d of drafts) {
    if (skip) {
      results.push({ ok: false, method: d.method, skipped: true, error: skip });
      continue;
    }
    let r: ActionResult;
    try {
      r = await runOne(tab, d);
    } catch (e) {
      if (e instanceof BooeyError) e.results = results;
      throw e;
    }
    results.push(r);
    if (!r.ok)
      skip = r.needsInference ? "an earlier action needs inference" : "an earlier action failed";
  }
  return results;
}

async function runOne(tab: ActTab, d: ActionDraft): Promise<ActionResult> {
  let el: ResolvedRef | null = null;
  let healed: { score: number; id: RefIdentity } | null = null;
  if (d.ref !== undefined) el = tab.refs.resolve(d.ref, tab.sessionOf);
  else if (d.elementHash || d.fingerprint) {
    const found = await relocate(tab, d);
    if (!found)
      return { ok: false, method: d.method, needsInference: true, error: "element not found" };
    ({ el, healed } = found);
  }
  const target = el ? { ref: el.ref, ...el.id } : undefined;
  const heal = healed
    ? { healed: true, healMethod: "fuzzy" as const, score: healed.score, relocated: healed.id }
    : {};
  await perform(tab, d, el);
  return { ok: true, method: d.method, ...(target ? { target } : {}), ...heal };
}

/**
 * A cached identity → a ref in a fresh capture. The capture shows the daemon the
 * page, so the element found becomes a ref like any a snapshot showed.
 */
async function relocate(
  tab: ActTab,
  d: ActionDraft,
): Promise<{ el: ResolvedRef; healed: { score: number; id: RefIdentity } | null } | null> {
  const cap = await tab.capture();
  const records = nodeRecords(cap.model);
  // Twins share a hash; only a unique match is an identity.
  const exact = records.filter((r) => r.elementHash === d.elementHash);
  let rec = exact.length === 1 ? exact[0] : undefined;
  let score: number | null = null;
  if (!rec && d.fingerprint) {
    const m = fuzzyRelocate(d.fingerprint, records);
    if (m) {
      rec = m.node;
      score = m.score;
    }
  }
  if (!rec) return null;
  const id = { elementHash: rec.elementHash, fingerprint: fingerprintOf(rec) };
  tab.refs.remember(cap.model, cap.pins, [rec.index], new Map([[rec.index, id]]));
  const el = tab.refs.resolve(refOf(cap.model.nodes[rec.index]!), tab.sessionOf);
  return { el, healed: score === null ? null : { score, id } };
}

let nextGroup = 1;

/**
 * Each action's remote objects (DOM.resolveNode) go in a group of their own,
 * released when the action ends: Chrome holds them until then. A group per
 * action, so one action's release never pulls objects out from under another
 * action running on the same tab.
 */
async function perform(tab: ActTab, d: ActionDraft, el: ResolvedRef | null): Promise<void> {
  const objectGroup = `booey-${nextGroup++}`;
  const used = new Set<string | undefined>();
  const cdp: CdpCall = (method, params, sessionId) => {
    if (method !== "DOM.resolveNode") return tab.cdp(method, params, sessionId);
    used.add(sessionId);
    return tab.cdp(method, { ...params, objectGroup }, sessionId);
  };
  try {
    await dispatch(cdp, tab.actionableMs, d, el);
  } finally {
    await Promise.all(
      [...used].map((s) =>
        tab.cdp("Runtime.releaseObjectGroup", { objectGroup }, s).catch(() => {}),
      ),
    );
  }
}

function dispatch(
  cdp: CdpCall,
  waitMs: number,
  d: ActionDraft,
  el: ResolvedRef | null,
): Promise<void> {
  const arg = d.args?.[0] ?? "";
  const wait = { waitMs };
  switch (d.method) {
    case "click":
      return input.click(cdp, el!, wait);
    case "doubleClick":
      return input.click(cdp, el!, { ...wait, double: true });
    case "hover":
      return input.hover(cdp, el!, wait);
    case "fill":
      return input.fill(cdp, el!, arg);
    case "type":
      return input.typeText(cdp, el, arg);
    case "press":
      if (!arg) throw new BooeyError("BAD_REQUEST", 'press needs a key, e.g. args: ["Enter"]');
      return input.press(cdp, el, arg);
    case "scrollTo":
      return input.scrollTo(cdp, el!);
    case "selectOption":
      return input.selectOption(cdp, el!, arg);
  }
}
