// clients/ts/heal.ts: the identity the daemon's fingerprints carry, the fuzzy
// level, and replay/record against a scripted tab.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  type CachedAction,
  diceRatio,
  elementHash,
  locate,
  record,
  replay,
  scoreFingerprint,
} from "../clients/ts/heal.ts";
import type { BooeyTab, RunResult, Step } from "../clients/ts/index.ts";
import { buildPageModel } from "../daemon/page/capture.ts";
import { type Fingerprint, fingerprintOf } from "../daemon/page/refs.ts";
import { captureSnapshotOf, type MockElement } from "../daemon/test-mock-snapshot.ts";

const VIEWPORT = { w: 1280, h: 720, scrollX: 0, scrollY: 0, contentH: 720 };

function fingerprintsOf(model: ReturnType<typeof buildPageModel>): Fingerprint[] {
  return model.nodes.flatMap((n, i) => (n.tag === "#text" ? [] : [fingerprintOf(model, i)]));
}

function fixture(name: string): Fingerprint[] {
  const rec = JSON.parse(
    gunzipSync(
      readFileSync(new URL(`fixtures/capture/${name}.json.gz`, import.meta.url)),
    ).toString(),
  );
  return fingerprintsOf(buildPageModel({ main: rec.main, oopifs: [], metrics: VIEWPORT }));
}

function page(children: MockElement[]): Fingerprint[] {
  const box: [number, number, number, number] = [0, 0, 100, 100];
  const raw = captureSnapshotOf({
    url: "https://mock.invalid/",
    title: "t",
    frameId: "F",
    width: 1280,
    height: 720,
    html: { tag: "html", backend: 2, box, children: [{ tag: "body", backend: 3, box, children }] },
  });
  return fingerprintsOf(buildPageModel({ main: raw, oopifs: [], metrics: VIEWPORT }));
}

const buyButton = (cls: string): MockElement => ({
  tag: "button",
  backend: 4,
  attrs: { class: cls },
  box: [0, 0, 10, 10],
  children: [{ text: "Buy", backend: 104, box: [0, 0, 5, 5] }],
});
const buttonOf = (fps: Fingerprint[]) => fps.find((f) => f.tag === "button")!;

// ---- identity, on the daemon's fingerprints ----

test("identical twins in a real capture share an elementHash", () => {
  const buttons = fixture("twins").filter((f) => f.tag === "button");
  assert.ok(buttons.length >= 2);
  assert.equal(new Set(buttons.map(elementHash)).size, 1);
  assert.match(elementHash(buttons[0]!), /^[0-9a-f]{16}$/);
});

test("the tag path runs through shadow roots and child documents", () => {
  const fps = fixture("shop");
  assert.match(fps.find((f) => f.name === "1 stars")!.tagPath, /\/bench-rating\/fieldset\/button$/);
  assert.match(
    fps.find((f) => f.tag === "button" && f.name === "Ask")!.tagPath,
    /^\/html\/body\/.*\/iframe\/html\/body\/form\/button$/,
  );
});

test("dynamic classes do not change elementHash; other attributes do", () => {
  const a = buttonOf(page([buyButton("btn primary")]));
  const b = buttonOf(page([buyButton("btn primary hover focus loading")]));
  const c = buttonOf(page([buyButton("btn alt")]));
  assert.equal(elementHash(a), elementHash(b));
  assert.equal(
    b.attrs.class,
    "btn primary hover focus loading",
    "the fingerprint keeps the raw class",
  );
  assert.notEqual(elementHash(a), elementHash(c));
  assert.deepEqual(
    { role: a.role, name: a.name, tagPath: a.tagPath },
    { role: "button", name: "Buy", tagPath: "/html/body/button" },
  );
});

// ---- the fuzzy level ----

const fp = (p: Partial<Fingerprint> & { tag: string; tagPath: string }): Fingerprint => ({
  role: "",
  name: "",
  attrs: {},
  ...p,
});
const addCart = fp({
  tag: "button",
  role: "button",
  name: "加入购物车",
  attrs: { id: "add-cart", type: "submit", class: "btn primary" },
  tagPath: "/html/body/div/button",
});
const redesigned = fp({
  ...addCart,
  attrs: { id: "add-cart", type: "submit", class: "Button_root__x7f2 primary" },
  tagPath: "/html/body/div/section/button",
});
const checkout = fp({
  tag: "button",
  role: "button",
  name: "立即结算",
  attrs: { id: "checkout", type: "button", class: "btn" },
  tagPath: "/html/body/div/section/button",
});
const home = fp({
  tag: "a",
  role: "link",
  name: "首页",
  attrs: { href: "/" },
  tagPath: "/html/body/a",
});

test("diceRatio: identical, disjoint, similar", () => {
  assert.equal(diceRatio("hello", "hello"), 1);
  assert.equal(diceRatio("abc", "xyz"), 0);
  assert.ok(diceRatio("加入购物车", "加入购物车！") > 0.7);
  assert.equal(diceRatio("", "x"), 0);
});

test("scoreFingerprint: itself ~1, an unrelated element low", () => {
  assert.ok(scoreFingerprint(addCart, addCart) > 0.99);
  assert.ok(scoreFingerprint(addCart, home) < 0.4);
});

test("locate: a unique elementHash is found exactly", () => {
  assert.deepEqual(locate(addCart, [home, { ...addCart }, checkout]), { index: 1, score: null });
});

test("locate: after a redesign (a wrapper, class churn) one clear fuzzy winner", () => {
  const m = locate(addCart, [checkout, redesigned, home]);
  assert.ok("index" in m && m.index === 1, JSON.stringify(m));
  assert.ok("index" in m && m.score !== null && m.score >= 0.72, JSON.stringify(m));
});

test("locate: identical twins never act", () => {
  const m = locate(addCart, [{ ...addCart }, { ...addCart }]);
  assert.deepEqual(m, { reason: "2 elements share its identity" });
  const lost = fp({ ...addCart, attrs: { ...addCart.attrs, id: "gone" } });
  assert.match(
    (locate(lost, [redesigned, { ...redesigned }]) as { reason: string }).reason,
    /^no clear winner/,
  );
});

test("locate: nothing similar is a reason, not a guess", () => {
  const img = fp({ tag: "img", name: "logo", tagPath: "/html/img" });
  assert.match(
    (locate(addCart, [home, img]) as { reason: string }).reason,
    /^nothing close enough/,
  );
  assert.match((locate(addCart, []) as { reason: string }).reason, /^nothing close enough/);
});

// ---- replay and record, against a scripted tab ----

type Entry = { ref: `e${number}` } & Fingerprint;

/**
 * A tab whose page is a list of refs. `after(ref)` is what a click on it does
 * to the page; `dom` is what the receipt then says about the DOM.
 */
function scripted(start: Entry[], after: (ref: string) => Entry[] | null = () => null) {
  let current = start;
  const ran: Step[] = [];
  let snaps = 0;
  const tab = {
    async do(step: Step) {
      assert.equal(step.cmd, "snap");
      snaps++;
      return { text: "", cut: null, url: "", title: "", refs: current };
    },
    async run(steps: Step[]): Promise<RunResult> {
      const step = steps[0]!;
      ran.push(step);
      const ref = (step as { ref?: string }).ref;
      const el = ref === undefined ? undefined : current.find((e) => e.ref === ref);
      if (ref !== undefined && !el) {
        const error = { error: `${ref} gone`, code: "STALE_REF" as const, retriable: false };
        return {
          ok: false,
          steps: [{ i: 0, line: 1, cmd: step.cmd, step, ok: false, ms: 1, error }],
          tab: null,
          text: "",
        };
      }
      const next = ref === undefined ? null : after(ref);
      if (next) current = next;
      const settle = { navigated: null, requests: 0, dialog: null, quiet: true, ms: 1 };
      const result = { ...(el ? { target: el } : {}), settle, dom: next !== null };
      return {
        ok: true,
        steps: [{ i: 0, line: 1, cmd: step.cmd, step, ok: true, ms: 1, result }],
        tab: null,
        text: "",
      };
    },
  } as unknown as BooeyTab;
  return { tab, ran, snaps: () => snaps };
}

const cachedClick = (target: Fingerprint): CachedAction => ({ step: { cmd: "click" }, fp: target });

test("record: each action step without its ref, with its target's fingerprint", async () => {
  const { tab } = scripted([{ ref: "e4", ...addCart }]);
  const run = await tab.run([{ cmd: "fill", ref: "e4", text: "hi", settle: 500 }]);
  const press = await tab.run([{ cmd: "press", key: "Enter" }]);
  const read = await tab.run([{ cmd: "get", what: "title" }]);
  const failed = await tab.run([{ cmd: "click", ref: "e9" }]);
  const all = { ...run, steps: [...run.steps, ...press.steps, ...read.steps, ...failed.steps] };
  assert.deepEqual(record(all), [
    { step: { cmd: "fill", text: "hi", settle: 500 }, fp: addCart },
    { step: { cmd: "press", key: "Enter" }, fp: null },
  ]);
});

test("replay: an exact hit acts on the element's ref now, migrates nothing", async () => {
  const { tab, ran, snaps } = scripted([
    { ref: "e7", ...home },
    { ref: "e9", ...addCart },
  ]);
  const r = await replay(tab, [
    cachedClick(addCart),
    { step: { cmd: "press", key: "Enter" }, fp: null },
  ]);
  assert.deepEqual(
    { ok: r.ok, needsInference: r.needsInference, migrated: r.migrated, results: r.results.length },
    { ok: true, needsInference: false, migrated: false, results: 2 },
  );
  assert.deepEqual(ran, [
    { cmd: "click", ref: "e9" },
    { cmd: "press", key: "Enter" },
  ]);
  assert.equal(snaps(), 1, "one snap for a page nothing changed");
});

test("replay: after a redesign the fuzzy level acts and the cache migrates", async () => {
  const { tab, ran } = scripted([
    { ref: "e20", ...checkout },
    { ref: "e21", ...redesigned },
  ]);
  const r = await replay(tab, [cachedClick(addCart)]);
  assert.deepEqual(ran, [{ cmd: "click", ref: "e21" }]);
  assert.equal(r.migrated, true);
  assert.deepEqual(r.actions, [{ step: { cmd: "click" }, fp: redesigned }]);
  const again = await replay(scripted([{ ref: "e30", ...redesigned }]).tab, r.actions);
  assert.equal(again.migrated, false, "the migrated cache hits exactly next time");
});

test("replay: identical twins stop with needsInference, and nothing runs", async () => {
  const { tab, ran } = scripted([
    { ref: "e7", ...addCart },
    { ref: "e8", ...addCart },
  ]);
  const r = await replay(tab, [
    { step: { cmd: "press", key: "Tab" }, fp: null },
    cachedClick(addCart),
  ]);
  assert.deepEqual(
    { ok: r.ok, needsInference: r.needsInference, stopped: r.stopped },
    {
      ok: false,
      needsInference: true,
      stopped: { at: 1, reason: "2 elements share its identity" },
    },
  );
  assert.deepEqual(ran, [{ cmd: "press", key: "Tab" }]);
});

test("replay: an element a previous step brought in is found (the page is read again)", async () => {
  const menu = fp({ tag: "button", role: "button", name: "Menu", tagPath: "/html/body/button" });
  const settings = fp({ tag: "a", role: "menuitem", name: "Settings", tagPath: "/html/body/ul/a" });
  const { tab, ran, snaps } = scripted([{ ref: "e1", ...menu }], (ref) =>
    ref === "e1"
      ? [
          { ref: "e1", ...menu },
          { ref: "e5", ...settings },
        ]
      : null,
  );
  const r = await replay(tab, [cachedClick(menu), cachedClick(settings)]);
  assert.equal(r.ok, true, JSON.stringify(r.stopped));
  assert.deepEqual(ran, [
    { cmd: "click", ref: "e1" },
    { cmd: "click", ref: "e5" },
  ]);
  assert.equal(snaps(), 2);
});

test("replay: a step that fails stops with ok false and is not an inference case", async () => {
  const tab = {
    do: async () => ({
      text: "",
      cut: null,
      url: "",
      title: "",
      refs: [{ ref: "e4", ...addCart }],
    }),
    run: async (steps: Step[]): Promise<RunResult> => ({
      ok: false,
      steps: [
        {
          i: 0,
          line: 1,
          cmd: "click",
          step: steps[0]!,
          ok: false,
          ms: 1,
          error: { error: "covered by div#cover", code: "NOT_INTERACTABLE", retriable: true },
        },
      ],
      tab: null,
      text: "",
    }),
  } as unknown as BooeyTab;
  const r = await replay(tab, [cachedClick(addCart)]);
  assert.deepEqual(
    { ok: r.ok, needsInference: r.needsInference, stopped: r.stopped, results: r.results.length },
    {
      ok: false,
      needsInference: false,
      stopped: { at: 0, reason: "covered by div#cover" },
      results: 1,
    },
  );
});
