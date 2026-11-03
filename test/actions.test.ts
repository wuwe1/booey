// actions 的纯逻辑单测：resolveDraft 补齐、第一级身份核对。
import assert from "node:assert/strict";
import { test } from "node:test";
import { identityOf, sameElement } from "../daemon/act.ts";
import { resolveDraft, resolveDrafts } from "../daemon/actions.ts";
import type { ElementFingerprint, NodeRecord } from "../daemon/page-model.ts";

const node: NodeRecord = {
  id: "0-4",
  parent: "0-3",
  tag: "button",
  role: "button",
  name: "加入购物车",
  attrs: { id: "add-cart" },
  rect: null,
  vis: true,
  int: true,
  xp: "/html[1]/body[1]/button[1]",
  elementHash: "abc123def4567890",
  parentBranchHash: "1111222233334444",
};

const selectorMap = { 1: node };

test("resolveDraft 用 index 查 selectorMap 补齐 xpath/elementHash", () => {
  const a = resolveDraft({ index: 1, method: "click" }, selectorMap)!;
  assert.equal(a.xpath, "/html[1]/body[1]/button[1]");
  assert.equal(a.elementHash, "abc123def4567890");
  assert.equal(a.args.length, 0);
  assert.equal(a.description, "click button");
});

test("resolveDraft 的 index 失效返回 null", () => {
  assert.equal(resolveDraft({ index: 99, method: "click" }, selectorMap), null);
});

test("resolveDraft 直接给 xpath+elementHash 则跳过解析", () => {
  const a = resolveDraft({ method: "click", xpath: "/x/y", elementHash: "hash" }, selectorMap)!;
  assert.equal(a.xpath, "/x/y");
  assert.equal(a.elementHash, "hash");
});

test("resolveDrafts 任一失效整体返回 null", () => {
  assert.equal(
    resolveDrafts(
      [
        { index: 1, method: "click" },
        { index: 2, method: "click" },
      ],
      selectorMap,
    ),
    null,
  );
  assert.equal(
    resolveDrafts(
      [
        { index: 1, method: "click" },
        { index: 1, method: "hover" },
      ],
      selectorMap,
    )?.length,
    2,
  );
});

const fp = (over: Partial<ElementFingerprint> = {}): ElementFingerprint => ({
  tag: "button",
  role: "button",
  name: "Add B",
  attrs: { type: "button", class: "add" },
  tagPath: "/html/body/ul/li/button",
  parentBranchHash: "",
  ...over,
});
const page = (
  text: string,
  attrs: Record<string, string | null> = { type: "button" },
  labelled = false,
) => ({
  attrs,
  text,
  labelled,
});

test("sameElement: a neighbour with other text is not the element", () => {
  const want = identityOf(fp());
  assert.equal(sameElement(want, page("Add B", { type: "button" })), true);
  assert.equal(sameElement(want, page("Add A", { type: "button" })), false);
  assert.equal(sameElement(want, page("  ADD\n b ", { type: "button" })), true, "case/space");
});

test("sameElement: identity attrs must match, state attrs are not checked", () => {
  const want = identityOf(fp({ attrs: { id: "buy", class: "btn", "aria-pressed": "false" } }));
  assert.deepEqual(Object.keys(want.attrs), ["id"]);
  assert.equal(sameElement(want, page("Add B", { id: "buy" })), true);
  assert.equal(sameElement(want, page("Add B", { id: "promo" })), false);
});

test("sameElement: no text check where the name does not come from the text", () => {
  const input = identityOf(fp({ tag: "input", role: "textbox", name: "Email", attrs: {} }));
  assert.equal(sameElement(input, page("", {})), true);
  const select = identityOf(fp({ tag: "select", role: "combobox", name: "Country", attrs: {} }));
  assert.equal(sameElement(select, page("US UK FR", {})), true);
  assert.equal(sameElement(identityOf(fp({ name: "Close" })), page("×", undefined, true)), true);
});

test("sameElement runs on its own, as it does inside the page", () => {
  const standalone = new Function(`return (${sameElement.toString()})`)();
  assert.equal(standalone(identityOf(fp()), page("Add A")), false);
  assert.equal(standalone(identityOf(fp()), page("Add B")), true);
});
