// L1 手感助手的纯函数单测：网络事件折叠 + 匹配。
// waitFor*/withTab 的端到端在 client.mjs（驱动真 mock）。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectNetRecords,
  inFlightCount,
  matchFinishedResponses,
  type RelayEvent,
} from "../clients/ts/index.ts";

function ev(method: string, params: unknown, seq: number): RelayEvent {
  return { seq, method, params, ts: 0 };
}

test("collectNetRecords folds the three Network events per requestId", () => {
  const recs = collectNetRecords([
    ev(
      "Network.requestWillBeSent",
      { requestId: "R1", request: { method: "GET", url: "https://x.com/api/list" } },
      1,
    ),
    ev(
      "Network.responseReceived",
      { requestId: "R1", response: { status: 200, mimeType: "application/json" } },
      2,
    ),
    ev("Network.loadingFinished", { requestId: "R1" }, 3),
    ev(
      "Network.requestWillBeSent",
      { requestId: "R2", request: { method: "POST", url: "https://x.com/other" } },
      4,
    ),
  ]);
  const r1 = recs.get("R1")!;
  assert.equal(r1.url, "https://x.com/api/list");
  assert.equal(r1.method, "GET");
  assert.equal(r1.status, 200);
  assert.equal(r1.mimeType, "application/json");
  assert.equal(r1.finished, true);
  assert.equal(recs.get("R2")!.finished, undefined); // not finished
});

test("collectNetRecords accumulates across batches into the same map", () => {
  const into = collectNetRecords([
    ev("Network.requestWillBeSent", { requestId: "R1", request: { url: "https://x.com/a" } }, 1),
  ]);
  collectNetRecords([ev("Network.loadingFinished", { requestId: "R1" }, 2)], into);
  assert.equal(into.get("R1")!.finished, true);
  assert.equal(into.get("R1")!.url, "https://x.com/a");
});

test("matchFinishedResponses returns only finished records whose url matches", () => {
  const recs = collectNetRecords([
    ev(
      "Network.requestWillBeSent",
      { requestId: "R1", request: { url: "https://x.com/api/list" } },
      1,
    ),
    ev("Network.loadingFinished", { requestId: "R1" }, 2),
    ev(
      "Network.requestWillBeSent",
      { requestId: "R2", request: { url: "https://x.com/api/other" } },
      3,
    ),
    // R2 not finished
  ]);
  assert.deepEqual(
    matchFinishedResponses(recs, /\/api\/list/).map((r) => r.requestId),
    ["R1"],
  );
  assert.deepEqual(matchFinishedResponses(recs, /\/api\/other/), []); // matches url but not finished
  assert.deepEqual(matchFinishedResponses(recs, /nope/), []);
});

test("inFlightCount: pending counts, finished/failed/WS/data: do not", () => {
  // one pending XHR
  const recs = collectNetRecords([
    ev(
      "Network.requestWillBeSent",
      { requestId: "R1", type: "XHR", request: { url: "https://x.com/a" } },
      1,
    ),
  ]);
  assert.equal(inFlightCount(recs), 1);
  // finished → 0
  collectNetRecords([ev("Network.loadingFinished", { requestId: "R1" }, 2)], recs);
  assert.equal(inFlightCount(recs), 0);

  // a failed request does not count
  collectNetRecords(
    [
      ev(
        "Network.requestWillBeSent",
        { requestId: "R2", type: "Fetch", request: { url: "https://x.com/b" } },
        3,
      ),
      ev("Network.loadingFailed", { requestId: "R2" }, 4),
    ],
    recs,
  );
  assert.equal(inFlightCount(recs), 0);

  // a WebSocket never finishes but must not count (or idle would hang forever)
  collectNetRecords(
    [
      ev(
        "Network.requestWillBeSent",
        { requestId: "R3", type: "WebSocket", request: { url: "wss://x.com/live" } },
        5,
      ),
    ],
    recs,
  );
  assert.equal(inFlightCount(recs), 0);

  // a data: URL completes at responseReceived (no loadingFinished)
  collectNetRecords(
    [
      ev(
        "Network.requestWillBeSent",
        { requestId: "R4", type: "Image", request: { url: "data:image/png;base64,AAAA" } },
        6,
      ),
      ev("Network.responseReceived", { requestId: "R4", response: { status: 200 } }, 7),
    ],
    recs,
  );
  assert.equal(inFlightCount(recs), 0);
});
