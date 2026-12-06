// Script text ⇄ Step[], and `steps` JSON → Step[], all driven by COMMAND_SPECS.
//
// Grammar: one command per line; blank lines and `#` comments are skipped (an
// unquoted token that starts with `#` ends the line). Arguments split on
// spaces; "double quotes" group, with \" and \\ escapes. Flags are `--name
// value` or `--name`; an unknown flag is an error. A `rest` arg (eval's JS,
// cdp's params) takes the rest of the line verbatim. The whole script is
// checked before anything runs: any problem is reported with its line and
// column, and nothing runs.

import { parseChord } from "../page/input.ts";
import type { ParseError, Step, StepCmd } from "./ast.ts";
import {
  type ArgKind,
  type ArgSpec,
  COMMAND_SPECS,
  type CommandSpec,
  type FlagKind,
  type Raw,
  RENAMED,
  SpecError,
} from "./commands.ts";

type AnySpec = CommandSpec<StepCmd>;

const specOf = (cmd: string): AnySpec | undefined =>
  Object.hasOwn(COMMAND_SPECS, cmd) ? (COMMAND_SPECS[cmd as StepCmd] as AnySpec) : undefined;

const SETTLE_FLAGS: Record<string, FlagKind> = { settle: "int", "no-settle": "bool" };

function flagsOf(spec: AnySpec): Record<string, FlagKind> {
  return { ...spec.flags, ...(spec.settle ? SETTLE_FLAGS : {}) };
}

const COMMANDS = Object.keys(COMMAND_SPECS).join(" ");

// ---- kinds ----

/** A value of `kind`, or why it is not one. */
function checkKind(kind: ArgKind, v: unknown): string | null {
  if (Array.isArray(kind))
    return kind.includes(v as string) ? null : `want ${kind.join("|")}, got ${String(v)}`;
  switch (kind) {
    case "ref":
      return typeof v === "string" && /^(?:(?:f\d+)?e\d+|\$(?:\d+|_))$/.test(v)
        ? null
        : `want a ref like e52 or f1e33, or a step's result like $2 or $_, got ${JSON.stringify(v)}`;
    case "handle":
      return typeof v === "string" && /^t\d+$/.test(v)
        ? null
        : `want a tab handle like t7, got ${JSON.stringify(v)}`;
    case "int":
      return Number.isSafeInteger(v) && (v as number) >= 0
        ? null
        : `want a whole number, got ${JSON.stringify(v)}`;
    default:
      return typeof v === "string" ? null : `want a string, got ${JSON.stringify(v)}`;
  }
}

/** A text token as a value of `kind`: ints are numbers, everything else stays text. */
function fromToken(kind: ArgKind | FlagKind, text: string): unknown {
  return kind === "int" && /^\d+$/.test(text) ? Number(text) : text;
}

// ---- raw ⇄ step ----

/** Raw args and flags → a Step, through the spec's toStep. Throws SpecError. */
function build(cmd: StepCmd, spec: AnySpec, raw: Raw): Step {
  const { settle, "no-settle": noSettle, ...rest } = raw;
  if (settle !== undefined && noSettle) throw new SpecError("--settle or --no-settle, not both");
  const fields = spec.toStep ? spec.toStep(rest) : rest;
  if (cmd === "press") {
    try {
      parseChord(String(rest.key));
    } catch (e) {
      throw new SpecError((e as Error).message, "key");
    }
  }
  const out: Record<string, unknown> = { cmd };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v;
  if (noSettle) out.settle = false;
  else if (settle !== undefined) out.settle = settle;
  return out as Step;
}

/** A Step → raw args and flags, through the spec's toRaw. */
function unbuild(spec: AnySpec, step: Step): Raw {
  const { settle, ...rest } = step as Step & { settle?: number | false };
  const raw: Raw = spec.toRaw ? spec.toRaw(rest as never) : { ...rest };
  delete raw.cmd;
  if (settle === false) raw["no-settle"] = true;
  else if (settle !== undefined) raw.settle = settle;
  return raw;
}

// ---- text → tokens ----

interface Token {
  text: string;
  col: number;
  quoted: boolean;
}

class Cursor {
  i = 0;
  readonly line: string;
  constructor(line: string) {
    this.line = line;
  }
  skipSpace(): void {
    while (this.i < this.line.length && /\s/.test(this.line[this.i]!)) this.i++;
  }
  get done(): boolean {
    return this.i >= this.line.length;
  }
  /** The next token, or null at the end of the line or at a comment. */
  token(): Token | null {
    this.skipSpace();
    if (this.done) return null;
    const col = this.i + 1;
    if (this.line[this.i] === '"') {
      let text = "";
      for (this.i++; this.i < this.line.length; this.i++) {
        const c = this.line[this.i]!;
        if (c === '"') {
          this.i++;
          return { text, col, quoted: true };
        }
        if (c === "\\" && (this.line[this.i + 1] === '"' || this.line[this.i + 1] === "\\")) {
          text += this.line[++this.i];
          continue;
        }
        text += c;
      }
      throw new SpecErrorAt("unterminated quote", col);
    }
    if (this.line[this.i] === "#") {
      this.i = this.line.length;
      return null;
    }
    const start = this.i;
    while (this.i < this.line.length && !/\s/.test(this.line[this.i]!)) this.i++;
    return { text: this.line.slice(start, this.i), col, quoted: false };
  }
  /** The rest of the line verbatim, trimmed; null when nothing is left. */
  rest(): Token | null {
    this.skipSpace();
    if (this.done) return null;
    const col = this.i + 1;
    const text = this.line.slice(this.i).trimEnd();
    this.i = this.line.length;
    return { text, col, quoted: false };
  }
}

/** The arg's stand-in flag was given (`--find` for `<ref>`): the arg is not taken. */
function insteadOf(a: ArgSpec, raw: Raw): boolean {
  return a.orFlags !== undefined && raw[a.orFlags[0]!] !== undefined;
}

/** Any stand-in flag was given: the arg is not required (toStep says what is missing). */
function standIn(a: ArgSpec, raw: Raw): boolean {
  return a.orFlags?.some((f) => raw[f] !== undefined) ?? false;
}

class SpecErrorAt extends Error {
  readonly col: number;
  constructor(message: string, col: number) {
    super(message);
    this.col = col;
  }
}

/** One script line → a Step. Throws SpecErrorAt. */
function parseLine(line: string): Step | null {
  const cur = new Cursor(line);
  const head = cur.token();
  if (!head) return null;
  const cmd = head.text;
  const spec = specOf(cmd);
  if (!spec || head.quoted)
    throw new SpecErrorAt(
      `unknown command ${JSON.stringify(cmd)}; commands: ${COMMANDS}`,
      head.col,
    );
  const flags = flagsOf(spec);
  const raw: Raw = {};
  const cols: Record<string, number> = {};
  let argAt = 0;
  for (;;) {
    let next = spec.args[argAt];
    const peek = cur.i;
    let tok = cur.token();
    if (!tok) break;
    const flagName = tok.quoted
      ? null
      : (spec.alias?.[tok.text] ?? (tok.text.startsWith("--") ? tok.text.slice(2) : null));
    if (flagName !== null) {
      const kind = flags[flagName];
      if (!kind) {
        const renamed = RENAMED[flagName];
        if (renamed) throw new SpecErrorAt(renamed, tok.col);
        const known = Object.keys(flags).map((f) => `--${f}`);
        throw new SpecErrorAt(
          `${cmd} has no flag ${tok.text}${known.length ? `; flags: ${known.join(" ")}` : ""}`,
          tok.col,
        );
      }
      if (flagName in raw) throw new SpecErrorAt(`${tok.text} given twice`, tok.col);
      cols[flagName] = tok.col;
      if (kind === "bool") {
        raw[flagName] = true;
        continue;
      }
      const val = cur.token();
      if (!val) throw new SpecErrorAt(`${tok.text} needs a value`, tok.col);
      const v = fromToken(kind, val.text);
      const why = checkKind(kind === "int" ? "int" : "string", v);
      if (why) throw new SpecErrorAt(`${tok.text}: ${why}`, val.col);
      raw[flagName] = v;
      continue;
    }
    if (next && insteadOf(next, raw)) next = spec.args[++argAt];
    if (!next)
      throw new SpecErrorAt(`${cmd} takes no more arguments; usage: ${spec.usage}`, tok.col);
    if (next.kind === "rest") {
      cur.i = peek;
      tok = cur.rest()!;
    }
    const v = fromToken(next.kind, tok.text);
    const why = checkKind(next.kind, v);
    if (why) {
      const or = next.orFlags
        ? ` (or --${next.orFlags[0]} <text>, before the other arguments)`
        : "";
      throw new SpecErrorAt(`${next.name}: ${why}${or}`, tok.col);
    }
    cols[next.name] ??= tok.col;
    if (next.many) raw[next.name] = [...((raw[next.name] as unknown[]) ?? []), v];
    else {
      raw[next.name] = v;
      argAt++;
    }
  }
  const missing = spec.args.find(
    (a) => !a.optional && raw[a.name] === undefined && !standIn(a, raw),
  );
  if (missing)
    throw new SpecErrorAt(`${cmd} needs <${missing.name}>; usage: ${spec.usage}`, line.length + 1);
  try {
    return build(cmd as StepCmd, spec, raw);
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    throw new SpecErrorAt(e.message, (e.at && cols[e.at]) || head.col);
  }
}

// ---- public ----

export type Parsed = { steps: Step[]; lines: number[] } | { errors: ParseError[] };

/** A script → its steps and the line each came from, or every problem found. */
export function parseScript(src: string): Parsed {
  const steps: Step[] = [];
  const lines: number[] = [];
  const errors: ParseError[] = [];
  src.split(/\r?\n/).forEach((text, i) => {
    try {
      const step = parseLine(text);
      if (step) {
        steps.push(step);
        lines.push(i + 1);
      }
    } catch (e) {
      if (!(e instanceof SpecErrorAt)) throw e;
      errors.push({ line: i + 1, col: e.col, message: e.message });
    }
  });
  if (errors.length) return { errors };
  if (!steps.length)
    return { errors: [{ line: 1, col: 1, message: "the script has no commands" }] };
  const bad = bindStepRefs(steps, lines);
  return bad.length ? { errors: bad } : { steps, lines };
}

/** One JSON step → a checked, normalized Step. Throws SpecError. */
function checkStep(input: unknown): Step {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new SpecError("a step is an object with a cmd");
  const cmd = (input as { cmd?: unknown }).cmd;
  const spec = typeof cmd === "string" ? specOf(cmd) : undefined;
  if (!spec) throw new SpecError(`unknown cmd ${JSON.stringify(cmd)}; commands: ${COMMANDS}`);
  const raw = unbuild(spec, input as Step);
  const flags = flagsOf(spec);
  const args = new Map<string, ArgSpec>(spec.args.map((a) => [a.name, a]));
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const arg = args.get(k);
    const flag = flags[k];
    if (!arg && !flag)
      throw new SpecError(
        RENAMED[k]
          ? `${RENAMED[k]}: field "${k}" is "chars"`
          : `${cmd} has no field ${JSON.stringify(k)}`,
      );
    if (flag === "bool") {
      if (typeof v !== "boolean") throw new SpecError(`${k}: want true or false`);
      if (!v) delete raw[k];
      continue;
    }
    const kind = arg?.kind ?? (flag === "int" ? "int" : "string");
    const values = arg?.many ? (Array.isArray(v) ? v : [v]) : [v];
    for (const x of values) {
      const why = checkKind(kind === "rest" ? "string" : kind, x);
      if (why) throw new SpecError(`${k}: ${why}`);
    }
  }
  const missing = spec.args.find(
    (a) => !a.optional && raw[a.name] === undefined && !standIn(a, raw),
  );
  if (missing) throw new SpecError(`${cmd} needs ${missing.name}`);
  return build(cmd as StepCmd, spec, raw);
}

/** `steps` sent as JSON → checked Steps, or every problem (line = the step's index + 1). */
export function parseSteps(input: unknown[]): Parsed {
  const steps: Step[] = [];
  const errors: ParseError[] = [];
  input.forEach((s, i) => {
    try {
      steps.push(checkStep(s));
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      errors.push({ line: i + 1, col: 1, message: `step ${i + 1}: ${e.message}` });
    }
  });
  if (errors.length) return { errors };
  if (!steps.length) return { errors: [{ line: 1, col: 1, message: "steps is empty" }] };
  const lines = steps.map((_, i) => i + 1);
  const bad = bindStepRefs(steps, lines);
  return bad.length ? { errors: bad } : { steps, lines };
}

// ---- step references ($2, $_) ----

/** What a command's result is, when a later step may refer to it. */
const PRODUCES: Partial<Record<StepCmd, "ref">> = { find: "ref" };

/** The ref fields of a step that may hold a step reference: an action's target. */
function refSlots(step: Step): { holder: Record<string, unknown>; key: string }[] {
  const s = step as unknown as Record<string, unknown>;
  return typeof s.ref === "string" ? [{ holder: s, key: "ref" }] : [];
}

/**
 * Writes `$_` as the previous step's number, and checks every `$N`: it names an
 * earlier step, and that step's result is a ref (a `find`). In place.
 */
function bindStepRefs(steps: Step[], lines: number[]): ParseError[] {
  const errors: ParseError[] = [];
  steps.forEach((step, i) => {
    for (const { holder, key } of refSlots(step)) {
      const v = holder[key] as string;
      if (!v.startsWith("$")) continue;
      const n = v === "$_" ? i : Number(v.slice(1));
      const line = lines[i]!;
      if (!(n >= 1 && n <= i)) {
        const range =
          i === 0 ? "the first step has no earlier step" : `refer to an earlier step, $1 to $${i}`;
        errors.push({ line, col: 1, message: `${v}: ${range}` });
        continue;
      }
      const from = steps[n - 1]!;
      if (PRODUCES[from.cmd] !== "ref") {
        errors.push({
          line,
          col: 1,
          message: `${v} is step ${n}, ${from.cmd}, which gives no ref; find gives one`,
        });
        continue;
      }
      holder[key] = `$${n}`;
    }
  });
  return errors;
}

/** The step references a step holds (v4 runs none). */
export function stepRefsIn(step: Step): string[] {
  return refSlots(step)
    .map(({ holder, key }) => holder[key] as string)
    .filter((v) => v.startsWith("$"));
}

/** Bare unless it would read differently: empty, spaced, quote- or comment-led, or flag-like. */
function quote(text: string, spec: AnySpec): string {
  const flagLike = text.startsWith("--") || spec.alias?.[text] !== undefined;
  if (text !== "" && !/\s/.test(text) && !/^["#]/.test(text) && !flagLike) return text;
  return `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** A Step → its canonical script line (flags in table order; a rest arg last, verbatim). */
export function formatStep(step: Step): string {
  const spec = specOf(step.cmd)!;
  const raw = unbuild(spec, step);
  // Stand-in flags in use go first: the positional after them must not read as the arg they replace.
  const lead = new Set(spec.args.flatMap((a) => (insteadOf(a, raw) ? a.orFlags! : [])));
  const first: string[] = [];
  const flags: string[] = [];
  for (const [name, kind] of Object.entries(flagsOf(spec))) {
    const v = raw[name];
    if (v === undefined || v === false) continue;
    (lead.has(name) ? first : flags).push(
      kind === "bool" ? `--${name}` : `--${name} ${quote(String(v), spec)}`,
    );
  }
  const args: string[] = [];
  for (const a of spec.args) {
    const v = raw[a.name];
    if (v === undefined) continue;
    if (a.kind === "rest") args.push(String(v));
    else for (const x of a.many ? (v as unknown[]) : [v]) args.push(quote(String(x), spec));
  }
  const hasRest = spec.args.some((a) => a.kind === "rest");
  return [step.cmd, ...first, ...(hasRest ? [...flags, ...args] : [...args, ...flags])].join(" ");
}

/** Static check: every tab-scoped step has a current tab before it runs. */
export function checkTabs(steps: Step[], lines: number[], startsWithTab: boolean): ParseError[] {
  const errors: ParseError[] = [];
  let current = startsWithTab;
  steps.forEach((s, i) => {
    const spec = specOf(s.cmd)!;
    const needs = spec.needsTab ? spec.needsTab(s as never) : true;
    if (needs && !current)
      errors.push({
        line: lines[i]!,
        col: 1,
        message: `${s.cmd} needs a current tab: pass -t <handle>, or open / tab first`,
      });
    if (s.cmd === "open" || s.cmd === "tab") current = true;
    if (s.cmd === "close" && !s.tab) current = false;
  });
  return errors;
}

/** One line per command: usage, then what it does. */
export function helpText(): string {
  const specs = Object.values(COMMAND_SPECS) as AnySpec[];
  const width = Math.max(...specs.map((s) => s.usage.length));
  return specs.map((s) => `${s.usage.padEnd(width)}  ${s.summary}`).join("\n");
}
