// Queries over the world since a mark (docs/design.md §5): settle after
// an action, and the invariant "leave the person's windows as you found them".
// Pure functions of (world, mark, facts since the mark): the unit tests drive
// them with recorded facts, no browser.

import type { Fact, TabId, WindowId } from "./facts.ts";
import type { Stamp, Test } from "./log.ts";
import type { World } from "./world.ts";

export interface SettleOpts {
  /** The step navigates by itself (goto, reload): wait for its commit. */
  expectNav: boolean;
  /** How long a navigation the page asked for may take to commit. */
  graceMs: number;
  /** No request (started since the mark) in flight for this long. */
  quietMs: number;
}

export interface Settled {
  navigated?: string;
  /** Requests that started since the mark. */
  requests: number;
  /** false: the cap ran out first (the caller's deadline). */
  quiet: boolean;
  dialog?: string;
  /** The page opened a file chooser (intercepted; no native dialog). */
  fileChooser?: string;
}

export const SETTLE: SettleOpts = { expectNav: false, graceMs: 150, quietMs: 100 };

/**
 * The settle test for `until`. `marked` is the mark and when it was taken (the
 * grace for a navigation counts from there).
 */
export function settled(world: World, tab: TabId, marked: Stamp, o: SettleOpts): Test<Settled> {
  return () => {
    const t = world.tabs.get(tab);
    if (!t) return { requests: 0, quiet: true };
    const p = t.page;
    const now = Date.now();
    let requests = 0;
    let open = 0;
    for (const r of p.requests.values()) {
      if (r.started <= marked.seq) continue;
      requests++;
      if (r.ended === undefined) open++;
    }
    const receipt = (): Settled => ({
      ...(p.committed > marked.seq ? { navigated: p.url } : {}),
      requests,
      quiet: true,
      ...(p.dialog && p.dialog.seq > marked.seq
        ? { dialog: `${p.dialog.type}: ${p.dialog.message}` }
        : {}),
      ...(p.fileChooser && p.fileChooser.seq > marked.seq
        ? { fileChooser: p.fileChooser.mode }
        : {}),
    });
    // An open dialog blocks the page: nothing more will happen until it closes.
    if (p.dialog) return receipt();
    const navPending = o.expectNav || p.navAsked > marked.seq;
    if (navPending && p.committed <= marked.seq) {
      const left = marked.at + (o.expectNav ? Number.POSITIVE_INFINITY : o.graceMs) - now;
      if (left > 0) return { recheckInMs: Math.min(left, 1000) };
    }
    if (p.loading) return undefined;
    if (open > 0) return undefined;
    const since = Math.max(p.netAt.at, p.loadEnded.at, marked.at);
    const left = since + o.quietMs - now;
    return left > 0 ? { recheckInMs: left } : receipt();
  };
}

export interface Repair {
  /** chrome.tabs.update(tab, {active:true}) */
  activate?: TabId;
  /** chrome.windows.update(window, {focused:true}) */
  focus?: WindowId;
  /** What happened, for the receipt. */
  note: string;
}

/**
 * The changes a step made to what the person sees, and how to undo each. Only
 * changes that land on booey's own tabs and windows count (a tab or popup an
 * agent's page opened, the agent window coming forward): the person switching
 * tabs meanwhile is theirs. Anything booey asked for is exempt.
 *
 * Window focus is given back only when a Chrome window had it at the mark: when
 * the person was in another app, giving focus to a Chrome window would itself
 * bring Chrome to the front (measured, docs/design.md §2), so that is only reported.
 */
export function repairs(
  world: World,
  before: { focused: WindowId | null; active: Map<WindowId, TabId> },
  since: readonly Fact[],
): Repair[] {
  const asked = { tabs: new Set<TabId>(), windows: new Set<WindowId>() };
  for (const f of since) {
    if (f.k !== "asked") continue;
    if (f.tab !== undefined) asked.tabs.add(f.tab);
    if (f.window !== undefined) asked.windows.add(f.window);
  }
  const ours = (tab: TabId | undefined) => tab !== undefined && world.tabs.get(tab)?.owned === true;
  const now = world.view();
  const out: Repair[] = [];
  for (const [window, was] of before.active) {
    const is = now.active.get(window);
    if (is === undefined || is === was || !ours(is) || asked.tabs.has(is) || ours(was)) continue;
    if (!world.tabs.has(was)) continue;
    out.push({
      activate: was,
      note: `a page opened ${world.tabs.get(is)?.url || "a tab"} in front of the person's tab; switched back`,
    });
  }
  const came = now.focused;
  if (came !== before.focused && came !== null && !asked.windows.has(came)) {
    const agentWindow = came === world.agentWindow || ours(now.active.get(came));
    if (agentWindow) {
      if (before.focused !== null && world.windows.has(before.focused))
        out.push({ focus: before.focused, note: "an agent window took focus; gave it back" });
      else
        out.push({
          note: "an agent window came to the front while the person was in another app (left as is)",
        });
    }
  }
  return out;
}
