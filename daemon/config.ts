// Shared daemon constants. See ../docs/SPEC.md for the protocol contract. The
// wire constants (PROTOCOL_VERSION, DEFAULT_PORT) live in wire.ts; the lane
// classification lives in sched.ts.

import { BooeyError } from "./errors.ts";
import type { WireFilter } from "./wire.ts";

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
export const NO_DATA_TIMEOUT_MS = 60_000; // close a conn that goes silent this long
export const EVENT_CACHE_CAP = envNum("BOOEY_EVENT_CACHE_CAP", 1000); // per-(browser,tab) ring capacity
export const MAX_INFLIGHT_PER_TAB = 8; // cap on concurrent unordered commands per tab
/**
 * How long a disconnected browser's state (tabs, handles, attachments, refs,
 * event logs) waits for the same browser id to reconnect. An MV3 service worker
 * that died is woken by an alarm (30s floor) and then backs off, so this covers
 * a full restart with room to spare.
 */
export const BROWSER_GRACE_MS = envNum("BOOEY_BROWSER_GRACE_MS", 120_000);
/** How long a pointer action waits for its element to get a box and come uncovered before NOT_INTERACTABLE. */
export const ACTIONABLE_MS = envNum("BOOEY_ACTIONABLE_MS", 2_000);
/** A /run within this long of the daemon's start waits for the first browser to connect... */
export const FIRST_BROWSER_WINDOW_MS = 30_000;
/** ...for up to this long, then runs (and fails NO_BROWSER if still none). */
export const FIRST_BROWSER_MS = envNum("BOOEY_FIRST_BROWSER_MS", 20_000);
/** How long another caller's ordered command waits for a tab a run holds, then TAB_BUSY. */
export const LEASE_WAIT_MS = envNum("BOOEY_LEASE_WAIT_MS", 10_000);

// ---- /run budgets ----

export const RUN_TIMEOUT_MS = 60_000; // the whole run
export const RUN_MAX_OUT = 30_000; // characters of the whole transcript
export const READ_MAX = 4_000; // characters of one get / eval value
export const WAIT_TIMEOUT_MS = 10_000; // one `wait`, and `open` waiting for load
export const EVENTS_WAIT_MAX_MS = 30_000; // the longest a GET /events?wait= parks

/**
 * After an action: wait up to navGraceMs for a navigation to start, then for its
 * load, then for quietMs with no request in flight; all within capMs.
 */
export const SETTLE = { capMs: 5_000, quietMs: 100, navGraceMs: 150 };

// ---- event subscriptions ----
//
// A selector is "Domain.method" or "Domain.*". Two levels come out of the same
// list and both matter, and the daemon owns both:
//   - the DOMAINS to enable (domainsOf), which decides what Chrome bothers to
//     generate; the daemon sends the `X.enable` calls in `attach.setup`
//   - the METHODS to forward (compileFilter), which decides what crosses the
//     SW → daemon wire; the extension only runs the compiled filter
//
// Every attachment carries BASE_EVENTS; a caller can only add to them
// (`events +console`). Settle, refs, dialogs and the request log read these, so a
// subscription can never leave them blind. Runtime stays off unless asked for:
// it exists to deliver every console.log with object previews, and
// Runtime.evaluate is a command that does not need it.

/**
 * On every attachment and every out-of-process frame session, whatever the
 * caller adds. Network.dataReceived is left out on purpose: it fires per data
 * chunk, is the largest source of event volume, and nothing reads it.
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

const BASE = new Set(BASE_EVENTS);

/** Named extras for `events +name`. The extension never sees a name. */
export const EVENT_PRESETS: Record<string, string[]> = {
  console: ["Runtime.consoleAPICalled", "Runtime.exceptionThrown"],
  // Enabling DOM without calling DOM.getDocument is cheap: CDP only reports
  // child-node mutations for nodes it has handed out, so this is documentUpdated.
  dom: ["DOM.documentUpdated"],
  ws: [
    "Network.webSocketCreated",
    "Network.webSocketClosed",
    "Network.webSocketFrameReceived",
    "Network.webSocketFrameSent",
  ],
};

const SELECTOR_RE = /^[A-Za-z][A-Za-z0-9]*\.(\*|[A-Za-z][A-Za-z0-9]*)$/;

/**
 * One preset name or selector → the selectors it stands for, or why it is
 * neither. A typo'd selector that quietly matched nothing would look exactly
 * like "the page did nothing", so anything unrecognized is an error.
 */
export function expandSelector(raw: unknown): string[] | string {
  if (typeof raw !== "string" || !raw) return `bad event selector: ${JSON.stringify(raw)}`;
  const preset = EVENT_PRESETS[raw];
  if (preset) return preset;
  if (SELECTOR_RE.test(raw)) return [raw];
  return `bad event selector ${JSON.stringify(raw)}; want "Domain.method", "Domain.*", or a preset (${Object.keys(EVENT_PRESETS).join(" / ")})`;
}

/** Whether `-sel` would take away a base event, which nothing may. */
export function isBaseSelector(sel: string): boolean {
  if (BASE.has(sel)) return true;
  const domain = sel.endsWith(".*") ? sel.slice(0, -2) : null;
  return domain !== null && BASE_EVENTS.some((b) => b.startsWith(`${domain}.`));
}

/**
 * Extras (selectors or preset names) → the sorted, de-duplicated selector list
 * in force: BASE_EVENTS plus the extras.
 * @throws BAD_REQUEST on anything unrecognized
 */
export function expandEventSelectors(extra: unknown): string[] {
  if (extra != null && !Array.isArray(extra))
    throw new BooeyError("BAD_REQUEST", "events must be an array of selectors or preset names");
  const out = new Set<string>(BASE_EVENTS);
  for (const raw of (extra as unknown[] | null) ?? []) {
    const sels = expandSelector(raw);
    if (typeof sels === "string") throw new BooeyError("BAD_REQUEST", sels);
    for (const sel of sels) out.add(sel);
  }
  return [...out].sort();
}

/** The selectors in force minus the base: what the caller added. */
export function extrasOf(selectors: readonly string[]): string[] {
  return selectors.filter((s) => !BASE.has(s));
}

/** Expanded selectors → the filter the extension runs on every event. */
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

/**
 * Domains that deliver events without an enable call. `Target.enable` does not
 * exist (-32601); Target events come from Target.setAutoAttach. Enabling it would
 * put a permanent entry in `failed`, whose whole job is to flag a typo'd domain.
 */
const NO_ENABLE_DOMAINS: ReadonlySet<string> = new Set(["Target"]);

/** Expanded selectors → the CDP domains the daemon enables for them. */
export function domainsOf(selectors: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const sel of selectors) {
    const domain = sel.slice(0, sel.indexOf("."));
    if (!NO_ENABLE_DOMAINS.has(domain)) out.add(domain);
  }
  return out;
}
