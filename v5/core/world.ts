// The projection of one browser's facts (docs/booey-design.md §17.2): windows,
// tabs, focus, what booey owns, and per tab the documents, load state, requests,
// dialog and refs. `apply` is the only writer. It is deterministic in (state,
// fact): replaying a recorded log rebuilds the same world, which is how the unit
// tests check it.
//
// Every "since" a query needs is a seq stamped here from the fact that changed
// it, so a query compares numbers with a mark; it never scans the log.

import type { Fact, RefPin, TabId, TabInfo, WindowId } from "./facts.ts";
import type { Stamp } from "./log.ts";

export interface Request {
  started: number;
  url: string;
  method: string;
  type: string;
  status?: number;
  ended?: number;
  failed?: boolean;
}

export interface Page {
  /** frameId → loaderId: each frame's current document. */
  docs: Map<string, string>;
  main?: string;
  /** OOPIF frameId (== targetId) → its flat session and URL. */
  sessions: Map<string, { session: string; url: string }>;
  loading: boolean;
  /** seq and time of the last main-frame load end (or the attach, if it was already loaded). */
  loadEnded: Stamp;
  /** seq of the last main-frame navigation the page asked for (frameRequestedNavigation). */
  navAsked: number;
  /** seq of the last main-frame commit (frameNavigated) and its URL. */
  committed: number;
  url: string;
  requests: Map<string, Request>;
  inflight: number;
  /** seq and time of the last request start or end. */
  netAt: Stamp;
  dialog: { type: string; message: string; seq: number } | null;
  /** The last file chooser the page opened (intercepted: no native dialog). */
  fileChooser: { node: number; mode: string; seq: number } | null;
}

export interface Tab extends TabInfo {
  owned: boolean;
  attached: boolean;
  page: Page;
  refs: Map<string, RefPin>;
  /** OOPIF frameId → its ordinal (the n in `f<n>e33`), never reused in this tab. */
  ordinals: Map<string, number>;
  /** seq of the last time the person stopped booey on this tab (popup); 0: never. */
  stopped?: number;
}

const ZERO: Stamp = { seq: 0, at: 0 };

function newPage(): Page {
  return {
    docs: new Map(),
    sessions: new Map(),
    loading: false,
    loadEnded: ZERO,
    navAsked: 0,
    committed: 0,
    url: "",
    requests: new Map(),
    inflight: 0,
    netAt: ZERO,
    dialog: null,
    fileChooser: null,
  };
}

/** A projection keeps this many finished requests per tab (the `net` view). */
export const KEEP_REQUESTS = 2000;

export class World {
  windows = new Map<WindowId, { type: string }>();
  focused: WindowId | null = null;
  tabs = new Map<TabId, Tab>();
  agentWindow: WindowId | null = null;
  linkUp = false;
  /** Owned before Chrome's tab.created arrived (the answer can come first). */
  private ownedEarly = new Set<TabId>();

  apply(f: Fact & Stamp): void {
    switch (f.k) {
      case "link.up": {
        this.linkUp = true;
        this.windows = new Map(f.windows.map((w) => [w.window, { type: w.type }]));
        this.focused = f.windows.find((w) => w.focused)?.window ?? null;
        const old = this.tabs;
        this.tabs = new Map();
        for (const t of f.tabs) {
          const was = old.get(t.tab);
          this.tabs.set(t.tab, {
            ...t,
            owned: was?.owned ?? false,
            attached: f.attached.includes(t.tab),
            page: was && f.attached.includes(t.tab) ? was.page : newPage(),
            refs: was?.refs ?? new Map(),
            ordinals: was?.ordinals ?? new Map(),
          });
        }
        if (this.agentWindow !== null && !this.windows.has(this.agentWindow))
          this.agentWindow = null;
        return;
      }
      case "link.down":
        this.linkUp = false;
        // Nothing is observed while the link is down: forget the documents so a
        // ref can only be trusted again once the frame tree is re-read.
        for (const t of this.tabs.values()) t.page.docs.clear();
        return;
      case "window.created":
        this.windows.set(f.window, { type: f.type });
        return;
      case "window.removed":
        this.windows.delete(f.window);
        if (this.focused === f.window) this.focused = null;
        if (this.agentWindow === f.window) this.agentWindow = null;
        return;
      case "window.focused":
        this.focused = f.window;
        return;
      case "tab.created": {
        const opener = f.opener === undefined ? undefined : this.tabs.get(f.opener);
        const { k: _k, seq: _s, at: _a, ...info } = f;
        this.tabs.set(f.tab, {
          ...info,
          owned: (opener?.owned ?? false) || this.ownedEarly.delete(f.tab),
          attached: false,
          page: newPage(),
          refs: new Map(),
          ordinals: new Map(),
        });
        if (f.active) this.activate(f.tab, f.window);
        return;
      }
      case "tab.removed":
        this.tabs.delete(f.tab);
        return;
      case "tab.activated":
        this.activate(f.tab, f.window);
        return;
      case "tab.updated": {
        const t = this.tabs.get(f.tab);
        if (!t) return;
        if (f.url !== undefined) t.url = f.url;
        if (f.title !== undefined) t.title = f.title;
        return;
      }
      case "tab.moved": {
        const t = this.tabs.get(f.tab);
        if (t) t.window = f.window;
        return;
      }
      case "owned":
        if (f.window !== undefined) this.agentWindow = f.window;
        if (f.tab !== undefined) {
          const t = this.tabs.get(f.tab);
          if (t) t.owned = true;
          else this.ownedEarly.add(f.tab);
        }
        return;
      case "attached": {
        const t = this.tabs.get(f.tab);
        if (!t) return;
        t.attached = true;
        t.page = newPage();
        return;
      }
      case "debugger.detached": {
        const t = this.tabs.get(f.tab);
        if (!t) return;
        t.attached = false;
        t.page.docs.clear();
        if (f.byPerson) t.stopped = f.seq;
        return;
      }
      case "frames": {
        const p = this.tabs.get(f.tab)?.page;
        if (!p) return;
        if (f.main !== undefined && f.session === undefined) p.main = f.main;
        // An answer never overwrites what an event already wrote: the event is newer.
        for (const [frame, loader] of Object.entries(f.loaders))
          if (!p.docs.has(frame)) p.docs.set(frame, loader);
        if (f.session === undefined && f.main !== undefined && p.loadEnded.seq === 0)
          p.loadEnded = { seq: f.seq, at: f.at };
        return;
      }
      case "snap": {
        const t = this.tabs.get(f.tab);
        if (!t) return;
        for (const r of f.refs) t.refs.set(r.ref, r);
        for (const [frame, n] of Object.entries(f.ordinals)) t.ordinals.set(frame, n);
        return;
      }
      case "cdp":
        this.cdp(f);
        return;
      case "asked":
      case "step":
      case "repaired":
        return;
    }
  }

  private activate(tab: TabId, window: WindowId): void {
    for (const t of this.tabs.values()) if (t.window === window) t.active = t.tab === tab;
    const t = this.tabs.get(tab);
    if (t) {
      t.active = true;
      t.window = window;
    }
  }

  private cdp(f: Extract<Fact, { k: "cdp" }> & Stamp): void {
    const t = this.tabs.get(f.tab);
    if (!t) return;
    const p = t.page;
    const q = f.params as Record<string, any>;
    const here: Stamp = { seq: f.seq, at: f.at };
    const isMain = (frameId: unknown) => f.session === undefined && frameId === p.main;
    switch (f.method) {
      case "Page.frameNavigated": {
        const fr = q.frame;
        p.docs.set(fr.id, fr.loaderId);
        if (!fr.parentId && f.session === undefined) {
          p.main = fr.id;
          p.committed = f.seq;
          p.url = fr.url;
          p.dialog = null;
        }
        return;
      }
      case "Page.frameDetached":
        p.docs.delete(q.frameId);
        return;
      case "Page.frameRequestedNavigation":
        if (isMain(q.frameId)) p.navAsked = f.seq;
        return;
      case "Page.frameStartedLoading":
        if (isMain(q.frameId)) p.loading = true;
        return;
      case "Page.frameStoppedLoading":
        if (isMain(q.frameId) && p.loading) {
          p.loading = false;
          p.loadEnded = here;
        }
        return;
      case "Page.javascriptDialogOpening":
        p.dialog = { type: q.type, message: q.message, seq: f.seq };
        return;
      case "Page.fileChooserOpened":
        p.fileChooser = { node: q.backendNodeId, mode: q.mode, seq: f.seq };
        return;
      case "Page.javascriptDialogClosed":
        p.dialog = null;
        return;
      case "Target.attachedToTarget":
        if (q.targetInfo?.type === "iframe")
          p.sessions.set(q.targetInfo.targetId, {
            session: q.sessionId,
            url: q.targetInfo.url ?? "",
          });
        return;
      case "Target.detachedFromTarget":
        for (const [frame, s] of p.sessions)
          if (s.session === q.sessionId) p.sessions.delete(frame);
        return;
      case "Network.requestWillBeSent": {
        const was = p.requests.get(q.requestId);
        if (was && was.ended === undefined) return; // a redirect: the same request goes on
        p.requests.set(q.requestId, {
          started: f.seq,
          url: q.request.url,
          method: q.request.method,
          type: q.type ?? "Other",
        });
        p.inflight++;
        p.netAt = here;
        if (p.requests.size > KEEP_REQUESTS)
          for (const [id, r] of p.requests)
            if (r.ended !== undefined) {
              p.requests.delete(id);
              break;
            }
        return;
      }
      case "Network.responseReceived": {
        const r = p.requests.get(q.requestId);
        if (r) r.status = q.response.status;
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const r = p.requests.get(q.requestId);
        if (!r || r.ended !== undefined) return;
        r.ended = f.seq;
        r.failed = f.method === "Network.loadingFailed";
        p.inflight--;
        p.netAt = here;
        return;
      }
    }
  }

  /** The focused window and each window's active tab: what a step must leave as it found. */
  view(): { focused: WindowId | null; active: Map<WindowId, TabId> } {
    const active = new Map<WindowId, TabId>();
    for (const t of this.tabs.values()) if (t.active) active.set(t.window, t.tab);
    return { focused: this.focused, active };
  }
}
