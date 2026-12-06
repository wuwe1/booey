// input — act on an element by its backendNodeId. No XPath, no in-page locate.
//
// Pointer input goes to the element's visible centre after a hit test:
//   1. DOM.scrollIntoViewIfNeeded on the element's own session (an out-of-process
//      frame's call scrolls the tab around it too)
//   2. DOM.getContentQuads: the first quad with area, in its frame's viewport
//   3. in an out-of-process frame, add the host iframe's content-box origin
//   4. DOM.getNodeForLocation at that point must land on the element or a
//      descendant (shadow-including); otherwise NOT_INTERACTABLE names the cover.
//      In an out-of-process frame the tab's session must hit the host iframe and
//      the frame's own session the element.
// Steps 1-4 retry while the element has no box or is covered, up to a deadline;
// dispatch is never retried. Input itself always goes to the tab's session, in
// top-level viewport coordinates: Chrome routes it into the frame under the point.
//
// Measured on real Chromium: getContentQuads answers in viewport coordinates but
// getNodeForLocation takes document coordinates (viewport + that frame's scroll
// offset), so each hit test adds its session's Page.getLayoutMetrics scroll. A
// detached node still answers getContentQuads (with no quads) and resolveNode,
// while scrollIntoViewIfNeeded refuses it.
//
// The remote objects DOM.resolveNode makes here go in the group the caller's
// `cdp` puts them in (run/exec.ts withGroup gives each step one and releases it after).

import { BooeyError, isCdpRefusal } from "../errors.ts";
import type { CdpCall } from "./capture.ts";
import type { ResolvedRef } from "./refs.ts";

export interface Point {
  x: number;
  y: number;
}

/**
 * Page functions run by Runtime.callFunctionOn with `this` = the element. Named
 * here so the mock can answer each one by identity instead of guessing from text.
 */
export const PAGE_FN = {
  isConnected: "function(){return this.isConnected}",
  contains:
    "function(hit){for(let n=hit;n;n=n.parentNode||n.host)if(n===this)return true;return false}",
  selectAll:
    "function(){if(typeof this.select==='function'){this.select();return}const r=document.createRange();r.selectNodeContents(this);const s=getSelection();s.removeAllRanges();s.addRange(r)}",
  caretEnd:
    "function(){try{if(typeof this.value==='string'&&typeof this.setSelectionRange==='function'){const n=this.value.length;this.setSelectionRange(n,n);return}}catch{}if(!this.isContentEditable)return;const r=document.createRange();r.selectNodeContents(this);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)}",
  checked: "function(){return !!this.checked}",
  text: "function(){return this.innerText??this.textContent}",
  value: "function(){return 'value' in this?String(this.value):null}",
  html: "function(){return this.outerHTML}",
  attr: "function(n){return this.getAttribute(n)}",
  selectOption:
    "function(want){const o=[...(this.options||[])];const hit=o.find(x=>x.value===want)||o.find(x=>x.label.trim()===want||x.text.trim()===want);if(!hit)return false;this.value=hit.value;this.dispatchEvent(new Event('input',{bubbles:true}));this.dispatchEvent(new Event('change',{bubbles:true}));return true}",
} as const;

const RETRY_GAP_MS = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function notInteractable(el: ResolvedRef, why: string) {
  return new BooeyError("NOT_INTERACTABLE", `${el.ref} ${why}`);
}

function stale(el: ResolvedRef) {
  return new BooeyError("STALE_REF", `${el.ref} is no longer in the page; take a snapshot`);
}

/** Chrome refused a node-addressed call: the node is gone (STALE_REF) or not rendered. */
async function diagnose(cdp: CdpCall, el: ResolvedRef): Promise<Error> {
  const s = el.session ?? undefined;
  try {
    const { object } = await cdp("DOM.resolveNode", { backendNodeId: el.node }, s);
    const r = await cdp(
      "Runtime.callFunctionOn",
      { objectId: object.objectId, functionDeclaration: PAGE_FN.isConnected, returnByValue: true },
      s,
    );
    if (r?.result?.value === true) return notInteractable(el, "is not rendered");
  } catch (e) {
    if (!isCdpRefusal(e)) throw e;
  }
  return stale(el);
}

/** A CDP call on the element's session that names it; a refusal is diagnosed. */
async function onNode(cdp: CdpCall, el: ResolvedRef, method: string, params: object = {}) {
  try {
    return await cdp(method, { backendNodeId: el.node, ...params }, el.session ?? undefined);
  } catch (e) {
    if (isCdpRefusal(e)) throw await diagnose(cdp, el);
    throw e;
  }
}

async function objectOf(cdp: CdpCall, backendNodeId: number, session?: string): Promise<string> {
  const { object } = await cdp("DOM.resolveNode", { backendNodeId }, session);
  return object.objectId;
}

/**
 * Run a page function on the element; returns its by-value result. `extra` joins
 * the call's params. The function throwing is 422 PAGE_ERROR.
 */
export async function callOn(
  cdp: CdpCall,
  el: ResolvedRef,
  fn: string,
  args: unknown[] = [],
  extra: object = {},
) {
  const s = el.session ?? undefined;
  let objectId: string;
  try {
    objectId = await objectOf(cdp, el.node, s);
  } catch (e) {
    if (isCdpRefusal(e)) throw await diagnose(cdp, el);
    throw e;
  }
  const r = await cdp(
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      ...extra,
    },
    s,
  );
  if (r?.exceptionDetails) throw pageError(r.exceptionDetails);
  return r?.result?.value;
}

/** A page exception as 422 PAGE_ERROR, with the page's own description. */
export function pageError(d: { text?: string; exception?: { description?: string } }): BooeyError {
  return new BooeyError("PAGE_ERROR", d.exception?.description ?? d.text ?? "the page threw");
}

const area = (q: number[]): number =>
  Math.abs(
    q[0]! * q[3]! -
      q[2]! * q[1]! +
      (q[2]! * q[5]! - q[4]! * q[3]!) +
      (q[4]! * q[7]! - q[6]! * q[5]!) +
      (q[6]! * q[1]! - q[0]! * q[7]!),
  ) / 2;

const centre = (q: number[]): Point => ({
  x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4,
  y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4,
});

/** `div#cookie-banner`, `div.modal.open`, or `div`. */
async function label(cdp: CdpCall, backendNodeId: number, session?: string): Promise<string> {
  try {
    const { node } = await cdp("DOM.describeNode", { backendNodeId }, session);
    const attrs: string[] = node.attributes ?? [];
    const get = (k: string) => {
      const i = attrs.findIndex((a, j) => j % 2 === 0 && a === k);
      return i < 0 ? "" : (attrs[i + 1] ?? "");
    };
    const tag = String(node.localName || node.nodeName || "element").toLowerCase();
    const id = get("id");
    if (id) return `${tag}#${id}`;
    const cls = get("class").split(/\s+/).filter(Boolean).slice(0, 2);
    return cls.length ? `${tag}.${cls.join(".")}` : tag;
  } catch (e) {
    if (isCdpRefusal(e)) return "another element";
    throw e;
  }
}

/** Is `hit` the element or inside it (through shadow roots)? */
async function holds(cdp: CdpCall, el: ResolvedRef, hit: number): Promise<boolean> {
  if (hit === el.node) return true;
  const s = el.session ?? undefined;
  try {
    const [self, other] = await Promise.all([objectOf(cdp, el.node, s), objectOf(cdp, hit, s)]);
    const r = await cdp(
      "Runtime.callFunctionOn",
      {
        objectId: self,
        functionDeclaration: PAGE_FN.contains,
        arguments: [{ objectId: other }],
        returnByValue: true,
      },
      s,
    );
    return r?.result?.value === true;
  } catch (e) {
    if (isCdpRefusal(e)) return false;
    throw e;
  }
}

/** The session's scroll offset: what turns a viewport point into a document one. */
async function scrollOf(cdp: CdpCall, session?: string): Promise<Point> {
  const m = await cdp("Page.getLayoutMetrics", {}, session);
  const v = m?.cssLayoutViewport ?? m?.layoutViewport ?? {};
  return { x: v.pageX ?? 0, y: v.pageY ?? 0 };
}

/** The node under a viewport point of the session's frame; null when Chrome finds none. */
async function hitAt(
  cdp: CdpCall,
  p: Point,
  scroll: Point,
  session?: string,
): Promise<number | null> {
  try {
    const r = await cdp(
      "DOM.getNodeForLocation",
      { x: Math.round(p.x + scroll.x), y: Math.round(p.y + scroll.y) },
      session,
    );
    return typeof r?.backendNodeId === "number" ? r.backendNodeId : null;
  } catch (e) {
    if (isCdpRefusal(e)) return null;
    throw e;
  }
}

/** The host iframe's content-box origin in the tab's viewport. */
async function frameOrigin(cdp: CdpCall, el: ResolvedRef): Promise<{ owner: number } & Point> {
  try {
    const { backendNodeId: owner } = await cdp("DOM.getFrameOwner", { frameId: el.oopif });
    const { model } = await cdp("DOM.getBoxModel", { backendNodeId: owner });
    return { owner, x: model.content[0], y: model.content[1] };
  } catch (e) {
    if (isCdpRefusal(e)) throw stale(el);
    throw e;
  }
}

async function tryPoint(cdp: CdpCall, el: ResolvedRef): Promise<Point> {
  const s = el.session ?? undefined;
  await onNode(cdp, el, "DOM.scrollIntoViewIfNeeded");
  const [{ quads }, scroll, frameScroll] = await Promise.all([
    onNode(cdp, el, "DOM.getContentQuads"),
    scrollOf(cdp),
    s ? scrollOf(cdp, s) : null,
  ]);
  const quad = (quads as number[][] | undefined)?.find((q) => area(q) > 1);
  if (!quad) throw notInteractable(el, "has no box");
  const local = centre(quad);
  if (!el.oopif || !frameScroll) {
    const hit = await hitAt(cdp, local, scroll);
    if (hit === null || !(await holds(cdp, el, hit)))
      throw notInteractable(
        el,
        `is covered by ${hit === null ? "nothing hittable" : await label(cdp, hit)}`,
      );
    return local;
  }
  const origin = await frameOrigin(cdp, el);
  const point = { x: local.x + origin.x, y: local.y + origin.y };
  const top = await hitAt(cdp, point, scroll);
  if (top !== origin.owner)
    throw notInteractable(
      el,
      `is covered by ${top === null ? "nothing hittable" : await label(cdp, top)}`,
    );
  const hit = await hitAt(cdp, local, frameScroll, s);
  if (hit === null || !(await holds(cdp, el, hit)))
    throw notInteractable(
      el,
      `is covered by ${hit === null ? "nothing hittable" : await label(cdp, hit, s)}`,
    );
  return point;
}

/** Where a pointer action lands, retried while the element is boxless or covered. */
export async function actionablePoint(
  cdp: CdpCall,
  el: ResolvedRef,
  waitMs: number,
): Promise<Point> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await tryPoint(cdp, el);
    } catch (e) {
      if ((e as { code?: string }).code !== "NOT_INTERACTABLE" || Date.now() >= deadline) throw e;
    }
    await sleep(RETRY_GAP_MS);
  }
}

async function mouse(
  cdp: CdpCall,
  p: Point,
  o: { clicks: 0 | 1 | 2; button?: "left" | "right" },
): Promise<void> {
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
  const button = o.button ?? "left";
  for (let clickCount = 1; clickCount <= o.clicks; clickCount++) {
    await cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: p.x,
      y: p.y,
      button,
      clickCount,
    });
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: p.x,
      y: p.y,
      button,
      clickCount,
    });
  }
}

export async function click(
  cdp: CdpCall,
  el: ResolvedRef,
  o: { waitMs: number; double?: boolean; right?: boolean },
): Promise<void> {
  const p = await actionablePoint(cdp, el, o.waitMs);
  await mouse(cdp, p, { clicks: o.double ? 2 : 1, button: o.right ? "right" : "left" });
}

/**
 * One pointer action at the element's centre, after the hit test: `click`
 * (`count` presses, each with its clickCount), or a single down / move / up.
 */
export async function pointer(
  cdp: CdpCall,
  el: ResolvedRef,
  action: "click" | "down" | "move" | "up",
  o: { waitMs: number; button?: "left" | "right" | "middle"; count?: number },
): Promise<void> {
  const p = await actionablePoint(cdp, el, o.waitMs);
  const button = o.button ?? "left";
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
  const ev = (type: string, clickCount: number) =>
    cdp("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button, clickCount });
  if (action === "down") await ev("mousePressed", 1);
  if (action === "up") await ev("mouseReleased", 1);
  if (action !== "click") return;
  for (let n = 1; n <= (o.count ?? 1); n++) {
    await ev("mousePressed", n);
    await ev("mouseReleased", n);
  }
}

/** One full key event per character: capitals with Shift, a newline as Enter, a tab as Tab. */
export async function typeKeys(cdp: CdpCall, text: string): Promise<void> {
  for (const c of text) {
    if (c === "\n") await press(cdp, null, "Enter");
    else if (c === "\t") await press(cdp, null, "Tab");
    else if (/^[A-Z]$/.test(c)) await press(cdp, null, `Shift+${c}`);
    else await press(cdp, null, c);
  }
}

export async function hover(cdp: CdpCall, el: ResolvedRef, o: { waitMs: number }): Promise<void> {
  await mouse(cdp, await actionablePoint(cdp, el, o.waitMs), { clicks: 0 });
}

export async function scrollTo(cdp: CdpCall, el: ResolvedRef): Promise<void> {
  await onNode(cdp, el, "DOM.scrollIntoViewIfNeeded");
}

/** Focus, select what is there, and type over it (an empty `text` deletes it). */
export async function fill(cdp: CdpCall, el: ResolvedRef, text: string): Promise<void> {
  await onNode(cdp, el, "DOM.scrollIntoViewIfNeeded");
  await onNode(cdp, el, "DOM.focus");
  await callOn(cdp, el, PAGE_FN.selectAll);
  if (text) await cdp("Input.insertText", { text });
  else await press(cdp, null, "Delete");
}

/** Type into the element (focused first, the caret at its end), keeping what it holds. */
export async function typeText(cdp: CdpCall, el: ResolvedRef | null, text: string): Promise<void> {
  if (el) {
    await onNode(cdp, el, "DOM.focus");
    // DOM.focus leaves the caret at the start of a field never focused before.
    await callOn(cdp, el, PAGE_FN.caretEnd);
  }
  await cdp("Input.insertText", { text });
}

/** Choose an option by value, then by its label. */
export async function selectOption(cdp: CdpCall, el: ResolvedRef, option: string): Promise<void> {
  if ((await callOn(cdp, el, PAGE_FN.selectOption, [option])) !== true)
    throw notInteractable(el, `has no option ${JSON.stringify(option)}`);
}

// ---- keys ----

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** Named keys. Single characters (`a`, `7`, `/`) are derived; see keyDef. */
export const KEY_TABLE: Record<string, KeyDef> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Insert: { key: "Insert", code: "Insert", keyCode: 45 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `F${i + 1}`,
      { key: `F${i + 1}`, code: `F${i + 1}`, keyCode: 112 + i },
    ]),
  ),
};

function keyDef(name: string, shift: boolean): KeyDef | null {
  const named = KEY_TABLE[name];
  if (named) return named;
  if ([...name].length !== 1) return null;
  if (/^[a-z]$/i.test(name)) {
    const up = name.toUpperCase();
    const key = shift ? up : name.toLowerCase();
    return { key, code: `Key${up}`, keyCode: up.charCodeAt(0), text: key };
  }
  if (/^\d$/.test(name))
    return { key: name, code: `Digit${name}`, keyCode: 48 + Number(name), text: name };
  return { key: name, code: "", keyCode: 0, text: name };
}

/** `Enter`, `Control+A`, `Shift+Tab`: the modifiers go down first and up last. */
export function parseChord(chord: string): { mods: KeyDef[]; bits: number; key: KeyDef } {
  const parts = chord.endsWith("+")
    ? [...chord.slice(0, -1).split("+").slice(0, -1), "+"]
    : chord.split("+");
  const last = parts.pop() ?? "";
  let bits = 0;
  const mods: KeyDef[] = [];
  for (const m of parts) {
    const bit = MODIFIER_BITS[m];
    if (!bit)
      throw new BooeyError(
        "BAD_REQUEST",
        `unknown modifier ${JSON.stringify(m)} in ${JSON.stringify(chord)}`,
      );
    bits |= bit;
    mods.push(KEY_TABLE[m]!);
  }
  const key = keyDef(last, (bits & MODIFIER_BITS.Shift!) !== 0);
  if (!key) throw new BooeyError("BAD_REQUEST", `unknown key ${JSON.stringify(last)}`);
  return { mods, bits, key };
}

/** Full key events for one chord, on the focused element (focused first when given). */
export async function press(cdp: CdpCall, el: ResolvedRef | null, chord: string): Promise<void> {
  const { mods, bits, key } = parseChord(chord);
  if (el) await onNode(cdp, el, "DOM.focus");
  const ev = (k: KeyDef, type: string, modifiers: number, text?: string) => ({
    type,
    key: k.key,
    code: k.code,
    windowsVirtualKeyCode: k.keyCode,
    nativeVirtualKeyCode: k.keyCode,
    modifiers,
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  let held = 0;
  for (const m of mods) {
    held |= MODIFIER_BITS[m.key]!;
    await cdp("Input.dispatchKeyEvent", ev(m, "rawKeyDown", held));
  }
  // Ctrl/Alt/Meta chords are commands, not text.
  const text = bits & ~MODIFIER_BITS.Shift! ? undefined : key.text;
  await cdp("Input.dispatchKeyEvent", ev(key, text ? "keyDown" : "rawKeyDown", bits, text));
  await cdp("Input.dispatchKeyEvent", ev(key, "keyUp", bits));
  for (const m of [...mods].reverse()) {
    held &= ~MODIFIER_BITS[m.key]!;
    await cdp("Input.dispatchKeyEvent", ev(m, "keyUp", held));
  }
}

// ---- shared by v4 and v5 actions ----

let nextGroup = 1;

/**
 * The remote objects DOM.resolveNode makes inside `fn` go in a group of their
 * own, released after: Chrome holds them until then.
 */
export async function withGroup<T>(cdp: CdpCall, fn: (cdp: CdpCall) => Promise<T>): Promise<T> {
  const objectGroup = `booey-run-${nextGroup++}`;
  const used = new Set<string | undefined>();
  const grouped: CdpCall = (method, params, sessionId) => {
    if (method !== "DOM.resolveNode") return cdp(method, params, sessionId);
    used.add(sessionId);
    return cdp(method, { ...params, objectGroup }, sessionId);
  };
  try {
    return await fn(grouped);
  } finally {
    await Promise.all(
      [...used].map((s) => cdp("Runtime.releaseObjectGroup", { objectGroup }, s).catch(() => {})),
    );
  }
}

/** Scroll the page a viewport (or `px`) up or down, with the wheel at its centre. */
export async function scrollPage(
  cdp: CdpCall,
  dir: "up" | "down",
  px: number | undefined,
): Promise<void> {
  const m = await cdp("Page.getLayoutMetrics", {});
  const vp = m?.cssLayoutViewport ?? m?.layoutViewport ?? { clientWidth: 800, clientHeight: 600 };
  const dy = (px ?? vp.clientHeight) * (dir === "up" ? -1 : 1);
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: vp.clientWidth / 2,
    y: vp.clientHeight / 2,
    deltaX: 0,
    deltaY: dy,
  });
}
