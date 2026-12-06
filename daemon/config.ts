// The daemon's constants. The wire's (PROTOCOL_VERSION, DEFAULT_PORT) live in
// wire.ts; the CDP method tables in methods.ts.

import { RECONNECT_MAX_MS, type WireFilter } from "./wire.ts";

/**
 * Parse a positive-finite number from the environment, falling back
 * on anything malformed. A bad value here is worse than no value: NaN would make
 * every command time out instantly, Infinity would make none of them ever time
 * out. Same defensive shape browser-use uses for BROWSER_USE_CDP_TIMEOUT_S.
 * @param name @param fallback
 */
function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(
      `[booey] ignoring ${name}=${JSON.stringify(raw)} (not a positive finite number); using ${fallback}`,
    );
    return fallback;
  }
  return n;
}

export const CMD_TIMEOUT_MS = envNum("BOOEY_CMD_TIMEOUT_MS", 30_000); // per-command in-flight timeout
export const HEARTBEAT_MS = 25_000; // daemon→ext ping cadence (keeps MV3 SW alive)
/** How long a pointer action waits for its element to get a box and come uncovered before NOT_INTERACTABLE. */
export const ACTIONABLE_MS = envNum("BOOEY_ACTIONABLE_MS", 2_000);
/** How long another caller's run waits for a tab a run or a lease holds, then TAB_BUSY. */
export const LEASE_WAIT_MS = envNum("BOOEY_LEASE_WAIT_MS", 10_000);
/**
 * How long a run waits for its browser to (re)connect, then NO_BROWSER. One
 * redial of the extension and a margin: a daemon a caller just started, or one
 * whose browser's worker just restarted, is not refused in the gap.
 */
/**
 * How long the daemon lives with no request in flight and no lease (a connected
 * browser alone does not keep it): the next caller starts it again.
 */
export const IDLE_EXIT_MS = envNum("BOOEY_IDLE_EXIT_MS", 30 * 60_000);
export const BROWSER_WAIT_MS = envNum("BOOEY_BROWSER_WAIT_MS", RECONNECT_MAX_MS + 1_000);

// ---- /run budgets ----

export const READ_MAX = 4_000; // characters of one value shown in the transcript
export const WAIT_TIMEOUT_MS = 10_000; // `open` waiting for its load

/**
 * After an action: wait up to navGraceMs for a navigation to start, then for its
 * load, then for quietMs with no request in flight; all within capMs.
 */
export const SETTLE = { capMs: 5_000, quietMs: 100, navGraceMs: 150 };

// ---- event subscriptions ----
//
// The daemon decides which events cross the SW → daemon wire; the extension only
// runs the compiled filter. Every attachment carries BASE_EVENTS: the fact log,
// settle, refs, dialogs and the request record read them. Runtime stays off:
// Runtime.evaluate is a command and does not need the domain.

/**
 * On every attachment and every out-of-process frame session.
 * Network.dataReceived is left out on purpose: it fires per data chunk, is the
 * largest source of event volume, and nothing reads it.
 */
export const BASE_EVENTS: readonly string[] = [
  "Network.loadingFailed",
  "Network.loadingFinished",
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Page.domContentEventFired",
  "Page.frameNavigated",
  "Page.frameRequestedNavigation",
  "Page.frameStartedLoading",
  "Page.frameStoppedLoading",
  "Page.javascriptDialogClosed",
  "Page.javascriptDialogOpening",
  "Page.loadEventFired",
  "Page.navigatedWithinDocument",
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.targetInfoChanged",
];

/** Selectors ("Domain.method" or "Domain.*") → the filter the extension runs on every event. */
export function compileFilter(selectors: readonly string[]): WireFilter {
  const exact: string[] = [];
  const wild: string[] = [];
  for (const sel of selectors) {
    const dot = sel.indexOf(".");
    if (sel.slice(dot + 1) === "*") wild.push(sel.slice(0, dot));
    else exact.push(sel);
  }
  return { exact, wild };
}
