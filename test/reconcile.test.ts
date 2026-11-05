// planReconcile 的单测：hello.attached（扩展此刻持有的调试会话）对照 daemon 的 attachment，
// 分出 keep / end / adopt。纯函数，不起 daemon。

import assert from "node:assert/strict";
import { test } from "node:test";
import { planReconcile } from "../daemon/state.ts";
import type { ChromeTabId, WireFilter } from "../daemon/wire.ts";

const t = (n: number) => n as ChromeTabId;
const NAV: WireFilter = { exact: ["Page.frameNavigated"], wild: [] };

test("a session both sides hold is kept, whether or not the filter survived", () => {
  const plan = planReconcile(new Set([t(1), t(2)]), [
    { tab: t(1), filter: NAV },
    { tab: t(2), filter: null },
  ]);
  assert.deepEqual(plan, { keep: [1, 2], end: [], adopt: [] });
});

test("an attachment the extension no longer holds ends", () => {
  const plan = planReconcile(new Set([t(1), t(2)]), [{ tab: t(2), filter: NAV }]);
  assert.deepEqual(plan, { keep: [2], end: [1], adopt: [] });
});

test("a session the daemon has no attachment for is adopted with what the extension reports", () => {
  const plan = planReconcile(new Set(), [
    { tab: t(3), filter: NAV },
    { tab: t(4), filter: null },
  ]);
  assert.deepEqual(plan, {
    keep: [],
    end: [],
    adopt: [
      { tab: 3, filter: NAV },
      { tab: 4, filter: null },
    ],
  });
});

test("nothing on either side: nothing to do", () => {
  assert.deepEqual(planReconcile(new Set(), []), { keep: [], end: [], adopt: [] });
});
