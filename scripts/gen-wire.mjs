// Writes extension/wire.gen.js from daemon/wire.ts. `--check` writes nothing and
// fails when the file on disk differs, so `npm run check` catches a stale copy.
//
// The extension is a classic service worker script (importScripts), so the copy
// is plain top-level declarations. Each one carries a JSDoc type pointing back
// at wire.ts, which is how background.js gets typed signatures under @ts-check.
// Function bodies are Node's own type-stripped source (types become spaces);
// tidy() only collapses those spaces.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as wire from "../daemon/wire.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "extension/wire.gen.js");
const CONSTANTS = ["PROTOCOL_VERSION", "DEFAULT_PORT"];
const FUNCTIONS = ["matchesFilter", "classifyChromeError"];

const typeOf = (name) => `/** @type {typeof import("../daemon/wire.ts").${name}} */`;

function tidy(src) {
  return src
    .split("\n")
    .map((line) => {
      const [, indent, rest] = /^(\s*)(.*)$/.exec(line);
      return indent + rest.replace(/ {2,}/g, " ").replace(/ ([,)])/g, "$1");
    })
    .join("\n");
}

function render() {
  const parts = [
    "// GENERATED from daemon/wire.ts by scripts/gen-wire.mjs. Do not edit: change",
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

const want = render();
if (process.argv.includes("--check")) {
  let have = "";
  try {
    have = readFileSync(OUT, "utf8");
  } catch {}
  if (have !== want) {
    console.error("gen:check FAIL — extension/wire.gen.js is stale; run `npm run gen`");
    process.exit(1);
  }
  console.log("gen:check OK — extension/wire.gen.js matches daemon/wire.ts");
} else {
  writeFileSync(OUT, want);
  console.log("wrote extension/wire.gen.js");
}
