// extension/port.js 的单测：端口解析的优先级与回退。
// port.js 是 service worker 里 importScripts 的经典脚本（无 export），这里用 vm 加载。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const src = readFileSync(new URL("../extension/port.js", import.meta.url), "utf8");
const ctx: { resolvePort?: (c: unknown, f: number) => number } = {};
vm.runInNewContext(`${src}\nthis.resolvePort = resolvePort;`, ctx);
const resolvePort = ctx.resolvePort!;

test("no booey.json -> fallback (the 9225 default path)", () => {
  assert.equal(resolvePort(null, 9225), 9225);
  assert.equal(resolvePort(undefined, 9225), 9225);
  assert.equal(resolvePort({}, 9225), 9225);
});

test("booey.json port wins over the fallback", () => {
  assert.equal(resolvePort({ port: 9299 }, 9225), 9299);
});

test("a bad port falls through to the fallback", () => {
  for (const port of ["9299", 0, -1, 65536, 1.5, null, NaN]) {
    assert.equal(resolvePort({ port }, 9225), 9225, String(port));
  }
});
