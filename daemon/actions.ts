// actions — L3 动作层的类型（设计文档 §6）。执行（解析 ref、愈合、输入）在 act.ts。
//
// 调用方给 `{ ref, method, args }`：ref 是快照里看到的 `e52` / `f1e33`。重放缓存的
// 动作时没有 ref（ref 只在给出它的那个文档里有效），给的是 elementHash + 指纹，
// daemon 现拍一次快照按身份找回元素再执行。动作词表封闭（stagehand 元素动作里的 8 个）。

import type { ElementFingerprint } from "./page-model.ts";

export const ACTION_METHODS = [
  "click",
  "fill",
  "type",
  "press",
  "scrollTo",
  "selectOption",
  "hover",
  "doubleClick",
] as const;

export type ActionMethod = (typeof ACTION_METHODS)[number];

/**
 * One action. Name the element by `ref` (from a snapshot of the page as it is now),
 * or, replaying a cached action, by `elementHash` + `fingerprint` (the identity a
 * previous result's `target` carried). `press` may name neither: it then goes to
 * whatever has focus.
 */
export interface ActionDraft {
  ref?: string;
  method: ActionMethod;
  args?: string[];
  description?: string;
  elementHash?: string;
  /** Lets the heal score candidates when no element has `elementHash` alone. */
  fingerprint?: ElementFingerprint;
}

/** 单个动作的执行结果。 */
export interface ActionResult {
  ok: boolean;
  method: ActionMethod;
  /** 缓存的身份没有唯一命中，按指纹模糊找回了元素（零 LLM）。 */
  healed?: boolean;
  healMethod?: "fuzzy";
  /** 模糊重定位的置信分 ∈ [0,1]。 */
  score?: number;
  /**
   * 愈合后元素的新身份——调用方据此更新自己缓存的动作（指纹迁移：网站改版后身份
   * 跟着漂，下次直接命中，不再触发愈合）。
   */
  relocated?: { elementHash: string; fingerprint: ElementFingerprint };
  /** 动作实际落到的元素：它的 ref 和可存进缓存的身份。 */
  target?: { ref: string; elementHash: string; fingerprint: ElementFingerprint };
  /** 没有执行：前面的动作失败了。 */
  skipped?: boolean;
  /** 缓存的身份找不回元素、需要调用方重新推理（愈合的最后一级）。 */
  needsInference?: boolean;
  error?: string;
}
