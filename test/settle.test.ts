// wait --idle 的单测：「没有加载、没有请求，持续 quietMs」里的「持续」从加载结束才开始算。
// attach 落在导航提交之后、load 之前时，文档请求早已结束、事件里看不到，只剩 load 事件。

import assert from "node:assert/strict";
import { test } from "node:test";
import { PageWatch, waitIdle } from "../daemon/page/settle.ts";

const QUIET = 100;
const later = (ms: number, fn: () => void) => setTimeout(fn, ms);

/** A watch whose attach saw a document still loading and no request. */
function midLoad(): PageWatch {
  const w = new PageWatch();
  w.seed({ id: "F", url: "http://site/poll.html" }, ["interactive", null], true);
  return w;
}

test("a load that ends after the quiet window began still owes a full quiet window", async () => {
  const w = midLoad();
  later(150, () => w.fold("Page.loadEventFired", {}));
  const r = await waitIdle(w, { quietMs: QUIET, capMs: 1000 });
  assert.equal(r.quiet, true);
  assert.ok(r.ms >= 150 + QUIET - 5, `idle after ${r.ms}ms; the load ended at 150ms`);
});

test("a page that starts fetching just after its load is not idle at the load", async () => {
  const w = midLoad();
  let n = 0;
  let poll: ReturnType<typeof setInterval> | undefined;
  later(150, () => {
    w.fold("Page.loadEventFired", {});
    poll = setInterval(() => {
      const requestId = `r${++n}`;
      w.fold("Network.requestWillBeSent", { requestId, type: "Fetch", request: { url: "/api" } });
      later(40, () => w.fold("Network.loadingFinished", { requestId }));
    }, 60);
  });
  const r = await waitIdle(w, { quietMs: QUIET, capMs: 600 });
  clearInterval(poll);
  assert.equal(r.quiet, false, `answered idle after ${r.ms}ms on a page that keeps fetching`);
});

test("a page quiet since before the attach is idle at once", async () => {
  const w = new PageWatch();
  w.seed({ id: "F", url: "http://site/" }, ["complete", 5_000], false);
  const r = await waitIdle(w, { quietMs: QUIET, capMs: 1000 });
  assert.equal(r.quiet, true);
  assert.ok(r.ms < 20, `took ${r.ms}ms`);
});

test("an attach that took a while dates the quiet window from the page's own timing, not its start", async () => {
  const w = new PageWatch();
  await new Promise((r) => setTimeout(r, 200));
  w.seed({ id: "F", url: "http://site/poll.html" }, ["complete", 10], true);
  later(50, () =>
    w.fold("Network.requestWillBeSent", {
      requestId: "r1",
      type: "Fetch",
      request: { url: "/api" },
    }),
  );
  const r = await waitIdle(w, { quietMs: QUIET, capMs: 400 });
  assert.equal(
    r.quiet,
    false,
    `answered idle after ${r.ms}ms; the page loaded 10ms before the seed`,
  );
});
