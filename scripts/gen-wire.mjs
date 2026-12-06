// Writes extension/wire.gen.js from daemon/wire.ts, and v5/extension/wire.gen.js
// from v5/wire.ts. `--check` writes nothing and fails when a file on disk differs,
// so `npm run check` catches a stale copy.
//
// The extension is a classic service worker script (importScripts), so the copy
// is plain top-level declarations. Each one carries a JSDoc type pointing back
// at wire.ts, which is how background.js gets typed signatures under @ts-check.
// Function bodies are Node's own type-stripped source (types become spaces);
// tidy() only collapses those spaces.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as v4 from "../daemon/wire.ts";
import * as v5 from "../v5/wire.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = [
  { wire: v4, src: "daemon/wire.ts", out: "extension/wire.gen.js", from: "../daemon/wire.ts" },
  { wire: v5, src: "v5/wire.ts", out: "v5/extension/wire.gen.js", from: "../wire.ts" },
];
const CONSTANTS = ["PROTOCOL_VERSION", "DEFAULT_PORT"];
const FUNCTIONS = ["matchesFilter", "classifyChromeError"];

function tidy(src) {
  return src
    .split("\n")
    .map((line) => {
      const [, indent, rest] = /^(\s*)(.*)$/.exec(line);
      return indent + rest.replace(/ {2,}/g, " ").replace(/ ([,)])/g, "$1");
    })
    .join("\n");
}

function render({ wire, src: from_, from }) {
  const typeOf = (name) => `/** @type {typeof import("${from}").${name}} */`;
  const parts = [
    `// GENERATED from ${from_} by scripts/gen-wire.mjs. Do not edit: change`,
    "// wire.ts and run `npm run gen`. `npm run gen:check` fails when this is stale.",
    "",
  ];
  for (const name of CONSTANTS)
    parts.push(typeOf(name), `const ${name} = ${JSON.stringify(wire[name])};`, "");
  for (const name of FUNCTIONS) {
    const src = tidy(wire[name].toString());
    if (!src.startsWith(`function ${name}(`)) throw new Error(`${name}: unexpected source shape`);
    parts.push(typeOf(name), `const ${name} = ${src};`, "");
  }
  return parts.join("\n");
}

let stale = false;
for (const t of TARGETS) {
  const out = resolve(ROOT, t.out);
  const want = render(t);
  if (!process.argv.includes("--check")) {
    writeFileSync(out, want);
    console.log(`wrote ${t.out}`);
    continue;
  }
  let have = "";
  try {
    have = readFileSync(out, "utf8");
  } catch {}
  if (have !== want) {
    console.error(`gen:check FAIL — ${t.out} is stale; run \`npm run gen\``);
    stale = true;
  } else console.log(`gen:check OK — ${t.out} matches ${t.src}`);
}
if (stale) process.exit(1);
