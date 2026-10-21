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

test("no booey.json -> fallback (the 9224 default path)", () => {
  assert.equal(resolvePort(null, 9224), 9224);
  assert.equal(resolvePort(undefined, 9224), 9224);
  assert.equal(resolvePort({}, 9224), 9224);
});

test("booey.json port wins over the fallback", () => {
  assert.equal(resolvePort({ port: 9299 }, 9224), 9299);
});

test("a bad port falls through to the fallback", () => {
  for (const port of ["9299", 0, -1, 65536, 1.5, null, NaN]) {
    assert.equal(resolvePort({ port }, 9224), 9224, String(port));
  }
});

test("background.js uses resolvePort with DEFAULT_PORT 9224", () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(bg, /const DEFAULT_PORT = 9224;/);
  assert.match(bg, /resolvePort\(config, DEFAULT_PORT\)/);
});
