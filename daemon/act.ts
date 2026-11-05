// act — L3 动作的执行：解析草稿、四级回退、批量守卫、动作的 CDP 实现（设计文档 §6）。
//
// 只依赖一个 tab 的几项能力（ActTab），不碰 ExtConn 本身。路由层把 ExtConn 的
// 对应方法绑到某个 tabId 上传进来。

import {
  ACTION_METHODS,
  type Action,
  type ActionDraft,
  type ActionResult,
  resolveDrafts,
} from "./actions.ts";
import type { CachedSnapshot, ExtResult } from "./ext-conn.ts";
import { httpError } from "./http-error.ts";
import {
  type ElementFingerprint,
  fingerprintOf,
  fuzzyRelocate,
  type NodeRecord,
} from "./page-model.ts";

/** L3 要从一个 tab 拿的全部能力。 */
export interface ActTab {
  tabId: number;
  attached(): boolean;
  sendCdp(method: string, params: unknown): Promise<ExtResult>;
  /** 重新取一次全页的 NodeRecord，不动缓存（缓存属于调用方）；取不到为 null。 */
  captureNodes(): Promise<NodeRecord[] | null>;
  cachedSnapshot(): CachedSnapshot | undefined;
  revision(): number;
}

type StepResult = { ok: boolean; error?: string };

/**
 * 用缓存的 selectorMap 把一批 ActionDraft（LLM 的 {index, method, args}）补成
 * 完整 Action。没有缓存或 index 失效都 409——前者要先 snapshot，后者要重新
 * snapshot + 重新推理。
 */
export function resolveActions(tab: ActTab, drafts: ActionDraft[]): Action[] {
  const unknown = drafts.find((d) => !(ACTION_METHODS as readonly string[]).includes(d.method));
  if (unknown) throw httpError(400, `unknown action method ${JSON.stringify(unknown.method)}`);
  // 只有按 index 的草稿才需要 selectorMap。全量草稿（xpath+elementHash，缓存重放
  // 的形态）不需要快照，这样「命中缓存就重放」不必先拍一张快照（零往返）。
  const needsMap = drafts.some((d) => typeof d.index === "number");
  const cached = tab.cachedSnapshot();
  if (needsMap && !cached)
    throw httpError(409, `no snapshot cached for tab ${tab.tabId}; POST /snapshot first`, {
      code: "NO_SNAPSHOT",
    });
  if (needsMap && cached && cached.revision !== tab.revision())
    throw httpError(
      409,
      `snapshot of tab ${tab.tabId} is from revision ${cached.revision}, page is at ${tab.revision()}; re-snapshot`,
      { code: "STALE_SNAPSHOT" },
    );
  const actions = resolveDrafts(drafts, cached?.selectorMap ?? {});
  if (!actions)
    throw httpError(409, "selectorMap stale; re-snapshot and re-infer", { code: "CONFLICT" });
  return actions;
}

/**
 * 执行一批 Action，带三级回退和批量守卫（设计文档 §6.2 / §6.4）。
 *
 * 四级回退（设计文档 §6.2）：
 *   1. xpath 定位 → 执行（零成本）
 *   2. xpath 失效 → 重新 snapshot，按 elementHash 精确找新 xpath（零 LLM）★
 *   2.5 精确也没了 → 按指纹模糊相似度找回（零 LLM）★ 抄 Scrapling，但更严
 *   3. 模糊也不够 → 返回 needsInference，让调用方重新推理（一次 LLM）
 *
 * 愈合成功时结果带 relocated（新 xpath/hash/指纹），调用方据此迁移自己的缓存。
 *
 * 批量守卫：每个动作后 revision 变了（页面动了）就中断——URL 变化会通过
 * frameNavigated 反映成 revision bump。
 */
export async function act(tab: ActTab, actions: Action[]): Promise<ExtResult> {
  if (!tab.attached())
    throw httpError(409, `tab ${tab.tabId} not attached`, { code: "TAB_NOT_ATTACHED" });
  const baseline = tab.revision();
  const results: ActionResult[] = [];
  // Once set, every later action is answered as skipped with this, not run.
  let skip: { error: string; interrupted?: true } | null = null;
  for (const action of actions) {
    if (skip) {
      results.push({ ok: false, method: action.method, skipped: true, ...skip });
      continue;
    }
    const originalXpath = action.xpath;
    let loc = await locate(tab, originalXpath, action.fingerprint);
    let heal: { method: "exact" | "fuzzy"; node: NodeRecord; score?: number } | null = null;
    if (!loc) {
      // 定位失败：重新取树，先按 elementHash 精确找回，再按指纹模糊找回。
      const nodes = await tab.captureNodes();
      if (nodes) {
        // Twins share a hash; only a unique match is an identity. Otherwise the
        // fuzzy level's margin guard (or inference) decides.
        const exact = nodes.filter((n) => n.elementHash === action.elementHash);
        let node: NodeRecord | undefined = exact.length === 1 ? exact[0] : undefined;
        let method: "exact" | "fuzzy" = "exact";
        let score: number | undefined;
        if (!node && action.fingerprint) {
          const m = fuzzyRelocate(action.fingerprint, nodes);
          if (m) {
            node = m.node;
            method = "fuzzy";
            score = m.score;
          }
        }
        if (node && node.xp !== originalXpath) {
          action.xpath = node.xp;
          loc = await locate(tab, node.xp, fingerprintOf(node));
          if (loc) heal = { method, node, score };
        }
      }
    }
    if (!loc) {
      results.push({
        ok: false,
        method: action.method,
        needsInference: true,
        error: "element not found",
      });
      skip = { error: "an earlier action needs inference" };
      continue;
    }
    const r = await dispatchAction(tab, action, loc);
    const fingerprint = heal ? fingerprintOf(heal.node) : action.fingerprint;
    results.push({
      ok: r.ok,
      method: action.method,
      target: {
        xpath: heal ? heal.node.xp : originalXpath,
        elementHash: heal ? heal.node.elementHash : action.elementHash,
        ...(fingerprint ? { fingerprint } : {}),
      },
      ...(heal
        ? {
            healed: true,
            healMethod: heal.method,
            ...(heal.score != null ? { score: heal.score } : {}),
            relocated: {
              xpath: heal.node.xp,
              elementHash: heal.node.elementHash,
              fingerprint: fingerprintOf(heal.node),
            },
          }
        : {}),
      ...(r.ok ? {} : { error: r.error }),
    });
    // 运行时守卫：页面动了，剩下的动作都不跑。
    if (tab.revision() !== baseline) skip = { error: "page changed", interrupted: true };
  }
  return { ok: true, result: { results } };
}

// ---- 第一级的身份核对 ----
//
// 兄弟序号 XPath 在页面插入一个同类兄弟后会指向邻居。第一级只在页面里核对能廉价
// 读到、又不随交互变化的身份：动作记下的身份属性，以及名字来自内容的元素的文本。
// 对不上就当作没找到，让回退去找。完全相同的孪生元素这里分不出来。

/** 名字来自内容的 role：页面文本就是 accessible name，可以拿来核对。 */
const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "option",
  "treeitem",
  "switch",
  "heading",
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
]);

/** 身份属性。class、aria-pressed 之类随交互变化，核对它们会把同一个元素认错。 */
const IDENTITY_ATTRS = [
  "id",
  "name",
  "type",
  "role",
  "data-testid",
  "data-test",
  "data-cy",
  "data-selenium",
  "aria-label",
  "placeholder",
  "alt",
  "for",
];

/** 第一级要在页面里核对的身份。 */
export interface ElementIdentity {
  attrs: Record<string, string>;
  /** 期望的文本（小写、空白折叠）；空串表示不核对文本。 */
  text: string;
}

export function identityOf(fp: ElementFingerprint): ElementIdentity {
  const attrs: Record<string, string> = {};
  for (const k of IDENTITY_ATTRS) if (fp.attrs[k] != null) attrs[k] = fp.attrs[k];
  const text = NAME_FROM_CONTENT.has(fp.role) ? fp.name.replace(/\s+/g, " ").trim() : "";
  return { attrs, text: text.toLowerCase() };
}

/**
 * 页面里读到的元素是不是动作记下的那个。它被序列化进 Runtime.evaluate 在页面里
 * 跑（mock 也直接调用它），所以必须自包含，不能引用模块里的任何东西。
 */
export function sameElement(
  want: ElementIdentity,
  got: { attrs: Record<string, string | null>; text: string; labelled: boolean },
): boolean {
  for (const k of Object.keys(want.attrs)) if (got.attrs[k] !== want.attrs[k]) return false;
  if (!want.text || got.labelled) return true;
  const text = got.text.replace(/\s+/g, " ").trim().toLowerCase();
  return text === "" || text.includes(want.text) || want.text.includes(text);
}

/**
 * 在页面里跑：xpath → 元素中心坐标（先 scrollIntoView）。找不到、或身份对不上
 * `want`，都返回 null。源码在加载时压一次空白，每次 locate 只付参数的字节。
 */
const LOCATE_IN_PAGE = `(xpath, want) => {
  const el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
  if (!el) return null;
  if (want) {
    const attrs = {};
    for (const k of Object.keys(want.attrs)) attrs[k] = el.getAttribute(k);
    const text = el.innerText ?? el.textContent ?? "";
    const labelled = el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby");
    if (!(${sameElement.toString()})(want, { attrs, text, labelled })) return null;
  }
  if (el.scrollIntoViewIfNeeded) el.scrollIntoViewIfNeeded(); else if (el.scrollIntoView) el.scrollIntoView();
  const rect = el.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}`.replace(/\s+/g, " ");

// ---- 动作的 CDP 执行 ----

async function locate(
  tab: ActTab,
  xpath: string,
  fp?: ElementFingerprint,
): Promise<{ x: number; y: number } | null> {
  const want = fp ? identityOf(fp) : null;
  const r = await tab.sendCdp("Runtime.evaluate", {
    expression: `(${LOCATE_IN_PAGE})(${JSON.stringify(xpath)},${JSON.stringify(want)})`,
    returnByValue: true,
  });
  if (!r.ok) return null;
  const v = r.result?.result?.value;
  return v && typeof v.x === "number" && typeof v.y === "number" ? { x: v.x, y: v.y } : null;
}

async function dispatchAction(
  tab: ActTab,
  action: Action,
  loc: { x: number; y: number },
): Promise<StepResult> {
  switch (action.method) {
    case "click":
      return click(tab, loc.x, loc.y);
    case "doubleClick": {
      const first = await click(tab, loc.x, loc.y);
      if (!first.ok) return first;
      return click(tab, loc.x, loc.y);
    }
    case "hover":
      return hover(tab, loc.x, loc.y);
    case "fill":
      return fill(tab, action.xpath, action.args[0] ?? "");
    case "type":
      return typeText(tab, action.xpath, action.args[0] ?? "");
    case "press":
      return press(tab, action.args[0] ?? "");
    case "scrollTo":
      return scrollTo(tab, action.xpath);
    case "selectOption":
      return selectOption(tab, action.xpath, action.args[0] ?? "");
  }
}

async function click(tab: ActTab, x: number, y: number): Promise<StepResult> {
  await tab.sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await tab.sendCdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  const r = await tab.sendCdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  return r.ok ? { ok: true } : { ok: false, error: r.error?.message };
}

async function hover(tab: ActTab, x: number, y: number): Promise<StepResult> {
  const r = await tab.sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  return r.ok ? { ok: true } : { ok: false, error: r.error?.message };
}

/** 在页面里对 xpath 元素执行一段函数体（`el` 已指向该元素）。 */
async function evalOnXpath(tab: ActTab, xpath: string, fn: string): Promise<StepResult> {
  const r = await tab.sendCdp("Runtime.evaluate", {
    expression: `(() => {
        const el = document.evaluate(${JSON.stringify(xpath)}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        if (!el) return false;
        ${fn}
      })()`,
    returnByValue: true,
  });
  if (!r.ok) return { ok: false, error: r.error?.message };
  return r.result?.result?.value === false
    ? { ok: false, error: "element not found" }
    : { ok: true };
}

function fill(tab: ActTab, xpath: string, value: string): Promise<StepResult> {
  return evalOnXpath(
    tab,
    xpath,
    `const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, ${JSON.stringify(value)}); else el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;`,
  );
}

async function typeText(tab: ActTab, xpath: string, text: string): Promise<StepResult> {
  const focus = await evalOnXpath(tab, xpath, "el.focus(); return true;");
  if (!focus.ok) return focus;
  const r = await tab.sendCdp("Input.insertText", { text });
  return r.ok ? { ok: true } : { ok: false, error: r.error?.message };
}

async function press(tab: ActTab, key: string): Promise<StepResult> {
  const down = await tab.sendCdp("Input.dispatchKeyEvent", { type: "keyDown", key });
  if (!down.ok) return { ok: false, error: down.error?.message };
  const up = await tab.sendCdp("Input.dispatchKeyEvent", { type: "keyUp", key });
  return up.ok ? { ok: true } : { ok: false, error: up.error?.message };
}

function scrollTo(tab: ActTab, xpath: string): Promise<StepResult> {
  return evalOnXpath(
    tab,
    xpath,
    "if (el.scrollIntoViewIfNeeded) el.scrollIntoViewIfNeeded(); else el.scrollIntoView(); return true;",
  );
}

function selectOption(tab: ActTab, xpath: string, value: string): Promise<StepResult> {
  return evalOnXpath(
    tab,
    xpath,
    `el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;`,
  );
}
