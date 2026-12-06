// Mock ext: connects to the daemon and pretends to be the chrome.debugger bridge.
// Validates the daemon ↔ ext protocol (incl. multi-browser addressing and the v3
// message-id scheduling) without loading the real extension.
//
//   node server.mjs 9229                          # daemon
//   node test-mock-ext.mjs 9229 browser-A shopee-A # one mock browser
//   node test-mock-ext.mjs 9229 browser-B shopee-B # a second, concurrently
//
// Test-only CDP methods, used by test/integration.mjs to exercise paths a
// well-behaved browser never takes:
//   Test.sleep    { ms }  reply after a delay — for concurrency timing
//   Test.late     { ms }  reply after a delay the daemon will have given up on
//   Test.dirty    {method}  emit one event (default Page.loadEventFired)
//   Test.detachSession      emit Target.detachedFromTarget for the fake OOPIF
// Target.setAutoAttach announces one fake OOPIF, like a real browser would;
// Target.enable is rejected, because the real browser has no such method.
//   Test.noReply          never reply
//   Test.detach           push `detached` for the tab, then never reply
//   Test.strayEvent {tabId, method, params}  push an event for any tab, unfiltered
//   Test.dirtyOnSnapshot  the tab's next main-frame capture emits Page.loadEventFired mid-capture
//   Test.page {name}      swap the main frame's buttons (PAGES), with no event; buttons
//                         that leave the page become detached nodes
//   Test.navigate {name, tab?}  (`tab`: navigate that tab, so a test can send it on another
//                         tab's lane while this one's is busy) a new document (new loaderId, Page.frameNavigated) that
//                         reuses the old backendNodeIds, as a new renderer does
//   Test.insertTwin {before}  insert an identical button (new backendNodeId) before
//                         that one; it and the rest move down
//   Test.cover {on}       a div#cookie-banner over the add-cart button
//   Test.clicks           what got a mouseReleased, and what text was inserted, since
//                         the last call
//   Test.devtools         the tab's next attach is refused: Chrome says "Another debugger
//                         is already attached" and the probe finds the session is not ours
//   Test.loseDebugger     Chrome drops the tab's debugger session and nothing says so (no
//                         `detached`): the next command answers "Debugger is not attached"
//   Test.reconnect {mode, navigate?, ms?}  never answers; drops the WS and says hello again
//                         `ms` later (default 100). mode "ws": the service worker lived, so
//                         sessions and filters are kept. "sw": the worker restarted, Chrome
//                         kept the sessions, the startup probe found them (reported with
//                         filter null) and no filter is installed. "sw-unprobed": as "sw" but
//                         the probe missed them (hello lists none; the next attach adopts the
//                         session Chrome still holds). "debugger": the sessions died too.
//                         `navigate` swaps the main frame's document while the WS is down,
//                         so no event announces it.
//   Test.dialog {type, message}  the page opens a JS dialog (Page.javascriptDialogOpening).
//                         Like Chrome, the tab's own session then answers only BROWSER_SIDE
//                         methods; the rest get their answer once the dialog closes
//                         (Page.handleJavaScriptDialog, or a navigate/reload, which dismiss it)
// A page-side wait (WAIT_FN.text by its evaluate, WAIT_FN.shown by callFunctionOn) answers
// at once when its condition holds on the button model, else when Test.page / insertTwin /
// cover makes it hold, or false at its backstop; a navigation leaves it unanswered, and
// Test.navigate {fromPage: true} refuses it "Execution context was destroyed." between
// frameStartedLoading and frameNavigated (Chrome does both, measured).
//   Test.objects          how many DOM.resolveNode objects are alive (unreleased groups)
//   Test.received         how many commands arrived since the last Test.received (itself not counted)
// The DOM methods answer by backendNodeId in Chrome's shapes and with Chrome's
// errors (measured): quads and box models in viewport coordinates, a hit test in
// document coordinates (viewport + scroll), scrollIntoViewIfNeeded scrolling the
// main frame; a detached node still has getContentQuads (no quads) and
// resolveNode, but scrollIntoViewIfNeeded refuses it.
// Every `attach` (a subscription change is one) re-emits the fake event burst, so
// a test can advance the /events cursor without detaching. tabs.* edit FAKE_TABS
// for real, and tabs.close of an attached tab pushes `detached` after it answers.
// Like Chrome, a command to a tab without our debugger session answers "Debugger
// is not attached", and one to an unknown tab "No tab with given id N.".
//
// The wire is daemon/wire.ts: the command handlers are typed by WireHandlers,
// so the mock cannot drift from the daemon. Errors go through the same
// classifyChromeError the extension runs, on the text Chrome would give.
import WebSocket from "ws";
import { PAGE_FN } from "./page/input.ts";
import { PAGE_EXPR } from "./page/settle.ts";
import { WAIT_FN } from "./page/wait.ts";
import {
  captureSnapshotOf,
  layoutMetricsOf,
  type MockBox,
  type MockElement,
  type MockText,
} from "./test-mock-snapshot.ts";
import {
  type CdpCall,
  type ChromeApi,
  type ChromeTabId,
  type CmdType,
  classifyChromeError,
  type DaemonCmd,
  type ExtMsg,
  matchesFilter,
  type Outcome,
  PROTOCOL_VERSION,
  type WireFilter,
  type WireHandlers,
  type WireTab,
} from "./wire.ts";

const PORT = Number(process.argv[2] || 9229);
const ID = process.argv[3] || `mock-${process.pid}`;
const LABEL = process.argv[4] || "";

const tid = (n: number) => n as ChromeTabId;

const FAKE_TABS: WireTab[] = [
  {
    tab: tid(1001),
    url: "https://seller.shopee.tw/portal/product/list",
    title: `${LABEL || ID} 賣場`,
    status: "complete",
    active: true,
  },
  {
    tab: tid(1002),
    url: "chrome://newtab/",
    title: "New Tab",
    status: "complete",
    active: false,
  },
];

/** Chrome's side: the tabs this extension holds a debugger session on. Survives a worker restart. */
const held = new Set<number>();
/** The service worker's side: the sessions it knows about. Lost when the worker restarts. */
const attached = new Set<number>();
/** DOM.resolveNode objects alive, per object group. */
const objects = new Map<string, number>();
/** Tabs whose next attach Chrome refuses: DevTools holds them (Test.devtools). */
const devtools = new Set<number>();
/** Tabs whose next capture sees the page change mid-capture (Test.dirtyOnSnapshot). */
const dirtyOnSnapshot = new Set<number>();

/**
 * The main frame's buttons. Captures are built from this, the DOM methods answer
 * from it, and a click lands on whichever button's rect holds the point.
 * backendNodeIds stay fixed per element, as Chrome keeps them for a node that
 * survives a DOM change.
 */
interface MockEl {
  backend: number;
  attrs: Record<string, string>;
  name: string;
  rect: [number, number, number, number];
  /**
   * A click navigates the tab (a new document, announced like Chrome does),
   * starting 20ms later, or this many ms later. Like Chrome, the click's answer
   * can beat its Page.frameRequestedNavigation: that event goes out only just
   * before the tab's next command is answered (or the navigation starts).
   */
  navigates?: boolean | number;
  /** A click starts this many requests, each finishing FETCH_MS later. */
  fetches?: number;
  /** A click changes the DOM (the MutationObserver counter moves). */
  mutates?: boolean;
}
const FETCH_MS = 80;
const ADD_CART: MockEl = {
  backend: 4,
  attrs: { id: "add-cart", type: "submit", class: "btn primary" },
  name: "加入购物车",
  rect: [120, 480, 96, 36],
};
const twin = (backend: number, y: number): MockEl => ({
  backend,
  attrs: { type: "button", class: "buy" },
  name: "购买",
  rect: [120, y, 96, 36],
});
const PAGES: Record<string, MockEl[]> = {
  base: [ADD_CART],
  // A promo lands above the target and pushes it down.
  shifted: [
    {
      backend: 6,
      attrs: { id: "promo", type: "button", class: "btn primary" },
      name: "限时优惠",
      rect: [120, 420, 96, 36],
    },
    ADD_CART,
  ],
  // The site was rebuilt: a new node with a churned class, and a promo beside it.
  // Nothing hashes the same as before, but the button is still recognisably itself.
  redesign: [
    {
      backend: 6,
      attrs: { id: "promo", type: "button", class: "btn primary" },
      name: "限时优惠",
      rect: [120, 420, 96, 36],
    },
    {
      backend: 14,
      attrs: { id: "add-cart", type: "submit", class: "Button_root__x7f2 primary" },
      name: "加入购物车",
      rect: [120, 480, 96, 36],
    },
  ],
  // Nothing tells these apart, so their fingerprints are equal.
  twins: [twin(7, 300), twin(8, 340)],
  // Below the fold: acting on it needs a scroll, and a hit test in document coordinates.
  far: [
    { backend: 10, attrs: { id: "far", type: "button" }, name: "底部", rect: [120, 1500, 96, 36] },
  ],
  // What settle reports after a click: nothing, requests, a DOM change.
  settle: [
    {
      backend: 11,
      attrs: { id: "plain", type: "button" },
      name: "plain",
      rect: [120, 100, 96, 36],
    },
    {
      backend: 12,
      attrs: { id: "fetch", type: "button" },
      name: "fetch",
      rect: [120, 160, 96, 36],
      fetches: 2,
    },
    {
      backend: 13,
      attrs: { id: "mutate", type: "button" },
      name: "mutate",
      rect: [120, 220, 96, 36],
      mutates: true,
    },
    {
      // Starts its navigation after settle's 100ms quiet window: only the
      // barrier's Page.frameRequestedNavigation tells settle to wait for it.
      backend: 14,
      attrs: { id: "slow-nav", type: "button" },
      name: "slow-nav",
      rect: [120, 280, 96, 36],
      navigates: 120,
    },
  ],
  form: [
    {
      backend: 9,
      attrs: { id: "submit", type: "submit" },
      name: "提交",
      rect: [120, 480, 96, 36],
      navigates: true,
    },
  ],
};
let page: MockEl[] = PAGES.base!;
/** The main frame's scroll offset (the layout viewport's pageY). */
let scrollY = 0;
const VIEW_H = 720;
const docHeight = () => Math.max(900, ...page.map((el) => el.rect[1] + el.rect[3] + 100));
let loaderId = "LOADER-1";
let loaderSeq = 1;
let nextBackend = 200;
/** Buttons that left the page: alive, but detached from the document. */
const detached = new Set<number>();
/** DOM mutations since the document loaded (what PAGE_EXPR.arm / read count). */
let mutations = 0;
let nextRequest = 1;
/** Commands that arrived since the last Test.received. */
let received = 0;
/**
 * Page-side waits (WAIT_FN) parked until the page model changes. A navigation
 * leaves them unanswered and their backstop never fires: Chrome never answers
 * an awaitPromise call whose document is gone (measured).
 */
interface PageWaitEntry {
  tab: number;
  test: () => boolean;
  answer: (v: boolean) => void;
  refuse: (chromeError: string) => void;
  timer: ReturnType<typeof setTimeout>;
}
let pageWaits: PageWaitEntry[] = [];
const boolResult = (value: boolean) => ({ result: { type: "boolean", value } });

function parkWait(tab: number, test: () => boolean, backstop: number): any {
  if (test()) return boolResult(true);
  return new Promise((resolve, reject) => {
    const entry: PageWaitEntry = {
      tab,
      test,
      answer: (v) => resolve(boolResult(v)),
      refuse: (chromeError) => reject(new Error(chromeError)),
      timer: setTimeout(() => {
        pageWaits = pageWaits.filter((x) => x !== entry);
        entry.answer(false);
      }, backstop),
    };
    pageWaits.push(entry);
  });
}

/** The page model changed: answer the waits whose condition now holds. */
function recheckWaits(): void {
  pageWaits = pageWaits.filter((w) => {
    if (!w.test()) return true;
    clearTimeout(w.timer);
    w.answer(true);
    return false;
  });
}

/** The main frame's rendered text (its buttons, and the cover when it is up). */
const bodyText = () => [...page.map((el) => el.name), ...(covered ? [COVER.name] : [])].join("\n");

/** An open JS dialog and the commands waiting for it to close (Test.dialog). */
let dialog: { tab: number; parked: Array<() => void> } | null = null;
/** What Chrome answers while a dialog is open (measured; everything else waits). */
const BROWSER_SIDE = new Set([
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Network.getCookies",
  "Page.bringToFront",
  "Page.getNavigationHistory",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Page.reload",
]);

function closeDialog(accept: boolean, text?: string): void {
  if (!dialog) return;
  const { tab, parked } = dialog;
  dialog = null;
  emit(tab, "Page.javascriptDialogClosed", {
    frameId: "MAIN",
    result: accept,
    userInput: text ?? "",
  });
  for (const go of parked) go();
}
/** What got clicked and typed since the last Test.clicks. */
let clicks: string[] = [];
let typed: string[] = [];

const IFRAME_BACKEND = 5;
const IFRAME_BOX: MockBox = [120, 600, 304, 154];
const IFRAME_BORDER = 2;
const COVER: MockEl = {
  backend: 50,
  attrs: { id: "cookie-banner" },
  name: "We use cookies",
  rect: [100, 460, 400, 80],
};
let covered = false;
const FRAME_INPUT: MockBox = [10, 10, 200, 30];

const clickKey = (el: MockEl): string => el.attrs.id ?? `#${el.backend}`;
const inside = (x: number, y: number, r: MockBox) =>
  x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];

/** Topmost thing under a main-frame point: the cover, then a button. */
function elementAt(x: number, y: number): MockEl | undefined {
  if (covered && inside(x, y, COVER.rect)) return COVER;
  return page.find((el) => inside(x, y, el.rect));
}

const frameIdOf = (tabId: number) => `TGT-${tabId}-1`;

/** A main-frame node's state and box; the iframe host and the cover included. */
function mainNode(
  backend: number,
): { box: MockBox; tag: string; attrs: Record<string, string> } | "detached" | null {
  if (backend === 2 || backend === 3)
    return { box: [0, 0, 1280, docHeight()], tag: backend === 2 ? "html" : "body", attrs: {} };
  if (backend === IFRAME_BACKEND)
    return { box: IFRAME_BOX, tag: "iframe", attrs: { src: "https://example.com/" } };
  if (backend === COVER.backend && covered)
    return { box: COVER.rect, tag: "div", attrs: COVER.attrs };
  const el = page.find((e) => e.backend === backend);
  if (el) return { box: el.rect, tag: "button", attrs: el.attrs };
  return detached.has(backend) ? "detached" : null;
}

/** The out-of-process frame's nodes, in its own coordinates. */
function frameNode(
  backend: number,
): { box: MockBox; tag: string; attrs: Record<string, string> } | null {
  if (backend === 2) return { box: [0, 0, 300, 150], tag: "html", attrs: {} };
  if (backend === 3) return { box: [8, 8, 284, 134], tag: "body", attrs: {} };
  if (backend === 4) return { box: FRAME_INPUT, tag: "input", attrs: { type: "text" } };
  return null;
}

const NO_NODE = `{"code":-32000,"message":"No node found for given backend id"}`;
const DETACHED = `{"code":-32000,"message":"Node is detached from document"}`;

/** DOM.* / Runtime.callFunctionOn by backendNodeId; undefined when `m` is none of them. */
function domMethod(m: any): any {
  const s: string | undefined = m.sessionId;
  const id: number = m.params?.backendNodeId;
  const look = (backend: number) => (s ? frameNode(backend) : mainNode(backend));
  const live = (backend: number) => {
    const n = look(backend);
    if (n === null) throw new Error(NO_NODE);
    return n;
  };
  // Viewport coordinates: the main frame's boxes move up by its scroll.
  const dy = s ? 0 : scrollY;
  const quad = ([x, y, w, h]: MockBox) => [
    x,
    y - dy,
    x + w,
    y - dy,
    x + w,
    y + h - dy,
    x,
    y + h - dy,
  ];
  switch (m.method) {
    case "DOM.scrollIntoViewIfNeeded": {
      const n = live(id);
      if (n === "detached") throw new Error(DETACHED);
      const [, y, , h] = n.box;
      if (!s && (y < scrollY || y + h > scrollY + VIEW_H))
        scrollY = Math.max(0, Math.min(docHeight() - VIEW_H, Math.round(y + h / 2 - VIEW_H / 2)));
      return {};
    }
    case "DOM.focus": {
      if (live(id) === "detached") throw new Error(DETACHED);
      return {};
    }
    case "DOM.getContentQuads": {
      const n = live(id);
      return { quads: n === "detached" ? [] : [quad(n.box)] };
    }
    case "DOM.getBoxModel": {
      const n = live(id);
      if (n === "detached")
        throw new Error(`{"code":-32000,"message":"Could not compute box model."}`);
      const b = id === IFRAME_BACKEND ? IFRAME_BORDER : 0;
      const [x, y, w, h] = n.box;
      const content = quad([x + b, y + b, w - 2 * b, h - 2 * b]);
      return {
        model: {
          content,
          padding: content,
          border: quad(n.box),
          margin: quad(n.box),
          width: w,
          height: h,
        },
      };
    }
    case "DOM.describeNode": {
      const n = live(id);
      const tag = n === "detached" ? "button" : n.tag;
      const attrs = n === "detached" ? [] : Object.entries(n.attrs).flat();
      return {
        node: {
          nodeId: 0,
          backendNodeId: id,
          nodeType: 1,
          nodeName: tag.toUpperCase(),
          localName: tag,
          nodeValue: "",
          attributes: attrs,
        },
      };
    }
    case "DOM.resolveNode": {
      const n = live(id);
      const group = String(m.params?.objectGroup ?? "");
      objects.set(group, (objects.get(group) ?? 0) + 1);
      const tag = n === "detached" ? "button" : n.tag;
      return {
        object: {
          type: "object",
          subtype: "node",
          className: `HTML${tag[0]!.toUpperCase()}${tag.slice(1)}Element`,
          description: tag,
          objectId: `node:${s ?? "main"}:${id}`,
        },
      };
    }
    case "DOM.getNodeForLocation": {
      const { x, y } = m.params;
      if (!Number.isInteger(x) || !Number.isInteger(y))
        throw new Error(
          `{"code":-32602,"message":"Invalid parameters","data":"Failed to deserialize params.x - BINDINGS: int32 value expected"}`,
        );
      if (s)
        return { backendNodeId: inside(x, y, FRAME_INPUT) ? 4 : 3, frameId: frameIdOf(m.tabId) };
      if (x < 0 || y < 0 || x > 1280 || y > docHeight())
        throw new Error(`{"code":-32000,"message":"No node found at given location"}`);
      const el = elementAt(x, y);
      const host = !el && inside(x, y, IFRAME_BOX);
      return { backendNodeId: el ? el.backend : host ? IFRAME_BACKEND : 3, frameId: "MAIN" };
    }
    case "Runtime.callFunctionOn": {
      const backendOf = (objectId: string) => Number(String(objectId).split(":")[2]);
      const self = backendOf(m.params?.objectId);
      const fn = m.params?.functionDeclaration;
      if (fn === PAGE_FN.isConnected)
        return { result: { type: "boolean", value: look(self) !== "detached" } };
      if (fn === PAGE_FN.contains) {
        const hit = backendOf(m.params.arguments?.[0]?.objectId);
        // html > body > everything else; the buttons hold only text.
        const value = hit === self || self === 2 || (self === 3 && hit !== 2);
        return { result: { type: "boolean", value } };
      }
      if (fn === PAGE_FN.selectAll || fn === PAGE_FN.caretEnd)
        return { result: { type: "undefined" } };
      if (fn === WAIT_FN.shown) {
        const shown = () => {
          const n = look(self);
          return n !== null && n !== "detached";
        };
        return parkWait(m.tabId, shown, Number(m.params.arguments?.[0]?.value ?? 0));
      }
      const el = page.find((e) => e.backend === self);
      if (fn === PAGE_FN.text) return { result: { type: "string", value: el?.name ?? "" } };
      if (fn === PAGE_FN.attr) {
        const v = el?.attrs[m.params.arguments?.[0]?.value];
        return {
          result: v === undefined ? { type: "object", value: null } : { type: "string", value: v },
        };
      }
      if (fn === PAGE_FN.checked) return { result: { type: "boolean", value: false } };
      if (fn === PAGE_FN.selectOption) return { result: { type: "boolean", value: false } };
      throw new Error(`{"code":-32000,"message":"mock: unknown function"}`);
    }
    default:
      return undefined;
  }
}

/** An event to the tab, if its subscription takes it (the filter is the extension's job). */
function emit(tabId: number, method: string, params: object): void {
  if (subscribed(tabId, method)) send({ type: "event", tab: tid(tabId), method, params });
}

/** Page.frameRequestedNavigation a click caused, not yet delivered (see MockEl.navigates). */
const requestedNav = new Map<number, object>();
function flushRequested(tabId: number): void {
  const p = requestedNav.get(tabId);
  if (!p) return;
  requestedNav.delete(tabId);
  emit(tabId, "Page.frameRequestedNavigation", p);
}

/**
 * The main frame's document changed: a new loaderId, announced the way Chrome
 * does (started loading, committed, then DOMContentLoaded, load, stopped
 * loading a little later). The commit is pushed before this returns.
 */
function navigate(tabId: number, to: MockEl[]): void {
  flushRequested(tabId);
  loaderId = `LOADER-${++loaderSeq}`;
  page = to;
  mutations = 0;
  emit(tabId, "Page.frameStartedLoading", { frameId: "MAIN" });
  for (const w of pageWaits.filter((x) => x.tab === tabId)) clearTimeout(w.timer);
  pageWaits = pageWaits.filter((x) => x.tab !== tabId);
  setTimeout(() => {
    emit(tabId, "Page.domContentEventFired", { timestamp: Date.now() / 1000 });
    emit(tabId, "Page.loadEventFired", { timestamp: Date.now() / 1000 });
    emit(tabId, "Page.frameStoppedLoading", { frameId: "MAIN" });
  }, 30);
  if (subscribed(tabId, "Page.frameNavigated"))
    send({
      type: "event",
      tab: tid(tabId),
      method: "Page.frameNavigated",
      params: {
        frame: {
          id: "MAIN",
          loaderId,
          url: FAKE_TABS[0]!.url,
          securityOrigin: "https://seller.shopee.tw",
          mimeType: "text/html",
        },
        type: "Navigation",
      },
    });
}

/**
 * A navigation the page started itself (it set location.href): Chrome refuses
 * the old document's pending page-side calls "Execution context was destroyed"
 * after the navigation started and before its commit event (measured).
 */
async function navigateFromPage(tabId: number, to: MockEl[]): Promise<void> {
  emit(tabId, "Page.frameStartedLoading", { frameId: "MAIN" });
  for (const w of pageWaits.filter((x) => x.tab === tabId)) {
    clearTimeout(w.timer);
    w.refuse(`{"code":-32000,"message":"Execution context was destroyed."}`);
  }
  pageWaits = pageWaits.filter((x) => x.tab !== tabId);
  await new Promise((r) => setTimeout(r, 5));
  navigate(tabId, to);
}

/** The main frame as Chrome lays it out: body > the page's buttons, then an iframe host. */
function mainDoc() {
  const buttons: MockElement[] = page.map((el) => ({
    tag: "button",
    backend: el.backend,
    attrs: el.attrs,
    box: el.rect,
    children: [{ text: el.name, backend: 100 + el.backend, box: el.rect }],
  }));
  if (covered)
    buttons.push({
      tag: "div",
      backend: COVER.backend,
      attrs: COVER.attrs,
      box: COVER.rect,
      children: [{ text: COVER.name, backend: 100 + COVER.backend, box: COVER.rect }],
    });
  return {
    url: FAKE_TABS[0]!.url,
    title: FAKE_TABS[0]!.title,
    frameId: "MAIN",
    width: 1280,
    height: 720,
    html: {
      tag: "html",
      backend: 2,
      box: [0, 0, 1280, docHeight()] as MockBox,
      children: [
        {
          tag: "body",
          backend: 3,
          box: [0, 0, 1280, docHeight()] as MockBox,
          children: [
            ...buttons,
            {
              tag: "iframe",
              backend: IFRAME_BACKEND,
              attrs: { src: "https://example.com/" },
              box: IFRAME_BOX,
            },
          ],
        },
      ],
    },
  };
}

/** The fake OOPIF's own document: one text input. */
function frameDoc(tabId: number) {
  return {
    url: "https://example.com/",
    title: "example",
    frameId: frameIdOf(tabId),
    width: 300,
    height: 150,
    html: {
      tag: "html",
      backend: 2,
      box: [0, 0, 300, 150] as MockBox,
      children: [
        {
          tag: "body",
          backend: 3,
          box: [8, 8, 284, 134] as MockBox,
          children: [
            {
              tag: "input",
              backend: 4,
              attrs: { type: "text", placeholder: "iframe 里的输入" },
              box: FRAME_INPUT,
              inputValue: "",
              clickable: true,
            },
          ],
        },
      ],
    },
  };
}

/**
 * Accessibility.getFullAXTree in Chrome's shape over a mock document. A button
 * or input's AX name is its derived name plus " (ax)", so a test can tell which
 * source a `snap --ax` name came from; text runs are Chrome's internal
 * StaticText role, which must never replace a derived one.
 */
function axTreeOf(doc: { html: MockElement }) {
  const nodes: object[] = [];
  const walk = (el: MockElement | MockText): void => {
    if ("text" in el) {
      nodes.push(axNode(el.backend, "StaticText", el.text));
      return;
    }
    const text = (el.children ?? []).map((c) => ("text" in c ? c.text : "")).join("");
    if (el.tag === "button") nodes.push(axNode(el.backend, "button", `${text} (ax)`));
    else if (el.tag === "input")
      nodes.push(axNode(el.backend, "textbox", `${el.attrs?.placeholder ?? ""} (ax)`));
    else nodes.push(axNode(el.backend, "generic", ""));
    for (const c of el.children ?? []) walk(c);
  };
  walk(doc.html);
  return { nodes };
}
const axNode = (backend: number, role: string, name: string) => ({
  nodeId: String(backend),
  ignored: false,
  role: { type: "role", value: role },
  name: { type: "computedString", value: name },
  backendDOMNodeId: backend,
});

let nextFakeTabId = 2001;
const FRESH_ONLY_TAB: WireTab = {
  tab: tid(1999),
  url: "mock://fresh-only",
  title: "only via tabs.list",
  status: "complete",
  active: false,
};
/** tabId → the filter `attach` installed, run the way the real ext runs it. */
const filters = new Map<number, WireFilter>();

/** Throws chrome.tabs' own message for an unknown id; it classifies as no_tab. */
function tabById(tabId: number): WireTab {
  const tab = FAKE_TABS.find((t) => t.tab === tabId);
  if (!tab) throw new Error(`No tab with id: ${tabId}.`);
  return tab;
}

/** chrome.debugger's own messages: an unknown tab, then a tab we hold no session on. */
function debuggee(tabId: number): void {
  if (!FAKE_TABS.some((t) => t.tab === tabId) && tabId !== FRESH_ONLY_TAB.tab)
    throw new Error(`No tab with given id ${tabId}.`);
  if (!held.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
}

function subscribed(tabId: number, method: string): boolean {
  const f = filters.get(tabId);
  return f !== undefined && matchesFilter(f, method);
}

let ws: WebSocket;
/** What happens while the WS is down (Test.reconnect); null: a close ends the process. */
let reconnect: { lose: () => void; ms: number } | null = null;

function connect(): void {
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ext`);
  ws.on("open", () => {
    log("connected, sending hello");
    send({
      type: "hello",
      version: PROTOCOL_VERSION,
      browser: ID,
      label: LABEL,
      tabs: FAKE_TABS,
      attached: [...attached].map((tab) => ({ tab: tid(tab), filter: filters.get(tab) ?? null })),
    });
  });
  ws.on("message", (data) => onMessage(data.toString("utf8")));
  ws.on("close", (code, reason) => {
    log(`closed code=${code} reason=${reason || "(none)"}`);
    const plan = reconnect;
    reconnect = null;
    if (!plan) process.exit(0);
    plan.lose();
    setTimeout(connect, plan.ms);
  });
  ws.on("error", (e) => log("error:", e.message));
}

/** Like the extension's sendToDaemon: nothing goes out while the socket is down. */
function send(msg: ExtMsg): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// Emits one Page event, three Network events, and two the base subscription
// leaves out (Network.dataReceived, Runtime.consoleAPICalled), each only if the
// tab's subscription covers it — the filter is the ext's job, so the double
// must do it too or the test asserts nothing.
function pushFakeEvents(tabId: number): void {
  setTimeout(() => {
    const emit = (method: string, params: any) => {
      if (subscribed(tabId, method)) send({ type: "event", tab: tid(tabId), method, params });
    };
    emit("Page.loadEventFired", { timestamp: Date.now() / 1000 });
    emit("Network.requestWillBeSent", {
      requestId: "REQ-001",
      request: {
        method: "GET",
        url: "https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
      },
      type: "XHR",
      timestamp: Date.now() / 1000,
    });
    emit("Network.responseReceived", {
      requestId: "REQ-001",
      response: {
        url: "https://seller.shopee.tw/api/v3/opt/mpsku/list/v2/get_product_extensive_info",
        status: 200,
        statusText: "OK",
        mimeType: "application/json",
      },
    });
    emit("Network.loadingFinished", { requestId: "REQ-001", encodedDataLength: 4321 });
    // Never subscribed by any preset: proves the filter drops rather than that
    // the mock simply doesn't produce noise.
    emit("Network.dataReceived", { requestId: "REQ-001", dataLength: 512 });
    // Not a base event: crosses only for a tab that added `console`.
    emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "hi" }] });
    log(`pushed fake events for tab ${tabId}`);
  }, 200);
}

/** The answer this method would give, ignoring timing. */
function resultFor(m: any): any {
  switch (m.method) {
    case "Runtime.evaluate": {
      const expr = String(m.params?.expression || "");
      if (expr === PAGE_EXPR.loadState)
        return { result: { type: "object", value: ["complete", 5000] } };
      if (expr === PAGE_EXPR.arm || expr === PAGE_EXPR.read)
        return { result: { type: "number", value: mutations } };
      const textWait = `(${WAIT_FN.text})(`;
      if (expr.startsWith(textWait)) {
        const [want, gone, backstop] = JSON.parse(`[${expr.slice(textWait.length, -1)}]`);
        return parkWait(m.tabId, () => bodyText().includes(want) !== gone, backstop);
      }
      if (expr === PAGE_EXPR.where) {
        const t = tabById(m.tabId);
        return { result: { type: "object", value: [t.url, t.title] } };
      }
      // `BIG n` answers a string of n characters: output past a pipe's buffer.
      const big = /^BIG (\d+)$/.exec(expr);
      if (big) return { result: { type: "string", value: "x".repeat(Number(big[1])) } };
      // An expression containing THROW comes back shaped like a real page
      // exception, so a client's exceptionDetails handling can be exercised.
      if (expr.includes("THROW")) {
        return {
          result: { type: "object", subtype: "error" },
          exceptionDetails: {
            text: "Uncaught",
            exception: { description: "Error: mock page blew up" },
          },
        };
      }
      return { result: { type: "string", value: `${LABEL || ID} (mock)` } };
    }
    case "Network.getResponseBody":
      return { body: '{"data":{"products":[]},"code":0}', base64Encoded: false };
    case "Page.getNavigationHistory":
      return {
        currentIndex: 1,
        entries: [
          { id: 11, url: "https://example.com/a", title: "a" },
          { id: 12, url: "https://example.com/b", title: "b" },
          { id: 13, url: "https://example.com/c", title: "c" },
        ],
      };
    case "Page.navigateToHistoryEntry":
      // Real CDP answers {}. Echoing the entry lets a test see which one the
      // caller picked.
      return { sawEntryId: m.params?.entryId ?? null };
    case "Page.captureScreenshot":
      return {
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
      };
    default:
      return { mock: true, method: m.method };
  }
}

/** The `result` payload (or a promise of it); null answers nothing. */
function runCdp(tab: number, call: CdpCall): any {
  const m: any = { tabId: tab, method: call.method, params: call.params, sessionId: call.session };
  debuggee(tab);
  if (!m.method.startsWith("Test.")) flushRequested(tab);
  if (dialog?.tab === tab && !m.sessionId && !m.method.startsWith("Test."))
    if (!BROWSER_SIDE.has(m.method))
      return new Promise((resolve, reject) =>
        dialog!.parked.push(() => {
          try {
            resolve(runCdp(tab, call));
          } catch (e) {
            reject(e);
          }
        }),
      );
  if (m.method === "Test.noReply") return null;
  if (m.method === "Test.dialog") {
    dialog = { tab, parked: [] };
    emit(tab, "Page.javascriptDialogOpening", {
      frameId: "MAIN",
      url: tabById(tab).url,
      message: String(m.params?.message ?? ""),
      type: String(m.params?.type ?? "alert"),
      hasBrowserHandler: false,
      defaultPrompt: "",
    });
    return {};
  }
  if (m.method === "Page.handleJavaScriptDialog") {
    if (dialog?.tab !== tab) throw new Error(`{"code":-32000,"message":"No dialog is showing"}`);
    closeDialog(m.params?.accept === true, m.params?.promptText);
    return {};
  }
  if ((m.method === "Page.navigate" || m.method === "Page.reload") && dialog?.tab === tab)
    closeDialog(false);
  if (m.method === "Test.loseDebugger") {
    held.delete(tab);
    attached.delete(tab);
    filters.delete(tab);
    return {};
  }
  if (m.method === "Test.received") {
    const n = received - 1;
    received = 0;
    return { received: n };
  }
  if (m.method === "Test.objects")
    return { live: [...objects.values()].reduce((a, b) => a + b, 0) };
  if (m.method === "Runtime.releaseObjectGroup") {
    objects.delete(String(m.params?.objectGroup ?? ""));
    return {};
  }
  if (m.method === "Test.reconnect") {
    const mode = String(m.params?.mode ?? "ws");
    const to = m.params?.navigate;
    reconnect = {
      ms: typeof m.params?.ms === "number" ? m.params.ms : 100,
      lose: () => {
        if (mode !== "ws") filters.clear();
        if (mode === "sw-unprobed") attached.clear();
        if (mode === "debugger") {
          held.clear();
          attached.clear();
        }
        if (to) navigate(tab, PAGES[to] ?? page);
      },
    };
    setTimeout(() => ws.close(1001, "test reconnect"), 10);
    return null;
  }
  // Chrome has no Target.enable — Target events come from setAutoAttach. The
  // real browser answers -32601, so the double must too, or the daemon's
  // NO_ENABLE_DOMAINS skip has nothing holding it in place.
  if (m.method === "Target.enable")
    throw new Error(`{"code":-32601,"message":"'Target.enable' wasn't found"}`);
  // "Bogus" stands in for a typo'd domain name: the browser has no such domain.
  if (m.method === "Bogus.enable")
    throw new Error(`{"code":-32601,"message":"'Bogus.enable' wasn't found"}`);
  if (m.method === "Target.setAutoAttach") {
    // Announce one fake OOPIF, the way a real browser would on auto-attach.
    if (subscribed(m.tabId, "Target.attachedToTarget")) {
      send({
        type: "event",
        tab: m.tabId,
        method: "Target.attachedToTarget",
        params: {
          sessionId: `SESS-${m.tabId}-1`,
          targetInfo: { targetId: `TGT-${m.tabId}-1`, type: "iframe", url: "https://example.com/" },
        },
      });
    }
    return {};
  }
  const dom = domMethod(m);
  if (dom !== undefined) return dom;
  if (m.method === "Page.getFrameTree") {
    const frame = m.sessionId
      ? {
          id: frameIdOf(m.tabId),
          parentId: "MAIN",
          loaderId: "LOADER-F1",
          url: "https://example.com/",
        }
      : { id: "MAIN", loaderId, url: FAKE_TABS[0]!.url };
    return {
      frameTree: {
        frame: { ...frame, securityOrigin: new URL(frame.url).origin, mimeType: "text/html" },
      },
    };
  }
  if (m.method === "Input.insertText") {
    typed.push(String(m.params?.text ?? ""));
    return {};
  }
  if (m.method === "DOMSnapshot.captureSnapshot") {
    if (m.sessionId) return captureSnapshotOf(frameDoc(m.tabId));
    // The page navigates while it is being captured: the event reaches the daemon
    // before the capture does, exactly the order the wire guarantees.
    if (dirtyOnSnapshot.delete(m.tabId) && subscribed(m.tabId, "Page.loadEventFired"))
      send({ type: "event", tab: m.tabId, method: "Page.loadEventFired", params: {} });
    return captureSnapshotOf(mainDoc());
  }
  if (m.method === "Accessibility.getFullAXTree")
    return axTreeOf(m.sessionId ? frameDoc(m.tabId) : mainDoc());
  if (m.method === "Page.getLayoutMetrics")
    return m.sessionId
      ? layoutMetricsOf(300, 150, 150)
      : layoutMetricsOf(1280, VIEW_H, docHeight(), scrollY);
  if (m.method === "DOM.getFrameOwner") {
    // The fake OOPIF's host is the main frame's iframe element.
    if (m.params?.frameId === frameIdOf(m.tabId)) return { backendNodeId: IFRAME_BACKEND };
    throw new Error(`{"code":-32000,"message":"Frame with the given id was not found."}`);
  }
  if (m.method === "Test.detachSession") {
    if (subscribed(m.tabId, "Target.detachedFromTarget")) {
      send({
        type: "event",
        tab: m.tabId,
        method: "Target.detachedFromTarget",
        params: { sessionId: `SESS-${m.tabId}-1`, targetId: `TGT-${m.tabId}-1` },
      });
    }
    return {};
  }
  if (m.method === "Test.dirty") {
    // Emit one event, subject to the tab's subscription like any other.
    const method = m.params?.method || "Page.loadEventFired";
    if (subscribed(m.tabId, method)) send({ type: "event", tab: m.tabId, method, params: {} });
    return { emitted: method };
  }
  if (m.method === "Test.page") {
    const next = PAGES[m.params?.name] ?? PAGES.base!;
    for (const el of page) if (!next.includes(el)) detached.add(el.backend);
    for (const el of next) detached.delete(el.backend);
    page = next;
    scrollY = 0;
    recheckWaits();
    return {};
  }
  if (m.method === "Test.navigate") {
    const to = PAGES[m.params?.name] ?? page;
    const tab = (m.params?.tab as ChromeTabId | undefined) ?? m.tabId;
    if (m.params?.fromPage === true) return navigateFromPage(tab, to).then(() => ({ loaderId }));
    navigate(tab, to);
    return { loaderId };
  }
  if (m.method === "Test.insertTwin") {
    const k = page.findIndex((el) => el.backend === m.params?.before);
    if (k < 0) throw new Error(`{"code":-32000,"message":"mock: no button ${m.params?.before}"}`);
    const at = page[k]!;
    const shift = (el: MockEl): MockEl => ({
      ...el,
      rect: [el.rect[0], el.rect[1] + 40, el.rect[2], el.rect[3]],
    });
    page = [...page.slice(0, k), { ...at, backend: nextBackend++ }, ...page.slice(k).map(shift)];
    recheckWaits();
    return { backend: nextBackend - 1 };
  }
  if (m.method === "Test.cover") {
    covered = m.params?.on !== false;
    recheckWaits();
    return {};
  }
  if (m.method === "Test.clicks") {
    const seen = { clicks, typed };
    clicks = [];
    typed = [];
    return seen;
  }
  if (m.method === "Input.dispatchMouseEvent" && m.params?.type === "mouseReleased") {
    const x = m.params.x;
    const y = m.params.y + scrollY;
    const el = elementAt(x, y);
    if (el) clicks.push(clickKey(el));
    else if (inside(x, y, IFRAME_BOX)) {
      const lx = x - IFRAME_BOX[0] - IFRAME_BORDER;
      const ly = y - IFRAME_BOX[1] - IFRAME_BORDER;
      if (inside(lx, ly, FRAME_INPUT)) clicks.push("frame-input");
    }
    if (el?.navigates) {
      requestedNav.set(m.tabId, {
        frameId: "MAIN",
        reason: "anchorClick",
        url: FAKE_TABS[0]!.url,
        disposition: "currentTab",
      });
      const tab = m.tabId;
      setTimeout(() => navigate(tab, page), el.navigates === true ? 20 : el.navigates);
    }
    if (el?.mutates) mutations++;
    for (let i = 0; i < (el?.fetches ?? 0); i++) {
      const requestId = `MOCK-${nextRequest++}`;
      const url = `https://seller.shopee.tw/api/mock/${requestId}`;
      const tab = m.tabId;
      emit(tab, "Network.requestWillBeSent", {
        requestId,
        request: { url, method: "GET" },
        type: "Fetch",
        loaderId,
      });
      setTimeout(() => {
        emit(tab, "Network.responseReceived", {
          requestId,
          response: { url, status: 200, mimeType: "application/json" },
        });
        emit(tab, "Network.loadingFinished", { requestId });
      }, FETCH_MS);
    }
  }
  if (m.method === "Page.navigate") {
    const tab = m.tabId;
    setTimeout(() => navigate(tab, page), 10);
    return { frameId: "MAIN", loaderId: `LOADER-${loaderSeq + 1}` };
  }
  if (m.method === "Test.devtools") {
    devtools.add(m.tabId);
    return {};
  }
  if (m.method === "Test.dirtyOnSnapshot") {
    dirtyOnSnapshot.add(m.tabId);
    return {};
  }
  if (m.method === "Test.strayEvent") {
    // An event for another tab that slipped onto the wire around a detach.
    const { tabId, method, params } = m.params;
    send({ type: "event", tab: tabId, method, params: params ?? {} });
    return {};
  }
  if (m.method === "Test.detach") {
    send({ type: "detached", tab: m.tabId, reason: "canceled_by_user" });
    return null;
  }
  // `params.ms` delays ANY method without changing what it answers. That lets a
  // test put a real method (and its real classification as ordered/unordered) on
  // a stopwatch, instead of only ever timing a synthetic Test.* method.
  const ms = m.params?.ms;
  if (typeof ms === "number") {
    return new Promise((r) => setTimeout(() => r(resultFor(m)), ms));
  }
  return resultFor(m);
}

/** Answer a setup call (or anything) as an Outcome, the way the ext's attach does. */
async function outcomeOf(tab: number, call: CdpCall): Promise<Outcome> {
  try {
    return { ok: true, result: await runCdp(tab, call) };
  } catch (e) {
    return { ok: false, err: classifyChromeError("send", String((e as Error)?.message || e)) };
  }
}

// Mirrors the real ext: no per-command serialization here. Whatever the daemon
// sends concurrently is handled concurrently, and every response quotes its id.
const COMMANDS: WireHandlers = {
  // FRESH_ONLY_TAB is returned by an actual tabs.list round-trip but never
  // included in hello / `tabs` pushes. That is what makes `fresh=0` (read the
  // pushed list, don't ask the ext) distinguishable from a plain /tabs —
  // otherwise both return the same thing and a test asserting "fresh=0 works"
  // would pass with the feature deleted.
  "tabs.list": async () => ({ tabs: [...FAKE_TABS, FRESH_ONLY_TAB] }),
  "tabs.open": async (m) => {
    // Actually add it, so a caller polling /tabs for the new tab converges.
    const tab: WireTab = {
      tab: tid(nextFakeTabId++),
      url: m.url,
      title: `mock ${m.url}`,
      status: "complete",
      active: false,
    };
    FAKE_TABS.push(tab);
    send({ type: "tabs", tabs: FAKE_TABS });
    return { tab };
  },
  "tabs.close": async (m) => {
    FAKE_TABS.splice(FAKE_TABS.indexOf(tabById(m.tab)), 1);
    // The extension pushes the tab list debounced (150ms) after the answer.
    setTimeout(() => send({ type: "tabs", tabs: FAKE_TABS }), 150);
    if (held.delete(m.tab)) {
      attached.delete(m.tab);
      filters.delete(m.tab);
      // Chrome does not order onDetach against the tabs.remove answer. Pushing
      // `detached` after the answer is the worst case for the daemon, so the
      // double takes it.
      setTimeout(() => send({ type: "detached", tab: m.tab, reason: "target_closed" }), 50);
    }
    return {};
  },
  "tabs.activate": async (m) => {
    const tab = tabById(m.tab);
    for (const t of FAKE_TABS) t.active = t === tab;
    setTimeout(() => send({ type: "tabs", tabs: FAKE_TABS }), 150);
    return { tab };
  },
  attach: async (m) => {
    if (devtools.delete(m.tab))
      throw new Error(`Another debugger is already attached to the tab with id: ${m.tab}.`);
    if (!attached.has(m.tab)) {
      // A session Chrome still holds (the worker restarted) is adopted, as the
      // extension does after its probe; anything else is a new chrome.debugger.attach.
      if (!held.has(m.tab)) {
        if (!FAKE_TABS.some((t) => t.tab === m.tab) && m.tab !== FRESH_ONLY_TAB.tab)
          throw new Error(`No tab with given id ${m.tab}.`);
        held.add(m.tab);
      }
      attached.add(m.tab);
    }
    filters.set(m.tab, m.filter);
    const setup = await Promise.all(m.setup.map((call) => outcomeOf(m.tab, call)));
    pushFakeEvents(m.tab); // a fresh burst per subscription change, so tests can advance the cursor
    return { setup };
  },
  detach: async (m) => {
    held.delete(m.tab);
    attached.delete(m.tab);
    filters.delete(m.tab);
    return {};
  },
  cdp: async (m) => await runCdp(m.tab, m),
};

const API: Record<CmdType, ChromeApi> = {
  cdp: "send",
  attach: "attach",
  detach: "attach",
  "tabs.list": "tabs",
  "tabs.open": "tabs",
  "tabs.close": "tabs",
  "tabs.activate": "tabs",
};

function onMessage(raw: string): void {
  let m: DaemonCmd | { type: "ping" };
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (m.type === "ping") {
    send({ type: "pong", stats: { matched: 0, filtered: 0, shed: 0 } });
    return;
  }
  log("←", JSON.stringify(m));
  if (typeof m.id !== "number") {
    log("command with no id, ignoring");
    return;
  }
  const cmd = m;
  received++;
  const handler = COMMANDS[cmd.type] as (c: DaemonCmd) => Promise<unknown>;
  handler(cmd).then(
    (result) => {
      if (result === null) return; // deliberately silent
      send({ id: cmd.id, ok: true, result });
    },
    (e) =>
      send({
        id: cmd.id,
        ok: false,
        err: classifyChromeError(API[cmd.type], String((e as Error)?.message || e)),
      }),
  );
}

connect();

function log(...args: any[]): void {
  console.error(`[mock-ext ${LABEL || ID}]`, ...args);
}
