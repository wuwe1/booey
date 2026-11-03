// page-model 的纯函数单测：合并三棵树 → NodeRecord，XPath 兄弟序号，白名单。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSnapshot,
  type DomNode,
  type FrameTrees,
  mergeFrame,
  serialize,
} from "../daemon/page-model.ts";

/** 一棵最小的 DOM 树：html > body > (button, div > [a, a])。 */
function sampleDom(): DomNode {
  return {
    nodeType: 9,
    nodeName: "#document",
    backendNodeId: 1,
    children: [
      {
        nodeType: 1,
        nodeName: "html",
        localName: "html",
        backendNodeId: 2,
        children: [
          {
            nodeType: 1,
            nodeName: "body",
            localName: "body",
            backendNodeId: 3,
            children: [
              {
                nodeType: 1,
                nodeName: "button",
                localName: "button",
                backendNodeId: 4,
                attributes: [
                  "id",
                  "add-cart",
                  "class",
                  "btn primary",
                  "type",
                  "submit",
                  "onclick",
                  "do()",
                ],
              },
              {
                nodeType: 1,
                nodeName: "div",
                localName: "div",
                backendNodeId: 5,
                children: [
                  {
                    nodeType: 1,
                    nodeName: "a",
                    localName: "a",
                    backendNodeId: 6,
                    attributes: ["href", "/a"],
                  },
                  {
                    nodeType: 1,
                    nodeName: "a",
                    localName: "a",
                    backendNodeId: 7,
                    attributes: ["href", "/b"],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function frame(overrides: Partial<FrameTrees> = {}): FrameTrees {
  return {
    frameOrdinal: 0,
    url: "https://example.com/",
    dom: sampleDom(),
    ax: {
      nodes: [
        {
          backendDOMNodeId: 4,
          role: { value: "button" },
          name: { value: "加入购物车" },
          ignored: false,
        },
        { backendDOMNodeId: 6, role: { value: "link" }, name: { value: "A" }, ignored: false },
        { backendDOMNodeId: 7, role: { value: "link" }, name: { value: "B" }, ignored: false },
      ],
    },
    snapshot: {
      documents: [
        {
          nodes: { backendNodeId: [4, 6, 7] },
          layout: {
            nodeIndex: [0, 1, 2],
            bounds: [
              [120, 480, 96, 36],
              [0, 0, 10, 10],
              [0, 10, 10, 10],
            ],
          },
        },
      ],
    },
    ...overrides,
  };
}

test("mergeFrame 合并 DOM + AX：tag/role/name 对齐 backendNodeId", () => {
  const nodes = mergeFrame(frame());
  const byId = new Map(nodes.map((n) => [n.id, n]));

  assert.equal(byId.get("0-4")?.tag, "button");
  assert.equal(byId.get("0-4")?.role, "button");
  assert.equal(byId.get("0-4")?.name, "加入购物车");
  // body 没有 AX 节点，role/name 为空串而不是 undefined。
  assert.equal(byId.get("0-3")?.role, "");
  assert.equal(byId.get("0-3")?.name, "");
});

test("id / parent 用 frameOrdinal-backendNodeId 编码", () => {
  const nodes = mergeFrame(frame());
  const byId = new Map(nodes.map((n) => [n.id, n]));

  assert.equal(byId.get("0-4")?.parent, "0-3");
  assert.equal(byId.get("0-6")?.parent, "0-5");
  // 根元素 html 没有父 record。
  assert.equal(byId.get("0-2")?.parent, null);
});

test("XPath 用兄弟序号：同 tag 兄弟 [1] [2]", () => {
  const nodes = mergeFrame(frame());
  const byId = new Map(nodes.map((n) => [n.id, n]));

  assert.equal(byId.get("0-4")?.xp, "/html[1]/body[1]/button[1]");
  assert.equal(byId.get("0-6")?.xp, "/html[1]/body[1]/div[1]/a[1]");
  assert.equal(byId.get("0-7")?.xp, "/html[1]/body[1]/div[1]/a[2]");
});

test("attrs 只保留白名单，动态属性被丢弃", () => {
  const nodes = mergeFrame(frame());
  const attrs = nodes.find((n) => n.id === "0-4")!.attrs;

  assert.equal(attrs.id, "add-cart");
  assert.equal(attrs.class, "btn primary");
  assert.equal(attrs.type, "submit");
  assert.ok(!("onclick" in attrs));
});

test("rect 来自 snapshot 的 layout.bounds", () => {
  const nodes = mergeFrame(frame());
  assert.deepEqual(nodes.find((n) => n.id === "0-4")!.rect, [120, 480, 96, 36]);
});

test("int 只标可交互 role；vis 由几何或 AX 非 ignored 决定", () => {
  const nodes = mergeFrame(frame());
  const byId = new Map(nodes.map((n) => [n.id, n]));

  assert.equal(byId.get("0-4")!.int, true);
  assert.equal(byId.get("0-6")!.int, true);
  // body 没有 AX、没有几何 → 不标可交互。
  assert.equal(byId.get("0-3")!.int, false);
});

test("buildSnapshot 汇总 frame 并携带 revision/url", () => {
  const snap = buildSnapshot([frame()], 7);
  assert.equal(snap.revision, 7);
  assert.equal(snap.url, "https://example.com/");
  assert.equal(snap.frames.length, 1);
  assert.equal(snap.nodes.length, 6); // html/body/button/div/a/a
});

/** 一个「html>body>button」的最小树，button 的 class 可指定。 */
function buttonTree(classVal: string): DomNode {
  return {
    nodeType: 9,
    nodeName: "#document",
    backendNodeId: 1,
    children: [
      {
        nodeType: 1,
        nodeName: "html",
        localName: "html",
        backendNodeId: 2,
        children: [
          {
            nodeType: 1,
            nodeName: "body",
            localName: "body",
            backendNodeId: 3,
            children: [
              {
                nodeType: 1,
                nodeName: "button",
                localName: "button",
                backendNodeId: 4,
                attributes: ["id", "add-cart", "class", classVal],
              },
            ],
          },
        ],
      },
    ],
  };
}

test("elementHash / parentBranchHash 是 16 hex 字符串", () => {
  const btn = mergeFrame(frame()).find((n) => n.id === "0-4")!;
  assert.match(btn.elementHash, /^[0-9a-f]{16}$/);
  assert.match(btn.parentBranchHash, /^[0-9a-f]{16}$/);
});

test("动态 class 不改变 elementHash（hover/focus/loading 被过滤）", () => {
  const a = mergeFrame({ ...frame(), dom: buttonTree("btn primary") }).find(
    (n) => n.tag === "button",
  )!;
  const b = mergeFrame({ ...frame(), dom: buttonTree("btn primary hover focus loading") }).find(
    (n) => n.tag === "button",
  )!;
  assert.equal(a.elementHash, b.elementHash);
  // 但 attrs.class 展示的是原始 class，动态类还在。
  assert.equal(b.attrs.class, "btn primary hover focus loading");
});

test("parentBranchHash 只看结构路径，不看属性/名字", () => {
  const a = mergeFrame({ ...frame(), dom: buttonTree("btn primary") }).find(
    (n) => n.tag === "button",
  )!;
  const b = mergeFrame({ ...frame(), dom: buttonTree("btn alt") }).find((n) => n.tag === "button")!;
  assert.equal(a.parentBranchHash, b.parentBranchHash);
  // 属性不同 → elementHash 不同。
  assert.notEqual(a.elementHash, b.elementHash);
});

test("serialize 只给可见且有语义的节点分配 index", () => {
  const { selectorMap } = serialize(mergeFrame(frame()));
  // 有语义的：button(4) + 两个 a(6,7)；html/body/div 是纯结构，不占 index。
  assert.equal(Object.keys(selectorMap).length, 3);
  assert.equal(selectorMap[1]?.tag, "button");
  assert.equal(selectorMap[2]?.tag, "a");
  assert.equal(selectorMap[3]?.tag, "a");
});

test("serialize 行格式：有 name 闭合，属性 k=v，class 含空格加引号", () => {
  const { indexedText } = serialize(mergeFrame(frame()));
  assert.match(
    indexedText,
    /\[1\]<button id=add-cart class="btn primary" type=submit>加入购物车<\/button>/,
  );
  assert.match(indexedText, /\[2\]<a href=\/a>A<\/a>/);
});

test("serialize 用 tab 表达层级：a 缩进在 div 下，button 顶层", () => {
  const { indexedText } = serialize(mergeFrame(frame()));
  assert.ok(indexedText.startsWith("[1]<button"));
  assert.match(indexedText, /\t\[2\]<a/);
});

test("serialize 给没有 accessible name 的节点打印它自己的直接文本", () => {
  const text = (nodeValue: string) => ({
    nodeType: 3,
    nodeName: "#text",
    backendNodeId: 0,
    nodeValue,
  });
  const el = (backendNodeId: number, localName: string, attributes: string[], children: any[]) => ({
    nodeType: 1,
    nodeName: localName,
    localName,
    backendNodeId,
    attributes,
    children,
  });
  const dom = {
    nodeType: 9,
    nodeName: "#document",
    backendNodeId: 1,
    children: [
      el(
        2,
        "html",
        [],
        [
          el(
            3,
            "body",
            [],
            [
              el(4, "span", ["id", "cart-count", "role", "status"], [text("  Cart (1) \n")]),
              el(
                5,
                "div",
                ["role", "alert"],
                [text("x".repeat(150)), el(6, "b", [], [text("nested")])],
              ),
            ],
          ),
        ],
      ),
    ],
  };
  const ax = {
    nodes: [
      { backendDOMNodeId: 4, role: { value: "status" }, name: { value: "" }, ignored: false },
      { backendDOMNodeId: 5, role: { value: "alert" }, name: { value: "" }, ignored: false },
    ],
  };
  const { indexedText } = serialize(mergeFrame(frame({ dom, ax, snapshot: {} })));
  assert.match(indexedText, /\[1\]<span id=cart-count role=status>Cart \(1\)<\/span>/);
  // 只取自己的直接文本（不含子元素的），并像属性一样截到 100 字符。
  assert.match(indexedText, new RegExp(`\\[2\\]<div role=alert>${"x".repeat(100)}</div>`));
});

test("serialize 的 * 标记本次新出现的节点（is_new）", () => {
  const nodes = mergeFrame(frame());
  const { indexedText } = serialize(nodes, new Set(["0-6", "0-7"]));
  assert.match(indexedText, /\*\[1\]<button/); // button 不在 prev 里 → 新
  assert.doesNotMatch(indexedText, /\*\[2\]<a/); // a 在 prev 里 → 不新
});

test("buildSnapshot 跨 frame：子 frame 根挂到 iframe 宿主，XPath 加前缀", () => {
  const main: FrameTrees = {
    frameOrdinal: 0,
    url: "https://seller.example/",
    dom: {
      nodeType: 9,
      nodeName: "#document",
      backendNodeId: 1,
      children: [
        {
          nodeType: 1,
          nodeName: "html",
          localName: "html",
          backendNodeId: 2,
          children: [
            {
              nodeType: 1,
              nodeName: "body",
              localName: "body",
              backendNodeId: 3,
              children: [
                {
                  nodeType: 1,
                  nodeName: "button",
                  localName: "button",
                  backendNodeId: 4,
                  attributes: ["id", "go"],
                },
                {
                  nodeType: 1,
                  nodeName: "iframe",
                  localName: "iframe",
                  backendNodeId: 5,
                  attributes: ["src", "https://example.com/"],
                },
              ],
            },
          ],
        },
      ],
    },
    ax: {
      nodes: [
        {
          backendDOMNodeId: 4,
          role: { value: "button" },
          name: { value: "主按钮" },
          ignored: false,
        },
      ],
    },
    snapshot: {
      documents: [
        { nodes: { backendNodeId: [4] }, layout: { nodeIndex: [0], bounds: [[0, 0, 10, 10]] } },
      ],
    },
  };

  const child: FrameTrees = {
    frameOrdinal: 1,
    url: "https://example.com/",
    dom: {
      nodeType: 9,
      nodeName: "#document",
      backendNodeId: 1,
      children: [
        {
          nodeType: 1,
          nodeName: "html",
          localName: "html",
          backendNodeId: 2,
          children: [
            {
              nodeType: 1,
              nodeName: "body",
              localName: "body",
              backendNodeId: 3,
              children: [
                {
                  nodeType: 1,
                  nodeName: "input",
                  localName: "input",
                  backendNodeId: 4,
                  attributes: ["type", "text"],
                },
              ],
            },
          ],
        },
      ],
    },
    ax: {
      nodes: [
        {
          backendDOMNodeId: 4,
          role: { value: "textbox" },
          name: { value: "子输入" },
          ignored: false,
        },
      ],
    },
    snapshot: {
      documents: [
        { nodes: { backendNodeId: [4] }, layout: { nodeIndex: [0], bounds: [[0, 0, 10, 10]] } },
      ],
    },
  };

  const snap = buildSnapshot([main, child], 0);
  const input = snap.nodes.find((n) => n.tag === "input")!;
  // 子 frame 的根 html（id "1-2"）挂到 iframe 宿主（"0-5"）；input 仍在子 frame 内。
  assert.equal(snap.nodes.find((n) => n.id === "1-2")?.parent, "0-5");
  assert.equal(input.parent, "1-3");
  assert.equal(input.xp, "/html[1]/body[1]/iframe[1]/html[1]/body[1]/input[1]");
  // 子 frame 的 elementHash 仍是 frame 内 tag 链（html/body/input），不受父 frame 影响。
  assert.ok(input.elementHash.length === 16);
});
