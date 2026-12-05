// render — PageModel → the text an agent reads.
//
// One node per line, one space of indent per level:
//   [main e88]                          landmark (always carries a ref: it can be a scope)
//   [navigation "Primary" e14]          named landmark
//   h2 "Products"                       heading, no ref
//   e52 button "Add to cart"            interactive: ref, role, quoted name
//   e40 searchbox "Search" ="usb"       current value
//   e9 checkbox "Remember" [x]          checked ([ ] unchecked); [-] disabled
//   "Wireless Mouse" "$19.99"           visible text runs of one block, folded
//   iframe "Help center"                in-process frame; its refs stay plain eNNN
//   f1: iframe "Feedback" (localhost)   out-of-process frame; its refs are f1eNNN
//
// Over budget: viewport lines first, then the rest of the structure and controls
// in document order, then the rest of the text. A cut is always printed.

import type { PageModel, PageNode } from "./capture.ts";
import { refOf } from "./refs.ts";

export const DEFAULT_BUDGET = 6000;
export const ALL_BUDGET = 60000;
const RUN_CAP = 160;

export interface RenderOpts {
  /** Node index: render only that subtree. */
  scope?: number;
  /** Characters; default DEFAULT_BUDGET, or ALL_BUDGET with `all`; never above ALL_BUDGET. */
  budget?: number;
  /** Document order to the budget, no viewport priority. */
  all?: boolean;
  /** Interactive lines (and the landmarks and frames around them) only. */
  interactive?: boolean;
  /** Only nodes this says are new (and the landmarks and frames around them). */
  isNew?: (node: number) => boolean;
}

export interface Rendered {
  text: string;
  /** Node indexes that got a ref in the text. */
  shown: number[];
  cut: { lines: number; hint: string } | null;
}

type Kind = "landmark" | "frame" | "heading" | "control" | "text";

interface Line {
  depth: number;
  body: string;
  node: number;
  kind: Kind;
  inViewport: boolean;
  /** Set when the line names a ref. */
  ref?: boolean;
}

/** Block elements end a run of folded text. */
const BLOCK = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "html",
  "legend",
  "li",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "ul",
  "br",
]);

/** Controls whose descendants are their own business (options, the typed text). */
const OPAQUE = new Set(["select", "textarea", "input"]);

const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const CHECK_ROLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);

const q = (s: string): string => JSON.stringify(s);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function controlLine(n: PageNode): string {
  const role = n.role === "generic" || n.role === "none" ? n.tag : n.role;
  let s = `${refOf(n)} ${role}`;
  if (n.name) s += ` ${q(n.name)}`;
  if (VALUE_ROLES.has(n.role) && n.value !== undefined)
    s += ` =${q(n.attrs.type === "password" && n.value ? "•••" : clip(n.value, RUN_CAP))}`;
  if (CHECK_ROLES.has(n.role) || n.checked !== undefined) s += n.checked ? " [x]" : " [ ]";
  if (n.disabled) s += " [-]";
  return s;
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Every line the subtree would print, in document order. */
function lines(
  model: PageModel,
  root: number | null,
  interactiveOnly: boolean,
  isNew?: (node: number) => boolean,
): Line[] {
  const { nodes } = model;
  const kids: number[][] = nodes.map(() => []);
  const roots: number[] = [];
  nodes.forEach((n, i) => {
    if (n.parent >= 0) kids[n.parent]!.push(i);
    else roots.push(i);
  });
  const oopifAt = new Map(
    model.frames.filter((f) => f.host >= 0 && f.ordinal > 0).map((f) => [f.host, f]),
  );
  const out: Line[] = [];
  let runs: string[] = [];
  let runAt: { node: number; depth: number; inViewport: boolean } | null = null;
  const flush = () => {
    if (runs.length && runAt && !interactiveOnly)
      out.push({ ...runAt, body: runs.join(" "), kind: "text" });
    runs = [];
    runAt = null;
  };
  const lineAt = (i: number, depth: number, kind: Kind, body: string, ref: boolean): Line => ({
    depth,
    body,
    node: i,
    kind,
    inViewport: nodes[i]!.inViewport,
    ...(ref ? { ref } : {}),
  });
  const push = (i: number, depth: number, kind: Kind, body: string, ref = false) => {
    flush();
    if (interactiveOnly && (kind === "heading" || kind === "text")) return;
    if (isNew && !isNew(i)) return;
    out.push(lineAt(i, depth, kind, body, ref));
  };
  /** Children of a header line: printed one level in, the header kept only if they print. */
  const nested = (
    i: number,
    depth: number,
    kind: Kind,
    body: string,
    ref: boolean,
    quiet: boolean,
  ) => {
    flush();
    const at = out.length;
    for (const k of kids[i]!) walk(k, depth + 1, quiet);
    flush();
    const alone = nodes[i]!.visible && (!isNew || isNew(i));
    if (out.length > at || alone) out.splice(at, 0, lineAt(i, depth, kind, body, ref));
  };
  const walk = (i: number, depth: number, quiet: boolean): void => {
    const n = nodes[i]!;
    if (n.tag === "#text") {
      if (!n.visible || quiet || !n.text || (isNew && !isNew(i))) return;
      if (!runAt) runAt = { node: i, depth, inViewport: n.inViewport };
      runs.push(q(clip(n.text, RUN_CAP)));
      return;
    }
    const frame = oopifAt.get(i);
    if (frame) {
      const title = n.name ? ` ${q(n.name)}` : "";
      nested(
        i,
        depth,
        "frame",
        `f${frame.ordinal}: iframe${title} (${hostLabel(frame.url)})`,
        false,
        false,
      );
      return;
    }
    if (n.tag === "iframe" || n.tag === "frame") {
      if (!kids[i]!.length) return;
      nested(i, depth, "frame", `iframe${n.name ? ` ${q(n.name)}` : ""}`, false, false);
      return;
    }
    if (n.landmark) {
      const name = n.name ? ` ${q(n.name)}` : "";
      nested(i, depth, "landmark", `[${n.landmark}${name} ${refOf(n)}]`, true, quiet);
      return;
    }
    if (n.interactive) {
      push(i, depth, "control", controlLine(n), true);
      if (OPAQUE.has(n.tag)) return;
      for (const k of kids[i]!) walk(k, depth + 1, true);
      flush();
      return;
    }
    if (n.role === "heading" && n.visible && n.name) {
      push(i, depth, "heading", `h${n.level ?? 2} ${q(n.name)}`);
      for (const k of kids[i]!) walk(k, depth + 1, true);
      flush();
      return;
    }
    if (OPAQUE.has(n.tag)) return;
    const block = BLOCK.has(n.tag);
    if (block) flush();
    // A label's text is the name of the control it labels; printing it twice costs budget.
    const hush = quiet || n.tag === "label";
    for (const k of kids[i]!) walk(k, depth, hush);
    if (block) flush();
  };
  for (const r of root === null ? roots : [root]) walk(r, 0, false);
  flush();
  return out;
}

const cost = (l: Line): number => l.depth + l.body.length + 1;

/** The lines to keep, by index into `all`. */
function select(all: Line[], budget: number, viewportFirst: boolean): Set<number> {
  const keep = new Set<number>();
  let left = budget;
  const tier = (pred: (l: Line) => boolean) => {
    for (let i = 0; i < all.length; i++) {
      const l = all[i]!;
      if (keep.has(i) || !pred(l)) continue;
      if (cost(l) > left) return;
      keep.add(i);
      left -= cost(l);
    }
  };
  if (!viewportFirst) tier(() => true);
  else {
    tier((l) => l.inViewport);
    tier((l) => l.kind !== "text");
    tier(() => true);
  }
  return keep;
}

export function render(model: PageModel, opts: RenderOpts = {}): Rendered {
  const all = lines(model, opts.scope ?? null, opts.interactive === true, opts.isNew);
  const budget = Math.min(opts.budget ?? (opts.all ? ALL_BUDGET : DEFAULT_BUDGET), ALL_BUDGET);
  const total = all.reduce((s, l) => s + cost(l), 0);
  const keep = total <= budget ? new Set(all.keys()) : select(all, budget, !opts.all);
  const kept = all.filter((_, i) => keep.has(i));
  const text = kept.map((l) => `${" ".repeat(l.depth)}${l.body}`);
  const shown = kept.filter((l) => l.ref).map((l) => l.node);
  let cut: Rendered["cut"] = null;
  const dropped = all.length - kept.length;
  if (dropped > 0) {
    const firstDropped = all.findIndex((_, i) => !keep.has(i));
    const scopeRef = landmarkAbove(model, all[firstDropped]!.node, opts.scope);
    const outside = all.every((l, i) => keep.has(i) || !l.inViewport);
    const where = outside && !opts.all ? " outside the viewport" : "";
    const scope = scopeRef ? `scope to ${scopeRef}` : "scope to a landmark ref";
    const hint = opts.all ? scope : scopeRef ? `all: true, or ${scope}` : "all: true";
    cut = { lines: dropped, hint };
    text.push(`… ${dropped} more line${dropped === 1 ? "" : "s"}${where} (${hint})`);
  }
  const { capped, failed } = model.skippedFrames;
  if (capped)
    text.push(`… ${capped} more frame${capped === 1 ? "" : "s"} not captured (over the frame cap)`);
  if (failed) text.push(`… ${failed} frame${failed === 1 ? "" : "s"} could not be captured`);
  return { text: text.join("\n"), shown, cut };
}

/** The innermost landmark around node `i`, as a ref; none if it is the scope itself. */
function landmarkAbove(model: PageModel, i: number, scope: number | undefined): string | null {
  for (let k = i; k >= 0; k = model.nodes[k]!.parent) {
    if (k === scope) return null;
    const n = model.nodes[k]!;
    if (n.landmark && k !== i) return refOf(n);
  }
  return null;
}

/** The landmark around node `i` and the last heading before it: where a find hit sits. */
function contextOf(model: PageModel, i: number, heading: PageNode | null): string {
  let landmark = "";
  for (let k = model.nodes[i]!.parent; k >= 0; k = model.nodes[k]!.parent) {
    const n = model.nodes[k]!;
    if (!n.landmark) continue;
    landmark = n.name ? `[${n.landmark} ${q(clip(n.name, 40))}]` : `[${n.landmark}]`;
    break;
  }
  const h = heading
    ? `h${heading.level ?? ""} ${q(clip(heading.name || heading.text || "", 60))}`
    : "";
  return [landmark, h].filter(Boolean).join(" › ");
}

/** One `find` hit: the node and its line (the control, then where it sits). */
export interface Match {
  index: number;
  line: string;
}

/**
 * Visible interactive nodes whose name, text or value contains `text` (any
 * case), optionally of one role, in page order. The one matching rule: `find`
 * prints these, and an action's `--find` acts on the only one.
 */
export function matchesOf(model: PageModel, text: string, role: string | undefined): Match[] {
  const needle = text.toLowerCase();
  const out: Match[] = [];
  let heading: PageNode | null = null;
  model.nodes.forEach((n, i) => {
    if (n.role === "heading" && n.visible && n.frame === 0) heading = n;
    if (!n.interactive || !n.visible || (role && n.role !== role)) return;
    const hay = `${n.name}\n${n.text ?? ""}\n${n.value ?? ""}`.toLowerCase();
    if (!hay.includes(needle)) return;
    const ctx = contextOf(model, i, heading);
    out.push({ index: i, line: `${controlLine(n)}${ctx ? `  in ${ctx}` : ""}` });
  });
  return out;
}

/** `find`: every match, one line each, within the budget. */
export function findLines(
  model: PageModel,
  text: string,
  role: string | undefined,
  budget = DEFAULT_BUDGET,
): Rendered {
  const cap = Math.min(budget, ALL_BUDGET);
  const out: string[] = [];
  const shown: number[] = [];
  let used = 0;
  let dropped = 0;
  for (const m of matchesOf(model, text, role)) {
    if (used + m.line.length + 1 > cap) {
      dropped++;
      continue;
    }
    used += m.line.length + 1;
    out.push(m.line);
    shown.push(m.index);
  }
  if (!out.length && !dropped) out.push(`nothing interactive matches ${q(text)}`);
  const cut = dropped ? { lines: dropped, hint: "--chars N, or narrow it with --role" } : null;
  if (cut) out.push(`… ${dropped} more match${dropped === 1 ? "" : "es"} (${cut.hint})`);
  return { text: out.join("\n"), shown, cut };
}
