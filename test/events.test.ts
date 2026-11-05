// EventLog 的单测：游标 boot.gen.seq 读到的是不是「丢了就说丢了」——环被覆盖、链路断过
// （gap）、清空、别的 attachment 或别的 daemon 启动的游标，各自给出 truncated / reset。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BooeyError } from "../daemon/errors.ts";
import { EventLog, parseCursor, readEvents } from "../daemon/events.ts";

const BOOT = "b00t";
const push = (log: EventLog, ...methods: string[]) => {
  for (const method of methods) log.push({ method, params: {}, ts: 0 });
};
const read = (log: EventLog, cursor: string | null, filter?: RegExp) =>
  log.read(BOOT, cursor === null ? null : parseCursor(cursor), filter);

test("a reader without a cursor gets everything held, and a cursor to read on from", () => {
  const log = new EventLog(7, 10);
  push(log, "A.a", "A.b");
  const p = read(log, null);
  assert.deepEqual(
    p.events.map((e) => [e.seq, e.method]),
    [
      [1, "A.a"],
      [2, "A.b"],
    ],
  );
  assert.equal(p.cursor, "b00t.7.2");
  assert.equal(p.truncated, false);
  assert.equal(p.reset, false);
  push(log, "A.c");
  const next = read(log, p.cursor);
  assert.deepEqual(
    next.events.map((e) => e.method),
    ["A.c"],
  );
  assert.equal(next.truncated, false);
});

test("events the ring overwrote before the reader saw them read as truncated", () => {
  const log = new EventLog(1, 2);
  push(log, "A.a");
  const behind = read(log, null).cursor;
  push(log, "A.b", "A.c", "A.d");
  const p = read(log, behind);
  assert.equal(p.truncated, true);
  assert.deepEqual(
    p.events.map((e) => e.seq),
    [3, 4],
  );
  assert.equal(read(log, p.cursor).truncated, false);
});

test("a gap is a loss for a reader behind it, even before any new event arrives", () => {
  const log = new EventLog(1, 10);
  push(log, "A.a");
  const before = read(log, null).cursor;
  log.gap();
  const p = read(log, before);
  assert.deepEqual(p.events, []);
  assert.equal(p.truncated, true);
  assert.equal(p.reset, false);
  push(log, "A.b");
  const after = read(log, p.cursor);
  assert.equal(after.truncated, false, "the gap is reported once, not forever");
  assert.equal(read(log, null).truncated, true, "a whole read spans the gap");
});

test("a clear is a loss only for a reader that had not read everything", () => {
  const log = new EventLog(1, 10);
  push(log, "A.a", "A.b");
  const caughtUp = read(log, null).cursor;
  log.clear();
  push(log, "A.c");
  assert.equal(read(log, caughtUp).truncated, false);
  assert.equal(read(log, "b00t.1.1").truncated, true);
});

test("a cursor from another attachment, another boot, or ahead of the log reads reset", () => {
  const log = new EventLog(5, 10);
  push(log, "A.a");
  for (const c of ["b00t.4.1", "other.5.1", "b00t.5.9"]) {
    const p = read(log, c);
    assert.equal(p.reset, true, c);
    assert.equal(p.events.length, 1, c);
  }
});

test("a filter narrows what comes back without reading as a loss", () => {
  const log = new EventLog(1, 10);
  push(log, "Network.a", "Page.b", "Network.c");
  const p = read(log, null, /^Network\./);
  assert.deepEqual(
    p.events.map((e) => e.method),
    ["Network.a", "Network.c"],
  );
  assert.equal(p.truncated, false);
  assert.equal(p.cursor, "b00t.1.3");
});

test("a malformed cursor is a 400", () => {
  assert.throws(
    () => parseCursor("12"),
    (e: unknown) => e instanceof BooeyError && e.code === "BAD_REQUEST",
  );
});

// Long-poll: readEvents parks on the log's pulse instead of polling.
const poll = (log: EventLog, cursor: string | null, waitMs: number, filter?: RegExp) => {
  const t0 = Date.now();
  return readEvents(log, BOOT, cursor === null ? null : parseCursor(cursor), {
    waitMs,
    ...(filter ? { filter } : {}),
  }).then((page) => ({ page, ms: Date.now() - t0 }));
};

test("a long-poll with nothing new parks, and answers as soon as an event lands", async () => {
  const log = new EventLog(1, 10);
  push(log, "A.a");
  const head = read(log, null).cursor;
  const parked = poll(log, head, 2000);
  setTimeout(() => push(log, "A.b"), 80);
  const { page, ms } = await parked;
  assert.deepEqual(
    page.events.map((e) => e.method),
    ["A.b"],
  );
  assert.ok(ms >= 70 && ms < 200, `answered at ${ms}ms, the event landed at 80ms`);
});

test("a long-poll with events already there does not wait", async () => {
  const log = new EventLog(1, 10);
  push(log, "A.a");
  const { page, ms } = await poll(log, null, 2000);
  assert.equal(page.events.length, 1);
  assert.ok(ms < 50, `${ms}ms`);
});

test("a filtered long-poll sleeps through events it does not take; its cursor still moves", async () => {
  const log = new EventLog(1, 10);
  const parked = poll(log, `${BOOT}.1.0`, 2000, /^Network\./);
  setTimeout(() => push(log, "Page.a", "Page.b"), 30);
  setTimeout(() => push(log, "Network.x"), 120);
  const { page, ms } = await parked;
  assert.deepEqual(
    page.events.map((e) => e.method),
    ["Network.x"],
  );
  assert.ok(ms >= 110, `woke for the Page events at ${ms}ms`);
  assert.equal(page.cursor, `${BOOT}.1.3`);
});

test("a long-poll that runs out answers empty, with the head cursor", async () => {
  const log = new EventLog(1, 10);
  push(log, "A.a");
  const { page, ms } = await poll(log, `${BOOT}.1.1`, 60, /nothing/);
  assert.deepEqual(page.events, []);
  assert.equal(page.cursor, `${BOOT}.1.1`);
  assert.ok(ms >= 55, `${ms}ms`);
});

test("a long-poll on an attachment that ends answers at once; truncated and reset never wait", async () => {
  const log = new EventLog(1, 2);
  push(log, "A.a");
  const head = read(log, null).cursor;
  const parked = poll(log, head, 2000);
  setTimeout(() => log.end(), 30);
  const ended = await parked;
  assert.ok(ended.ms < 200, `${ended.ms}ms`);
  push(log, "A.b", "A.c", "A.d");
  const behind = await poll(log, `${BOOT}.1.0`, 2000, /nothing/);
  assert.equal(behind.page.truncated, true);
  assert.ok(behind.ms < 50);
  const other = await poll(log, `${BOOT}.9.1`, 2000, /nothing/);
  assert.equal(other.page.reset, true);
  assert.ok(other.ms < 50);
});
