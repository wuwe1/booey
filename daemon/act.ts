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
import type { Captured } from "./ext-conn.ts";
import { type HttpError, httpError } from "./http-error.ts";
import { type CdpCall, CdpRefused } from "./page/capture.ts";
import * as input from "./page/input.ts";
import { type RefIdentity, type RefTable, type ResolvedRef, refOf } from "./page/refs.ts";
import { fingerprintOf, fuzzyRelocate, nodeRecords } from "./page-model.ts";

/** What L3 needs from one tab. */
export interface ActTab {
  tabId: number;
  attached(): boolean;
  cdp: CdpCall;
  refs: RefTable;
  sessionOf(targetId: string): string | null;
  /** A fresh capture of the whole page; null when Chrome refused it. */
  capture(): Promise<Captured | null>;
  /** How long a pointer action waits for its element to become hittable. */
  actionableMs: number;
}

/** Methods that act on nothing in particular when no element is named. */
const ELEMENTLESS = new Set(["press", "type"]);

/**
 * Runs the actions in order and stops at the first that does not succeed; every
 * later action is answered `skipped`. A thrown error (a ref that fails closed,
 * NOT_INTERACTABLE, a detached tab) ends the request with its own status; it
 * carries `results` for the actions that ran before it.
 */
export async function act(tab: ActTab, drafts: ActionDraft[]): Promise<ActionResult[]> {
  const unknown = drafts.find((d) => !(ACTION_METHODS as readonly string[]).includes(d?.method));
  if (unknown) throw httpError(400, `unknown action method ${JSON.stringify(unknown?.method)}`);
  const unnamed = drafts.find(
    (d) => d.ref === undefined && !d.elementHash && !d.fingerprint && !ELEMENTLESS.has(d.method),
  );
  if (unnamed) throw httpError(400, `${unnamed.method} needs a ref (or a cached elementHash)`);
  if (!tab.attached())
    throw httpError(409, `tab ${tab.tabId} not attached`, { code: "TAB_NOT_ATTACHED" });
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
      if ((e as HttpError).httpCode)
        (e as HttpError & { results?: ActionResult[] }).results = results;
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
  try {
    await perform(tab, d, el);
  } catch (e) {
    if (!(e instanceof CdpRefused)) throw e;
    return {
      ok: false,
      method: d.method,
      ...(target ? { target } : {}),
      ...heal,
      error: e.message,
    };
  }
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
  if (!cap) return null;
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

function perform(tab: ActTab, d: ActionDraft, el: ResolvedRef | null): Promise<void> {
  const arg = d.args?.[0] ?? "";
  const wait = { waitMs: tab.actionableMs };
  switch (d.method) {
    case "click":
      return input.click(tab.cdp, el!, wait);
    case "doubleClick":
      return input.click(tab.cdp, el!, { ...wait, double: true });
    case "hover":
      return input.hover(tab.cdp, el!, wait);
    case "fill":
      return input.fill(tab.cdp, el!, arg);
    case "type":
      return input.typeText(tab.cdp, el, arg);
    case "press":
      if (!arg) throw httpError(400, 'press needs a key, e.g. args: ["Enter"]');
      return input.press(tab.cdp, el, arg);
    case "scrollTo":
      return input.scrollTo(tab.cdp, el!);
    case "selectOption":
      return input.selectOption(tab.cdp, el!, arg);
  }
}
