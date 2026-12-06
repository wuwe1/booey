// The shipped definitions (prelude.booey), and compile() against them.

import { readFileSync } from "node:fs";
import { type Compiled, type CompileOptions, compile } from "./expand.ts";

export const PRELUDE = readFileSync(new URL("./prelude.booey", import.meta.url), "utf8");

export const compileScript = (script: string, opts: CompileOptions): Compiled =>
  compile(script, PRELUDE, opts);
