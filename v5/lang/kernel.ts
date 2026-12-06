// The kernel: every primitive's signature, result type and effect
// (docs/design.md §6.2, §7). A primitive is here only if a definition cannot
// express it; everything else is a `def` in prelude.booey.

import { CDP_READS } from "../../daemon/sched.ts";

/** The value types of the IR. `refs` narrows to one `ref` where a ref is wanted (at run time). */
export type Type = "ref" | "refs" | "tab" | "string" | "num" | "bool" | "json" | "regex" | "void";

/** A parameter's type: a value type, `rest` (the rest of the line, as a string), or an enum. */
export type ParamType = Type | "rest" | readonly string[];

export interface ParamSpec {
  name: string;
  type: ParamType;
  optional?: true;
  /** Takes every remaining argument (the last parameter only). */
  many?: true;
}

export type FlagType = "bool" | "num" | "string" | readonly string[];

export type Effect = "pure" | "read" | "observe" | "act";

export interface OpSpec {
  params: readonly ParamSpec[];
  flags: Readonly<Record<string, FlagType>>;
  /** The result type, given the flags (`call --as bool`). */
  result: Type | ((flags: Record<string, unknown>) => Type);
  /** The effect, given the arguments and flags (`call --read`, a `cdp` read). */
  effect: Effect | ((args: Record<string, unknown>, flags: Record<string, unknown>) => Effect);
  /** need: the current tab; none: no tab; own: takes its tab as an argument. */
  tab: "need" | "none" | "own";
  /** The action can produce a click event: the new-tab guard is armed for its line. */
  guard?: true;
  summary: string;
}

/** CDP methods that navigate the tab: the envelope waits for the load. */
export const CDP_NAVIGATES: ReadonlySet<string> = new Set([
  "Page.navigate",
  "Page.reload",
  "Page.navigateToHistoryEntry",
]);

export const KERNEL = {
  open: {
    params: [{ name: "url", type: "string" }],
    flags: {},
    result: "tab",
    effect: "act",
    tab: "none",
    summary: "a new tab in the agent window, attached, then navigated; it becomes the current tab",
  },
  tab: {
    params: [{ name: "which", type: "string" }],
    flags: {},
    result: "tab",
    effect: "read",
    tab: "none",
    summary: "make a tab current: a handle (t7) or a /regex/ over its URL and title",
  },
  close: {
    params: [{ name: "tab", type: "tab", optional: true }],
    flags: {},
    result: "void",
    effect: "act",
    tab: "own",
    summary: "close a tab booey opened (default: the current one)",
  },
  activate: {
    params: [{ name: "tab", type: "tab", optional: true }],
    flags: {},
    result: "void",
    effect: "act",
    tab: "own",
    summary: "make a tab the active one of the agent window (never takes the person's focus)",
  },
  snap: {
    params: [],
    flags: { chars: "num", all: "bool", interactive: "bool", ax: "bool", fp: "bool" },
    result: "string",
    effect: "read",
    tab: "need",
    summary: "the page as text, with refs for what it shows",
  },
  find: {
    params: [{ name: "text", type: "string" }],
    flags: { role: "string", chars: "num" },
    result: "refs",
    effect: "read",
    tab: "need",
    summary: "every visible interactive element whose name, text or value holds the text",
  },
  pointer: {
    params: [
      { name: "el", type: "ref" },
      { name: "action", type: ["click", "down", "move", "up"] },
    ],
    flags: { button: ["left", "right", "middle"], count: "num" },
    result: "void",
    effect: "act",
    tab: "need",
    guard: true,
    summary: "trusted mouse input at the element's centre, after a hit test",
  },
  key: {
    params: [{ name: "chord", type: "string" }],
    flags: {},
    result: "void",
    effect: "act",
    tab: "need",
    guard: true,
    summary: "press a key or chord: Enter, Escape, Control+A, Shift+Tab",
  },
  keys: {
    params: [{ name: "text", type: "string" }],
    flags: {},
    result: "void",
    effect: "act",
    tab: "need",
    guard: true,
    summary: "type the text one key event per character (for pages that listen to keys)",
  },
  text: {
    params: [{ name: "text", type: "string" }],
    flags: {},
    result: "void",
    effect: "act",
    tab: "need",
    summary: "insert the text where the focus is (one input event; empty deletes the selection)",
  },
  call: {
    params: [
      { name: "el", type: "ref", optional: true },
      { name: "fn", type: "string" },
      { name: "args", type: "json", optional: true, many: true },
    ],
    flags: { read: "bool", as: ["json", "bool", "string", "num"] },
    result: (f) => (typeof f.as === "string" ? (f.as as Type) : "json"),
    effect: (_a, f) => (f.read ? "read" : "act"),
    tab: "need",
    summary: "run a page function (a fn name or JavaScript) with the element as this; by value",
  },
  cdp: {
    params: [
      { name: "method", type: "string" },
      { name: "params", type: "json", optional: true },
    ],
    flags: { frame: "string" },
    result: "json",
    effect: (a) => (CDP_READS.has(String(a.method)) ? "read" : "act"),
    tab: "need",
    summary: "a raw CDP command on the tab (or --frame f1's session); Input.* is unguarded",
  },
  query: {
    params: [
      { name: "what", type: ["requests", "tabs", "body", "url", "title", "dialog"] },
      { name: "arg", type: "string", optional: true },
    ],
    flags: { bodies: "bool", chars: "num" },
    result: "json",
    effect: "observe",
    tab: "need",
    summary: "read the log and the world now: requests [/re/], tabs, body <id>, url, title, dialog",
  },
} as const satisfies Record<string, OpSpec>;

export type KernelName = keyof typeof KERNEL | "expect";

export const isKernel = (name: string): name is keyof typeof KERNEL => Object.hasOwn(KERNEL, name);

/** Flags any step may carry, read by the expander and the envelope, not by the op. */
export const STEP_FLAGS = {
  unless: "step",
  settle: "num",
  "no-settle": "bool",
} as const;
