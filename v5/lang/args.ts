// The caller's arguments (`/run {args}`) as typed literals, bound to `$name` at
// the top level before the script compiles: values never enter the script text
// (the prepared-statement rule). A JSON value's type is its own; three object
// shapes name the types JSON has no word for.
//
//   "text" → string   3 → num   true → bool   [..] / {..} / null → json
//   {"ref": "e12"} → ref   {"tab": "t3"} → tab   {"re": "a.c", "flags": "i"} → regex

import type { CompileError } from "./expand.ts";
import type { Val } from "./ir.ts";

const NAME = /^[A-Za-z]\w*$/;

export function argVals(
  args: Record<string, unknown>,
): { params: Map<string, Val> } | { errors: CompileError[] } {
  const params = new Map<string, Val>();
  const errors: CompileError[] = [];
  const bad = (name: string, message: string) =>
    errors.push({ line: 0, col: 0, message: `args.${name}: ${message}` });
  for (const [name, v] of Object.entries(args)) {
    if (!NAME.test(name)) {
      bad(name, "a name is a letter, then letters, digits or _");
      continue;
    }
    const val = valOf(v);
    if (typeof val === "string") bad(name, val);
    else params.set(name, val);
  }
  return errors.length ? { errors } : { params };
}

function valOf(v: unknown): Val | string {
  if (typeof v === "string") return { k: "lit", type: "string", v };
  if (typeof v === "number")
    return Number.isFinite(v) ? { k: "lit", type: "num", v } : "a number must be finite";
  if (typeof v === "boolean") return { k: "lit", type: "bool", v };
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).sort().join(",");
    if (keys === "ref")
      return typeof o.ref === "string" && /^(?:f\d+)?e\d+$/.test(o.ref)
        ? { k: "lit", type: "ref", v: o.ref }
        : "a ref is e12 or f1e12";
    if (keys === "tab")
      return typeof o.tab === "string" && /^t\d+$/.test(o.tab)
        ? { k: "lit", type: "tab", v: o.tab }
        : "a tab is t3";
    if (keys === "flags,re" || keys === "re") {
      const re = o.re;
      const flags = o.flags ?? "";
      if (typeof re !== "string" || typeof flags !== "string") return "a regex is {re, flags}";
      try {
        new RegExp(re, flags);
      } catch (e) {
        return `bad regex: ${(e as Error).message}`;
      }
      return { k: "lit", type: "regex", v: { re, flags } };
    }
  }
  return { k: "lit", type: "json", v: v ?? null };
}
