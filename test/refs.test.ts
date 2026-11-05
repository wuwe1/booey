// RefTable (refs pinned to a shown document) and the key chords, without a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPageModel } from "../daemon/page/capture.ts";
import { parseChord } from "../daemon/page/input.ts";
import { type RefIdentity, RefTable } from "../daemon/page/refs.ts";
import { captureSnapshotOf } from "../daemon/test-mock-snapshot.ts";

const VIEWPORT = { w: 1280, h: 720, scrollX: 0, scrollY: 0, contentH: 720 };
const box: [number, number, number, number] = [0, 0, 100, 30];

/** A page of two buttons (backend 4 and 5) in frame MAIN, as a capture builds it. */
function model() {
  const raw = captureSnapshotOf({
    url: "https://mock.invalid/",
    title: "t",
    frameId: "MAIN",
    width: 1280,
    height: 720,
    html: {
      tag: "html",
      backend: 2,
      box,
      children: [
        {
          tag: "body",
          backend: 3,
          box,
          children: [4, 5].map((backend) => ({
            tag: "button",
            backend,
            box,
            children: [{ text: "Go", backend: backend + 100, box }],
          })),
        },
      ],
    },
  });
  return buildPageModel({ main: raw, oopifs: [], metrics: VIEWPORT });
}

const ID: RefIdentity = {
  elementHash: "0123456789abcdef",
  fingerprint: {
    tag: "button",
    role: "button",
    name: "Go",
    attrs: {},
    tagPath: "",
    parentBranchHash: "",
  },
};

function shown(table: RefTable, loaders: Record<string, string>) {
  const m = model();
  const pins = table.pins(new Map(table.frames), loaders);
  const buttons = m.nodes.flatMap((n, i) => (n.tag === "button" ? [i] : []));
  table.remember(m, pins, buttons, new Map(buttons.map((i) => [i, ID])));
  return m;
}

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "resolved";
  } catch (e) {
    return (e as { code: string }).code;
  }
};
const noSession = () => null;

test("a shown ref resolves to its backendNodeId", () => {
  const t = new RefTable();
  shown(t, { MAIN: "L1" });
  const r = t.resolve("e5", noSession);
  assert.equal(r.node, 5);
  assert.equal(r.session, null);
  assert.equal(r.id.elementHash, ID.elementHash);
});

test("a ref no snapshot showed, or a malformed one, is UNKNOWN_REF", () => {
  const t = new RefTable();
  shown(t, { MAIN: "L1" });
  assert.equal(
    codeOf(() => t.resolve("e3", noSession)),
    "UNKNOWN_REF",
  );
  assert.equal(
    codeOf(() => t.resolve("button", noSession)),
    "UNKNOWN_REF",
  );
  assert.equal(
    codeOf(() => t.resolve(42, noSession)),
    "UNKNOWN_REF",
  );
});

test("a ref whose frame navigated is STALE_REF, even when the id names a node again", () => {
  const t = new RefTable();
  shown(t, { MAIN: "L1" });
  t.frameNavigated("MAIN", "L2");
  assert.equal(
    codeOf(() => t.resolve("e4", noSession)),
    "STALE_REF",
  );
});

test("a capture's own frame tree never overrides what an event said", () => {
  const t = new RefTable();
  t.frameNavigated("MAIN", "L2");
  shown(t, { MAIN: "L1" });
  assert.equal(
    codeOf(() => t.resolve("e4", noSession)),
    "resolved",
  );
  assert.equal(t.frames.get("MAIN"), "L2");
});

test("refs are pinned to the document before the capture, not after", () => {
  const t = new RefTable();
  t.frameNavigated("MAIN", "L1");
  const m = model();
  const pins = t.pins(new Map(t.frames), { MAIN: "L1" });
  t.frameNavigated("MAIN", "L2");
  t.remember(m, pins, [m.nodes.findIndex((n) => n.tag === "button")], new Map());
  assert.equal(
    codeOf(() => t.resolve("e4", noSession)),
    "UNKNOWN_REF",
    "no identity, no entry",
  );
  const i = m.nodes.findIndex((n) => n.tag === "button");
  t.remember(m, pins, [i], new Map([[i, ID]]));
  assert.equal(
    codeOf(() => t.resolve("e4", noSession)),
    "STALE_REF",
  );
});

test("an out-of-process ref needs its frame's live session", () => {
  const t = new RefTable();
  const n = t.ordinal("TGT");
  assert.equal(n, 1);
  t.frameNavigated("TGT", "LF");
  const m = model();
  for (const node of m.nodes) Object.assign(node, { frame: n, frameId: "TGT" });
  const i = m.nodes.findIndex((x) => x.tag === "button");
  t.remember(m, new Map([["TGT", "LF"]]), [i], new Map([[i, ID]]));
  assert.equal(t.resolve("f1e4", () => "SESS").session, "SESS");
  assert.equal(
    codeOf(() => t.resolve("f1e4", noSession)),
    "STALE_REF",
  );
  t.frameGone("TGT");
  assert.equal(
    codeOf(() => t.resolve("f1e4", () => "SESS")),
    "STALE_REF",
  );
});

test("isNewer: nodes the previous capture of the same document lacked", () => {
  const t = new RefTable();
  t.frameNavigated("MAIN", "L1");
  const m = model();
  const pins = t.pins(new Map(t.frames), {});
  assert.equal(t.isNewer(m, pins)(0), true, "no previous capture: all new");
  t.markSeen(m, pins);
  const i = m.nodes.findIndex((n) => n.tag === "button");
  assert.equal(t.isNewer(m, pins)(i), false);
  m.nodes[i]!.node = 999;
  assert.equal(t.isNewer(m, pins)(i), true);
  t.frameNavigated("MAIN", "L2");
  m.nodes[i]!.node = 4;
  assert.equal(t.isNewer(m, t.pins(new Map(t.frames), {}))(i), true, "another document: all new");
});

test("chords: modifiers down first, Ctrl chords carry no text", () => {
  const ctrlA = parseChord("Control+A");
  assert.deepEqual(
    ctrlA.mods.map((m) => m.key),
    ["Control"],
  );
  assert.equal(ctrlA.bits, 2);
  assert.deepEqual([ctrlA.key.key, ctrlA.key.code, ctrlA.key.keyCode], ["a", "KeyA", 65]);
  const shiftTab = parseChord("Shift+Tab");
  assert.deepEqual([shiftTab.bits, shiftTab.key.key, shiftTab.key.keyCode], [8, "Tab", 9]);
  assert.equal(parseChord("Shift+a").key.key, "A");
  assert.equal(parseChord("Enter").key.text, "\r");
  assert.equal(parseChord("Control++").key.key, "+");
  assert.equal(
    codeOf(() => parseChord("Hyper+A")),
    "BAD_REQUEST",
  );
  assert.equal(
    codeOf(() => parseChord("NoSuchKey")),
    "BAD_REQUEST",
  );
});
