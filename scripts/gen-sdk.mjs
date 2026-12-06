// Writes v5/client/sigs.gen.ts: the signature of every verb the SDK exposes as a
// method (docs/design.md §13), from the kernel table and the prelude's defs. A
// def's result type is what the expander gives a call to it. The SDK derives its
// method types from this table, so a new def in prelude.booey is a new typed
// method after `npm run gen`. `--check` writes nothing and fails when the file
// on disk differs.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KERNEL } from "../v5/lang/kernel.ts";
import { compileScript, PRELUDE } from "../v5/lang/prelude.ts";
import { readSource } from "../v5/lang/syntax.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "v5/client/sigs.gen.ts";

/** Kernel ops that are plain page verbs; the rest (open, tab, call, query, ...) are written by hand. */
const KERNEL_VERBS = ["pointer", "key", "keys", "text", "snap", "find", "cdp"];

const SAMPLE = {
  ref: "e1",
  string: '"x"',
  rest: "x",
  num: "1",
  bool: "true",
  json: "{}",
  tab: "t1",
};

const sigs = {};
for (const name of KERNEL_VERBS) {
  const spec = KERNEL[name];
  sigs[name] = {
    params: spec.params.map((p) => ({
      name: p.name,
      type: p.type,
      ...(p.optional ? { optional: true } : {}),
    })),
    flags: spec.flags,
    result: typeof spec.result === "string" ? spec.result : "json",
  };
}
for (const def of readSource(PRELUDE, "prelude").source.defs) {
  const call = `${def.name} ${def.params.map((p) => SAMPLE[p.type] ?? "x").join(" ")}`;
  const r = compileScript(call, { tab: true });
  if ("errors" in r) throw new Error(`${call}: ${r.errors[0].message}`);
  sigs[def.name] = {
    params: def.params.map((p) => ({ name: p.name, type: p.type })),
    flags: {},
    result: r.program.units[0].type,
  };
}

const text = [
  "// GENERATED from v5/lang/kernel.ts and v5/lang/prelude.booey by scripts/gen-sdk.mjs.",
  "// Do not edit: run `npm run gen`. `npm run gen:check` fails when this is stale.",
  "",
  `export const SIGS = ${JSON.stringify(sigs, null, 2)} as const;`,
  "",
].join("\n");

const path = resolve(ROOT, OUT);
if (process.argv.includes("--check")) {
  let now = "";
  try {
    now = readFileSync(path, "utf8");
  } catch {}
  if (now !== text) {
    console.error(`${OUT} is stale: run npm run gen`);
    process.exit(1);
  }
} else writeFileSync(path, text);
