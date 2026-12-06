// One browser: its fact log, the world projected from it, and the link to its
// extension (docs/design.md §4). Every message the extension pushes is
// appended as a fact; every command goes out through `send`, whose answer comes
// back here. Policy (what to attach, when to repair) lives in the steps; this
// file only moves facts and commands.

import type { WebSocket } from "ws";
import { BASE_EVENTS, CMD_TIMEOUT_MS, compileFilter, LEASE_WAIT_MS } from "../../daemon/config.ts";
import { BooeyError, fromExtErr } from "../../daemon/errors.ts";
import type { CdpCall as PageCdp } from "../../daemon/page/capture.ts";
import { loadersOf } from "../../daemon/page/capture.ts";
import { ANSWERS_DURING_DIALOG } from "../../daemon/sched.ts";
import type { Fact, TabId } from "../core/facts.ts";
import { FactLog } from "../core/log.ts";
import { World } from "../core/world.ts";
import type { CdpCall, ChromeCall, ChromeResults, DaemonCmd, ExtMsg, Hello } from "../wire.ts";
import { GUARD_SRC, WORLD } from "./guard.ts";

type Body = DaemonCmd extends infer T ? (T extends unknown ? Omit<T, "id"> : never) : never;

/** One WS to one extension: the commands in flight, by id. */
class Link {
  private next = 1;
  private pending = new Map<
    number,
    { ok: (v: unknown) => void; no: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  readonly ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
  }

  send(body: Body, ms: number): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, no) => {
      const timer = setTimeout(
        () => this.settle(id, new BooeyError("TIMEOUT", `${body.type}: no answer within ${ms}ms`)),
        ms,
      );
      this.pending.set(id, { ok, no, timer });
      this.ws.send(JSON.stringify({ ...body, id }));
    });
  }

  /** The one exit for a command in flight. An answer that quotes a retired id is dropped. */
  settle(id: number, outcome: Error | { value: unknown }): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    outcome instanceof Error ? p.no(outcome) : p.ok(outcome.value);
  }

  fail(e: Error): void {
    for (const id of [...this.pending.keys()]) this.settle(id, e);
  }
}

/**
 * Sent with every fresh attach, at once, in one round trip. Focus emulation is
 * what keeps a background or minimized agent tab rendering at full speed
 * (measured, docs/design.md §2). The frame tree and readyState seed the documents and the
 * load state that no event before the attach could tell.
 */
const SETUP: CdpCall[] = [
  { method: "Page.enable" },
  { method: "Network.enable" },
  { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } },
  {
    method: "Target.setAutoAttach",
    params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false },
  },
  { method: "Page.getFrameTree" },
  {
    method: "Runtime.evaluate",
    params: { expression: "document.readyState", returnByValue: true },
  },
  // No native file dialog: Chrome reports Page.fileChooserOpened instead.
  { method: "Page.setInterceptFileChooserDialog", params: { enabled: true } },
  {
    method: "Page.addScriptToEvaluateOnNewDocument",
    params: { source: GUARD_SRC, worldName: WORLD, runImmediately: true },
  },
];

export class Browser {
  readonly log = new FactLog<Fact>();
  readonly world = new World();
  label: string;
  paused = false;
  private link: Link | null = null;
  private attaching = new Map<TabId, Promise<void>>();
  /** tab → the run holding it (a lease: one run acts on a tab at a time). */
  private leases = new Map<TabId, Promise<void>>();

  readonly id: string;

  constructor(id: string, hello: Hello) {
    this.id = id;
    this.label = hello.label;
    this.log.project((f) => this.world.apply(f));
  }

  get up(): boolean {
    return this.link !== null;
  }

  connect(ws: WebSocket, hello: Hello): void {
    this.link?.fail(new BooeyError("EXT_DISCONNECTED", "the browser reconnected"));
    this.link = new Link(ws);
    this.label = hello.label;
    this.paused = hello.paused;
    this.log.append({
      k: "link.up",
      windows: hello.windows,
      tabs: hello.tabs,
      attached: hello.attached,
    });
    // A session that survived (a worker restart, a dropped WS) has no filter in
    // the new worker and an unknown frame table: attach again, which only
    // re-installs the filter and re-reads the tree.
    for (const tab of hello.attached) void this.attach(tab, true).catch(() => {});
  }

  disconnect(ws: WebSocket): void {
    if (this.link?.ws !== ws) return;
    this.link.fail(new BooeyError("EXT_DISCONNECTED", "the browser's link dropped"));
    this.link = null;
    this.log.append({ k: "link.down" });
  }

  receive(m: ExtMsg): void {
    if ("id" in m) {
      this.link?.settle(m.id, m.ok ? { value: m.result } : fromExtErr(m.err));
      return;
    }
    switch (m.type) {
      case "event":
        this.log.append({
          k: "cdp",
          tab: m.tab,
          method: m.method,
          params: (m.params ?? {}) as Record<string, unknown>,
          ...(m.session ? { session: m.session } : {}),
        });
        return;
      case "chrome":
        this.log.append(m.fact);
        return;
      case "paused":
        this.paused = m.paused;
        return;
      case "hello":
      case "pong":
        return;
    }
  }

  send(body: Body, ms = CMD_TIMEOUT_MS): Promise<unknown> {
    if (!this.link)
      return Promise.reject(
        new BooeyError("EXT_DISCONNECTED", `browser ${this.label || this.id} is not connected`),
      );
    if (this.paused)
      return Promise.reject(
        new BooeyError(
          "PAUSED",
          "the person paused booey in this browser (its popup); nothing runs until they resume",
        ),
      );
    return this.link.send(body, ms);
  }

  chrome<A extends ChromeCall["api"]>(
    call: Extract<ChromeCall, { api: A }>,
  ): Promise<ChromeResults[A]> {
    return this.send({ type: "chrome", call }) as Promise<ChromeResults[A]>;
  }

  /** Attach on first use. `again`: the session exists; re-install the filter and re-read the tree. */
  attach(tab: TabId, again = false): Promise<void> {
    const t = this.world.tabs.get(tab);
    if (!t) return Promise.reject(new BooeyError("UNKNOWN_TAB", `tab ${tab} is gone`));
    if (t.attached && !again) return Promise.resolve();
    let p = this.attaching.get(tab);
    if (p) return p;
    p = (async () => {
      // Marked attached before the command goes out: the setup's own events
      // (an auto-attached frame) arrive ahead of its answer.
      if (!again) this.log.append({ k: "attached", tab });
      const r = (await this.send({
        type: "attach",
        tab,
        filter: compileFilter([...BASE_EVENTS, "Page.fileChooserOpened"]),
        setup: SETUP,
      }).catch((e) => {
        // It never attached: say so, or the next use would think it had.
        this.log.append({
          k: "debugger.detached",
          tab,
          reason: `attach failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        throw e;
      })) as { setup: { ok: boolean; result?: any }[] };
      const tree = r.setup[4]?.ok ? r.setup[4].result?.frameTree : undefined;
      const ready = r.setup[5]?.ok ? r.setup[5].result?.result?.value : undefined;
      if (tree)
        this.log.append({
          k: "frames",
          tab,
          main: tree.frame.id,
          loaders: loadersOf(tree, {}),
          ...(typeof ready === "string" ? { readyState: ready } : {}),
        });
    })().finally(() => this.attaching.delete(tab));
    this.attaching.set(tab, p);
    return p;
  }

  /** One CDP command on a tab (attached first). A refusal while a dialog blocks the page is immediate. */
  async cdp(tab: TabId, method: string, params: object = {}, session?: string): Promise<any> {
    await this.attach(tab);
    const dialog = this.world.tabs.get(tab)?.page.dialog;
    if (dialog && !ANSWERS_DURING_DIALOG.has(method))
      throw new BooeyError(
        "DIALOG_OPEN",
        `${method}: a JS ${dialog.type} ${JSON.stringify(dialog.message)} blocks the page; answer it with dialog accept|dismiss`,
      );
    const call = {
      type: "cdp",
      tab,
      method,
      params: params as Record<string, unknown>,
      ...(session ? { session } : {}),
    } as const;
    // Chrome does not always answer a command in flight when the session goes
    // (a page-side wait never answers); the detach fact ends it at once.
    const stop = new AbortController();
    const gone = this.log
      .until(
        () => (this.world.tabs.get(tab)?.attached ? undefined : true),
        CMD_TIMEOUT_MS,
        stop.signal,
      )
      .then(
        () => {
          throw new BooeyError("TAB_DETACHED", "the tab's debugger session ended");
        },
        () => new Promise<never>(() => {}),
      );
    try {
      return await Promise.race([this.send(call), gone]);
    } catch (e) {
      throw e instanceof BooeyError ? new BooeyError(e.code, `${method}: ${e.message}`) : e;
    } finally {
      stop.abort();
    }
  }

  /** The page modules' CdpCall, bound to one tab. */
  cdpOf(tab: TabId): PageCdp {
    return (method, params, session) => this.cdp(tab, method, params, session);
  }

  /**
   * Hold `tabs` for one run or one caller's lease: another holder's turn waits
   * until it ends, at most `waitMs`, then 409 TAB_BUSY.
   */
  async lease(tabs: TabId[], waitMs = LEASE_WAIT_MS): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const before = Promise.all(tabs.map((t) => this.leases.get(t) ?? Promise.resolve()));
    for (const t of tabs) this.leases.set(t, held);
    const free = () => {
      for (const t of tabs) if (this.leases.get(t) === held) this.leases.delete(t);
      release();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((r) => {
      timer = setTimeout(() => r("late"), waitMs);
    });
    const got = await Promise.race([before, late]);
    clearTimeout(timer);
    if (got === "late") {
      // Our turn is in the queue already: it passes straight through once the
      // holder ends, so whoever waits behind us does not wait for us too.
      void before.then(free);
      throw new BooeyError(
        "TAB_BUSY",
        `another caller holds this tab (a run or a lease); waited ${waitMs}ms`,
      );
    }
    return free;
  }
}
