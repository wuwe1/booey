// capture — one DOMSnapshot.captureSnapshot per renderer, merged into one PageModel
// in the daemon. The extension only relays the raw CDP calls.
//
// captureSnapshot already flattens shadow DOM (open and closed) and returns
// in-process child documents (same-origin and same-site cross-origin iframes) via
// contentDocumentIndex. Out-of-process iframes are separate renderers: each needs
// its own call on its own flat session, spliced under the host element that
// DOM.getFrameOwner names (never matched by URL: two iframes can share one).
//
// Measured on real Chromium (test/fixtures/capture, recorded by
// test/record-capture.mjs): layout bounds are in each document's own coordinate
// space, scrolled content included (an element 1801px down reads y=1801 whatever
// the scroll). A child document's bounds start at its own origin, so they are
// shifted by the host's content box to land in the main document's space.
//
// Roles come from an explicit `role` or a tag/type table; names from a simplified
// accname. Both are pure, unit-tested against Chrome's own AX names
// (test/capture.test.ts). No Accessibility domain call is made.

/** The exact params every capture sends. Recorded fixtures use the same. */
export const CAPTURE_PARAMS = {
  computedStyles: ["visibility", "opacity", "cursor"],
  includeDOMRects: false,
  includePaintOrder: false,
};

/** At most this many out-of-process frames per snapshot, largest host first. */
export const MAX_OOPIF_FRAMES = 20;

// ---- the raw CDP shape (only the fields read here) ----

interface RareStrings {
  index: number[];
  value: number[];
}
interface RareBools {
  index: number[];
}
export interface RawDocument {
  documentURL: number;
  title: number;
  frameId: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  nodes: {
    parentIndex: number[];
    nodeType: number[];
    nodeName: number[];
    nodeValue: number[];
    backendNodeId: number[];
    attributes: number[][];
    textValue?: RareStrings;
    inputValue?: RareStrings;
    inputChecked?: RareBools;
    optionSelected?: RareBools;
    contentDocumentIndex?: { index: number[]; value: number[] };
    pseudoType?: RareStrings;
    isClickable?: RareBools;
  };
  layout: { nodeIndex: number[]; styles: number[][]; bounds: number[][]; text: number[] };
}
export interface RawSnapshot {
  documents: RawDocument[];
  strings: string[];
}

// ---- the model ----

export type Box = [number, number, number, number];

export interface PageNode {
  /** Renderer ordinal: 0 = the tab's own renderer, n = the n-th out-of-process frame. */
  frame: number;
  /** backendNodeId, unique within one renderer. */
  node: number;
  /** CDP frameId of the document the node lives in (an in-process child document has its own). */
  frameId: string;
  /** Index into PageModel.nodes; -1 for a root. */
  parent: number;
  /** Lowercase tag, or "#text". */
  tag: string;
  role: string;
  name: string;
  /** Visible text: the run itself for "#text", the direct text of a name-less element. */
  text?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  /** Heading level, when role is heading. */
  level?: number;
  /** Whitelisted attributes (identity and hashing); never printed. */
  attrs: Record<string, string>;
  /** Main-document CSS px; null when not laid out. */
  box: Box | null;
  /** Rendered: laid out with area, not visibility:hidden, not under opacity:0 or aria-hidden. */
  visible: boolean;
  interactive: boolean;
  inViewport: boolean;
  /** Set on landmark nodes: banner, main, navigation, ... */
  landmark?: string;
}

export interface PageFrame {
  ordinal: number;
  frameId: string;
  url: string;
  /** Node index of the host iframe element; -1 for the main frame or an unknown host. */
  host: number;
}

export interface PageModel {
  url: string;
  title: string;
  nodes: PageNode[];
  frames: PageFrame[];
  viewport: { w: number; h: number; scrollX: number; scrollY: number; contentH: number };
  /** Out-of-process frames left out: over the cap, or gone before their capture answered. */
  skippedFrames: { capped: number; failed: number };
}

export interface OopifCapture {
  ordinal: number;
  frameId: string;
  url: string;
  /** backendNodeId of the host element in the main renderer (DOM.getFrameOwner). */
  owner: number | null;
  raw: RawSnapshot;
}

/**
 * Chrome's own accessibility tree, per renderer ordinal (0: the tab's renderer,
 * in-process child frames included): backendNodeId → [role, name]. Only with
 * `snap --ax`: the fallback when the daemon's derived names are wrong.
 */
export type AxNames = Map<number, Map<number, [role: string, name: string]>>;

export interface CaptureInput {
  main: RawSnapshot;
  oopifs: OopifCapture[];
  metrics: PageModel["viewport"];
  skippedFrames?: PageModel["skippedFrames"];
  /**
   * frameId → loaderId from Page.getFrameTree, sent on each captured session just
   * ahead of its captureSnapshot (refs are pinned to these; see page/refs.ts).
   */
  loaders?: Record<string, string>;
  /** Present with `snap --ax`: roles and names come from here where Chrome has a node. */
  ax?: AxNames;
}

// ---- I/O: what the daemon sends ----

/**
 * One CDP call on the tab (sessionId: an out-of-process frame). Chrome's refusal
 * throws a CDP_ERROR BooeyError (isCdpRefusal); anything else thrown is the
 * relay's own failure.
 */
export type CdpCall = (method: string, params: object, sessionId?: string) => Promise<any>;

/** frameId → loaderId over a Page.getFrameTree answer (in-process child frames included). */
export function loadersOf(tree: any, into: Record<string, string>): Record<string, string> {
  const f = tree?.frame;
  if (f?.id && f.loaderId) into[f.id] = f.loaderId;
  for (const c of tree?.childFrames ?? []) loadersOf(c, into);
  return into;
}

export interface FrameSession {
  frameId: string;
  sessionId: string;
  ordinal: number;
  url: string;
}

/**
 * Sends the capture: main snapshot, layout metrics and each frame's owner at once.
 * Up to MAX_OOPIF_FRAMES frames are captured in the same burst; past the cap the
 * owners decide which (largest visible host first), at the cost of one more round.
 */
export async function capturePage(
  cdp: CdpCall,
  frames: FrameSession[],
  opts: { ax?: boolean } = {},
): Promise<CaptureInput> {
  const treeOf = (sessionId?: string) =>
    cdp("Page.getFrameTree", {}, sessionId).then(
      (r) => r?.frameTree,
      () => null,
    );
  // Each session's frame tree is sent ahead of its capture: commands on one
  // session are handled in order, so the loaderId read is never newer than the
  // document captured.
  const captureFrame = (f: FrameSession) =>
    Promise.all([
      treeOf(f.sessionId),
      cdp("DOMSnapshot.captureSnapshot", CAPTURE_PARAMS, f.sessionId).catch(() => null),
    ]);
  const ownerOf = (f: FrameSession) =>
    cdp("DOM.getFrameOwner", { frameId: f.frameId }).then(
      (r) => (typeof r?.backendNodeId === "number" ? (r.backendNodeId as number) : null),
      () => null,
    );
  const early = frames.length <= MAX_OOPIF_FRAMES;
  const [mainTree, main, metrics, owners, earlyRaws] = await Promise.all([
    treeOf(),
    cdp("DOMSnapshot.captureSnapshot", CAPTURE_PARAMS) as Promise<RawSnapshot>,
    cdp("Page.getLayoutMetrics", {}),
    Promise.all(frames.map(ownerOf)),
    early ? Promise.all(frames.map(captureFrame)) : Promise.resolve(null),
  ]);
  let picked = frames.map((f, i) => ({ f, owner: owners[i] ?? null, raw: earlyRaws?.[i] }));
  let capped = 0;
  if (!early) {
    const area = hostAreas(main);
    const ranked = picked
      .map((p) => ({ ...p, area: p.owner == null ? 0 : (area.get(p.owner) ?? 0) }))
      .filter((p) => p.area > 0)
      .sort((a, b) => b.area - a.area);
    capped = Math.max(0, ranked.length - MAX_OOPIF_FRAMES);
    picked = ranked.slice(0, MAX_OOPIF_FRAMES);
    const raws = await Promise.all(picked.map((p) => captureFrame(p.f)));
    picked = picked.map((p, i) => ({ ...p, raw: raws[i] }));
  }
  const oopifs: OopifCapture[] = [];
  const loaders = loadersOf(mainTree, {});
  let failed = 0;
  for (const p of picked) {
    const [tree, raw] = p.raw ?? [null, null];
    if (!raw?.documents?.length) {
      failed++;
      continue;
    }
    loadersOf(tree, loaders);
    oopifs.push({ ordinal: p.f.ordinal, frameId: p.f.frameId, url: p.f.url, owner: p.owner, raw });
  }
  return {
    main,
    oopifs,
    metrics: viewportOf(metrics),
    skippedFrames: { capped, failed },
    loaders,
    ...(opts.ax ? { ax: await axNamesOf(cdp, mainTree, oopifs, frames) } : {}),
  };
}

/**
 * Accessibility.getFullAXTree for every frame captured: each in-process frame by
 * frameId on the tab's session (they share its backendNodeIds), each OOPIF on its
 * own. Ignored nodes are left out. A frame Chrome refuses keeps derived names.
 */
async function axNamesOf(
  cdp: CdpCall,
  mainTree: any,
  oopifs: OopifCapture[],
  frames: FrameSession[],
): Promise<AxNames> {
  const ax: AxNames = new Map();
  const into = (ordinal: number, r: any): void => {
    const m = ax.get(ordinal) ?? new Map<number, [string, string]>();
    ax.set(ordinal, m);
    for (const n of r?.nodes ?? []) {
      if (n.ignored || typeof n.backendDOMNodeId !== "number") continue;
      m.set(n.backendDOMNodeId, [String(n.role?.value ?? ""), String(n.name?.value ?? "")]);
    }
  };
  const tree = (params: object, sessionId?: string) =>
    cdp("Accessibility.getFullAXTree", params, sessionId).catch(() => null);
  const session = new Map(frames.map((f) => [f.ordinal, f.sessionId]));
  const oopifIds = new Set(oopifs.map((o) => o.frameId));
  const inProcess = Object.keys(loadersOf(mainTree, {})).filter((id) => !oopifIds.has(id));
  const [mains, outs] = await Promise.all([
    Promise.all(inProcess.map((frameId) => tree({ frameId }))),
    Promise.all(oopifs.map((o) => tree({}, session.get(o.ordinal)))),
  ]);
  for (const r of mains) into(0, r);
  for (const [i, o] of oopifs.entries()) into(o.ordinal, outs[i]);
  return ax;
}

/**
 * Chrome's roles that are ARIA roles: lowercase words. Its internal ones
 * (StaticText, RootWebArea, LabelText) and generic/none say nothing an agent
 * reads, so the derived role stays.
 */
const isAriaRole = (r: string): boolean => /^[a-z]+$/.test(r) && r !== "generic" && r !== "none";

/**
 * `snap --ax`: names (and ARIA roles) from Chrome's AX tree where it has a node.
 * Visibility, interactivity and refs stay derived, so both modes show the same refs.
 */
function applyAx(nodes: PageNode[], ax: AxNames): void {
  for (const n of nodes) {
    const a = ax.get(n.frame)?.get(n.node);
    if (!a) continue;
    n.name = cap(collapse(a[1]), NAME_CAP);
    if (isAriaRole(a[0])) n.role = a[0];
  }
}

function viewportOf(m: any): PageModel["viewport"] {
  const lv = m?.cssLayoutViewport ?? m?.layoutViewport ?? {};
  const cs = m?.cssContentSize ?? m?.contentSize ?? {};
  return {
    w: lv.clientWidth ?? 0,
    h: lv.clientHeight ?? 0,
    scrollX: lv.pageX ?? 0,
    scrollY: lv.pageY ?? 0,
    contentH: cs.height ?? 0,
  };
}

/** backendNodeId → laid-out area, over the main renderer's documents. */
function hostAreas(raw: RawSnapshot): Map<number, number> {
  const out = new Map<number, number>();
  for (const d of raw.documents) {
    const { nodeIndex, bounds } = d.layout;
    for (let i = 0; i < nodeIndex.length; i++) {
      const b = bounds[i];
      const n = nodeIndex[i];
      if (b && n !== undefined) out.set(d.nodes.backendNodeId[n]!, (b[2] ?? 0) * (b[3] ?? 0));
    }
  }
  return out;
}

// ---- roles ----

const LANDMARKS = new Set([
  "banner",
  "main",
  "navigation",
  "contentinfo",
  "complementary",
  "search",
  "form",
  "region",
  "dialog",
  "alertdialog",
]);

/** Roles that are acted on. Rows and cells are not, unless the page made them clickable. */
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
]);

/** Roles whose accessible name comes from their content. */
const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
  "heading",
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
  "switch",
  "checkbox",
  "radio",
  "tooltip",
]);

/** Not rendered and never acted on; their subtrees are skipped. */
const SKIP_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "meta",
  "link",
  "title",
  "base",
]);

/** Sectioning elements that take banner/contentinfo away from header/footer. */
const SECTIONING = new Set(["article", "aside", "main", "nav", "section"]);

const INPUT_ROLES: Record<string, string> = {
  button: "button",
  submit: "button",
  reset: "button",
  image: "button",
  file: "button",
  color: "button",
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  number: "spinbutton",
  search: "searchbox",
  hidden: "none",
};

const TAG_ROLES: Record<string, string> = {
  button: "button",
  textarea: "textbox",
  option: "option",
  nav: "navigation",
  main: "main",
  aside: "complementary",
  search: "search",
  dialog: "dialog",
  form: "form",
  ul: "list",
  ol: "list",
  li: "listitem",
  table: "table",
  tr: "row",
  td: "cell",
  th: "columnheader",
  summary: "button",
  fieldset: "group",
  p: "paragraph",
  article: "article",
  hr: "separator",
  progress: "progressbar",
  iframe: "Iframe",
  frame: "Iframe",
};

function implicitRole(tag: string, a: Record<string, string>, inSection: boolean): string {
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "a" || tag === "area") return "href" in a ? "link" : "generic";
  if (tag === "input") {
    const type = (a.type ?? "text").toLowerCase();
    if (
      (type === "text" ||
        type === "search" ||
        type === "email" ||
        type === "tel" ||
        type === "url") &&
      "list" in a
    )
      return "combobox";
    return INPUT_ROLES[type] ?? "textbox";
  }
  if (tag === "select") return "multiple" in a || Number(a.size) > 1 ? "listbox" : "combobox";
  if (tag === "img") return a.alt === "" ? "presentation" : "img";
  if (tag === "header") return inSection ? "generic" : "banner";
  if (tag === "footer") return inSection ? "generic" : "contentinfo";
  if (tag === "section") return a["aria-label"] || a["aria-labelledby"] ? "region" : "generic";
  return TAG_ROLES[tag] ?? "generic";
}

// ---- identity attributes (fingerprints; clients/ts/heal.ts hashes and scores them) ----

/**
 * The attributes kept on a node. Copied from browser-use's STATIC_ATTRIBUTES
 * (views.py:84); `value` is left out on purpose, it changes as the user types.
 */
export const STATIC_ATTRIBUTES = new Set([
  "class",
  "id",
  "name",
  "type",
  "placeholder",
  "aria-label",
  "title",
  "role",
  "data-testid",
  "data-test",
  "data-cy",
  "data-selenium",
  "for",
  "required",
  "disabled",
  "readonly",
  "checked",
  "selected",
  "multiple",
  "accept",
  "href",
  "target",
  "rel",
  "aria-describedby",
  "aria-labelledby",
  "aria-controls",
  "aria-owns",
  "aria-live",
  "aria-atomic",
  "aria-busy",
  "aria-disabled",
  "aria-hidden",
  "aria-pressed",
  "aria-autocomplete",
  "aria-checked",
  "aria-selected",
  "list",
  "tabindex",
  "alt",
  "src",
  "lang",
  "itemscope",
  "itemtype",
  "itemprop",
  "pseudo",
  "aria-valuemin",
  "aria-valuemax",
  "aria-valuenow",
  "aria-placeholder",
]);

const NAME_CAP = 100;

export const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---- building the model ----

/** Per-node facts read from the raw arrays; dropped once the model is built. */
interface Scratch {
  full: Record<string, string>;
  /** Index of the document scope (for id lookups); one per raw document. */
  scope: number;
  cursor: string;
  /** opacity:0 on the node itself; computed opacity is not inherited, but it hides the subtree. */
  transparent: boolean;
  clickable: boolean;
  children: number[];
}

/**
 * Pure. Walks each document's flat arrays (parentIndex), splices child documents
 * under their host via contentDocumentIndex, and splices each out-of-process
 * frame under the element DOM.getFrameOwner named. Then roles, names, visibility
 * and interactivity, in that order.
 */
export function buildPageModel(input: CaptureInput): PageModel {
  const nodes: PageNode[] = [];
  const scratch: Scratch[] = [];
  const ids: Array<Map<string, number>> = [];
  const frames: PageFrame[] = [];
  const byBackend = new Map<number, number>(); // main renderer only, for frame owners

  const docShift = (host: number, doc: RawDocument): [number, number] => {
    const h = host >= 0 ? nodes[host]?.box : null;
    if (!h) return [0, 0];
    const root = doc.layout.bounds[doc.layout.nodeIndex.indexOf(0)];
    const insetX = root ? Math.max(0, (h[2] - (root[2] ?? 0)) / 2) : 0;
    const insetY = root ? Math.max(0, (h[3] - (root[3] ?? 0)) / 2) : 0;
    return [h[0] + insetX - (doc.scrollOffsetX ?? 0), h[1] + insetY - (doc.scrollOffsetY ?? 0)];
  };

  const addDocument = (raw: RawSnapshot, di: number, frame: number, host: number): void => {
    const doc = raw.documents[di];
    if (!doc) return;
    const S = raw.strings;
    const str = (i: number | undefined) => (i === undefined || i < 0 ? "" : (S[i] ?? ""));
    const n = doc.nodes;
    const count = n.parentIndex.length;
    const layoutOf = new Map<number, number>();
    doc.layout.nodeIndex.forEach((ni, li) => {
      layoutOf.set(ni, li);
    });
    const rareStr = (r: RareStrings | undefined) => {
      const m = new Map<number, string>();
      r?.index.forEach((ni, k) => {
        m.set(ni, str(r.value[k]));
      });
      return m;
    };
    const rareSet = (r: RareBools | undefined) => new Set(r?.index ?? []);
    const pseudo = rareStr(n.pseudoType);
    const inputValue = rareStr(n.inputValue);
    const textValue = rareStr(n.textValue);
    const checked = rareSet(n.inputChecked);
    const selected = rareSet(n.optionSelected);
    const clickable = rareSet(n.isClickable);
    const contentDoc = new Map<number, number>();
    n.contentDocumentIndex?.index.forEach((ni, k) => {
      contentDoc.set(ni, n.contentDocumentIndex!.value[k]!);
    });
    const kids: number[][] = Array.from({ length: count }, () => []);
    for (let i = 1; i < count; i++) {
      const p = n.parentIndex[i]!;
      if (p >= 0) kids[p]!.push(i);
    }
    const [dx, dy] = docShift(host, doc);
    const docFrameId = str(doc.frameId);
    const scope = ids.length;
    ids.push(new Map());

    const visit = (i: number, parent: number): void => {
      const type = n.nodeType[i];
      if (pseudo.has(i)) return;
      if (type === 9 || type === 11) {
        for (const k of kids[i]!) visit(k, parent);
        return;
      }
      if (type !== 1 && type !== 3) return;
      const tag = type === 3 ? "#text" : str(n.nodeName[i]).toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      const li = layoutOf.get(i);
      const b = li === undefined ? undefined : doc.layout.bounds[li];
      const box: Box | null = b ? [(b[0] ?? 0) + dx, (b[1] ?? 0) + dy, b[2] ?? 0, b[3] ?? 0] : null;
      const styles = li === undefined ? [] : (doc.layout.styles[li] ?? []);
      const visibility = str(styles[0]);
      const opacity = str(styles[1]);
      const cursor = str(styles[2]);
      const full: Record<string, string> = {};
      const attrs: Record<string, string> = {};
      const list = n.attributes[i] ?? [];
      for (let k = 0; k + 1 < list.length; k += 2) {
        const key = str(list[k]);
        const val = str(list[k + 1]);
        full[key] = val;
        if (STATIC_ATTRIBUTES.has(key)) attrs[key] = val;
      }
      const index = nodes.length;
      const backend = n.backendNodeId[i]!;
      const pn: PageNode = {
        frame,
        node: backend,
        frameId: docFrameId,
        parent,
        tag,
        role: "",
        name: "",
        attrs,
        box,
        visible:
          box != null &&
          box[2] > 0 &&
          box[3] > 0 &&
          visibility !== "hidden" &&
          visibility !== "collapse" &&
          opacity !== "0",
        interactive: false,
        inViewport: false,
      };
      if (type === 3) {
        const t = collapse(
          li === undefined ? str(n.nodeValue[i]) : str(doc.layout.text[li]) || str(n.nodeValue[i]),
        );
        if (!t) return;
        pn.text = t;
      } else {
        if (tag === "input") {
          if (inputValue.has(i)) pn.value = inputValue.get(i);
          if (checked.has(i)) pn.checked = true;
          else if (/^(checkbox|radio)$/i.test(full.type ?? "")) pn.checked = false;
        }
        if (tag === "textarea") pn.value = textValue.get(i) ?? "";
        if (tag === "option" && selected.has(i)) pn.checked = true;
        if ("disabled" in full || full["aria-disabled"] === "true") pn.disabled = true;
        if (full.id) ids[scope]!.set(full.id, index);
      }
      nodes.push(pn);
      scratch.push({
        full,
        scope,
        cursor,
        transparent: opacity === "0",
        clickable: clickable.has(i),
        children: [],
      });
      if (parent >= 0) scratch[parent]!.children.push(index);
      if (frame === 0) byBackend.set(backend, index);
      for (const k of kids[i]!) visit(k, index);
      const sub = contentDoc.get(i);
      if (sub !== undefined) addDocument(raw, sub, frame, index);
    };
    visit(0, host);
  };

  addDocument(input.main, 0, 0, -1);
  const mainDoc = input.main.documents[0];
  const S = input.main.strings;
  frames.push({
    ordinal: 0,
    frameId: S[mainDoc?.frameId ?? -1] ?? "",
    url: S[mainDoc?.documentURL ?? -1] ?? "",
    host: -1,
  });
  for (const f of input.oopifs) {
    const host = f.owner == null ? -1 : (byBackend.get(f.owner) ?? -1);
    frames.push({ ordinal: f.ordinal, frameId: f.frameId, url: f.url, host });
    addDocument(f.raw, 0, f.ordinal, host);
  }

  const vp = input.metrics;
  derive(nodes, scratch, ids, vp);
  if (input.ax) applyAx(nodes, input.ax);
  return {
    url: frames[0]!.url,
    title: S[mainDoc?.title ?? -1] ?? "",
    nodes,
    frames,
    viewport: vp,
    skippedFrames: input.skippedFrames ?? { capped: 0, failed: 0 },
  };
}

/** Roles, visibility inheritance, names, interactivity, viewport. In-place. */
function derive(
  nodes: PageNode[],
  scratch: Scratch[],
  ids: Array<Map<string, number>>,
  vp: PageModel["viewport"],
): void {
  // Top-down: roles (header/footer need their sectioning ancestry) and hiding.
  const inSection: boolean[] = [];
  const hiddenAbove: boolean[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const s = scratch[i]!;
    const p = n.parent;
    const parentSection = p >= 0 ? inSection[p]! || SECTIONING.has(nodes[p]!.tag) : false;
    inSection[i] = parentSection;
    const hidden = (p >= 0 && hiddenAbove[p]!) || s.full["aria-hidden"] === "true" || s.transparent;
    hiddenAbove[i] = hidden;
    if (hidden) n.visible = false;
    if (n.tag === "#text") continue;
    const explicit = (s.full.role ?? "").trim().split(/\s+/)[0] ?? "";
    n.role = explicit || implicitRole(n.tag, s.full, parentSection);
    if (n.role === "heading") {
      const lv = Number(s.full["aria-level"]) || Number(n.tag.slice(1)) || 2;
      n.level = lv;
    }
    if (LANDMARKS.has(n.role)) {
      // form and region are landmarks only when named.
      if (
        (n.role !== "form" && n.role !== "region") ||
        s.full["aria-label"] ||
        s.full["aria-labelledby"]
      )
        n.landmark = n.role;
    }
    if (s.full.contenteditable === "" || s.full.contenteditable === "true") {
      const pe = p >= 0 ? scratch[p]!.full.contenteditable : undefined;
      if (pe !== "" && pe !== "true") n.role = n.role === "generic" ? "textbox" : n.role;
    }
  }
  const memoText = new Map<number, string>();
  const contentText = (i: number): string => {
    const hit = memoText.get(i);
    if (hit !== undefined) return hit;
    const n = nodes[i]!;
    let out: string;
    if (!n.visible && n.tag === "#text") out = "";
    else if (n.tag === "#text") out = n.text ?? "";
    else if (hiddenAbove[i]) out = "";
    else {
      const s = scratch[i]!;
      const own = s.full["aria-label"]?.trim();
      if (own) out = own;
      else if (n.tag === "img") out = s.full.alt ?? "";
      else if (n.tag === "input" && /^(submit|reset|button)$/i.test(s.full.type ?? ""))
        out = s.full.value ?? "";
      else out = collapse(s.children.map(contentText).join(" "));
    }
    memoText.set(i, out);
    return out;
  };
  const subtreeText = (i: number): string =>
    collapse(scratch[i]!.children.map(contentText).join(" "));
  // Rendered or not: a referenced label and an option in a closed select have no layout.
  const rawText = (i: number): string =>
    nodes[i]!.tag === "#text"
      ? (nodes[i]!.text ?? "")
      : collapse(scratch[i]!.children.map(rawText).join(" "));
  const textOfIds = (i: number, list: string): string => {
    const map = ids[scratch[i]!.scope]!;
    return collapse(
      list
        .split(/\s+/)
        .map((id) => map.get(id))
        .filter((k): k is number => k !== undefined)
        .map((k) => scratch[k]!.full["aria-label"]?.trim() || rawText(k))
        .join(" "),
    );
  };
  const labelFor = new Map<number, number[]>(); // control index → label indexes
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.tag !== "label") continue;
    const s = scratch[i]!;
    let target: number | undefined;
    if (s.full.for) target = ids[s.scope]!.get(s.full.for);
    else target = firstControl(i, nodes, scratch);
    if (target === undefined) continue;
    const l = labelFor.get(target) ?? [];
    l.push(i);
    labelFor.set(target, l);
  }

  const nameOf = (i: number): string => {
    const n = nodes[i]!;
    const a = scratch[i]!.full;
    if (a["aria-labelledby"]) {
      const t = textOfIds(i, a["aria-labelledby"]);
      if (t) return t;
    }
    const aria = a["aria-label"]?.trim();
    if (aria) return aria;
    const isControl = n.tag === "input" || n.tag === "textarea" || n.tag === "select";
    const type = (a.type ?? "").toLowerCase();
    if (n.tag === "input" && /^(submit|reset|button)$/.test(type))
      return a.value ?? (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
    if (n.tag === "input" && type === "image") return a.alt || a.value || "Submit";
    if (isControl) {
      const labels = labelFor.get(i);
      if (labels) {
        const t = collapse(labels.map((l) => labelText(l, i)).join(" "));
        if (t) return t;
      }
    }
    if (n.tag === "img") return a.alt ?? a.title ?? "";
    if (n.tag === "fieldset") {
      const legend = scratch[i]!.children.find((k) => nodes[k]!.tag === "legend");
      if (legend !== undefined) return subtreeText(legend);
    }
    if (NAME_FROM_CONTENT.has(n.role) || (n.interactive && !isControl)) {
      const t = subtreeText(i);
      if (t) return t;
    }
    if (a.title) return a.title;
    if (isControl && a.placeholder) return a.placeholder;
    return "";
  };
  // Text a label contributes: its content, with the labelled control's own value left out.
  const labelText = (label: number, control: number): string =>
    collapse(
      scratch[label]!.children.filter((k) => k !== control)
        .map(contentText)
        .join(" "),
    );

  // Bottom-up: interactivity (a clickable container that holds real controls is
  // event delegation, not a control).
  const hasInteractive: boolean[] = new Array(nodes.length).fill(false);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!;
    const s = scratch[i]!;
    if (n.tag === "#text") continue;
    const below = s.children.some((k) => hasInteractive[k]);
    if (n.visible && n.role !== "none" && n.role !== "presentation") {
      const tabbable = s.full.tabindex !== undefined && Number(s.full.tabindex) >= 0;
      const p = n.parent;
      const pointerStart = s.cursor === "pointer" && (p < 0 || scratch[p]!.cursor !== "pointer");
      const heuristic = !below && n.tag !== "label" && (s.clickable || pointerStart);
      n.interactive = INTERACTIVE_ROLES.has(n.role) || tabbable || heuristic;
    }
    hasInteractive[i] = n.interactive || below;
  }

  const vx0 = vp.scrollX;
  const vy0 = vp.scrollY;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.box && n.visible) {
      const [x, y, w, h] = n.box;
      n.inViewport = x < vx0 + vp.w && x + w > vx0 && y < vy0 + vp.h && y + h > vy0;
    }
    if (n.tag === "#text") continue;
    n.name = cap(nameOf(i), NAME_CAP);
    if (!n.name) {
      const own = collapse(
        scratch[i]!.children.filter((k) => nodes[k]!.tag === "#text")
          .map((k) => nodes[k]!.text ?? "")
          .join(" "),
      );
      if (own) n.text = cap(own, NAME_CAP);
    }
    if (n.tag === "select") {
      const options = descendants(i, scratch).filter((k) => nodes[k]!.tag === "option");
      const shown = options.find((k) => nodes[k]!.checked) ?? options[0];
      n.value = shown === undefined ? "" : rawText(shown);
    }
  }
}

function descendants(i: number, scratch: Scratch[]): number[] {
  const out: number[] = [];
  const walk = (k: number) => {
    for (const c of scratch[k]!.children) {
      out.push(c);
      walk(c);
    }
  };
  walk(i);
  return out;
}

/** The first form control inside a wrapping label. */
function firstControl(label: number, nodes: PageNode[], scratch: Scratch[]): number | undefined {
  const stack = [...scratch[label]!.children];
  while (stack.length) {
    const k = stack.shift()!;
    const t = nodes[k]!.tag;
    if (t === "input" || t === "select" || t === "textarea") return k;
    stack.unshift(...scratch[k]!.children);
  }
  return undefined;
}
