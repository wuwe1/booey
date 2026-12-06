// One table of every failure the daemon reports. Status numbers live here and
// nowhere else: a BooeyError takes its HTTP status and `retriable` from its code,
// so a status and a code cannot disagree. Every failure is non-2xx.
//
// The response keeps `error` a readable string; `code` and `retriable` sit next
// to it. A caller that prints `json.error` gets a sentence, and a caller that
// branches does it on `code`, never on the message (messages get reworded).
//
// `when` is the SPEC's error table: scripts/gen-spec.mjs writes it into
// docs/SPEC.md, and `npm run gen:check` fails when the two differ.

import type { ExtErr } from "./wire.ts";

export const ERRORS = {
  BAD_REQUEST: {
    http: 400,
    retriable: false,
    when: "a malformed body or query: bad JSON, not exactly one of `script` and `steps`, a bad `/events` filter regex, cursor or `wait`; `shot` of an element in a cross-site frame",
  },
  BAD_SCRIPT: {
    http: 400,
    retriable: false,
    when: "`/run`: the script or steps did not parse, or a tab-scoped step has no current tab; nothing ran; `errors: [{line, col, message}]`",
  },
  AMBIGUOUS_BROWSER: {
    http: 400,
    retriable: false,
    when: "no `browser` given and more than one is connected, or the selector matched several",
  },
  AMBIGUOUS_TAB: { http: 400, retriable: false, when: "`tab /re/` matched several tabs" },
  AMBIGUOUS_MATCH: {
    http: 400,
    retriable: false,
    when: "an action's `--find` matched several elements, or (v5) its `$N` names a `find` that did; the message lists them with their refs (now usable)",
  },
  NOT_FOUND: {
    http: 404,
    retriable: false,
    when: "an unknown route; a `snap` scope not on the page; `back`/`forward` with no such history entry; `net body` of a request never seen; `cdp --frame` of a frame no snapshot showed, or whose session is gone",
  },
  UNKNOWN_BROWSER: { http: 404, retriable: false, when: "the selector matched no browser" },
  UNKNOWN_TAB: {
    http: 404,
    retriable: false,
    when: "no tab with that handle or id, or it closed; `tab /re/` matched none (without `--open`)",
  },
  UNKNOWN_REF: {
    http: 404,
    retriable: false,
    when: "a malformed ref, or one no snapshot of this tab showed",
  },
  NO_MATCH: {
    http: 404,
    retriable: true,
    when: "an action's `--find` matched no visible interactive element, or (v5) its `$N` names a `find` that matched none (it may not be rendered yet)",
  },
  TAB_DETACHED: {
    http: 409,
    retriable: true,
    when: "the debugger went away mid-command (DevTools opened on the tab, or it closed)",
  },
  STALE_REF: {
    http: 409,
    retriable: false,
    when: "the ref's document is gone (its frame navigated), or its node is",
  },
  NOT_INTERACTABLE: {
    http: 409,
    retriable: true,
    when: "the element has no box or something covers it (the message names the cover), `select` found no such option, or `shot <ref>` found no box",
  },
  TAB_BUSY: {
    http: 409,
    retriable: true,
    when: "another run held the tab past `BOOEY_LEASE_WAIT_MS`",
  },
  DEBUGGER_BUSY: {
    http: 409,
    retriable: false,
    when: "Chrome refused the attach, and the session is not this extension's",
  },
  NO_DIALOG: { http: 409, retriable: false, when: "`dialog` with no JS dialog open" },
  DIALOG_OPEN: {
    http: 409,
    retriable: true,
    when: "a JS dialog blocks the page and the command needs the page; the message names the dialog; answer it, then retry",
  },
  CDP_ERROR: {
    http: 422,
    retriable: false,
    when: "Chrome refused the command; the message is Chrome's reason",
  },
  PAGE_ERROR: {
    http: 422,
    retriable: false,
    when: "`eval` threw in the page; the message is the exception text",
  },
  UNKNOWN_LEASE: {
    http: 404,
    retriable: false,
    when: "v5: the lease was released, ran out its TTL with no run, or belongs to an earlier daemon process",
  },
  DAEMON_RESTARTED: {
    http: 409,
    retriable: false,
    when: "v5: a cursor (`since`) from an earlier daemon process; its tabs and leases are gone too",
  },
  CANCELLED: {
    http: 409,
    retriable: false,
    when: "v5: the caller closed the request; the run stopped at a line boundary, never mid-dispatch",
  },
  EXPECT_FAILED: {
    http: 422,
    retriable: false,
    when: "v5 `expect`: the predicate did not hold (a value at once, a state or an event within its window); the message says what was expected, the window, and the closest thing seen",
  },
  PAUSED: {
    http: 423,
    retriable: false,
    when: "v5: the person paused booey in this browser (popup); nothing runs until they resume it",
  },
  STOPPED: {
    http: 409,
    retriable: false,
    when: "v5: the person stopped booey on this tab (popup) while the step ran",
  },
  INTERNAL: { http: 500, retriable: false, when: "a daemon bug" },
  NAV_FAILED: { http: 502, retriable: true, when: "`goto`: Chrome answered `net::ERR_*`" },
  NO_BROWSER: {
    http: 503,
    retriable: true,
    when: "no browser is connected (the message says to load the extension)",
  },
  EXT_DISCONNECTED: {
    http: 503,
    retriable: true,
    when: "the browser's link is down, mid-command or while it reconnects",
  },
  TIMEOUT: {
    http: 504,
    retriable: true,
    when: "a command got no answer within its budget, or the run went over `timeoutMs`",
  },
  WAIT_TIMEOUT: {
    http: 504,
    retriable: true,
    when: "`wait`: the condition was not reached within `--timeout`",
  },
} as const satisfies Record<string, { http: number; retriable: boolean; when: string }>;

export type ErrorCode = keyof typeof ERRORS;

/** The HTTP error envelope. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  retriable: boolean;
  /** BAD_SCRIPT: every problem found, with where. */
  errors?: { line: number; col: number; message: string }[];
}

export class BooeyError extends Error {
  readonly code: ErrorCode;
  /** BAD_SCRIPT sets it; it rides the error body. */
  errors?: ErrorBody["errors"];
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "BooeyError";
    this.code = code;
  }
  get http(): number {
    return ERRORS[this.code].http;
  }
  get retriable(): boolean {
    return ERRORS[this.code].retriable;
  }
  body(): ErrorBody {
    return {
      error: this.message,
      code: this.code,
      retriable: this.retriable,
      ...(this.errors ? { errors: this.errors } : {}),
    };
  }
}

/** Chrome refused a CDP call (as opposed to the relay failing). */
export function isCdpRefusal(e: unknown): e is BooeyError {
  return e instanceof BooeyError && e.code === "CDP_ERROR";
}

const BY_KIND: Record<ExtErr["kind"], ErrorCode> = {
  no_tab: "UNKNOWN_TAB",
  not_attached: "TAB_DETACHED",
  debugger_busy: "DEBUGGER_BUSY",
  no_session: "CDP_ERROR",
  cdp: "CDP_ERROR",
  chrome: "CDP_ERROR",
  paused: "PAUSED",
};

/**
 * An extension error as a daemon error. The kind decides; Chrome's text is only
 * carried along. `what` names the command for the message ("Page.reload: ...").
 */
export function fromExtErr(e: ExtErr, what?: string): BooeyError {
  return new BooeyError(BY_KIND[e.kind], what ? `${what}: ${e.message}` : e.message);
}
