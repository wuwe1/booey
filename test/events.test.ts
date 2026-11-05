// EventLog 的单测：游标 boot.gen.seq 读到的是不是「丢了就说丢了」——环被覆盖、链路断过
// （gap）、清空、别的 attachment 或别的 daemon 启动的游标，各自给出 truncated / reset。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BooeyError } from "../daemon/errors.ts";
import { EventLog, parseCursor } from "../daemon/events.ts";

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
