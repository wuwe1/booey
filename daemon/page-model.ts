// page-model — the NodeRecord view of a PageModel (daemon/page/capture.ts) that L3
// (/act, daemon/act.ts) still acts through: sibling-index XPath, elementHash and
// the fingerprint the fuzzy heal scores. It goes when /act moves to refs.
//
// elementHash 直接照搬 browser-use 的 compute_stable_hash（views.py:830）：
//   sha256(`${rootTag/.../selfTag}|${排序后 k=v 拼接}${|ax_name=...}`)
// 其中 class 先过 filter_dynamic_classes（去掉 20 个动态状态关键词），这样
// 页面加个 `hover`/`focus`/`loading` 类不会改变身份。名字现在来自 daemon 自己的
// accname（capture.ts），不再来自 AX 树。取 sha256 前 16 个 hex 字符。

import { createHash } from "node:crypto";
import { type PageModel, STATIC_ATTRIBUTES } from "./page/capture.ts";
import type { Rendered } from "./page/render.ts";

/** 合并后的单个元素节点。`id` 抄 stagehand 的 `${frameOrdinal}-${backendNodeId}`。 */
export interface NodeRecord {
  /** `${frameOrdinal}-${backendNodeId}`，单次快照内的稳定地址。 */
  id: string;
  /** 父节点的 id；根元素为 null。 */
  parent: string | null;
  tag: string;
  /** role（显式 role 或 tag/type 表），无则空串。 */
  role: string;
  /** accessible name（daemon 侧 accname），无则空串。 */
  name: string;
  /**
   * 自己的直接文本（不含子元素的，空白折叠，截到 100 字符）。只在 name 为空时
   * 才有：live region（role=status）之类的文本不进 accessible name，否则 LLM 看不到。
   */
  text?: string;
  /** 白名单属性（id/class/type/aria-* 等）。 */
  attrs: Record<string, string>;
  /** [x, y, width, height]，来自 DOMSnapshot；无几何则为 null。 */
  rect: [number, number, number, number] | null;
  /** 可见（有面积的布局、未被 visibility/opacity/aria-hidden 隐藏）。 */
  vis: boolean;
  /** 可交互（可见，且有交互 role、点击监听、cursor:pointer 起点或 tabindex；见 capture.ts）。 */
  int: boolean;
  /** frame 内相对 XPath（兄弟序号，如 /html[1]/body[1]/button[1]）。 */
  xp: string;
  /** 稳定身份：跨快照/跨会话认出「同一个元素」。sha256 前 16 hex。 */
  elementHash: string;
  /** 只基于父分支路径（rootTag/.../selfTag）的哈希，用于结构指纹。 */
  parentBranchHash: string;
}

/**
 * 元素指纹：`elementHash` 是「相等/不等」的二值身份，一个字节变了就认不出；
 * 指纹保留原始可模糊比较的特征，供 elementHash 精确命中失败后按相似度重定位
 * （设计文档 §6.2 的 2.5 级）。字段都来自 NodeRecord，随 Action 走、可存可重放。
 */
export interface ElementFingerprint {
  tag: string;
  role: string;
  name: string;
  attrs: Record<string, string>;
  /** 纯 tag 的祖先路径（xp 去掉兄弟序号）——插删 wrapper 时平滑降分，不归零。 */
  tagPath: string;
  parentBranchHash: string;
}

/** What `POST /snapshot` answers: the rendered text (its refs are in the text). */
export interface Snapshot {
  revision: number;
  url: string;
  title: string;
  viewport: PageModel["viewport"];
  frames: Array<{ ordinal: number; url: string }>;
  text: string;
  cut: Rendered["cut"];
}

/**
 * class 里的这些子串表示动态/瞬态 UI 状态，进哈希会让身份随交互抖动。
 * 抄 browser-use 的 DYNAMIC_CLASS_PATTERNS（views.py:139）——substring 匹配，
 * 不是整词。
 */
const DYNAMIC_CLASS_PATTERNS = [
  "focus",
  "hover",
  "active",
  "selected",
  "disabled",
  "animation",
  "transition",
  "loading",
  "open",
  "closed",
  "expanded",
  "collapsed",
  "visible",
  "hidden",
  "pressed",
  "checked",
  "highlighted",
  "current",
  "entering",
  "leaving",
];

/** sha256 → 前 16 个 hex 字符（64 bit）。browser-use 用同样的截断，只是转 int。 */
function hash64(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
}

/** 去掉动态状态 class，保留语义/识别性的，并排序（哈希要确定性）。 */
function filterDynamicClasses(classStr: string): string {
  if (!classStr) return "";
  const classes = classStr.split(/\s+/).filter(Boolean);
  const stable = classes.filter(
    (c) => !DYNAMIC_CLASS_PATTERNS.some((pattern) => c.toLowerCase().includes(pattern)),
  );
  return stable.sort().join(" ");
}

/**
 * 元素稳定哈希 = sha256(parentBranchPath|attributes|ax_name) 前 16 hex。
 * `branchPath` 是从根到自身的 tag 列表（含自身，browser-use 的
 * `_get_parent_branch_path` 也是这样）。
 */
function computeElementHash(
  branchPath: string[],
  attrs: Record<string, string>,
  axName: string,
): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(attrs)) {
    if (!STATIC_ATTRIBUTES.has(k)) continue;
    let val = v;
    if (k === "class") {
      val = filterDynamicClasses(v);
      if (!val) continue; // 过滤后空 class 不参与
    }
    entries.push([k, val]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const attrsString = entries.map(([k, v]) => `${k}=${v}`).join("");
  const axPart = axName ? `|ax_name=${axName}` : "";
  return hash64(`${branchPath.join("/")}|${attrsString}${axPart}`);
}

/** 父分支哈希：只看结构路径，不看属性/名字。 */
function computeParentBranchHash(branchPath: string[]): string {
  return hash64(branchPath.join("/"));
}

// ---- 模糊重定位（self-heal 2.5 级，设计文档 §6.2）----
//
// elementHash 精确命中失败后，用这些纯函数按相似度在新快照里找回「同一个元素」。
// 思路抄 Scrapling 的 adaptive（存指纹 + 相似度打分 + 命中回写），但：
//   - 我们有 role/name，是比 Scrapling 的裸 text 更稳的语义信号，权重给高；
//   - 阈值比它严得多（它 40% 且返回并列最高分；动作点错不可逆，我们要唯一赢家）；
//   - 兜底不是瞎猜而是交给 LLM（needsInference），所以模糊这级可以宁缺毋滥。

/** xp（/html[1]/body[1]/button[1]）→ 纯 tag 路径（/html/body/button）。 */
export function tagPathFromXpath(xp: string): string {
  return xp.replace(/\[\d+\]/g, "");
}

/** NodeRecord → 指纹。 */
export function fingerprintOf(node: NodeRecord): ElementFingerprint {
  return {
    tag: node.tag,
    role: node.role,
    name: node.name,
    attrs: node.attrs,
    tagPath: tagPathFromXpath(node.xp),
    parentBranchHash: node.parentBranchHash,
  };
}

/** Sørensen–Dice：两串字符二元组的重叠度 ∈ [0,1]。近似 difflib.ratio，~10 行。 */
export function diceRatio(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b || a.length < 2 || b.length < 2) return 0;
  const grams = (s: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const A = grams(a);
  const B = grams(b);
  let overlap = 0;
  let total = 0;
  for (const [g, c] of A) {
    total += c;
    overlap += Math.min(c, B.get(g) ?? 0);
  }
  for (const c of B.values()) total += c;
  return total === 0 ? 0 : (2 * overlap) / total;
}

/** 属性相似度：key 集合相似 0.5 + 共享 key 的值相似 0.5（抄 Scrapling 的 dict-diff）。 */
function attrsSimilarity(a: Record<string, string>, b: Record<string, string>): number {
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length === 0 && bk.length === 0) return 1;
  const keySim = diceRatio(ak.join(","), bk.join(","));
  // 值相似按原指纹的全部 key 平均（缺失的 key 记 0，惩罚属性消失）。
  let vs = 0;
  for (const k of ak) vs += k in b ? diceRatio(a[k]!, b[k]!) : 0;
  const valSim = ak.length ? vs / ak.length : keySim;
  return 0.5 * keySim + 0.5 * valSim;
}

/**
 * 指纹 × 候选节点 → 相似度 ∈ [0,1]。自适应分母：只对指纹里确实有的特征计分。
 * name（accessible name）权重最高，稳定属性 id 单独加权（抄 Scrapling「结构大改时稳定属性
 * 撑分」的洞见），tagPath 用模糊比容忍 wrapper 插删。
 */
export function scoreNode(fp: ElementFingerprint, node: NodeRecord): number {
  const facets: Array<[number, number]> = [];
  facets.push([0.15, fp.tag === node.tag ? 1 : 0]);
  if (fp.role) facets.push([0.1, fp.role === node.role ? 1 : 0]);
  if (fp.name) facets.push([0.32, diceRatio(fp.name, node.name)]);
  if (fp.attrs.id) facets.push([0.16, diceRatio(fp.attrs.id, node.attrs.id ?? "")]);
  facets.push([0.12, attrsSimilarity(fp.attrs, node.attrs)]);
  facets.push([0.15, diceRatio(fp.tagPath, tagPathFromXpath(node.xp))]);

  let num = 0;
  let den = 0;
  for (const [w, v] of facets) {
    num += w * v;
    den += w;
  }
  return den === 0 ? 0 : num / den;
}

export interface FuzzyMatch {
  node: NodeRecord;
  score: number;
}

export interface FuzzyOptions {
  /** 最低可接受分；低于此交给 LLM。默认 0.72（动作点错不可逆，比抓取严）。 */
  minScore?: number;
  /** 必须领先第二名这么多才算唯一赢家，否则宁可交给 LLM。默认 0.12。 */
  minMargin?: number;
}

/**
 * 在候选节点里按指纹找回最像的那个。返回唯一的高置信赢家，否则 null。
 * 只考虑可见或可交互的节点（动作目标），遍历全体打分（命中率优先，只在失效时跑）。
 */
export function fuzzyRelocate(
  fp: ElementFingerprint,
  nodes: NodeRecord[],
  opts: FuzzyOptions = {},
): FuzzyMatch | null {
  const minScore = opts.minScore ?? 0.72;
  const minMargin = opts.minMargin ?? 0.12;
  let best: NodeRecord | null = null;
  let bestScore = -1;
  let second = -1;
  for (const n of nodes) {
    if (!n.vis && !n.int) continue;
    const s = scoreNode(fp, n);
    if (s > bestScore) {
      second = bestScore;
      bestScore = s;
      best = n;
    } else if (s > second) {
      second = s;
    }
  }
  if (!best || bestScore < minScore) return null;
  if (bestScore - Math.max(second, 0) < minMargin) return null; // 不够唯一 → 交给 LLM
  return { node: best, score: Math.round(bestScore * 100) / 100 };
}

/**
 * The model's elements as NodeRecords (all of them, or the node indexes in
 * `only`; paths are walked for every node either way). XPath is the sibling-index path
 * through the light DOM; a node in a shadow tree or a child document gets a path
 * no document.evaluate can resolve, so acting on it falls to the heal and then to
 * inference, as it did when those nodes were not in the model at all.
 */
export function nodeRecords(model: PageModel, only?: ReadonlySet<number>): NodeRecord[] {
  const { nodes } = model;
  const out: NodeRecord[] = [];
  const xp: string[] = [];
  const branch: string[][] = [];
  const counters = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.tag === "#text") continue;
    const p = n.parent;
    const crossesShadow = n.shadow === true && !(p >= 0 && nodes[p]!.shadow);
    const bucket = `${p}${crossesShadow ? "s" : ""}/${n.tag}`;
    const k = (counters.get(bucket) ?? 0) + 1;
    counters.set(bucket, k);
    xp[i] = `${p >= 0 ? xp[p] : ""}${crossesShadow ? "/#shadow-root" : ""}/${n.tag}[${k}]`;
    branch[i] = [...(p >= 0 ? branch[p]! : []), n.tag];
    if (only && !only.has(i)) continue;
    out.push({
      id: `${n.frame}-${n.node}`,
      parent: p >= 0 ? `${nodes[p]!.frame}-${nodes[p]!.node}` : null,
      tag: n.tag,
      role: n.role,
      name: n.name,
      ...(n.text ? { text: n.text } : {}),
      attrs: n.attrs,
      rect: n.box,
      vis: n.visible,
      int: n.interactive,
      xp: xp[i]!,
      elementHash: computeElementHash(branch[i]!, n.attrs, n.name),
      parentBranchHash: computeParentBranchHash(branch[i]!),
    });
  }
  return out;
}
