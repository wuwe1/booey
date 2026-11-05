// The /run command vocabulary. A script (text) and `steps` (JSON) both become
// Step[]: commands.ts holds the grammar of each command, parse.ts turns text
// into steps and steps back into text, exec.ts runs them.

import type { ErrorBody } from "../errors.ts";
import type { Ref } from "../page/refs.ts";
import type { TabHandle } from "../state.ts";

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

export type Step =
  | { cmd: "browsers" }
  | { cmd: "tabs"; browser?: string }
  | { cmd: "tab"; tab?: TabHandle; url?: string; open?: string; browser?: string }
  | { cmd: "open"; url: string; browser?: string; wait?: false }
  | { cmd: "close"; tab?: TabHandle }
  | ({ cmd: "goto"; url: string } & SettleFlags)
  | ({ cmd: "back" } & SettleFlags)
  | ({ cmd: "forward" } & SettleFlags)
  | ({ cmd: "reload" } & SettleFlags)
  | { cmd: "snap"; ref?: Ref; all?: boolean; max?: number; new?: boolean; interactive?: boolean }
  | { cmd: "find"; text: string; role?: string; max?: number }
  | {
      cmd: "get";
      what: "text" | "value" | "html" | "attr" | "url" | "title";
      ref?: Ref;
      name?: string;
      max?: number;
    }
  | ({ cmd: "click"; ref: Ref; double?: boolean; right?: boolean } & SettleFlags)
  | ({ cmd: "hover"; ref: Ref } & SettleFlags)
  | ({ cmd: "fill"; ref: Ref; text: string; submit?: boolean } & SettleFlags)
  | ({ cmd: "type"; text: string; ref?: Ref } & SettleFlags)
  | ({ cmd: "press"; key: string } & SettleFlags)
  | ({ cmd: "select"; ref: Ref; option: string } & SettleFlags)
  | ({ cmd: "check"; ref: Ref } & SettleFlags)
  | ({ cmd: "uncheck"; ref: Ref } & SettleFlags)
  | ({ cmd: "scroll"; ref?: Ref; dir?: "up" | "down"; px?: number } & SettleFlags)
  | ({ cmd: "dialog"; accept: boolean; text?: string } & SettleFlags)
  | { cmd: "wait"; cond: WaitCond; timeout?: number; max?: number }
  | { cmd: "net"; filter?: string; bodies?: boolean; max?: number }
  | { cmd: "net"; body: string; max?: number }
  | { cmd: "eval"; js: string; max?: number }
  | { cmd: "shot"; ref?: Ref; full?: boolean; out?: string }
  | { cmd: "events"; add?: string[]; remove?: string[] }
  | { cmd: "cdp"; method: string; params?: Record<string, unknown> }
  | { cmd: "detach" };

export type StepCmd = Step["cmd"];
export type StepOf<K extends StepCmd> = Extract<Step, { cmd: K }>;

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
  attached: boolean;
}

export type StepOutcome =
  | { i: number; line: number; cmd: StepCmd; ok: true; ms: number; result: unknown }
  | { i: number; line: number; cmd: StepCmd; ok: false; ms: number; error: ErrorBody }
  | { i: number; line: number; cmd: StepCmd; skipped: true };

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
