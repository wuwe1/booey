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
/** How long /act waits for an element to get a box and come uncovered before NOT_INTERACTABLE. */
export const ACTIONABLE_MS = envNum("BOOEY_ACTIONABLE_MS", 2_000);

// ---- event subscriptions ----
//
// A selector is "Domain.method" or "Domain.*". Two levels come out of the same
// list and both matter, and the daemon owns both:
//   - the DOMAINS to enable (domainsOf), which decides what Chrome bothers to
//     generate; the daemon sends the `X.enable` calls in `attach.setup`
//   - the METHODS to forward (compileFilter), which decides what crosses the
//     SW → daemon wire; the extension only runs the compiled filter
//
// v3 and earlier enabled Network + Runtime + Page on every attach and forwarded
// every event. Runtime was the expensive one: it exists to deliver
// Runtime.consoleAPICalled (every console.log on the page, with object previews)
// and nothing in this project ever read it. Runtime.evaluate is a command and
// does not need the domain enabled.

/** Named recipes, so callers don't reach for "Domain.*". */
export const EVENT_PRESETS: Record<string, string[]> = {
  // Page lifecycle. Cheap, and the basis for knowing when a tab moved.
  nav: [
    "Page.frameNavigated",
    "Page.loadEventFired",
    "Page.domContentEventFired",
    "Page.javascriptDialogOpening",
  ],
  // Exactly the four the CLI's request aggregator consumes. Deliberately omits
  // Network.dataReceived, which fires per data chunk and is the single largest
  // source of event volume with no consumer.
  net: [
    "Network.requestWillBeSent",
    "Network.responseReceived",
    "Network.loadingFinished",
    "Network.loadingFailed",
  ],
  console: ["Runtime.consoleAPICalled", "Runtime.exceptionThrown"],
  // Document-level structure changes. Enabling DOM without calling
  // DOM.getDocument is cheap: CDP only reports child-node mutations for nodes it
  // has already handed out, so in practice this is just documentUpdated.
  dom: ["DOM.documentUpdated"],
  // Needed to maintain a session pool; attach({sessions:true}) adds it for you.
  targets: ["Target.attachedToTarget", "Target.detachedFromTarget", "Target.targetInfoChanged"],
};

/**
 * Events that mean "whatever you knew about this page's structure may be stale".
 *
 * Each one bumps the tab's revision (see Tab in state.ts). A caller compares the
 * revision before and after an action; different means the page moved under it.
 *
 * Fidelity scales with the subscription: `nav` (the default) catches navigation
 * and load, `dom` adds document swaps. An unsubscribed event cannot bump
 * anything — the extension drops it before the daemon ever sees it — so a caller
 * that needs document-level precision has to ask for `dom`.
 *
 * Deliberately conservative: Page.frameNavigated fires for subframes too, and we
 * count those. A false "changed" costs one re-read; a false "unchanged" costs a
 * click on the wrong element.
 */
export const DIRTY_EVENT_METHODS = new Set([
  "DOM.documentUpdated",
  "Page.domContentEventFired",
  "Page.frameNavigated",
  "Page.loadEventFired",
  "Page.navigatedWithinDocument",
]);

/** What `attach` subscribes to when the caller says nothing. */
export const DEFAULT_EVENTS = ["nav"];

/**
 * In every subscription, whatever the caller asked for. A ref is pinned to its
 * frame's document (page/refs.ts), and this event is how the daemon learns the
 * document changed; without it a stale ref could not fail closed for free.
 */
export const REQUIRED_EVENTS = ["Page.frameNavigated"];

const SELECTOR_RE = /^[A-Za-z][A-Za-z0-9]*\.(\*|[A-Za-z][A-Za-z0-9]*)$/;

/**
 * Resolve preset names and validate selectors. Returns a sorted, de-duplicated
 * list that always holds REQUIRED_EVENTS. Throws on anything unrecognized rather
 * than silently subscribing to nothing — a typo'd selector that quietly matches
 * no events is the worst possible failure here, because it looks exactly like
 * "the page did nothing".
 * @param input
 * @returns {string[]}
 */
export function expandEventSelectors(input: unknown): string[] {
  if (input == null) return expandEventSelectors(DEFAULT_EVENTS);
  if (!Array.isArray(input))
    throw new BooeyError("BAD_REQUEST", "events must be an array of selectors or preset names");
  const out = new Set<string>(REQUIRED_EVENTS);
  for (const raw of input) {
    if (typeof raw !== "string" || !raw)
      throw new BooeyError("BAD_REQUEST", `bad event selector: ${JSON.stringify(raw)}`);
    const preset = EVENT_PRESETS[raw];
    if (preset) {
      for (const sel of preset) out.add(sel);
      continue;
    }
    if (!SELECTOR_RE.test(raw)) {
      throw new BooeyError(
        "BAD_REQUEST",
        `bad event selector ${JSON.stringify(raw)} — want "Domain.method", "Domain.*", or a preset (${Object.keys(EVENT_PRESETS).join(" / ")})`,
      );
    }
    out.add(raw);
  }
  return [...out].sort();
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
