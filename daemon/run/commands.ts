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
import type { TabHandle } from "../state.ts";
import type { StepCmd, StepOf } from "./ast.ts";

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

/** U6 brings these; until then they are named, not silently unknown. */
const LATER_WAITS = ["text", "gone", "url", "response"] as const;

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
    usage: "snap [ref] [--all] [--max N] [--new] [-i]",
    summary:
      "page text with refs; scoped to ref's subtree; --new only nodes new since the last snap",
    examples: ["snap", "snap e88 --all --max 20000 --new --interactive"],
    args: [{ name: "ref", ...REF, optional: true }],
    flags: { all: "bool", max: "int", new: "bool", interactive: "bool" },
    alias: { "-i": "interactive" },
  },
  find: {
    usage: "find <text> [--role r] [--max N]",
    summary: "refs whose name or text contains text, with their heading/landmark context",
    examples: ['find "Add to cart" --role button --max 2000'],
    args: [{ name: "text", kind: "string" }],
    flags: { role: "string", max: "int" },
  },
  get: {
    usage: "get text|value|html [ref] | get attr <ref> <name> | get url|title",
    summary: "read text, a value, HTML, an attribute, the URL, or the title",
    examples: ["get text e15 --max 500", "get attr e14 href", "get title", "get html"],
    args: [
      { name: "what", kind: ["text", "value", "html", "attr", "url", "title"] },
      { name: "ref", ...REF, optional: true },
      { name: "name", kind: "string", optional: true },
    ],
    flags: { max: "int" },
    toStep: (raw) => {
      const what = raw.what as StepOf<"get">["what"];
      if (what === "attr" && (raw.ref === undefined || raw.name === undefined))
        throw new SpecError("get attr needs <ref> <name>", "what");
      if ((what === "url" || what === "title") && (raw.ref !== undefined || raw.max !== undefined))
        throw new SpecError(`get ${what} takes no ref and no --max`, "ref");
      if (what !== "attr" && raw.name !== undefined)
        throw new SpecError(`get ${what} takes at most a ref`, "name");
      return raw as Fields<"get">;
    },
  },
  click: {
    usage: "click <ref> [--double] [--right]",
    summary: "click the element's visible centre, after a hit test",
    examples: ["click e61", "click f1e33 --double --right --settle 1000"],
    args: [{ name: "ref", ...REF }],
    flags: { double: "bool", right: "bool" },
    settle: true,
  },
  hover: {
    usage: "hover <ref>",
    summary: "move the pointer over the element",
    examples: ["hover e14"],
    args: [{ name: "ref", ...REF }],
    settle: true,
  },
  fill: {
    usage: "fill <ref> <text> [--submit]",
    summary: "focus, replace the value, fire input events; --submit presses Enter",
    examples: ['fill e40 "usb hub"', 'fill e40 "" --submit --no-settle'],
    args: [
      { name: "ref", ...REF },
      { name: "text", kind: "string" },
    ],
    flags: { submit: "bool" },
    settle: true,
  },
  type: {
    usage: "type <text> [ref]",
    summary: "type into the focused element (or focus ref first)",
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
    usage: "select <ref> <value-or-label>",
    summary: "choose an option by value, then by label",
    examples: ['select e70 "Price: high to low"'],
    args: [
      { name: "ref", ...REF },
      { name: "option", kind: "string" },
    ],
    settle: true,
  },
  check: {
    usage: "check <ref>",
    summary: "make a checkbox or radio checked (clicks it if it is not)",
    examples: ["check e80"],
    args: [{ name: "ref", ...REF }],
    settle: true,
  },
  uncheck: {
    usage: "uncheck <ref>",
    summary: "make a checkbox unchecked (clicks it if it is checked)",
    examples: ["uncheck e80"],
    args: [{ name: "ref", ...REF }],
    settle: true,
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
    usage: "wait <ms> | wait --idle [--timeout ms]",
    summary: "wait a fixed time, or until no load and no request for 100ms",
    examples: ["wait 500", "wait --idle --timeout 3000"],
    args: [{ name: "ms", kind: "string", optional: true }],
    flags: {
      idle: "bool",
      timeout: "int",
      ...Object.fromEntries(LATER_WAITS.map((k) => [k, "string" as const])),
    },
    toStep: (raw) => {
      for (const k of LATER_WAITS)
        if (raw[k] !== undefined)
          throw new SpecError(`wait --${k} is not available yet; use wait <ms> or wait --idle`, k);
      const timeout = raw.timeout === undefined ? {} : { timeout: raw.timeout as number };
      if (raw.ms !== undefined) {
        if (raw.idle) throw new SpecError("wait takes <ms> or --idle, not both", "ms");
        if (isRef(raw.ms)) throw new SpecError("wait <ref> is not available yet", "ms");
        if (!/^\d+$/.test(String(raw.ms)))
          throw new SpecError(`want a number of ms, got ${String(raw.ms)}`, "ms");
        return { cond: { ms: Number(raw.ms) }, ...timeout };
      }
      if (!raw.idle) throw new SpecError("wait needs <ms> or --idle", "ms");
      return { cond: { idle: true }, ...timeout };
    },
    toRaw: (s) => ({
      ...("ms" in s.cond ? { ms: String(s.cond.ms) } : { idle: true }),
      timeout: s.timeout,
    }),
  },
  eval: {
    usage: "eval [--max N] <js>",
    summary: "run JS in the page (the rest of the line); prints the JSON result",
    examples: ["eval document.title", "eval --max 200 [...document.links].map((a) => a.href)"],
    args: [{ name: "js", kind: "rest" }],
    flags: { max: "int" },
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
    usage: "cdp <Domain.method> [json]",
    summary: "raw CDP on the tab (escape hatch); the rest of the line is the params",
    examples: ["cdp Page.getNavigationHistory", 'cdp Runtime.evaluate {"expression":"1+1"}'],
    args: [
      { name: "method", kind: "string" },
      { name: "params", kind: "rest", optional: true },
    ],
    toStep: ({ method, params }) => {
      if (!/^[A-Za-z]+\.[A-Za-z]+$/.test(String(method)))
        throw new SpecError(`want Domain.method, got ${String(method)}`, "method");
      if (params === undefined) return { method: method as string };
      let parsed: unknown;
      try {
        parsed = JSON.parse(params as string);
      } catch (e) {
        throw new SpecError(`params are not JSON: ${(e as Error).message}`, "params");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new SpecError("params must be a JSON object", "params");
      return { method: method as string, params: parsed as Record<string, unknown> };
    },
    toRaw: (s) => ({
      method: s.method,
      params: s.params === undefined ? undefined : JSON.stringify(s.params),
    }),
  },
  detach: {
    usage: "detach",
    summary: "release the debugger (removes the yellow banner); the next use attaches again",
    examples: ["detach"],
    args: [],
  },
};
