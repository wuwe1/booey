// Link — one WebSocket to one extension. It owns only what dies with the socket:
// the wire ids of the commands in flight.
//
// Every command carries a message id and its answer quotes it, so many commands
// can be in flight at once, and the daemon can give up on one: an answer for a
// retired id has nowhere to land and is dropped. `settle` is the one exit path
// for a command in flight (answer, timeout, detach, disconnect).
//
// A Browser outlives its links. A same-id reconnect swaps `browser.link`; the
// lanes, tabs, refs, and event logs stay. Only the commands in flight on the old
// socket fail (retriable).

import type { WebSocket } from "ws";
import { BooeyError, type ErrorCode } from "./errors.ts";
import { type Lane, type Queued, takeNext } from "./sched.ts";
import type { Browser } from "./state.ts";
import type { DaemonCmd, DaemonMsg, ExtMsg, ExtPush } from "./wire.ts";

interface Pending {
  lane: Lane;
  exclusive: boolean;
  timer: ReturnType<typeof setTimeout>;
  unlisten: () => void;
  resolve: Queued["resolve"];
  reject: Queued["reject"];
}

export interface LinkHooks {
  /** A push (hello included). Answers are settled here and never reach the hook. */
  onPush: (link: Link, msg: ExtPush) => void;
  onClose: (link: Link) => void;
  log: (...a: unknown[]) => void;
}

export class Link {
  readonly ws: WebSocket;
  /** Set by hello. Never cleared: a replaced link still settles into its browser's lanes. */
  browser: Browser | null = null;
  lastSeen = Date.now();
  closed = false;
  readonly pending = new Map<number, Pending>();
  private nextMsgId = 1;
  private readonly hooks: LinkHooks;

  constructor(ws: WebSocket, hooks: LinkHooks) {
    this.ws = ws;
    this.hooks = hooks;
    ws.on("message", (data) => this.onMessage(data.toString("utf8")));
    ws.on("close", () => this.onClose());
    ws.on("error", (e) => hooks.log(`[${this.name}] ws error: ${e.message}`));
  }

  get name(): string {
    return this.browser?.name ?? "(pending)";
  }

  send(msg: DaemonMsg): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Dispatch what the lane's rules allow (sched.ts takeNext). */
  pump(lane: Lane, maxShared: number): void {
    for (let q = takeNext(lane, maxShared); q; q = takeNext(lane, maxShared))
      this.dispatch(lane, q);
  }

  private dispatch(lane: Lane, q: Queued): void {
    const id = this.nextMsgId++;
    const msg = { ...q.body, id } as DaemonCmd;
    const what = msg.type === "cdp" ? msg.method : msg.type;
    const timer = setTimeout(
      () =>
        this.settle(id, (p) =>
          p.reject(new BooeyError("TIMEOUT", `${what}: timeout after ${q.timeoutMs}ms`)),
        ),
      q.timeoutMs,
    );
    // A caller that gives up frees the lane now: an exclusive command queued
    // behind this one must not wait out a budget nobody is waiting on.
    const abandon = () =>
      this.settle(id, (p) => p.reject(new BooeyError("TIMEOUT", `${what}: abandoned`)));
    q.signal?.addEventListener("abort", abandon, { once: true });
    this.pending.set(id, {
      lane,
      exclusive: q.exclusive,
      timer,
      unlisten: () => q.signal?.removeEventListener("abort", abandon),
      resolve: q.resolve,
      reject: q.reject,
    });
    lane.inflight++;
    if (q.exclusive) lane.exclusive = true;
    try {
      this.send(msg);
    } catch (e) {
      this.settle(id, (p) =>
        p.reject(
          new BooeyError("EXT_DISCONNECTED", `extension send failed: ${(e as Error).message}`),
        ),
      );
    }
  }

  /** Retire one id, run `finish` on its waiter, and refill its lane. Unknown ids are a no-op. */
  settle(id: number, finish: (p: Pending) => void): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.unlisten();
    p.lane.inflight--;
    if (p.exclusive) p.lane.exclusive = false;
    finish(p);
    this.browser?.pump(p.lane);
    return true;
  }

  /** Fail this link's in-flight commands for one lane (a tab the browser took away). */
  failLane(lane: Lane, code: ErrorCode, reason: string): void {
    for (const [id, p] of [...this.pending])
      if (p.lane === lane) this.settle(id, (w) => w.reject(new BooeyError(code, reason)));
  }

  private failAll(reason: string): void {
    for (const id of [...this.pending.keys()])
      this.settle(id, (p) => p.reject(new BooeyError("EXT_DISCONNECTED", reason)));
  }

  /** Close actively; the in-flight commands fail now rather than when the socket says so. */
  close(code: number, reason: string): void {
    this.closed = true;
    this.failAll(reason || "closed");
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  private onClose(): void {
    if (!this.closed) this.hooks.log(`[${this.name}] disconnected`);
    this.closed = true;
    this.failAll("ext disconnected");
    this.hooks.onClose(this);
  }

  /** Decode one frame: the wire boundary. */
  private onMessage(raw: string): void {
    let m: ExtMsg;
    try {
      m = JSON.parse(raw);
    } catch {
      this.hooks.log(`[${this.name}] non-json from ext, ignoring`);
      return;
    }
    this.lastSeen = Date.now();
    if ("id" in m && typeof m.id === "number") {
      const r = m;
      const settled = this.settle(r.id, (p) =>
        p.resolve(
          r.ok === true
            ? r
            : { ok: false, err: r.err ?? { kind: "chrome", message: "malformed answer" } },
        ),
      );
      if (!settled) this.hooks.log(`[${this.name}] response for retired id ${r.id}, dropping`);
      return;
    }
    if ("type" in m && typeof m.type === "string") {
      this.hooks.onPush(this, m as ExtPush);
      return;
    }
    this.hooks.log(`[${this.name}] message with neither id nor type, dropping`);
  }
}
