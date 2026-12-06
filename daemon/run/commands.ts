// COMMAND_SPECS — the grammar of every /run command, in one table. parse.ts
// reads it to parse a script, to check `steps` sent as JSON, to write a step
// back as a script line, and to print help. A command missing from the table is
// a compile error (the table is total over Step["cmd"]).
//
// A spec describes a command as positional args and flags whose names are the
// Step's own fields. The few commands whose Step is not that flat record
// (`tab t7` vs `tab /re/`, `wait`, `dialog accept`, `scroll up`, `events +x -y`)
// give `toStep` / `toRaw` to map between the two.

import { expandSelector, isBaseSelector } from "../config.ts";
import type { Ref } from "../page/refs.ts";
import type { StepCmd, StepOf, TabHandle } from "./ast.ts";

/**
 * A positional's kind. `rest` takes the rest of the line verbatim (no quoting,
 * no comments); a list of words is an enum.
 */
export type ArgKind = "ref" | "handle" | "int" | "string" | "rest" | readonly string[];

export interface ArgSpec {
  name: string;
  kind: ArgKind;
  optional?: true;
  /** Takes every remaining token (the last arg only). */
  many?: true;
  /**
   * Flags that stand in for this arg: given the first, the arg is not taken
   * (and not required). They lead the formatted line, so the next positional
   * cannot be read as this one (`fill --find Email "a@b.c"`).
   */
  orFlags?: readonly string[];
}

export type FlagKind = "bool" | "int" | "string";

/** A command's args and flags by name, before toStep. */
export type Raw = Record<string, unknown>;

/** A grammar problem, optionally naming the arg or flag it is about (for the column). */
export class SpecError extends Error {
  readonly at: string | undefined;
  constructor(message: string, at?: string) {
    super(message);
    this.at = at;
  }
}

type Fields<K extends StepCmd> = Omit<StepOf<K>, "cmd">;

export interface CommandSpec<K extends StepCmd> {
  usage: string;
  summary: string;
  /** Canonical lines: help shows them, and every one must round-trip (test/run-parse.test.ts). */
  examples: string[];
  args: ArgSpec[];
  flags?: Record<string, FlagKind>;
  /** Short spellings, e.g. `-i` for `--interactive`. */
  alias?: Record<string, string>;
  /** An action: takes `--settle ms` and `--no-settle`, and settles after it runs. */
  settle?: true;
  /** Whether the step needs a current tab. Default: yes. */
  needsTab?: (s: StepOf<K>) => boolean;
  /** Raw args and flags → the Step's fields. Default: the same record. */
  toStep?: (raw: Raw) => Fields<K>;
  /** The inverse of toStep. Default: the same record. */
  toRaw?: (s: StepOf<K>) => Raw;
}

const REF = { kind: "ref" } as const;
/** An action's element: `<ref>`, or `--find text [--role r]` (ast.ts Target). */
const TARGET = { name: "ref", kind: "ref", orFlags: ["find", "role"] } as const;
const TARGET_FLAGS = { find: "string", role: "string" } as const;
const TARGET_USAGE = "<ref>|--find text [--role r]";

/** Exactly one of ref and --find; --role narrows --find only. */
function targetStep<T>(raw: Raw): T {
  if (raw.ref !== undefined && raw.find !== undefined)
    throw new SpecError("give a ref or --find, not both", "find");
  if (raw.role !== undefined && raw.find === undefined)
    throw new SpecError("--role goes with --find", "role");
  if (raw.find === "") throw new SpecError("--find needs some text", "find");
  return raw as T;
}
const tabless = () => false;
const HANDLE_RE = /^t\d+$/;
const REGEX_ARG = /^\/(.+)\/$/;

function regexSource(raw: string, at: string): string {
  const m = REGEX_ARG.exec(raw);
  if (!m) throw new SpecError(`want /regex/, got ${JSON.stringify(raw)}`, at);
  try {
    new RegExp(m[1]!);
  } catch (e) {
    throw new SpecError(`bad regex ${raw}: ${(e as Error).message}`, at);
  }
  return m[1]!;
}

const isRef = (s: unknown): s is Ref => typeof s === "string" && /^(?:f\d+)?e\d+$/.test(s);

/** `wait --x value` conditions; `url` and `response` take a regex source. */
const WAIT_FLAGS = ["text", "gone", "url", "response"] as const;
const WAIT_REGEX = new Set(["url", "response"]);

function regexFlag(src: string, at: string): string {
  try {
    new RegExp(src);
  } catch (e) {
    throw new SpecError(`bad regex ${src}: ${(e as Error).message}`, at);
  }
  return src;
}

/**
 * Flags (and JSON fields) that were renamed: an old spelling fails with the new
 * one and why, so a caller that learned the old grammar fixes it in one step.
 * `--max` read as a count of items (`find X --max 5` cut every match by its
 * 5-character budget); it was always a character budget.
 */
export const RENAMED: Readonly<Record<string, string>> = {
  max: "--max is now --chars (a character budget, not a count of items)",
};

export const COMMAND_SPECS: { [K in StepCmd]: CommandSpec<K> } = {
  browsers: {
    usage: "browsers",
    summary: "list connected browsers",
    examples: ["browsers"],
    args: [],
    needsTab: tabless,
  },
  tabs: {
    usage: "tabs [--browser b]",
    summary: "list tabs (every browser when omitted)",
    examples: ["tabs", "tabs --browser shopA"],
    args: [],
    flags: { browser: "string" },
    needsTab: tabless,
  },
  tab: {
    usage: "tab t7 | tab /re/ [--open url] [--browser b]",
    summary:
      "make a tab current: by handle, or the one tab whose URL matches (or open url if none)",
    examples: ["tab t7", "tab /seller\\.shopee/ --open https://seller.shopee.tw/ --browser shopA"],
    args: [{ name: "target", kind: "string" }],
    flags: { open: "string", browser: "string" },
    needsTab: tabless,
    toStep: (raw) => {
      const target = String(raw.target);
      const rest = {
        ...(raw.open === undefined ? {} : { open: raw.open as string }),
        ...(raw.browser === undefined ? {} : { browser: raw.browser as string }),
      };
      if (HANDLE_RE.test(target)) {
        if (rest.open || rest.browser)
          throw new SpecError("--open and --browser go with tab /re/, not a handle", "target");
        return { tab: target as TabHandle };
      }
      if (!REGEX_ARG.test(target))
        throw new SpecError(`want a handle like t7 or /regex/, got ${target}`, "target");
      return { url: regexSource(target, "target"), ...rest };
    },
    toRaw: (s) => ({ target: s.tab ?? `/${s.url}/`, open: s.open, browser: s.browser }),
  },
  open: {
    usage: "open <url> [--browser b] [--no-wait]",
    summary: "open a background tab, wait for its load; it becomes current",
    examples: [
      "open https://shop.example/",
      "open https://shop.example/ --browser shopA --no-wait",
    ],
    args: [{ name: "url", kind: "string" }],
    flags: { browser: "string", "no-wait": "bool" },
    needsTab: tabless,
    toStep: (raw) => ({
      url: raw.url as string,
      ...(raw.browser === undefined ? {} : { browser: raw.browser as string }),
      ...(raw["no-wait"] ? { wait: false as const } : {}),
    }),
    toRaw: (s) => ({ url: s.url, browser: s.browser, "no-wait": s.wait === false || undefined }),
  },
  close: {
    usage: "close [t7]",
    summary: "close a tab (the current one when omitted)",
    examples: ["close", "close t7"],
    args: [{ name: "tab", kind: "handle", optional: true }],
    needsTab: (s) => !s.tab,
  },
  activate: {
    usage: "activate [t7] [--focus]",
    summary:
      "select a tab in its window (the current one when omitted); it becomes current; --focus also raises the window",
    examples: ["activate", "activate t7 --focus"],
    args: [{ name: "tab", kind: "handle", optional: true }],
    flags: { focus: "bool" },
    needsTab: (s) => !s.tab,
  },
  goto: {
    usage: "goto <url>",
    summary: "navigate the current tab and wait for the load",
    examples: ["goto https://shop.example/cart", "goto https://shop.example/ --settle 2000"],
    args: [{ name: "url", kind: "string" }],
    settle: true,
  },
  back: {
    usage: "back",
    summary: "go back in history",
    examples: ["back"],
    args: [],
    settle: true,
  },
  forward: {
    usage: "forward",
    summary: "go forward in history",
    examples: ["forward --no-settle"],
    args: [],
    settle: true,
  },
  reload: {
    usage: "reload",
    summary: "reload the current tab",
    examples: ["reload"],
    args: [],
    settle: true,
  },
  snap: {
    usage: "snap [ref] [--all] [--chars N] [--new] [-i] [--fp] [--ax]",
    summary:
      "page text with refs; scoped to ref's subtree; --new only nodes new since the last snap; --fp also every ref in scope with its fingerprint (JSON result, for heal); --ax roles and names from Chrome's accessibility tree (slower; when a name looks wrong)",
    examples: [
      "snap",
      "snap e88 --all --chars 20000 --new --interactive",
      "snap --interactive --fp",
      "snap --ax",
    ],
    args: [{ name: "ref", ...REF, optional: true }],
    flags: { all: "bool", chars: "int", new: "bool", interactive: "bool", fp: "bool", ax: "bool" },
    alias: { "-i": "interactive" },
  },
  find: {
    usage: "find <text> [--role r] [--chars N]",
    summary: "refs whose name or text contains text, with their heading/landmark context",
    examples: ['find "Add to cart" --role button --chars 2000'],
    args: [{ name: "text", kind: "string" }],
    flags: { role: "string", chars: "int" },
  },
  get: {
    usage: "get text|value|html [ref] | get attr <ref> <name> | get url|title",
    summary: "read text, a value, HTML, an attribute, the URL, or the title",
    examples: ["get text e15 --chars 500", "get attr e14 href", "get title", "get html"],
    args: [
      { name: "what", kind: ["text", "value", "html", "attr", "url", "title"] },
      { name: "ref", ...REF, optional: true },
      { name: "name", kind: "string", optional: true },
    ],
    flags: { chars: "int" },
    toStep: (raw) => {
      const what = raw.what as StepOf<"get">["what"];
      if (what === "attr" && (raw.ref === undefined || raw.name === undefined))
        throw new SpecError("get attr needs <ref> <name>", "what");
      if (
        (what === "url" || what === "title") &&
        (raw.ref !== undefined || raw.chars !== undefined)
      )
        throw new SpecError(`get ${what} takes no ref and no --chars`, "ref");
      if (what !== "attr" && raw.name !== undefined)
        throw new SpecError(`get ${what} takes at most a ref`, "name");
      return raw as Fields<"get">;
    },
  },
  click: {
    usage: `click ${TARGET_USAGE} [--double] [--right]`,
    summary:
      "click the element's visible centre, after a hit test; --find acts on the one element find would list (none or several fail)",
    examples: [
      "click e61",
      "click f1e33 --double --right --settle 1000",
      'click --find "Add to cart" --role button',
    ],
    args: [TARGET],
    flags: { ...TARGET_FLAGS, double: "bool", right: "bool" },
    settle: true,
    toStep: targetStep,
  },
  hover: {
    usage: `hover ${TARGET_USAGE}`,
    summary: "move the pointer over the element",
    examples: ["hover e14", "hover --find Account"],
    args: [TARGET],
    flags: TARGET_FLAGS,
    settle: true,
    toStep: targetStep,
  },
  fill: {
    usage: `fill ${TARGET_USAGE} <text> [--submit]`,
    summary: "focus, replace the value, fire input events; --submit presses Enter",
    examples: [
      'fill e40 "usb hub"',
      'fill e40 "" --submit --no-settle',
      "fill --find Email a@b.example --submit",
    ],
    args: [TARGET, { name: "text", kind: "string" }],
    flags: { ...TARGET_FLAGS, submit: "bool" },
    settle: true,
    toStep: targetStep,
  },
  type: {
    usage: "type <text> [ref]",
    summary: "type into the focused element (or focus ref first, the caret at its end)",
    examples: ['type "hello world"', "type abc e40"],
    args: [
      { name: "text", kind: "string" },
      { name: "ref", ...REF, optional: true },
    ],
    settle: true,
  },
  press: {
    usage: "press <key>",
    summary: "press a key or chord: Enter, Escape, Control+A, Shift+Tab",
    examples: ["press Enter", "press Control+A"],
    args: [{ name: "key", kind: "string" }],
    settle: true,
  },
  select: {
    usage: `select ${TARGET_USAGE} <value-or-label>`,
    summary: "choose an option by value, then by label",
    examples: ['select e70 "Price: high to low"', 'select --find "Sort by" "Price: high to low"'],
    args: [TARGET, { name: "option", kind: "string" }],
    flags: TARGET_FLAGS,
    settle: true,
    toStep: targetStep,
  },
  check: {
    usage: `check ${TARGET_USAGE}`,
    summary: "make a checkbox or radio checked (clicks it if it is not)",
    examples: ["check e80", 'check --find "Remember me"'],
    args: [TARGET],
    flags: TARGET_FLAGS,
    settle: true,
    toStep: targetStep,
  },
  uncheck: {
    usage: `uncheck ${TARGET_USAGE}`,
    summary: "make a checkbox unchecked (clicks it if it is checked)",
    examples: ["uncheck e80"],
    args: [TARGET],
    flags: TARGET_FLAGS,
    settle: true,
    toStep: targetStep,
  },
  scroll: {
    usage: "scroll <ref> | scroll up|down [px]",
    summary: "scroll an element into view, or the page by px (default one viewport)",
    examples: ["scroll e88", "scroll down 600"],
    args: [
      { name: "target", kind: "string" },
      { name: "px", kind: "int", optional: true },
    ],
    settle: true,
    toStep: (raw) => {
      const { target, px, ...rest } = raw;
      if (isRef(target)) {
        if (px !== undefined) throw new SpecError("scroll <ref> takes no px", "px");
        return { ref: target, ...rest };
      }
      if (target !== "up" && target !== "down")
        throw new SpecError(`want a ref, up or down; got ${String(target)}`, "target");
      return { dir: target, ...(px === undefined ? {} : { px: px as number }), ...rest };
    },
    toRaw: ({ cmd: _, ref, dir, ...rest }) => ({ target: ref ?? dir, ...rest }),
  },
  dialog: {
    usage: "dialog accept [text] | dialog dismiss",
    summary: "answer the open JS dialog (text answers a prompt)",
    examples: ["dialog accept", 'dialog accept "my answer"', "dialog dismiss"],
    args: [
      { name: "action", kind: ["accept", "dismiss"] },
      { name: "text", kind: "string", optional: true },
    ],
    settle: true,
    toStep: ({ action, ...rest }) => {
      if (action === "dismiss" && rest.text !== undefined)
        throw new SpecError("dialog dismiss takes no text", "text");
      return { accept: action === "accept", ...rest };
    },
    toRaw: ({ cmd: _, accept, ...rest }) => ({ action: accept ? "accept" : "dismiss", ...rest }),
  },
  wait: {
    usage:
      "wait <ms> | wait <ref> | wait --text s | --gone s | --url re | --response re [--chars N] | --idle  [--timeout ms]",
    summary:
      "wait for one condition (default timeout 10s): a fixed time, a ref visible, body text shown or gone, the URL, a response, or no load and no request for 100ms",
    examples: [
      "wait 500",
      "wait e52",
      'wait --text "Added to cart"',
      "wait --gone Loading --timeout 3000",
      "wait --url /cart",
      "wait --response /api/cart --chars 1000",
      "wait --idle --timeout 3000",
    ],
    args: [{ name: "target", kind: "string", optional: true }],
    flags: {
      idle: "bool",
      ...Object.fromEntries(WAIT_FLAGS.map((k) => [k, "string" as const])),
      timeout: "int",
      chars: "int",
    },
    needsTab: (s) => !("ms" in s.cond),
    toStep: (raw) => {
      const given = [
        ...(raw.target === undefined ? [] : ["target"]),
        ...(raw.idle ? ["idle"] : []),
        ...WAIT_FLAGS.filter((k) => raw[k] !== undefined),
      ];
      if (given.length !== 1)
        throw new SpecError(
          given.length
            ? `wait takes one condition, got ${given.join(" and ")}`
            : "wait needs <ms>, <ref>, --text, --gone, --url, --response or --idle",
          given[1] ?? "target",
        );
      const k = given[0]!;
      if (raw.chars !== undefined && k !== "response")
        throw new SpecError("--chars goes with --response (it caps the body)", "chars");
      const rest = {
        ...(raw.timeout === undefined ? {} : { timeout: raw.timeout as number }),
        ...(raw.chars === undefined ? {} : { chars: raw.chars as number }),
      };
      if (k === "idle") return { cond: { idle: true }, ...rest };
      if (k !== "target") {
        const v = String(raw[k]);
        if (!v) throw new SpecError(`wait --${k} needs a value`, k);
        const cond = { [k]: WAIT_REGEX.has(k) ? regexFlag(v, k) : v } as StepOf<"wait">["cond"];
        return { cond, ...rest };
      }
      const t = String(raw.target);
      if (isRef(t)) return { cond: { ref: t }, ...rest };
      if (!/^\d+$/.test(t))
        throw new SpecError(`want a number of ms or a ref like e52, got ${t}`, "target");
      return { cond: { ms: Number(t) }, ...rest };
    },
    toRaw: ({ cmd: _, cond, ...rest }) => {
      if ("ms" in cond) return { target: String(cond.ms), ...rest };
      if ("ref" in cond) return { target: cond.ref, ...rest };
      return { ...cond, ...rest };
    },
  },
  net: {
    usage: "net [--filter re] [--bodies] [--chars N] | net body <requestId> [--chars N]",
    summary:
      "the requests seen since the attach (the last 500): id, status, method, type, url; --bodies adds each response body; net body prints one",
    examples: ["net", "net --filter /api/ --bodies", "net body 1234.56 --chars 20000"],
    args: [
      { name: "sub", kind: ["body"], optional: true },
      { name: "id", kind: "string", optional: true },
    ],
    flags: { filter: "string", bodies: "bool", chars: "int" },
    toStep: ({ sub, id, ...rest }) => {
      const chars = rest.chars === undefined ? {} : { chars: rest.chars as number };
      if (sub === undefined) {
        if (rest.filter !== undefined) regexFlag(String(rest.filter), "filter");
        return {
          ...(rest.filter === undefined ? {} : { filter: rest.filter as string }),
          ...(rest.bodies ? { bodies: true } : {}),
          ...chars,
        };
      }
      if (id === undefined) throw new SpecError("net body needs <requestId>", "sub");
      if (rest.filter !== undefined || rest.bodies)
        throw new SpecError("--filter and --bodies go with net, not net body", "sub");
      return { body: id as string, ...chars };
    },
    toRaw: (s) =>
      "body" in s
        ? { sub: "body", id: s.body, chars: s.chars }
        : { filter: s.filter, bodies: s.bodies, chars: s.chars },
  },
  eval: {
    usage: "eval [--chars N] <js>",
    summary: "run JS in the page (the rest of the line); prints the JSON result",
    examples: ["eval document.title", "eval --chars 200 [...document.links].map((a) => a.href)"],
    args: [{ name: "js", kind: "rest" }],
    flags: { chars: "int" },
  },
  shot: {
    usage: "shot [ref] [--full] [--out path]",
    summary: "screenshot to a file; prints the path",
    examples: ["shot", "shot e88 --out /tmp/cart.png", "shot --full"],
    args: [{ name: "ref", ...REF, optional: true }],
    flags: { full: "bool", out: "string" },
  },
  events: {
    usage: "events +sel -sel ...",
    summary: "add or remove extra event selectors on the tab (Page/Network/Target are always on)",
    examples: ["events +console +Runtime.consoleAPICalled -dom"],
    args: [{ name: "sels", kind: "string", many: true }],
    toStep: ({ sels }) => {
      const add: string[] = [];
      const remove: string[] = [];
      for (const s of sels as string[]) {
        const name = s.slice(1);
        if (!name || (s[0] !== "+" && s[0] !== "-"))
          throw new SpecError(`want +selector or -selector, got ${s}`, "sels");
        const why = expandSelector(name);
        if (typeof why === "string") throw new SpecError(why, "sels");
        if (s[0] === "-" && isBaseSelector(name))
          throw new SpecError(`${name} is always on (settle, refs and dialogs read it)`, "sels");
        (s[0] === "+" ? add : remove).push(name);
      }
      return { ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) };
    },
    toRaw: (s) => ({
      sels: [...(s.add ?? []).map((x) => `+${x}`), ...(s.remove ?? []).map((x) => `-${x}`)],
    }),
  },
  cdp: {
    usage: "cdp [--frame f1] <Domain.method> [json]",
    summary:
      "raw CDP on the tab (escape hatch), or in out-of-process frame f1's session; the rest of the line is the params",
    examples: [
      "cdp Page.getNavigationHistory",
      'cdp Runtime.evaluate {"expression":"1+1"}',
      'cdp --frame f1 Runtime.evaluate {"expression":"location.href"}',
    ],
    args: [
      { name: "method", kind: "string" },
      { name: "params", kind: "rest", optional: true },
    ],
    flags: { frame: "string" },
    toStep: ({ method, params, frame }) => {
      if (!/^[A-Za-z]+\.[A-Za-z]+$/.test(String(method)))
        throw new SpecError(`want Domain.method, got ${String(method)}`, "method");
      const at = frame === undefined ? null : /^f([1-9]\d*)$/.exec(String(frame));
      if (frame !== undefined && !at)
        throw new SpecError(`--frame wants a frame like f1, got ${String(frame)}`, "frame");
      const where = at ? { frame: Number(at[1]) } : {};
      if (params === undefined) return { method: method as string, ...where };
      let parsed: unknown;
      try {
        parsed = JSON.parse(params as string);
      } catch (e) {
        throw new SpecError(`params are not JSON: ${(e as Error).message}`, "params");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new SpecError("params must be a JSON object", "params");
      return { method: method as string, params: parsed as Record<string, unknown>, ...where };
    },
    toRaw: (s) => ({
      method: s.method,
      params: s.params === undefined ? undefined : JSON.stringify(s.params),
      frame: s.frame === undefined ? undefined : `f${s.frame}`,
    }),
  },
  detach: {
    usage: "detach",
    summary: "release the debugger (removes the yellow banner); the next use attaches again",
    examples: ["detach"],
    args: [],
  },
};
