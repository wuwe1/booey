// Writes the generated blocks of docs/SPEC.md from the code that defines them:
// the /run command reference from COMMAND_SPECS, the error table from ERRORS.
// `--check` writes nothing and fails when a block on disk differs, so
// `npm run check` catches a SPEC that drifted from the code.
//
// A block sits between `<!-- BEGIN GENERATED: name -->` and
// `<!-- END GENERATED: name -->`. Everything outside the markers is hand-written.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ERRORS } from "../daemon/errors.ts";
import { COMMAND_SPECS } from "../daemon/run/commands.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = resolve(ROOT, "docs/SPEC.md");

/** A table cell: GFM splits rows on `|` even inside code spans. */
const cell = (s) => s.replaceAll("|", "\\|");

const BLOCKS = {
  commands: () => [
    "| command | what it does | settles |",
    "|---|---|---|",
    ...Object.values(COMMAND_SPECS).map(
      (s) => `| \`${cell(s.usage)}\` | ${cell(s.summary)} | ${s.settle ? "✓" : ""} |`,
    ),
  ],
  errors: () => [
    "| code | HTTP | retriable | when |",
    "|---|---|---|---|",
    ...Object.entries(ERRORS).map(
      ([code, e]) => `| \`${code}\` | ${e.http} | ${e.retriable ? "✓" : ""} | ${cell(e.when)} |`,
    ),
  ],
};

function render(doc) {
  let out = doc;
  for (const [name, make] of Object.entries(BLOCKS)) {
    const begin = `<!-- BEGIN GENERATED: ${name} (scripts/gen-spec.mjs; do not edit) -->`;
    const end = `<!-- END GENERATED: ${name} -->`;
    const i = out.indexOf(begin);
    const j = out.indexOf(end);
    if (i < 0 || j < i) throw new Error(`docs/SPEC.md has no "${name}" block markers`);
    out = `${out.slice(0, i + begin.length)}\n${make().join("\n")}\n${out.slice(j)}`;
  }
  return out;
}

const have = readFileSync(SPEC, "utf8");
const want = render(have);
if (process.argv.includes("--check")) {
  if (have !== want) {
    console.error("gen:check FAIL — docs/SPEC.md's generated blocks are stale; run `npm run gen`");
    process.exit(1);
  }
  console.log("gen:check OK — docs/SPEC.md matches COMMAND_SPECS and ERRORS");
} else {
  writeFileSync(SPEC, want);
  console.log("wrote docs/SPEC.md's generated blocks");
}
