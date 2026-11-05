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
    if (this.buf.length < this.cap) {
      this.buf.push(ev);
      return;
    }
    this.buf[this.start] = ev;
    this.start = (this.start + 1) % this.cap;
  }

  /** Events may have been lost here (the link dropped while the attachment lived). */
  gap(): void {
    this.head++;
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
