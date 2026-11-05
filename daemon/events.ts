// EventLog — one attachment's events, in a fixed-capacity ring, read through
// generation cursors.
//
// A cursor is `boot.gen.seq`: the daemon boot, the attachment generation, and
// the last seq the reader saw. Every attachment gets a new generation from a
// daemon-wide counter and numbers its events from 1, so:
//
//   cursor from another boot or generation  reset: true, everything held
//   seqs the reader has not seen are gone    truncated: true
//
// "Gone" covers both ways to lose events: the ring overwrote them, or a gap()
// marked that some may never have arrived (a WS drop the attachment survived).
// A gap takes one seq that is never stored, so the same arithmetic sees it. Lost
// events must never read as silence.

import { BooeyError } from "./errors.ts";

/** `${boot}.${gen}.${seq}`. Opaque to callers. */
export type Cursor = string & { readonly __brand: "Cursor" };

export interface CdpEvent {
  seq: number;
  method: string;
  params: unknown;
  ts: number;
  /** Set when the event came from a flat session (an out-of-process frame or a worker). */
  sessionId?: string;
}

export interface EventPage {
  events: CdpEvent[];
  /** Pass back as `cursor` to read only what is new. */
  cursor: Cursor;
  /** Events after your cursor are gone: the ring overwrote them, or a link gap lost them. */
  truncated: boolean;
  /** Your cursor is from another attachment or daemon boot; you got everything held. */
  reset: boolean;
}

interface ParsedCursor {
  boot: string;
  gen: number;
  seq: number;
}

const CURSOR_RE = /^([0-9a-z]+)\.(\d+)\.(\d+)$/;

export function parseCursor(raw: string): ParsedCursor {
  const m = CURSOR_RE.exec(raw);
  if (!m) throw new BooeyError("BAD_REQUEST", `bad cursor ${JSON.stringify(raw)}`);
  return { boot: m[1]!, gen: Number(m[2]), seq: Number(m[3]) };
}

export class EventLog {
  readonly gen: number;
  /** Fires on every push and gap, and when the attachment ends: long-poll readers park on it. */
  readonly pulse = new Pulse();
  /** The attachment ended: nothing will be pushed here again. */
  ended = false;
  private readonly cap: number;
  private readonly buf: CdpEvent[] = [];
  /** Index of the oldest held event in `buf`. */
  private start = 0;
  /** The newest seq issued, gaps included. */
  private head = 0;

  constructor(gen: number, cap: number) {
    this.gen = gen;
    this.cap = cap;
  }

  push(e: Omit<CdpEvent, "seq">): void {
    const ev = { seq: ++this.head, ...e };
    if (this.buf.length < this.cap) this.buf.push(ev);
    else {
      this.buf[this.start] = ev;
      this.start = (this.start + 1) % this.cap;
    }
    this.pulse.fire();
  }

  /** Events may have been lost here (the link dropped while the attachment lived). */
  gap(): void {
    this.head++;
    this.pulse.fire();
  }

  /** The attachment ended. A parked reader answers now; its next read is another generation's. */
  end(): void {
    this.ended = true;
    this.pulse.fire();
  }

  /** Drop what is held. Numbering goes on, so a reader behind the clear sees truncated. */
  clear(): void {
    this.buf.length = 0;
    this.start = 0;
  }

  read(boot: string, cursor: ParsedCursor | null, filter?: RegExp): EventPage {
    const same = cursor !== null && cursor.boot === boot && cursor.gen === this.gen;
    const reset = cursor !== null && (!same || cursor.seq > this.head);
    const after = same && !reset ? cursor.seq : 0;
    const events: CdpEvent[] = [];
    let newer = 0;
    for (let i = 0; i < this.buf.length; i++) {
      const ev = this.buf[(this.start + i) % this.buf.length]!;
      if (ev.seq <= after) continue;
      newer++;
      if (!filter || filter.test(ev.method)) events.push(ev);
    }
    return {
      events,
      cursor: `${boot}.${this.gen}.${this.head}` as Cursor,
      truncated: newer < this.head - after,
      reset,
    };
  }
}

/**
 * Read after `cursor`. With `waitMs`, a read that finds nothing new parks until
 * an event lands (one the filter takes), the attachment ends, or the wait runs
 * out: no polling. A `truncated` or `reset` answer never waits, since it is
 * news. The returned cursor always moves to the head, so a filtered-out event
 * is never read twice.
 */
export async function readEvents(
  log: EventLog,
  boot: string,
  cursor: ParsedCursor | null,
  opts: { filter?: RegExp; waitMs?: number; signal?: AbortSignal } = {},
): Promise<EventPage> {
  const deadline = Date.now() + (opts.waitMs ?? 0);
  let page = log.read(boot, cursor, opts.filter);
  let truncated = page.truncated;
  while (!page.events.length && !truncated && !page.reset && !log.ended) {
    const left = deadline - Date.now();
    if (left <= 0 || opts.signal?.aborted) break;
    const from = parseCursor(page.cursor);
    await log.pulse.next(left, opts.signal);
    page = log.read(boot, from, opts.filter);
    truncated ||= page.truncated;
  }
  return { ...page, truncated };
}

/**
 * "Something happened." Settle, waits and long-poll readers park on it instead
 * of polling: every event fires it, and a waiter re-reads the state it cares about.
 */
export class Pulse {
  private waiters = new Set<() => void>();

  /** Resolves on the next fire, after `ms`, or when `signal` aborts, whichever is first. */
  next(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  fire(): void {
    for (const w of [...this.waiters]) w();
  }
}

export interface NetRecord {
  requestId: string;
  url: string;
  method: string;
  /** Document, XHR, Fetch, Script, EventSource, ... */
  type: string;
  status?: number;
  mimeType?: string;
  startedAt: number;
  finishedAt?: number;
  failed?: string;
  /** The flat session it came from (an out-of-process frame); absent for the tab's own. */
  sessionId?: string;
}

/** Records kept per attachment; the oldest go first. */
const MAX_NET_RECORDS = 500;

/** Requests that never finish by design; they would keep a page "busy" forever. */
const LONG_LIVED = new Set(["EventSource", "WebSocket"]);

/**
 * Folds Network.* into request records as events arrive. Network is a base
 * event, so this sees every request from attach on. Settle reads `inflight`,
 * `started` and `lastActivity`; `net` and `wait --response` read `records`.
 */
export class NetTracker {
  readonly records = new Map<string, NetRecord>();
  /** requestId → the document that issued it, and its start number (1-based, see `started`). */
  readonly inflight = new Map<string, { loader: string; n: number }>();
  /** Requests started since attach; settle counts an action's by the difference. */
  started = 0;
  /** When a request last started or ended. */
  lastActivity = 0;
  /** Records let go to stay within MAX_NET_RECORDS. */
  dropped = 0;

  fold(method: string, p: any, now: number, sessionId?: string): void {
    if (!p?.requestId) return;
    const id: string = p.requestId;
    switch (method) {
      case "Network.requestWillBeSent": {
        const known = this.records.get(id);
        if (known) {
          known.url = p.request?.url ?? known.url; // a redirect keeps its requestId
          break;
        }
        const type = String(p.type ?? "Other");
        this.records.set(id, {
          requestId: id,
          url: String(p.request?.url ?? ""),
          method: String(p.request?.method ?? "GET"),
          type,
          startedAt: now,
          ...(sessionId ? { sessionId } : {}),
        });
        this.started++;
        if (!LONG_LIVED.has(type))
          this.inflight.set(id, { loader: String(p.loaderId ?? ""), n: this.started });
        for (const old of this.records.keys()) {
          if (this.records.size <= MAX_NET_RECORDS) break;
          this.records.delete(old);
          this.inflight.delete(old);
          this.dropped++;
        }
        break;
      }
      case "Network.responseReceived": {
        const r = this.records.get(id);
        if (r) {
          r.status = p.response?.status;
          r.mimeType = p.response?.mimeType;
          if (!r.url) r.url = String(p.response?.url ?? "");
        }
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const r = this.records.get(id);
        if (r) {
          r.finishedAt = now;
          if (method === "Network.loadingFailed") r.failed = String(p.errorText ?? "failed");
        }
        this.inflight.delete(id);
        break;
      }
      default:
        return;
    }
    this.lastActivity = now;
  }

  /**
   * The main frame committed document `loaderId`: requests the old documents
   * issued will never report an end (their renderer may be gone), so they stop
   * counting as in flight.
   */
  documentChanged(loaderId: string): void {
    for (const [id, r] of this.inflight) if (r.loader !== loaderId) this.inflight.delete(id);
  }

  /** Requests in flight that started after the first `after` (long-lived ones never count). */
  busySince(after: number): boolean {
    for (const r of this.inflight.values()) if (r.n > after) return true;
    return false;
  }
}
