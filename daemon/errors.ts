// One table of every failure the daemon reports. Status numbers live here and
// nowhere else: a BooeyError takes its HTTP status and `retriable` from its code,
// so a status and a code cannot disagree. Every failure is non-2xx.
//
// The response keeps `error` a readable string; `code` and `retriable` sit next
// to it. A caller that prints `json.error` gets a sentence, and a caller that
// branches does it on `code`, never on the message (messages get reworded).

import type { ExtErr } from "./wire.ts";

export const ERRORS = {
  BAD_REQUEST: { http: 400, retriable: false }, //       malformed body, selector, regex, action
  BAD_SCRIPT: { http: 400, retriable: false }, //        /run: parse or static check failed; nothing ran
  AMBIGUOUS_BROWSER: { http: 400, retriable: false }, // selector omitted with >1, or matched several
  AMBIGUOUS_TAB: { http: 400, retriable: false }, //     `tab /re/` matched several tabs
  NOT_FOUND: { http: 404, retriable: false }, //         unknown path; a snapshot scope not on the page
  UNKNOWN_BROWSER: { http: 404, retriable: false },
  UNKNOWN_TAB: { http: 404, retriable: false }, //       no tab with that id or handle (or it closed)
  UNKNOWN_REF: { http: 404, retriable: false }, //       malformed, or never shown for this tab
  TAB_DETACHED: { http: 409, retriable: true }, //       debugger taken away mid-command
  STALE_REF: { http: 409, retriable: false }, //         its document is gone, or its node is
  NOT_INTERACTABLE: { http: 409, retriable: true }, //   no box / covered (the message names the cover)
  TAB_BUSY: { http: 409, retriable: true }, //           another run holds the tab (sched.ts lease)
  DEBUGGER_BUSY: { http: 409, retriable: false }, //     another debugger (DevTools) holds the tab
  NO_DIALOG: { http: 409, retriable: false }, //         `dialog` with no JS dialog open
  DIALOG_OPEN: { http: 409, retriable: true }, //        a JS dialog blocks the page; answer it, then retry
  CDP_ERROR: { http: 422, retriable: false }, //         Chrome refused the command
  PAGE_ERROR: { http: 422, retriable: false }, //        `eval` threw in the page
  INTERNAL: { http: 500, retriable: false },
  NAV_FAILED: { http: 502, retriable: true }, //         goto / open: Chrome answered net::ERR_*
  NO_BROWSER: { http: 503, retriable: true },
  EXT_DISCONNECTED: { http: 503, retriable: true }, //   the browser's link is down (it may come back)
  TIMEOUT: { http: 504, retriable: true }, //            a command got no answer in its budget
  WAIT_TIMEOUT: { http: 504, retriable: true }, //       a `wait` condition was not reached in time
} as const satisfies Record<string, { http: number; retriable: boolean }>;

export type ErrorCode = keyof typeof ERRORS;

/** The HTTP error envelope. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  retriable: boolean;
  /** /act: the actions that ran before the one that failed. */
  results?: unknown[];
  /** BAD_SCRIPT: every problem found, with where. */
  errors?: { line: number; col: number; message: string }[];
}

export class BooeyError extends Error {
  readonly code: ErrorCode;
  /** /act sets it to what ran before the failure; it rides the error body. */
  results?: unknown[];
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
      ...(this.results ? { results: this.results } : {}),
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
};

/**
 * An extension error as a daemon error. The kind decides; Chrome's text is only
 * carried along. `what` names the command for the message ("Page.reload: ...").
 */
export function fromExtErr(e: ExtErr, what?: string): BooeyError {
  return new BooeyError(BY_KIND[e.kind], what ? `${what}: ${e.message}` : e.message);
}
