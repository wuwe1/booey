// The /run command vocabulary. A script (text) and `steps` (JSON) both become
// Step[]: commands.ts holds the grammar of each command, parse.ts turns text
// into steps and steps back into text, exec.ts runs them.

import type { ErrorBody } from "../errors.ts";
import type { NetRecord } from "../events.ts";
import type { Fingerprint, Ref } from "../page/refs.ts";
import type { SettleReceipt } from "../page/settle.ts";

/**
 * A tab's daemon-issued address: unique across browsers, alive as long as the
 * tab and the daemon. Defined here, not in state.ts, so the client's types
 * never reach the `ws` types.
 */
export type TabHandle = `t${number}`;

/**
 * A step reference: `$3` is the result of the script's third step (v5). The
 * script's `$_` (the previous step) is written as its number when parsed, so a
 * parsed Step only ever holds this form.
 */
export type StepRef = `$${number}`;

/** An action's settle: a cap in ms, or false for `--no-settle`. Absent: the default cap. */
export type SettleFlags = { settle?: number | false };

/** `wait`'s condition: exactly one. `url` and `response` are regex sources. */
export type WaitCond =
  | { ms: number }
  | { idle: true }
  | { text: string }
  | { gone: string }
  | { url: string }
  | { ref: Ref }
  | { response: string };

/**
 * An action's element: a ref a snapshot showed, or `find` (with `role`), the
 * one element `find` would list. Exactly one of `ref` and `find`; the grammar
 * checks it (`targetStep` in commands.ts). Flat, not a union, so the grammar's
 * `Omit<Step, "cmd">` keeps every field.
 */
export interface Target {
  ref?: Ref | StepRef;
  find?: string;
  role?: string;
}

export type Step =
  | { cmd: "browsers" }
  | { cmd: "tabs"; browser?: string }
  | { cmd: "tab"; tab?: TabHandle; url?: string; open?: string; browser?: string }
  | { cmd: "open"; url: string; browser?: string; wait?: false }
  | { cmd: "close"; tab?: TabHandle }
  | { cmd: "activate"; tab?: TabHandle; focus?: boolean }
  | ({ cmd: "goto"; url: string } & SettleFlags)
  | ({ cmd: "back" } & SettleFlags)
  | ({ cmd: "forward" } & SettleFlags)
  | ({ cmd: "reload" } & SettleFlags)
  | {
      cmd: "snap";
      ref?: Ref;
      all?: boolean;
      chars?: number;
      new?: boolean;
      interactive?: boolean;
      fp?: boolean;
      ax?: boolean;
    }
  | { cmd: "find"; text: string; role?: string; chars?: number }
  | {
      cmd: "get";
      what: "text" | "value" | "html" | "attr" | "url" | "title";
      ref?: Ref;
      name?: string;
      chars?: number;
    }
  | ({ cmd: "click"; double?: boolean; right?: boolean } & Target & SettleFlags)
  | ({ cmd: "hover" } & Target & SettleFlags)
  | ({ cmd: "fill"; text: string; submit?: boolean } & Target & SettleFlags)
  | ({ cmd: "type"; text: string; ref?: Ref | StepRef } & SettleFlags)
  | ({ cmd: "press"; key: string } & SettleFlags)
  | ({ cmd: "select"; option: string } & Target & SettleFlags)
  | ({ cmd: "check" } & Target & SettleFlags)
  | ({ cmd: "uncheck" } & Target & SettleFlags)
  | ({ cmd: "scroll"; ref?: Ref | StepRef; dir?: "up" | "down"; px?: number } & SettleFlags)
  | ({ cmd: "dialog"; accept: boolean; text?: string } & SettleFlags)
  | { cmd: "wait"; cond: WaitCond; timeout?: number; chars?: number }
  | { cmd: "net"; filter?: string; bodies?: boolean; chars?: number }
  | { cmd: "net"; body: string; chars?: number }
  | { cmd: "eval"; js: string; chars?: number }
  | { cmd: "shot"; ref?: Ref; full?: boolean; out?: string }
  | { cmd: "events"; add?: string[]; remove?: string[] }
  /** `frame`: the n of an out-of-process frame's refs (`f1e33` → 1); the command goes to its session. */
  | { cmd: "cdp"; method: string; params?: Record<string, unknown>; frame?: number }
  | { cmd: "detach" };

export type StepCmd = Step["cmd"];
export type StepOf<K extends StepCmd> = Extract<Step, { cmd: K }>;

/** Commands whose last argument takes the rest of the line verbatim. */
export const REST_COMMANDS: ReadonlySet<StepCmd> = new Set<StepCmd>(["eval", "cdp"]);

export interface ParseError {
  line: number;
  col: number;
  message: string;
}

/** One tab as a run reports it. */
export interface TabSummary {
  tab: TabHandle;
  /** The browser's label, or its id when it has none. */
  browser: string;
  url: string;
  title: string;
  status: "loading" | "complete" | "unloaded";
  /** The selected tab of its window. */
  active: boolean;
  attached: boolean;
}

/** What an action reports. */
export interface ActReceipt {
  /** The element it acted on, with the fingerprint a cache stores (clients/ts/heal.ts record()). */
  target?: { ref: Ref } & Fingerprint;
  /** null with --no-settle. */
  settle: SettleReceipt | null;
  /** Whether the document changed without a navigation; null when unknown or it navigated. */
  dom: boolean | null;
}

/** A budget cut: how many lines were left out, and how to see them. */
export type Cut = { lines: number; hint: string } | null;

/** A response body as a step reports it: cut to `chars`, the cut said. */
export interface ResponseBody {
  body: string | null;
  base64: boolean;
  cut: boolean;
  json?: unknown;
  /** Why there is no body (Chrome evicted it, or the request had none). */
  error?: string;
}

/** Each command's structured result: what `do()` resolves with, and `result` in a StepOutcome. */
export interface StepResults {
  browsers: { browsers: Array<{ id: string; label: string; connected: boolean; tabs: number }> };
  tabs: { tabs: TabSummary[] };
  tab: { tab: TabSummary; opened: boolean; loadMs?: number | null };
  open: { tab: TabSummary; loadMs: number | null };
  close: { closed: TabHandle };
  activate: { tab: TabSummary };
  goto: ActReceipt;
  back: ActReceipt;
  forward: ActReceipt;
  reload: ActReceipt;
  /** `refs` with `--fp`: every node in scope that can carry a ref, whatever the budget kept. */
  snap: {
    text: string;
    cut: Cut;
    url: string;
    title: string;
    refs?: Array<{ ref: Ref } & Fingerprint>;
  };
  find: { text: string; refs: number; cut: Cut };
  get: { value: string | null; cut: boolean };
  click: ActReceipt;
  hover: ActReceipt;
  fill: ActReceipt;
  type: ActReceipt;
  press: ActReceipt;
  select: ActReceipt;
  check: ActReceipt;
  uncheck: ActReceipt;
  scroll: ActReceipt;
  dialog: ActReceipt & { type: string; message: string };
  wait: { ms: number; url?: string; response?: NetRecord & ResponseBody };
  net:
    | { records: Array<NetRecord & Partial<ResponseBody>>; cut: boolean; dropped: number }
    | NetBodyResult;
  eval: { value: unknown; cut: boolean };
  shot: { path: string; w: number; h: number };
  events: { extra: string[]; failed: Array<{ domain: string; message: string }> };
  cdp: { result: unknown };
  detach: Record<string, never>;
}

/** `net body <requestId>`. */
export type NetBodyResult = { requestId: string } & ResponseBody;

/** The result of one step, narrowed by its shape (`net body` vs `net`). */
export type ResultOf<S extends Step> = S extends { cmd: "net"; body: string }
  ? NetBodyResult
  : S extends { cmd: "net" }
    ? Exclude<StepResults["net"], NetBodyResult>
    : StepResults[S["cmd"]];

/** `step` is the step as parsed, so a caller can replay it (clients/ts/heal.ts record()). */
export type StepOutcome =
  | { i: number; line: number; cmd: StepCmd; step: Step; ok: true; ms: number; result: unknown }
  | { i: number; line: number; cmd: StepCmd; step: Step; ok: false; ms: number; error: ErrorBody }
  | { i: number; line: number; cmd: StepCmd; step: Step; skipped: true };

export interface RunResult {
  ok: boolean;
  steps: StepOutcome[];
  /** The script's current tab at the end, for the trailer and the caller's next -t. */
  tab: TabSummary | null;
  /** ✓ / ✗ / - lines and the `-- t4 shopA <url> "<title>"` trailer. */
  text: string;
}

export interface RunRequest {
  /** The starting current tab: a handle (or a Chrome tab id in `browser`). */
  tab?: string | number;
  /** Default browser (id or label) for open, tabs, and tab /re/. */
  browser?: string;
  script?: string;
  steps?: unknown[];
  timeoutMs?: number;
  maxOut?: number;
}

/** GET /status. */
export interface Status {
  /** The package version. */
  version: string;
  protocol: number;
  port: number;
  /** Random per daemon start; a different boot means every handle and cursor is void. */
  boot: string;
  browsers: Array<{
    id: string;
    label: string;
    /** false while its link is down (its state waits out a grace period). */
    connected: boolean;
    tabs: number;
    attached: TabHandle[];
    stats: { matchedEvents: number; filteredEvents: number; droppedEvents: number } | null;
  }>;
}
