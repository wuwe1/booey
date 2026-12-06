// The IR (docs/design.md §7): a straight-line ANF program. Every result has a
// name (`%id`, global across the run), every operand is a literal or an earlier
// name, and the tab is an explicit operand. One `Unit` per script line: the
// envelope runs once around all of a unit's ops.

import type { Effect, KernelName, Type } from "./kernel.ts";
import type { Pred } from "./predicate.ts";

export type Val =
  | { k: "lit"; type: Type; v: unknown }
  /** The result of op `id`. */
  | { k: "op"; id: number; type: Type }
  /** JSON text with `$…` holes, filled at run time with the JSON of each value. */
  | { k: "tmpl"; type: "json"; text: string; holes: Record<string, Val> };

/** Where an op came from: the script line, then each def call it went through ("check:4"). */
export interface Loc {
  line: number;
  path: string[];
}

export interface Op {
  id: number;
  op: KernelName;
  args: Record<string, Val | Val[]>;
  flags: Record<string, unknown>;
  /** The tab it acts on; null for ops that take none. */
  tab: Val | null;
  /** Skip the op when this bool is true (`--unless $N`). */
  unless?: Val;
  /** `expect` only. */
  pred?: Pred;
  within?: number;
  since?: Val;
  type: Type;
  effect: Effect;
  guard: boolean;
  /** A cdp method in CDP_NAVIGATES: the envelope waits for the load. */
  navigates: boolean;
  loc: Loc;
}

export interface Unit {
  line: number;
  /** The script line as written. */
  src: string;
  ops: Op[];
  /** The op whose result is this line's `$N`, or null when it has none. */
  result: number | null;
  type: Type;
  /** --settle ms / --no-settle on the line. */
  settle?: number | false;
}

export interface Program {
  units: Unit[];
  /** Named page functions (`fn`), by name. */
  fns: Record<string, string>;
}

/** `%3`, `"text"`, `t2` …: a value as the plan prints it. */
export function showVal(v: Val): string {
  if (v.k === "op") return `%${v.id}`;
  if (v.k === "tmpl") return v.text;
  return typeof v.v === "string" ? JSON.stringify(v.v) : String(v.v);
}
