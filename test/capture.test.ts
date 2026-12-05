// The one-tree snapshot on real Chromium output: test/fixtures/capture holds what
// Chromium answered to the daemon's own capture calls (test/record-capture.mjs).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  type AxNames,
  buildPageModel,
  CAPTURE_PARAMS,
  type CdpCall,
  capturePage,
  MAX_OOPIF_FRAMES,
  type PageModel,
} from "../daemon/page/capture.ts";
import { render } from "../daemon/page/render.ts";
import {
  captureSnapshotOf,
  layoutMetricsOf,
  type MockElement,
} from "../daemon/test-mock-snapshot.ts";

interface Recording {
  url: string;
  scrollY: number;
  metrics: any;
  main: any;
  oopifs: Array<{
    frameId: string;
    url: string;
    owner: number;
    raw: any;
    ax: Array<[number, string, string]>;
  }>;
  ax: Array<[number, string, string]>;
  probe: { selector: string; rect: number[]; scrollY: number } | null;
}

const load = (name: string): Recording =>
  JSON.parse(
    gunzipSync(
      readFileSync(new URL(`fixtures/capture/${name}.json.gz`, import.meta.url)),
    ).toString(),
  );

function axOf(rec: Recording): AxNames {
  const one = (rows: Array<[number, string, string]>) =>
    new Map(rows.map(([b, role, name]) => [b, [role, name] as [string, string]]));
  return new Map([[0, one(rec.ax)], ...rec.oopifs.map((o, k) => [k + 1, one(o.ax)] as const)]);
}

function modelOf(rec: Recording, ax?: AxNames): PageModel {
  const lv = rec.metrics.cssLayoutViewport;
  return buildPageModel({
    ...(ax ? { ax } : {}),
    main: rec.main,
    oopifs: rec.oopifs.map((o, k) => ({
      ordinal: k + 1,
      frameId: o.frameId,
      url: o.url,
      owner: o.owner,
      raw: o.raw,
    })),
    metrics: {
      w: lv.clientWidth,
      h: lv.clientHeight,
      scrollX: lv.pageX,
      scrollY: lv.pageY,
      contentH: rec.metrics.cssContentSize.height,
    },
  });
}

const FIXTURES = ["shop", "twins", "oopif", "coverage"];
const models = Object.fromEntries(FIXTURES.map((f) => [f, modelOf(load(f))]));
const text = (name: string, opts = {}) => render(models[name]!, opts).text;

// ---- the mock speaks Chrome's shape ----

/** Same keys and value types all the way down; an empty array matches any array. */
function sameShape(a: unknown, b: unknown, path = "$"): void {
  if (Array.isArray(a) || Array.isArray(b)) {
    assert.ok(Array.isArray(a) && Array.isArray(b), `${path}: array vs not`);
    if (a.length && b.length) sameShape(a[0], b[0], `${path}[0]`);
    return;
  }
  if (a && typeof a === "object") {
    assert.ok(b && typeof b === "object", `${path}: object vs ${typeof b}`);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b as object).sort(), `${path}: keys`);
    for (const k of Object.keys(a)) sameShape((a as any)[k], (b as any)[k], `${path}.${k}`);
    return;
  }
  assert.equal(typeof a, typeof b, `${path}: type`);
}

const mockDoc = (children: MockElement[], width = 1280, height = 720) => ({
  url: "https://mock.invalid/",
  title: "mock",
  frameId: "F",
  width,
  height,
  html: {
    tag: "html",
    backend: 2,
    box: [0, 0, width, height] as [number, number, number, number],
    children: [
      {
        tag: "body",
        backend: 3,
        box: [0, 0, width, height] as [number, number, number, number],
        children,
      },
    ],
  },
});

test("the mock's captureSnapshot has the shape Chromium sends", () => {
  const mock = captureSnapshotOf(
    mockDoc([
      {
        tag: "button",
        backend: 4,
        box: [0, 0, 10, 10],
        children: [{ text: "b", backend: 5, box: [0, 0, 5, 5] }],
      },
    ]),
  );
  sameShape(mock, load("shop").main);
});

test("the mock's getLayoutMetrics has the shape Chromium sends", () => {
  sameShape(layoutMetricsOf(1280, 720, 900), load("shop").metrics);
});

// ---- names: daemon-side accname vs Chrome's AX tree (recorded once) ----

test("derived names match Chrome's AX names on the interactive nodes", (t) => {
  let total = 0;
  let exact = 0;
  let axNamed = 0;
  let axNamedMatched = 0;
  let nonEmpty = 0;
  const misses: string[] = [];
  for (const name of FIXTURES) {
    const rec = load(name);
    const ax = new Map<string, string>();
    for (const [b, , n] of rec.ax) ax.set(`0-${b}`, n);
    rec.oopifs.forEach((o, k) => {
      for (const [b, , n] of o.ax) ax.set(`${k + 1}-${b}`, n);
    });
    for (const n of models[name]!.nodes) {
      if (!n.interactive) continue;
      total++;
      const want = (ax.get(`${n.frame}-${n.node}`) ?? "").replace(/\s+/g, " ").trim();
      if (n.name) nonEmpty++;
      if (want === n.name) exact++;
      if (want) {
        axNamed++;
        if (want === n.name) axNamedMatched++;
        else
          misses.push(`${name} ${n.tag} ax=${JSON.stringify(want)} ours=${JSON.stringify(n.name)}`);
      }
    }
  }
  t.diagnostic(
    `interactive ${total}: exact ${exact}, Chrome-named ${axNamed} of which matched ${axNamedMatched}, ours non-empty ${nonEmpty}`,
  );
  assert.deepEqual(misses, []);
  assert.equal(nonEmpty, total, "every interactive node gets a name");
});

// ---- snap --ax: Chrome's names, the same refs ----

test("--ax takes names from Chrome's AX tree and keeps every ref", () => {
  for (const name of FIXTURES) {
    const rec = load(name);
    const derived = models[name]!;
    const ax = modelOf(rec, axOf(rec));
    const refs = (m: PageModel) =>
      m.nodes.filter((n) => n.interactive).map((n) => `${n.frame}-${n.node}`);
    assert.deepEqual(refs(ax), refs(derived), `${name}: the same interactive nodes`);
    const want = axOf(rec);
    for (const n of ax.nodes) {
      const a = want.get(n.frame)?.get(n.node);
      if (a) assert.equal(n.name, a[1].replace(/\s+/g, " ").trim(), `${name} ${n.tag} ${n.node}`);
    }
    // A role --ax changes is Chrome's, and an ARIA one: never StaticText, generic, none.
    ax.nodes.forEach((n, i) => {
      if (n.role === derived.nodes[i]!.role) return;
      assert.equal(n.role, want.get(n.frame)?.get(n.node)?.[0], `${name} ${n.node}`);
      assert.match(n.role, /^[a-z]+$/);
      assert.ok(n.role !== "generic" && n.role !== "none", `${name} ${n.node} ${n.role}`);
    });
  }
});

// ---- coverage on real Chromium (Q2) ----

test("a closed shadow root's button is captured and gets a ref", () => {
  assert.match(text("coverage"), /^ e\d+ button "Closed shadow button"$/m);
});

test("a same-site cross-origin iframe stays in-process and renders with plain refs", () => {
  assert.equal(load("coverage").main.documents.length, 2);
  assert.match(
    text("coverage"),
    /^ iframe "Same site frame"\n {2}h3 "Need help\?"\n {2}e\d+ textbox "Question" =""$/m,
  );
});

test("bounds are in document space: scrolling does not move them", () => {
  const rec = load("coverage-scrolled");
  const m = modelOf(rec);
  const far = m.nodes.find((n) => n.attrs.id === "far")!;
  assert.equal(rec.probe!.scrollY, 300);
  assert.equal(far.box![1], rec.probe!.rect[1]! + 300, "box y = client y + scrollY");
  const h1 = m.nodes.find((n) => n.tag === "h1")!;
  assert.equal(h1.inViewport, false, "the h1 scrolled out of the viewport");
  assert.equal(models.coverage!.nodes.find((n) => n.tag === "h1")!.inViewport, true);
});

test("a child document's boxes land inside their host", () => {
  const m = models.coverage!;
  const host = m.nodes.find((n) => n.attrs.id === "xo")!.box!;
  const input = m.nodes.find((n) => n.attrs.name === "q")!.box!;
  assert.ok(
    input[0] > host[0] && input[0] + input[2] < host[0] + host[2],
    JSON.stringify({ host, input }),
  );
  assert.ok(
    input[1] > host[1] && input[1] + input[3] < host[1] + host[3],
    JSON.stringify({ host, input }),
  );
});

test("hidden elements are not rendered; states are", () => {
  const t = text("coverage");
  for (const gone of [
    "Hidden by visibility",
    "Hidden by opacity",
    "Hidden from AX",
    "Inside a transparent box",
    "Inside aria-hidden",
  ])
    assert.doesNotMatch(t, new RegExp(gone));
  assert.match(t, /e\d+ button "Disabled one" \[-\]/);
  assert.match(t, /e\d+ checkbox "I agree" \[x\]/);
  assert.match(t, /e\d+ combobox "Size" ="Large"/);
  assert.match(t, /e\d+ textbox "Comment" ="hello"/);
  assert.match(t, /e\d+ textbox "Editable area"/);
  assert.match(t, /e\d+ div "Div button"/, "a JS click listener makes a div interactive");
  assert.match(t, /e\d+ button "Span role button"/);
  assert.match(t, /e\d+ link "Link with nested text"/);
  assert.match(t, /e\d+ button "Go now"/, "aria-labelledby");
  assert.match(t, /e\d+ button "Settings"/, "title when there is no content");
});

test("a click-delegating container is not a control; the buttons inside are", () => {
  assert.match(text("twins"), /^(e\d+ button "Add"\n){4}e\d+ button "Add"$/);
});

test("an out-of-process frame is spliced under its host, with f-refs", () => {
  assert.match(
    text("oopif"),
    /^e\d+ button "Place order"\nf1: iframe "Feedback" \(localhost:\d+\)\n f1e\d+ button "Send feedback"$/m,
  );
});

// ---- render: budget, viewport first, scope, interactive-only ----

test("the default snapshot is viewport-first, inside 6000 chars, with a visible cut", () => {
  const r = render(models.shop!);
  const lines = r.text.split("\n");
  const body = lines.slice(0, -1).join("\n");
  assert.ok(body.length <= 6000, String(body.length));
  assert.match(
    lines.at(-1)!,
    /^… \d+ more lines outside the viewport \(all: true, or scope to e\d+\)$/,
  );
  assert.equal(r.cut?.lines, Number(/… (\d+)/.exec(lines.at(-1)!)![1]));
  assert.match(lines[0]!, /^\[banner e\d+\]$/);
  assert.match(r.text, /e\d+ button "Load reviews"/);
  assert.match(
    r.text,
    /h3 "Product 1"\n e\d+ button "Add to cart"/,
    "controls below the fold before text",
  );
  assert.doesNotMatch(r.text, /Durable everyday item number 1,/, "below-fold text goes first");
  assert.equal(r.shown.length, (body.match(/\b(?:f\d+)?e\d+\b/g) ?? []).length);
});

test("all: document order to the 60000 cap", () => {
  const t = text("shop", { all: true });
  assert.ok(t.length <= 60000);
  assert.match(t, /"Durable everyday item number 1, ships in 2 days\."/);
  assert.match(t, /h3 "Product 500"/);
});

test("a budget below the content cuts and says so", () => {
  const r = render(models.shop!, { budget: 500 });
  assert.ok(r.text.split("\n").slice(0, -1).join("\n").length <= 500);
  assert.match(r.text, /\n… \d+ more lines/);
});

test("interactive-only drops headings and text but keeps landmarks and frames", () => {
  const t = text("shop", { interactive: true });
  assert.doesNotMatch(t, /^\s*h\d /m);
  assert.doesNotMatch(t, /^\s*"/m);
  assert.match(t, /^\[main e\d+\]$/m);
  assert.match(t, /^ iframe "Help center"$/m);
  const refs = (s: string) => (s.match(/\be\d+\b/g) ?? []).length;
  assert.ok(refs(t) > refs(text("shop")), "the same budget holds more controls");
});

test("scope renders one subtree", () => {
  const nav = /\[navigation (e\d+)\]/.exec(text("shop"))![1]!;
  const i = models.shop!.nodes.findIndex((n) => `e${n.node}` === nav);
  assert.match(
    render(models.shop!, { scope: i }).text,
    /^\[navigation e\d+\]\n e\d+ link "Products"\n e\d+ link "Orders"\n e\d+ link "Account"\n e\d+ link "Reviews"$/,
  );
});

// ---- capture I/O: the OOPIF fan-out cap ----

function fakeTab(frames: number) {
  const iframes: MockElement[] = Array.from({ length: frames }, (_, k) => ({
    tag: "iframe",
    backend: 100 + k,
    attrs: { title: `F${k}` },
    box: [0, k * 20, 10 + k, 10],
  }));
  const calls: Array<[string, string | undefined]> = [];
  const cdp: CdpCall = async (method, params: any, sessionId) => {
    calls.push([method, sessionId]);
    if (method === "Page.getLayoutMetrics") return layoutMetricsOf(1280, 720, 900);
    if (method === "DOM.getFrameOwner")
      return { backendNodeId: 100 + Number(params.frameId.slice(1)) };
    if (method !== "DOMSnapshot.captureSnapshot") throw new Error(method);
    assert.deepEqual(params, CAPTURE_PARAMS);
    if (!sessionId) return captureSnapshotOf(mockDoc(iframes));
    const k = Number(sessionId.slice(1));
    return captureSnapshotOf(
      mockDoc(
        [
          {
            tag: "button",
            backend: 4,
            box: [0, 0, 8, 8],
            children: [{ text: `in ${k}`, backend: 5, box: [0, 0, 8, 8] }],
          },
        ],
        10 + k,
        10,
      ),
    );
  };
  const sessions = Array.from({ length: frames }, (_, k) => ({
    frameId: `T${k}`,
    sessionId: `S${k}`,
    ordinal: k + 1,
    url: `https://f${k}.invalid/`,
  }));
  return { cdp, calls, sessions };
}

test("at most 20 out-of-process frames are captured, largest host first, and the rest are named", async () => {
  const { cdp, calls, sessions } = fakeTab(MAX_OOPIF_FRAMES + 5);
  const model = buildPageModel(await capturePage(cdp, sessions));
  const captured = calls
    .filter(([m, s]) => m === "DOMSnapshot.captureSnapshot" && s)
    .map(([, s]) => Number(s!.slice(1)));
  assert.equal(captured.length, MAX_OOPIF_FRAMES);
  assert.deepEqual(
    captured.sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, k) => k + 5),
    "the five smallest hosts are left out",
  );
  const t = render(model, { all: true }).text;
  assert.match(t, /\n… 5 more frames not captured \(over the frame cap\)$/);
  assert.match(t, /^f25: iframe "F24" \(f24\.invalid\)\n f25e4 button "in 24"$/m);
});

test("under the cap, every frame is captured in the first burst", async () => {
  const { cdp, calls, sessions } = fakeTab(3);
  const model = buildPageModel(await capturePage(cdp, sessions));
  assert.equal(calls.filter(([m]) => m === "DOMSnapshot.captureSnapshot").length, 4);
  assert.deepEqual(model.skippedFrames, { capped: 0, failed: 0 });
});
