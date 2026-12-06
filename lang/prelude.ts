// The shipped definitions (prelude.booey), and compile() against them.

import { readFileSync } from "node:fs";
import { type Compiled, type CompileOptions, compile } from "./expand.ts";
import { KERNEL, type ParamType } from "./kernel.ts";
import { EL_STATES, EVENTS } from "./predicate.ts";
import { readSource } from "./syntax.ts";

export const PRELUDE = readFileSync(new URL("./prelude.booey", import.meta.url), "utf8");

export const compileScript = (script: string, opts: CompileOptions): Compiled =>
  compile(script, PRELUDE, opts);

const shape = (name: string, t: ParamType | string, optional?: boolean) => {
  const v = Array.isArray(t) ? t.join("|") : `${name}:${t}`;
  return optional ? `[${v}]` : v;
};

/** `booey run --help`: every primitive with its summary, then every shipped def. */
export function helpText(): string {
  const prim = Object.entries(KERNEL).map(([name, k]) => {
    const params = k.params.map((p) => shape(p.name, p.type, "optional" in p && p.optional));
    const flags = Object.entries(k.flags).map(([f, t]) =>
      t === "bool" ? `[--${f}]` : `[--${f} ${Array.isArray(t) ? t.join("|") : t}]`,
    );
    return `  ${[name, ...params, ...flags].join(" ")}\n      ${k.summary}`;
  });
  const defs = readSource(PRELUDE, "prelude").source.defs.map(
    (d) => `  ${[d.name, ...d.params.map((p) => shape(p.name, p.type))].join(" ")}`,
  );
  return [
    "Primitives:",
    ...prim,
    "  expect <predicate> [--within ms] [--since $N] [--unless $N]",
    '      the one wait and assert. value, checked once: $N = "x" | $N ~ /re/ | $N count n',
    `      state, until it holds: [not] text "x" | url /re/ | title /re/ | <ref> ${EL_STATES.join("|")}`,
    `      event, since the last action: [no] ${EVENTS.join("|")} [/re/] [status n]`,
    "",
    'Verbs (lang/prelude.booey; every action takes a ref or --find "text" [--role r]):',
    ...defs,
  ].join("\n");
}
