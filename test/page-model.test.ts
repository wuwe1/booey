// nodeRecords: the NodeRecord view the L3 heal scores (tag path, elementHash).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { buildPageModel } from "../daemon/page/capture.ts";
import { nodeRecords } from "../daemon/page-model.ts";
import { captureSnapshotOf, type MockElement } from "../daemon/test-mock-snapshot.ts";

const VIEWPORT = { w: 1280, h: 720, scrollX: 0, scrollY: 0, contentH: 720 };

function recordsOfFixture(name: string) {
  const rec = JSON.parse(
    gunzipSync(
      readFileSync(new URL(`fixtures/capture/${name}.json.gz`, import.meta.url)),
    ).toString(),
  );
  return nodeRecords(buildPageModel({ main: rec.main, oopifs: [], metrics: VIEWPORT }));
}

function recordsOf(children: MockElement[]) {
  const box: [number, number, number, number] = [0, 0, 100, 100];
  const raw = captureSnapshotOf({
    url: "https://mock.invalid/",
    title: "t",
    frameId: "F",
    width: 1280,
    height: 720,
    html: { tag: "html", backend: 2, box, children: [{ tag: "body", backend: 3, box, children }] },
  });
  return nodeRecords(buildPageModel({ main: raw, oopifs: [], metrics: VIEWPORT }));
}

const button = (backend: number, cls: string): MockElement => ({
  tag: "button",
  backend,
  attrs: { class: cls },
  box: [0, 0, 10, 10],
  children: [{ text: "Buy", backend: backend + 100, box: [0, 0, 5, 5] }],
});

test("identical twins share an elementHash", () => {
  const buttons = recordsOfFixture("twins").filter((n) => n.tag === "button");
  assert.equal(new Set(buttons.map((n) => n.elementHash)).size, 1);
  assert.match(buttons[0]!.elementHash, /^[0-9a-f]{16}$/);
});

test("the tag path runs through shadow roots and child documents", () => {
  const recs = recordsOfFixture("shop");
  const star = recs.find((n) => n.name === "1 stars")!;
  assert.match(star.tagPath, /\/bench-rating\/fieldset\/button$/);
  const ask = recs.find((n) => n.tag === "button" && n.name === "Ask")!;
  assert.match(ask.tagPath, /^\/html\/body\/.*\/iframe\/html\/body\/form\/button$/);
});

test("dynamic classes do not change elementHash; other attributes do", () => {
  const [a] = recordsOf([button(4, "btn primary")]).filter((n) => n.tag === "button");
  const [b] = recordsOf([button(4, "btn primary hover focus loading")]).filter(
    (n) => n.tag === "button",
  );
  const [c] = recordsOf([button(4, "btn alt")]).filter((n) => n.tag === "button");
  assert.equal(a!.elementHash, b!.elementHash);
  assert.equal(b!.attrs.class, "btn primary hover focus loading", "attrs keep the raw class");
  assert.notEqual(a!.elementHash, c!.elementHash);
  assert.equal(a!.parentBranchHash, c!.parentBranchHash, "parentBranchHash sees only the tag path");
});

test("records carry role, name, visibility and interactivity from the model", () => {
  const [btn] = recordsOf([button(4, "x")]).filter((n) => n.tag === "button");
  assert.deepEqual(
    {
      id: btn!.id,
      parent: btn!.parent,
      role: btn!.role,
      name: btn!.name,
      vis: btn!.vis,
      int: btn!.int,
    },
    { id: "0-4", parent: "0-3", role: "button", name: "Buy", vis: true, int: true },
  );
  assert.deepEqual(btn!.rect, [0, 0, 10, 10]);
});
