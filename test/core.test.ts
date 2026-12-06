// The core: the fact log, the world projection, settle and the focus invariant,
// driven by facts alone (no browser, no extension).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fact } from "../core/facts.ts";
import { FactLog, WaitTimeout } from "../core/log.ts";
import { repairs, SETTLE, settled } from "../core/queries.ts";
import { World } from "../core/world.ts";

function browser() {
  const log = new FactLog<Fact>(50);
  const world = new World();
  log.project((f) => world.apply(f));
  // W1: the person's window, tab 1 active. W2: the agent window, tab 2.
  log.append({
    k: "link.up",
    windows: [
      { window: 1, type: "normal", focused: true },
      { window: 2, type: "normal", focused: false },
    ],
    tabs: [
      { tab: 1, window: 1, active: true, url: "https://person.example/", title: "mine" },
      { tab: 2, window: 2, active: true, url: "https://shop.example/", title: "shop" },
    ],
    attached: [],
  });
  log.append({ k: "owned", window: 2, tab: 2 });
  log.append({ k: "attached", tab: 2 });
  log.append({ k: "frames", tab: 2, main: "F", loaders: { F: "L1" } });
  return { log, world };
}
const cdp = (method: string, params: Record<string, unknown>): Fact => ({
  k: "cdp",
  tab: 2,
  method,
  params,
});

test("seqs number facts; since() reads after a mark and says when the ring lost some", () => {
  const log = new FactLog<{ k: string }>(3);
  const m = log.mark();
  for (const k of ["a", "b"]) log.append({ k });
  assert.deepEqual(
    log.since(m).facts.map((f) => [f.seq, f.k]),
    [
      [1, "a"],
      [2, "b"],
    ],
  );
  for (const k of ["c", "d", "e"]) log.append({ k });
  const r = log.since(m);
  assert.deepEqual(
    r.facts.map((f) => f.k),
    ["c", "d", "e"],
  );
  assert.equal(r.truncated, true, "facts 1-2 fell off a ring of 3");
  assert.equal(log.since(2).truncated, false, "a reader that saw 2 lost nothing");
});

test("until() answers on the append that makes the test true, not on a poll", async () => {
  const log = new FactLog<{ k: string }>();
  const t0 = Date.now();
  const p = log.until(
    () => (log.since(0).facts.some((f) => f.k === "go") ? "seen" : undefined),
    1000,
  );
  setTimeout(() => log.append({ k: "noise" }), 10);
  setTimeout(() => log.append({ k: "go" }), 30);
  assert.equal(await p, "seen");
  assert.ok(Date.now() - t0 < 60, `answered ${Date.now() - t0}ms after start`);
  await assert.rejects(
    log.until(() => undefined, 20),
    (e) => e instanceof WaitTimeout,
  );
});

test("the world follows tabs, windows and focus", () => {
  const { log, world } = browser();
  log.append({
    k: "tab.created",
    tab: 3,
    window: 1,
    active: false,
    url: "about:blank",
    title: "",
    opener: 2,
  });
  assert.equal(world.tabs.get(3)?.owned, true, "a tab opened by an agent tab is the agent's");
  log.append({ k: "tab.activated", tab: 3, window: 1 });
  assert.equal(world.view().active.get(1), 3);
  assert.equal(world.tabs.get(1)?.active, false);
  log.append({ k: "window.focused", window: null });
  assert.equal(world.focused, null);
});

test("documents: a navigation replaces the frame's loader; a link drop forgets them all", () => {
  const { log, world } = browser();
  const p = world.tabs.get(2)!.page;
  assert.equal(p.docs.get("F"), "L1");
  log.append(
    cdp("Page.frameNavigated", {
      frame: { id: "F", loaderId: "L2", url: "https://shop.example/2" },
    }),
  );
  assert.equal(p.docs.get("F"), "L2");
  log.append({ k: "frames", tab: 2, main: "F", loaders: { F: "L1" } });
  assert.equal(p.docs.get("F"), "L2", "an older answer never overwrites an event");
  log.append({ k: "link.down" });
  assert.equal(p.docs.size, 0);
});

test("settle: a plain click with no requests is quiet after the quiet window", async () => {
  const { log, world } = browser();
  const t0 = Date.now();
  const r = await log.until(settled(world, 2, { seq: log.mark(), at: Date.now() }, SETTLE), 2000);
  assert.deepEqual(r, { requests: 0, quiet: true });
  assert.ok(Date.now() - t0 >= 95 && Date.now() - t0 < 200, `${Date.now() - t0}ms`);
});

test("settle: waits for requests started since the mark, not for older ones", async () => {
  const { log, world } = browser();
  const req = (id: string) =>
    cdp("Network.requestWillBeSent", {
      requestId: id,
      request: { url: `https://shop.example/${id}`, method: "GET" },
    });
  log.append(req("old")); // a long poll from before the mark
  const marked = { seq: log.mark(), at: Date.now() };
  setTimeout(() => log.append(req("a")), 20);
  setTimeout(() => log.append(cdp("Network.loadingFinished", { requestId: "a" })), 150);
  const t0 = Date.now();
  const r = await log.until(settled(world, 2, marked, SETTLE), 2000);
  assert.deepEqual(r, { requests: 1, quiet: true });
  assert.ok(Date.now() - t0 >= 240, `quiet 100ms after the request ended (${Date.now() - t0}ms)`);
});

test("settle: a navigation the page asked for is waited for through its load", async () => {
  const { log, world } = browser();
  const marked = { seq: log.mark(), at: Date.now() };
  log.append(
    cdp("Page.frameRequestedNavigation", { frameId: "F", url: "https://shop.example/next" }),
  );
  setTimeout(() => {
    log.append(cdp("Page.frameStartedLoading", { frameId: "F" }));
    log.append(
      cdp("Page.frameNavigated", {
        frame: { id: "F", loaderId: "L2", url: "https://shop.example/next" },
      }),
    );
  }, 50);
  setTimeout(() => log.append(cdp("Page.frameStoppedLoading", { frameId: "F" })), 200);
  const r = await log.until(settled(world, 2, marked, SETTLE), 2000);
  assert.equal(r.navigated, "https://shop.example/next");
});

test("settle: no navigation asked, none waited for (no 150ms grace)", async () => {
  const { log, world } = browser();
  const t0 = Date.now();
  await log.until(
    settled(world, 2, { seq: log.mark(), at: Date.now() }, { ...SETTLE, quietMs: 0 }),
    2000,
  );
  assert.ok(Date.now() - t0 < 50, `${Date.now() - t0}ms`);
});

test("settle: a dialog ends it at once and says so", async () => {
  const { log, world } = browser();
  const marked = { seq: log.mark(), at: Date.now() };
  log.append(cdp("Page.javascriptDialogOpening", { type: "alert", message: "hi" }));
  const r = await log.until(settled(world, 2, marked, SETTLE), 50);
  assert.equal(r.dialog, "alert: hi");
});

test("invariant: a tab the agent's page opened in front of the person's tab is switched back", () => {
  const { log, world } = browser();
  // The agent's tab sits in the person's window this time (the worst case, docs/design.md §2).
  log.append({ k: "tab.moved", tab: 2, window: 1 });
  log.append({ k: "tab.activated", tab: 1, window: 1 });
  const before = world.view();
  const m = log.mark();
  log.append({
    k: "tab.created",
    tab: 9,
    window: 1,
    active: true,
    url: "https://shop.example/terms",
    title: "",
    opener: 2,
  });
  const r = repairs(world, before, log.since(m).facts);
  assert.deepEqual(
    r.map((x) => x.activate),
    [1],
  );
});

test("invariant: the person switching tabs meanwhile is left alone", () => {
  const { log, world } = browser();
  log.append({
    k: "tab.created",
    tab: 5,
    window: 1,
    active: false,
    url: "https://news.example/",
    title: "",
  });
  const before = world.view();
  const m = log.mark();
  log.append({ k: "tab.activated", tab: 5, window: 1 });
  assert.deepEqual(repairs(world, before, log.since(m).facts), []);
});

test("invariant: the agent window taking focus is given back only if Chrome had it", () => {
  const { log, world } = browser();
  let before = world.view();
  let m = log.mark();
  log.append({ k: "window.focused", window: 2 });
  assert.deepEqual(
    repairs(world, before, log.since(m).facts).map((x) => x.focus),
    [1],
  );

  log.append({ k: "window.focused", window: null }); // the person went to another app
  before = world.view();
  m = log.mark();
  log.append({ k: "window.focused", window: 2 });
  const r = repairs(world, before, log.since(m).facts);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.focus, undefined, "focusing a Chrome window would bring Chrome to the front");
  assert.match(r[0]!.note, /another app/);
});

test("invariant: what booey was asked to do is never undone", () => {
  const { log, world } = browser();
  const before = world.view();
  const m = log.mark();
  log.append({ k: "asked", what: "focus", window: 2 });
  log.append({ k: "window.focused", window: 2 });
  assert.deepEqual(repairs(world, before, log.since(m).facts), []);
});
