// Script + prelude → the IR (docs/design.md §6.3, §7). Definitions are macros:
// expanded before anything is checked or sent, hygienically (a body's `$1` is the
// body's own first step; parameters are named; `$_` on a body's first line would
// capture the caller's value, so it is an error). A call is one step to its
// caller. A def may call only defs made before it, so expansion terminates.
// Every check happens here, and any problem means nothing runs.

import type { Loc, Op, Program, Unit, Val } from "./ir.ts";
import {
  CDP_NAVIGATES,
  isKernel,
  KERNEL,
  type OpSpec,
  type ParamSpec,
  type ParamType,
  type Type,
} from "./kernel.ts";
import { PredErr, parsePred } from "./predicate.ts";
import { type Def, type Fn, type Line, readSource, type Tok } from "./syntax.ts";

export interface CompileError {
  line: number;
  col: number;
  message: string;
}

export type Compiled = { program: Program } | { errors: CompileError[] };

class ExpandErr extends Error {
  readonly col: number;
  constructor(col: number, message: string) {
    super(message);
    this.col = col;
  }
}

const VALUE_TYPES: readonly string[] = [
  "ref",
  "refs",
  "tab",
  "string",
  "num",
  "bool",
  "json",
  "regex",
  "rest",
];

/** One scope of step numbers: the script, or one def call's body. */
interface Scope {
  /** Step n's result at index n-1: a value, null (no value), or "predicated" (may not exist). */
  results: (Val | null | "predicated")[];
  params: Map<string, Val>;
  /** The def calls this scope is inside, outermost first ("check:2"). */
  path: string[];
  /** The def whose body this is (it may call only defs before it). */
  def: Def | null;
}

interface State {
  next: number;
  tab: Val | null;
  ops: Op[];
  defs: Map<string, { def: Def; index: number }>;
  fns: Map<string, Fn>;
  line: number;
}

export interface CompileOptions {
  /** A starting tab was given (`-t`): tab-scoped steps may come before any `open`. */
  tab: boolean;
  /** The caller's arguments: `$name` at the top level, bound before anything runs. */
  params?: Map<string, Val>;
  /** Definition files the caller sends with every run (defs and fns only). */
  lib?: { name: string; text: string }[];
  /** A script with no commands is not an error (a run that only takes or ends a lease). */
  allowEmpty?: boolean;
}

/** Compile a script against the prelude and the caller's libraries. */
export function compile(script: string, prelude: string, opts: CompileOptions): Compiled {
  const pre = readSource(prelude, "prelude");
  if (pre.errors.length)
    throw new Error(`prelude: line ${pre.errors[0]!.line}: ${pre.errors[0]!.message}`);
  if (pre.source.lines.length) throw new Error("prelude: only def and fn lines belong there");
  const errors: CompileError[] = [];
  const libs = (opts.lib ?? []).map(({ name, text }) => {
    const r = readSource(text, name);
    for (const e of r.errors)
      errors.push({ line: e.line, col: e.col, message: `${name}: ${e.message}` });
    for (const l of r.source.lines)
      errors.push({
        line: l.line,
        col: 1,
        message: `${name}: a library holds def and fn lines only`,
      });
    return r.source;
  });
  const src = readSource(script, "script");
  errors.push(...src.errors.map((e) => ({ line: e.line, col: e.col, message: e.message })));

  const defs = new Map<string, { def: Def; index: number }>();
  const all = [pre.source, ...libs, src.source];
  for (const def of all.flatMap((s) => s.defs)) {
    const prior = defs.get(def.name)?.def.origin;
    const clash =
      isKernel(def.name) || ["expect", "def", "fn"].includes(def.name)
        ? "a primitive"
        : prior === undefined
          ? null
          : prior === "prelude"
            ? "a shipped definition (pick another name)"
            : prior === def.origin
              ? "already defined"
              : `already defined in ${prior}`;
    const bad = def.params.find((p) => !VALUE_TYPES.includes(p.type));
    const where = def.origin === "script" || def.origin === "prelude" ? "" : `${def.origin}: `;
    if (clash) errors.push({ line: def.line, col: 5, message: `${where}${def.name} is ${clash}` });
    else if (bad)
      errors.push({
        line: def.line,
        col: bad.col,
        message: `${bad.name}: no type ${bad.type}; types: ${VALUE_TYPES.join(" ")}`,
      });
    else defs.set(def.name, { def, index: defs.size });
  }
  const fns = new Map<string, Fn>();
  for (const fn of all.flatMap((s) => s.fns)) {
    if (fns.has(fn.name))
      errors.push({ line: fn.line, col: 4, message: `fn ${fn.name} is already defined` });
    else fns.set(fn.name, fn);
  }

  const st: State = {
    next: 1,
    tab: opts.tab ? { k: "lit", type: "tab", v: "start" } : null,
    ops: [],
    defs,
    fns,
    line: 0,
  };
  const top: Scope = { results: [], params: new Map(opts.params), path: [], def: null };
  const units: Unit[] = [];
  if (!src.source.lines.length && !errors.length && !opts.allowEmpty)
    errors.push({ line: 1, col: 1, message: "the script has no commands" });
  for (const line of src.source.lines) {
    st.ops = [];
    st.line = line.line;
    try {
      const { result, settle } = expandLine(st, top, line);
      top.results.push(result);
      const r = result === "predicated" ? null : result;
      units.push({
        line: line.line,
        src: line.src.trim(),
        ops: st.ops,
        result: r?.k === "op" ? r.id : null,
        type: r?.type ?? "void",
        ...(settle !== undefined ? { settle } : {}),
      });
    } catch (e) {
      if (!(e instanceof ExpandErr)) throw e;
      top.results.push(null);
      errors.push({ line: line.line, col: e.col, message: e.message });
    }
  }
  if (errors.length) return { errors: errors.sort((a, b) => a.line - b.line || a.col - b.col) };
  return {
    program: { units, fns: Object.fromEntries([...fns].map(([k, f]) => [k, f.src])) },
  };
}

// ---- one line ----

interface Split {
  positional: Tok[];
  flags: Map<string, { tok: Tok; value: Tok | null }>;
}

/**
 * A `$name` bound to a literal (the caller's argument, or a def's literal
 * argument) as the literal's own token: where the grammar wants a literal (a
 * flag's value, an expect predicate), an argument works like the text it stands
 * for, without ever being spliced into the text.
 */
function litTok(sc: Scope, t: Tok): Tok {
  if (t.kind !== "param") return t;
  const v = sc.params.get(t.text.slice(1));
  if (!v) throw noParam(sc, t);
  if (v.k !== "lit") return t;
  const col = t.col;
  switch (v.type) {
    case "num":
      return { kind: "num", text: String(v.v), col };
    case "ref":
      return { kind: "ref", text: String(v.v), col };
    case "bool":
    case "tab":
      return { kind: "word", text: String(v.v), col };
    case "regex": {
      const r = v.v as { re: string; flags: string };
      return { kind: "re", text: r.flags ? `${r.re}\u0000${r.flags}` : r.re, col };
    }
    case "json":
      return { kind: "json", text: JSON.stringify(v.v), col };
    default:
      return { kind: "str", text: String(v.v), col };
  }
}

/** Flag values that are literal-bound parameters, as their literals (--unless and --since take steps). */
function bindFlags(sc: Scope, s: Split): Split {
  for (const [name, f] of s.flags)
    if (f.value && name !== "unless" && name !== "since")
      s.flags.set(name, { tok: f.tok, value: litTok(sc, f.value) });
  return s;
}

/** The line's tokens, flags taken out by what they take (`bool` none, the rest one value). */
function split(toks: Tok[], takesValue: (name: string) => boolean | null, cmd: string): Split {
  const out: Split = { positional: [], flags: new Map() };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind !== "flag") {
      out.positional.push(t);
      continue;
    }
    const name = t.text.slice(2);
    const v = takesValue(name);
    if (v === null) throw new ExpandErr(t.col, `${cmd} has no flag ${t.text}`);
    if (out.flags.has(name)) throw new ExpandErr(t.col, `${t.text} given twice`);
    if (!v) {
      out.flags.set(name, { tok: t, value: null });
      continue;
    }
    const value = toks[++i];
    if (!value || value.kind === "flag") throw new ExpandErr(t.col, `${t.text} needs a value`);
    out.flags.set(name, { tok: t, value });
  }
  return out;
}

function expandLine(
  st: State,
  sc: Scope,
  line: Line,
): { result: Val | null | "predicated"; settle?: number | false } {
  const cmd = line.head.text;
  if (cmd === "expect") return { result: expandExpect(st, sc, line) };
  const kernel = isKernel(cmd) ? (KERNEL[cmd] as OpSpec) : null;
  const entry = kernel ? null : st.defs.get(cmd);
  if (!kernel && !entry)
    throw new ExpandErr(
      line.head.col,
      `unknown command ${cmd}; commands: ${[...Object.keys(KERNEL), "expect", ...st.defs.keys()].join(" ")}`,
    );
  if (entry && sc.def && entry.index >= st.defs.get(sc.def.name)!.index)
    throw new ExpandErr(
      line.head.col,
      `${cmd} is defined after ${sc.def.name}; a def calls only earlier ones`,
    );
  const params: readonly ParamSpec[] = kernel ? kernel.params : entry!.def.params.map(toSpec);
  const refParam = cmd === "find" ? undefined : params.find((p) => p.type === "ref");
  const opFlags = kernel?.flags ?? {};
  const s = bindFlags(
    sc,
    split(
      line.toks,
      (name) => {
        if (name === "unless" || name === "settle") return true;
        if (name === "no-settle") return false;
        if (refParam && (name === "find" || name === "role")) return true;
        const f = (opFlags as Record<string, unknown>)[name];
        return f === undefined ? null : f !== "bool";
      },
      cmd,
    ),
  );
  const usage = usageOf(cmd, params, opFlags);

  // --find text [--role r]: a find step first, its result in the ref parameter.
  const bound = new Map<string, Val | Val[]>();
  const role = s.flags.get("role");
  const findFlag = s.flags.get("find");
  if (refParam && role && !findFlag) throw new ExpandErr(role.tok.col, "--role goes with --find");
  if (findFlag && refParam) {
    const text = findFlag.value!;
    if (text.kind !== "str" && text.kind !== "word" && text.kind !== "num")
      throw new ExpandErr(text.col, `--find needs the text to look for, got ${text.text}`);
    const id = emit(st, sc, "find", {
      args: { text: lit("string", text.text) },
      flags: role ? { role: role.value!.text } : {},
      col: findFlag.tok.col,
    });
    bound.set(refParam.name, { k: "op", id, type: "refs" });
  }

  // positional arguments, bound by type
  const pos = [...s.positional];
  for (const p of params) {
    if (bound.has(p.name)) continue;
    if (p.type === "rest") {
      const t = pos[0];
      if (!t) {
        if (p.optional) continue;
        throw new ExpandErr(line.src.length + 1, `${cmd} needs <${p.name}>; usage: ${usage}`);
      }
      // The rest of the line as written; a lone `$name` is that value, not its text.
      bound.set(
        p.name,
        pos.length === 1 && t.kind === "param"
          ? check({ ...p, type: "string" }, tokVal(st, sc, t), t)
          : lit("string", line.src.slice(t.col - 1).trim()),
      );
      pos.length = 0;
      continue;
    }
    if (p.many) {
      bound.set(
        p.name,
        pos.splice(0).map((t) => check(p, tokVal(st, sc, t), t)),
      );
      continue;
    }
    const t = pos[0];
    if (!t) {
      if (p.optional) continue;
      throw new ExpandErr(line.src.length + 1, `${cmd} needs <${p.name}>; usage: ${usage}`);
    }
    const v = tokVal(st, sc, t);
    if (p.optional && !fits(p.type, v)) continue;
    pos.shift();
    bound.set(p.name, check(p, v, t));
  }
  if (pos.length)
    throw new ExpandErr(pos[0]!.col, `${cmd} takes no more arguments; usage: ${usage}`);

  // step flags
  const unless = s.flags.get("unless");
  const unlessVal = unless ? stepFlag(st, sc, unless.value!, "bool", "--unless") : undefined;
  const settleF = s.flags.get("settle");
  const settle = s.flags.has("no-settle")
    ? (false as const)
    : settleF
      ? numOf(settleF.value!)
      : undefined;
  if (settle !== undefined && settleF && s.flags.has("no-settle"))
    throw new ExpandErr(settleF.tok.col, "--settle or --no-settle, not both");

  if (kernel) {
    const flags: Record<string, unknown> = {};
    for (const [name, { tok, value }] of s.flags) {
      if (
        ["unless", "settle", "no-settle", "find", "role"].includes(name) &&
        !(name === "role" && !refParam)
      )
        continue;
      const ft = (opFlags as Record<string, unknown>)[name];
      flags[name] = flagVal(ft as never, value, tok);
    }
    const id = emit(st, sc, cmd as keyof typeof KERNEL, {
      args: Object.fromEntries(bound) as Record<string, Val>,
      flags,
      col: line.head.col,
      ...(unlessVal ? { unless: unlessVal } : {}),
    });
    const type = st.ops.find((o) => o.id === id)!.type;
    const result: Val | null = type === "void" ? null : { k: "op", id, type };
    return {
      result: unlessVal ? "predicated" : result,
      ...(settle !== undefined ? { settle } : {}),
    };
  }

  // a def call: its body, in a scope of its own
  const def = entry!.def;
  const before = st.ops.length;
  const inner: Scope = {
    results: [],
    params: new Map([...bound].map(([k, v]) => [k, v as Val])),
    path: [...sc.path, def.name],
    def,
  };
  for (const [i, body] of def.body.entries()) {
    try {
      inner.path[inner.path.length - 1] = `${def.name}:${i + 1}`;
      inner.results.push(expandLine(st, inner, body).result);
    } catch (e) {
      if (!(e instanceof ExpandErr) || sc.def) throw e;
      throw new ExpandErr(
        line.head.col,
        `in ${def.name} (${def.origin} line ${body.line}): ${e.message}`,
      );
    }
  }
  if (unlessVal)
    for (const op of st.ops.slice(before)) {
      if (op.unless) throw new ExpandErr(unless!.tok.col, `${def.name} has a --unless of its own`);
      op.unless = unlessVal;
    }
  const last = inner.results.at(-1) ?? null;
  return {
    result: unlessVal ? "predicated" : last,
    ...(settle !== undefined ? { settle } : {}),
  };
}

function expandExpect(st: State, sc: Scope, line: Line): Val | null | "predicated" {
  const s = bindFlags(
    sc,
    split(
      line.toks,
      (name) => (name === "within" || name === "since" || name === "unless" ? true : null),
      "expect",
    ),
  );
  s.positional = s.positional.map((t, i) => (i === 0 ? t : litTok(sc, t)));
  const pred = (() => {
    try {
      return parsePred(s.positional, {
        val: (t) => tokVal(st, sc, t),
        end: line.src.length + 1,
      });
    } catch (e) {
      if (e instanceof PredErr) throw new ExpandErr(e.col, e.message);
      throw e;
    }
  })();
  const within = s.flags.get("within");
  const since = s.flags.get("since");
  if (within && (pred.kind === "value" || (pred.kind === "event" && pred.no)))
    throw new ExpandErr(
      within.tok.col,
      pred.kind === "value"
        ? "a value cannot change: --within goes with a state or an event"
        : "no … is checked once: no --within",
    );
  if (since && pred.kind !== "event")
    throw new ExpandErr(since.tok.col, "--since goes with an event");
  if (pred.kind === "value") {
    const t = pred.of.type;
    if (t === "void") throw new ExpandErr(1, "that step gives no value");
    if (pred.op === "count" && t !== "refs" && t !== "json")
      throw new ExpandErr(1, `count wants a find's refs or a list, got ${t}`);
  }
  if (
    pred.kind === "state" &&
    (pred.what === "el" || pred.what === "value") &&
    pred.el.type !== "ref" &&
    pred.el.type !== "refs"
  )
    throw new ExpandErr(1, `an element state wants a ref, got ${pred.el.type}`);
  const unless = s.flags.get("unless");
  emit(st, sc, "expect", {
    args: {},
    flags: {},
    col: line.head.col,
    pred,
    ...(within ? { within: numOf(within.value!) } : {}),
    ...(since ? { since: stepFlag(st, sc, since.value!, null, "--since") } : {}),
    ...(unless ? { unless: stepFlag(st, sc, unless.value!, "bool", "--unless") } : {}),
  });
  return null;
}

// ---- values ----

const lit = (type: Type, v: unknown): Val => ({ k: "lit", type, v });

function tokVal(st: State, sc: Scope, t: Tok): Val {
  switch (t.kind) {
    case "step": {
      const n = t.text === "$_" ? sc.results.length : Number(t.text.slice(1));
      if (t.text === "$_" && n === 0)
        throw new ExpandErr(
          t.col,
          sc.def
            ? "$_ on a def's first line would take the caller's value"
            : "the first step has no earlier step",
        );
      if (n < 1 || n > sc.results.length)
        throw new ExpandErr(
          t.col,
          `${t.text}: refer to an earlier step, $1 to $${sc.results.length}`,
        );
      const r = sc.results[n - 1];
      if (r === "predicated")
        throw new ExpandErr(
          t.col,
          `${t.text}: step ${n} has --unless, so its result may not exist`,
        );
      if (r === null || r === undefined)
        throw new ExpandErr(t.col, `${t.text}: step ${n} gives no value`);
      return r;
    }
    case "param": {
      const v = sc.params.get(t.text.slice(1));
      if (!v) throw noParam(sc, t);
      return v;
    }
    case "ref":
      return lit("ref", t.text);
    case "num":
      return lit("num", Number(t.text));
    case "re": {
      const [re, flags = ""] = t.text.split("\u0000");
      try {
        new RegExp(re!, flags);
      } catch (e) {
        throw new ExpandErr(t.col, `bad regex: ${(e as Error).message}`);
      }
      return lit("regex", { re, flags });
    }
    case "json":
      return jsonVal(st, sc, t);
    case "flag":
      throw new ExpandErr(t.col, `unexpected ${t.text}`);
    default:
      return /^t\d+$/.test(t.text) ? lit("tab", t.text) : lit("string", t.text);
  }
}

/** `{"url": $url}`: holes outside strings become values, filled at run time. */
function jsonVal(st: State, sc: Scope, t: Tok): Val {
  const holes: Record<string, Val> = {};
  let text = "";
  let probe = "";
  const s = t.text;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) if (s[j] === "\\") j++;
      text += s.slice(i, j + 1);
      probe += s.slice(i, j + 1);
      i = j;
      continue;
    }
    const m = c === "$" ? /^\$(?:\d+|_|[A-Za-z]\w*)/.exec(s.slice(i)) : null;
    if (m) {
      const tok: Tok = {
        kind: /^\$(?:\d+|_)$/.test(m[0]) ? "step" : "param",
        text: m[0],
        col: t.col + i,
      };
      const v = tokVal(st, sc, tok);
      const key = `${Object.keys(holes).length}`;
      holes[key] = v;
      text += `$${key}`;
      probe += "null";
      i += m[0].length - 1;
      continue;
    }
    text += c;
    probe += c;
  }
  try {
    JSON.parse(probe);
  } catch (e) {
    throw new ExpandErr(t.col, `bad JSON: ${(e as Error).message}`);
  }
  const vals = Object.values(holes);
  if (vals.every((v) => v.k === "lit"))
    return lit(
      "json",
      JSON.parse(
        text.replace(/\$(\d+)/g, (_, k) => JSON.stringify((holes[k] as { v: unknown }).v)),
      ),
    );
  return { k: "tmpl", type: "json", text, holes };
}

/** Whether a value fits a parameter type (refs fits ref: it narrows at run time). */
function fits(type: ParamType, v: Val): boolean {
  if (Array.isArray(type)) return v.k === "lit" && type.includes(v.v as string);
  switch (type) {
    case "json":
      return true;
    case "ref":
      return v.type === "ref" || v.type === "refs";
    case "string":
    case "rest":
      return v.type === "string" || (v.k === "lit" && v.type === "num") || v.type === "tab";
    case "regex":
      return v.type === "regex" || v.type === "string" || v.type === "tab";
    default:
      return v.type === type;
  }
}

function check(p: ParamSpec, v: Val, t: Tok): Val {
  if (!fits(p.type, v)) {
    const want = Array.isArray(p.type) ? (p.type as string[]).join("|") : p.type;
    const hint = v.type === "json" && p.type !== "json" ? " (give the call --as)" : "";
    throw new ExpandErr(
      t.col,
      `${p.name}: want ${want}, got ${v.k === "lit" && v.type === "string" ? JSON.stringify(v.v) : v.type}${hint}`,
    );
  }
  if ((p.type === "string" || p.type === "rest") && v.k === "lit" && v.type !== "string")
    return lit("string", String(v.v));
  return v;
}

function stepFlag(st: State, sc: Scope, t: Tok, want: Type | null, flag: string): Val {
  if (t.kind !== "step" && t.kind !== "param")
    throw new ExpandErr(t.col, `${flag} takes a step's result ($N), got ${t.text}`);
  const v = tokVal(st, sc, t);
  if (want && v.type !== want) throw new ExpandErr(t.col, `${flag} wants a ${want}, got ${v.type}`);
  if (!want && v.k !== "op") throw new ExpandErr(t.col, `${flag} names a step`);
  return v;
}

function numOf(t: Tok): number {
  if (t.kind !== "num") throw new ExpandErr(t.col, `want a whole number, got ${t.text}`);
  return Number(t.text);
}

function flagVal(
  type: "bool" | "num" | "string" | readonly string[],
  v: Tok | null,
  flag: Tok,
): unknown {
  if (type === "bool") return true;
  if (type === "num") return numOf(v!);
  if (Array.isArray(type) && !type.includes(v!.text))
    throw new ExpandErr(v!.col, `${flag.text}: want ${type.join("|")}, got ${v!.text}`);
  return v!.text;
}

const toSpec = (p: { name: string; type: string }): ParamSpec => ({
  name: p.name,
  type: p.type as ParamType,
});

function usageOf(
  cmd: string,
  params: readonly ParamSpec[],
  flags: Readonly<Record<string, unknown>>,
): string {
  const ps = params.map((p) => {
    const t = Array.isArray(p.type) ? (p.type as string[]).join("|") : p.type;
    const s = `<${p.name}:${t}>${p.many ? "..." : ""}`;
    return p.optional ? `[${s}]` : s;
  });
  const fs = Object.entries(flags).map(([k, t]) =>
    t === "bool" ? `[--${k}]` : `[--${k} ${Array.isArray(t) ? t.join("|") : t}]`,
  );
  return [cmd, ...ps, ...fs].join(" ");
}

// ---- ops ----

function emit(
  st: State,
  sc: Scope,
  op: keyof typeof KERNEL | "expect",
  o: {
    args: Record<string, Val | Val[]>;
    flags: Record<string, unknown>;
    col: number;
    unless?: Val;
    pred?: Op["pred"];
    within?: number;
    since?: Val;
  },
): number {
  const id = st.next++;
  const loc: Loc = { line: st.line, path: [...sc.path] };
  if (op === "expect") {
    const needsTab = o.pred!.kind !== "value";
    if (needsTab && !st.tab) throw noTab(o.col);
    st.ops.push({
      id,
      op,
      args: {},
      flags: {},
      tab: needsTab ? st.tab : null,
      ...(o.unless ? { unless: o.unless } : {}),
      pred: o.pred!,
      ...(o.within !== undefined ? { within: o.within } : {}),
      ...(o.since ? { since: o.since } : {}),
      type: "void",
      effect: "observe",
      guard: false,
      navigates: false,
      loc,
    });
    return id;
  }
  const spec = KERNEL[op] as OpSpec;
  let tab: Val | null = null;
  if (spec.tab === "need") {
    if (!st.tab) throw noTab(o.col);
    tab = st.tab;
  } else if (spec.tab === "own") {
    tab = (o.args.tab as Val | undefined) ?? st.tab;
    if (!tab) throw noTab(o.col);
  }
  const litArgs = Object.fromEntries(
    Object.entries(o.args).map(([k, v]) => [
      k,
      !Array.isArray(v) && v.k === "lit" ? v.v : undefined,
    ]),
  );
  const effect = typeof spec.effect === "function" ? spec.effect(litArgs, o.flags) : spec.effect;
  const type = typeof spec.result === "function" ? spec.result(o.flags) : spec.result;
  st.ops.push({
    id,
    op,
    args: o.args,
    flags: o.flags,
    tab,
    ...(o.unless ? { unless: o.unless } : {}),
    type,
    effect,
    guard: spec.guard === true,
    navigates: op === "cdp" && CDP_NAVIGATES.has(String(litArgs.method)),
    loc,
  });
  if (op === "open" || op === "tab") st.tab = { k: "op", id, type: "tab" };
  if (op === "close" && !o.args.tab) st.tab = null;
  return id;
}

const noParam = (sc: Scope, t: Tok) =>
  new ExpandErr(
    t.col,
    sc.def
      ? `${sc.def.name} has no parameter ${t.text}`
      : `${t.text}: no such argument; pass it in args, or use it inside a def`,
  );

const noTab = (col: number) =>
  new ExpandErr(col, "no current tab: start with -t, open a page, or pick one with tab");
