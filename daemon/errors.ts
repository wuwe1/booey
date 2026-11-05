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
  AMBIGUOUS_BROWSER: { http: 400, retriable: false }, // selector omitted with >1, or matched several
  NOT_FOUND: { http: 404, retriable: false }, //         unknown path; a snapshot scope not on the page
  UNKNOWN_BROWSER: { http: 404, retriable: false },
  TAB_NOT_FOUND: { http: 404, retriable: false }, //     no tab with that id
  UNKNOWN_REF: { http: 404, retriable: false }, //       malformed, or never shown for this tab
  TAB_NOT_ATTACHED: { http: 409, retriable: false }, //  /send or subscribe before /attach
  TAB_DETACHED: { http: 409, retriable: true }, //       debugger taken away mid-command
  STALE_REF: { http: 409, retriable: false }, //         its document is gone, or its node is
  NOT_INTERACTABLE: { http: 409, retriable: true }, //   no box / covered (the message names the cover)
  DEBUGGER_BUSY: { http: 409, retriable: false }, //     another debugger (DevTools) holds the tab
  CDP_ERROR: { http: 422, retriable: false }, //         Chrome refused the command
  INTERNAL: { http: 500, retriable: false },
  NO_BROWSER: { http: 503, retriable: true },
  EXT_NOT_READY: { http: 503, retriable: true }, //      connected, no hello yet
  EXT_DISCONNECTED: { http: 503, retriable: true }, //   the browser went away mid-command
  TIMEOUT: { http: 504, retriable: true }, //            a command got no answer in its budget
} as const satisfies Record<string, { http: number; retriable: boolean }>;

export type ErrorCode = keyof typeof ERRORS;

/** The HTTP error envelope. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  retriable: boolean;
  /** /act: the actions that ran before the one that failed. */
  results?: unknown[];
}

export class BooeyError extends Error {
  readonly code: ErrorCode;
  /** /act sets it to what ran before the failure; it rides the error body. */
  results?: unknown[];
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
    };
  }
}

/** Chrome refused a CDP call (as opposed to the relay failing). */
export function isCdpRefusal(e: unknown): e is BooeyError {
  return e instanceof BooeyError && e.code === "CDP_ERROR";
}

const BY_KIND: Record<ExtErr["kind"], ErrorCode> = {
  no_tab: "TAB_NOT_FOUND",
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
