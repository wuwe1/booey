// The fact log: one per browser, append-only, every fact numbered (docs/booey-design.md §17.2).
//
// Everything the daemon knows about a browser is a fact here or a projection of
// these facts (world.ts). "What happened since X" is always the same arithmetic:
// compare seqs. Nothing compares wall clocks to order events; `at` is only for
// durations (a quiet window) and for people reading the log.
//
// The three primitives:
//   mark()             the newest seq; a step's "since" point
//   send(cmd)          lives in link.ts: the answer is appended as a fact too
//   until(test, ms)    re-evaluates `test` after every append (and when it asks
//                      for a later look), never on a polling interval
//
// The log is a ring: memory is bounded, and a reader whose seq fell off the end
// reads `truncated: true`. Projections never depend on the ring: they are applied
// on append, so dropping an old fact loses history, not state.

export interface Stamp {
  /** 1, 2, 3, ... per log; never reused, never reordered. */
  seq: number;
  /** Daemon clock (ms) when the fact was appended: for durations and display only. */
  at: number;
}

/**
 * A test for `until`: a value ends the wait; `undefined` waits for the next fact;
 * `{ recheckInMs }` also wakes after that long (a quiet window that may close
 * with no fact arriving).
 */
export type Test<T> = () => T | undefined | { recheckInMs: number };

export class WaitTimeout extends Error {}

export class FactLog<F extends object> {
  /** Slot `seq % cap` holds fact `seq` while it is among the newest `cap`. */
  private ring: (F & Stamp)[] = [];
  private head = 0;
  private waiters = new Set<() => void>();
  private readonly cap: number;
  private readonly appliers: ((f: F & Stamp) => void)[] = [];

  constructor(cap = 20_000) {
    this.cap = cap;
  }

  /** A projection: applied to every fact as it is appended, in registration order. */
  project(apply: (f: F & Stamp) => void): void {
    this.appliers.push(apply);
  }

  append(fact: F): F & Stamp {
    const f = { ...fact, seq: ++this.head, at: Date.now() } as F & Stamp;
    this.ring[f.seq % this.cap] = f;
    for (const apply of this.appliers) apply(f);
    for (const wake of [...this.waiters]) wake();
    return f;
  }

  mark(): number {
    return this.head;
  }

  /** Facts after `seq`. `truncated`: some of them already fell off the ring. */
  since(
    seq: number,
    limit = Number.POSITIVE_INFINITY,
  ): { facts: (F & Stamp)[]; truncated: boolean } {
    const first = Math.max(1, this.head - this.cap + 1);
    const from = Math.max(seq + 1, first);
    const facts: (F & Stamp)[] = [];
    for (let n = from; n <= this.head && facts.length < limit; n++)
      facts.push(this.ring[n % this.cap]!);
    return { facts, truncated: seq + 1 < first };
  }

  /**
   * Resolves with the test's first value. Rejects with WaitTimeout at the
   * deadline, or with the abort reason when `signal` aborts.
   */
  until<T>(test: Test<T>, ms: number, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let recheck: ReturnType<typeof setTimeout> | undefined;
      const end = () => {
        clearTimeout(deadline);
        clearTimeout(recheck);
        this.waiters.delete(look);
        signal?.removeEventListener("abort", aborted);
      };
      const look = () => {
        let r: ReturnType<Test<T>>;
        try {
          r = test();
        } catch (e) {
          end();
          reject(e);
          return;
        }
        if (r === undefined) return;
        if (typeof r === "object" && r !== null && "recheckInMs" in r) {
          clearTimeout(recheck);
          recheck = setTimeout(look, Math.max(0, r.recheckInMs));
          return;
        }
        end();
        resolve(r as T);
      };
      const aborted = () => {
        end();
        reject(signal?.reason);
      };
      const deadline = setTimeout(() => {
        end();
        reject(new WaitTimeout(`not within ${ms}ms`));
      }, ms);
      if (signal?.aborted) return aborted();
      signal?.addEventListener("abort", aborted, { once: true });
      this.waiters.add(look);
      look();
    });
  }

  /** Long-poll: facts after `seq`, waiting up to `ms` for the first one. */
  async read(
    seq: number,
    ms: number,
    limit?: number,
  ): Promise<{ facts: (F & Stamp)[]; truncated: boolean; head: number }> {
    if (ms > 0 && this.head <= seq)
      await this.until(() => (this.head > seq ? true : undefined), ms).catch(() => {});
    return { ...this.since(seq, limit), head: this.head };
  }
}
