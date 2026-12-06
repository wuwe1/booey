// extension/wire.gen.js 是 daemon/wire.ts 生成的经典脚本（无 export），这里用 vm 加载，
// 断言它与 wire.ts 行为一致：常量相同，过滤与 Chrome 报错分类在同一组输入上给同一答案。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import * as wire from "../daemon/wire.ts";

const src = readFileSync(new URL("../extension/wire.gen.js", import.meta.url), "utf8");
const ctx: { gen?: typeof wire } = {};
vm.runInNewContext(
  `${src}\nthis.gen = { PROTOCOL_VERSION, DEFAULT_PORT, matchesFilter, classifyChromeError };`,
  ctx,
);
const gen = ctx.gen!;

test("the extension speaks the daemon's protocol version and default port", () => {
  assert.equal(gen.PROTOCOL_VERSION, wire.PROTOCOL_VERSION);
  assert.equal(gen.DEFAULT_PORT, wire.DEFAULT_PORT);
  assert.equal(gen.DEFAULT_PORT, 9225);
});

test("the extension's filter passes exactly the subscribed methods", () => {
  const f = { exact: ["Page.frameNavigated"], wild: ["Network"] };
  const cases: [string, boolean][] = [
    ["Page.frameNavigated", true],
    ["Page.loadEventFired", false],
    ["Network.dataReceived", true],
    ["NetworkX.foo", false],
    ["Network", false],
  ];
  for (const [method, want] of cases) {
    assert.equal(gen.matchesFilter(f, method), want, method);
    assert.equal(wire.matchesFilter(f, method), want, method);
  }
});

test("each Chrome error text lands on its kind, in the extension and the daemon alike", () => {
  const cases: [wire.ChromeApi, string, wire.ExtErr][] = [
    ["tabs", "No tab with id: 42.", { kind: "no_tab", message: "No tab with id: 42." }],
    // chrome.debugger's wording for the same thing (measured on real Chromium).
    ["send", "No tab with given id 42.", { kind: "no_tab", message: "No tab with given id 42." }],
    ["attach", "No tab with given id 42.", { kind: "no_tab", message: "No tab with given id 42." }],
    [
      "attach",
      "Another debugger is already attached to the tab with id: 7.",
      {
        kind: "debugger_busy",
        message: "Another debugger is already attached to the tab with id: 7.",
      },
    ],
    [
      "send",
      "Debugger is not attached to the tab with id: 7.",
      { kind: "not_attached", message: "Debugger is not attached to the tab with id: 7." },
    ],
    [
      "send",
      '{"code":-32001,"message":"Session with given id not found."}',
      { kind: "no_session", message: "Session with given id not found.", cdpCode: -32001 },
    ],
    [
      "send",
      `{"code":-32601,"message":"'Foo.bar' wasn't found"}`,
      { kind: "cdp", message: "'Foo.bar' wasn't found", cdpCode: -32601 },
    ],
    [
      "attach",
      "Cannot access a chrome:// URL",
      { kind: "chrome", message: "Cannot access a chrome:// URL" },
    ],
    ["send", "{not json", { kind: "chrome", message: "{not json" }],
  ];
  for (const [api, message, want] of cases) {
    // Spread: the vm's objects carry another realm's prototype.
    assert.deepEqual({ ...gen.classifyChromeError(api, message) }, want, message);
    assert.deepEqual(wire.classifyChromeError(api, message), want, message);
  }
});
