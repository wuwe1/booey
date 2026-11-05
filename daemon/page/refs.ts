// refs — `e<backendNodeId>` (the tab's renderer) and `f<n>e<backendNodeId>`
// (out-of-process frame n), pinned to the document that showed them.
//
// A ref resolves only through this table: it must have been shown by a snapshot,
// and its frame must still hold the document (loaderId) it was shown in. Both
// checks run without a round trip. backendNodeIds restart in a new renderer
// process, so after a cross-process navigation `e1847` can name an unrelated
// node; the loaderId pin turns that into STALE_REF instead of a wrong click. A
// node removed from a live document is caught by the node-addressed CDP call
// itself (page/input.ts).

import { BooeyError } from "../errors.ts";
import type { PageModel, PageNode } from "./capture.ts";

export type Ref = `e${number}` | `f${number}e${number}`;

const REF_RE = /^(?:f(\d+))?e(\d+)$/;

/** Shown refs kept per tab; the oldest go first past this. */
const MAX_REFS = 20_000;

export function refOf(n: Pick<PageNode, "frame" | "node">): Ref {
  return n.frame === 0 ? `e${n.node}` : `f${n.frame}e${n.node}`;
}

export function parseRef(raw: unknown): { frame: number; node: number } | null {
  const m = typeof raw === "string" ? REF_RE.exec(raw) : null;
  return m ? { frame: Number(m[1] ?? 0), node: Number(m[2]) } : null;
}

/**
 * An element's portable description: it outlives the ref. A caller that caches
 * actions stores it, and clients/ts/heal.ts scores it to find the element on a
 * later page. The daemon only reports it; it never compares two.
 */
export interface Fingerprint {
  tag: string;
  role: string;
  name: string;
  /** The identity whitelist (capture.ts STATIC_ATTRIBUTES). */
  attrs: Record<string, string>;
  /** Tags from the root down to the element (`/html/body/div/button`), through child documents. */
  tagPath: string;
}

export function fingerprintOf(model: PageModel, i: number): Fingerprint {
  const n = model.nodes[i]!;
  const path: string[] = [];
  for (let k = i; k >= 0; k = model.nodes[k]!.parent) path.push(model.nodes[k]!.tag);
  return {
    tag: n.tag,
    role: n.role,
    name: n.name,
    attrs: n.attrs,
    tagPath: `/${path.reverse().join("/")}`,
  };
}

interface RefEntry {
  frame: number;
  node: number;
  /** CDP frameId of the node's document. */
  frameId: string;
  loaderId: string;
  fp: Fingerprint;
}

export interface ResolvedRef {
  ref: Ref;
  node: number;
  /** The flat session of the element's out-of-process frame; null = the tab's own. */
  session: string | null;
  /** The out-of-process frame's id (its targetId); null in the tab's renderer. */
  oopif: string | null;
  fp: Fingerprint;
}

/**
 * One tab's refs and frames. Frames are keyed on frameId (== targetId for an
 * out-of-process frame), never on sessionId: a sessionId is reissued on reattach.
 */
export class RefTable {
  /** frameId → the document it holds now. Written by Page.frameNavigated, seeded by captures. */
  frames = new Map<string, string>();
  /** Out-of-process frame targetId → ordinal (the n in `f<n>e33`), never reused. */
  ordinals = new Map<string, number>();
  private byRef = new Map<Ref, RefEntry>();
  /** frameId → the document and nodes of the last capture, for `new: true`. */
  private seen = new Map<string, { loaderId: string; nodes: Set<number> }>();

  ordinal(targetId: string): number {
    let n = this.ordinals.get(targetId);
    if (n === undefined) {
      n = this.ordinals.size + 1;
      this.ordinals.set(targetId, n);
    }
    return n;
  }

  /** The out-of-process frame with ordinal `n` (its targetId), if a capture ever saw it. */
  frameTarget(n: number): string | undefined {
    for (const [targetId, ordinal] of this.ordinals) if (ordinal === n) return targetId;
    return undefined;
  }

  frameNavigated(frameId: string, loaderId: string): void {
    this.frames.set(frameId, loaderId);
  }

  /** The frame's document is out of reach (its out-of-process target went away). */
  frameGone(frameId: string): void {
    this.frames.delete(frameId);
  }

  /**
   * The documents to pin a capture's refs to: the frame table as it stood before
   * the capture was sent, plus what the capture's own Page.getFrameTree read
   * (sent ahead of it on the same session) for frames the table had not seen.
   * The latter also seed the table; an entry from an event is never replaced,
   * because an event is never older.
   *
   * Pinning to values read before the capture keeps every race fail-closed: a
   * navigation during the round trip leaves the refs on the old document, so
   * they read STALE_REF rather than naming the new renderer's nodes.
   */
  pins(before: ReadonlyMap<string, string>, loaders: Record<string, string>): Map<string, string> {
    const pins = new Map(before);
    for (const [frameId, loaderId] of Object.entries(loaders))
      if (!pins.has(frameId)) pins.set(frameId, loaderId);
    this.seed(loaders);
    return pins;
  }

  /**
   * Fill in frames from a Page.getFrameTree answer. An entry an event wrote is
   * never replaced: the answer can reach the daemon after a newer navigation.
   */
  seed(loaders: Record<string, string>): void {
    for (const [frameId, loaderId] of Object.entries(loaders))
      if (!this.frames.has(frameId)) this.frames.set(frameId, loaderId);
  }

  /**
   * Nothing observed the frames for a while (detached, or the link dropped), so
   * no entry can be trusted. Every ref reads STALE_REF until its frame is read
   * again; one whose document is still loaded then works again, because
   * backendNodeIds outlive a debugger session (measured on real Chromium).
   */
  forgetFrames(): void {
    this.frames.clear();
  }

  /** Record what a snapshot showed, pinned per document (see pins()). */
  remember(model: PageModel, pins: ReadonlyMap<string, string>, shown: readonly number[]): void {
    for (const i of shown) {
      const n = model.nodes[i]!;
      const loaderId = pins.get(n.frameId);
      if (loaderId === undefined) continue;
      const ref = refOf(n);
      const fp = fingerprintOf(model, i);
      this.byRef.delete(ref);
      this.byRef.set(ref, { frame: n.frame, node: n.node, frameId: n.frameId, loaderId, fp });
    }
    for (const ref of this.byRef.keys()) {
      if (this.byRef.size <= MAX_REFS) break;
      this.byRef.delete(ref);
    }
  }

  /** `new: true`: is node `i` absent from the previous capture of its document? */
  isNewer(model: PageModel, pins: ReadonlyMap<string, string>): (i: number) => boolean {
    return (i) => {
      const n = model.nodes[i]!;
      const last = this.seen.get(n.frameId);
      return !last || last.loaderId !== pins.get(n.frameId) || !last.nodes.has(n.node);
    };
  }

  /** Remember every node of this capture as seen, per document. */
  markSeen(model: PageModel, pins: ReadonlyMap<string, string>): void {
    const next = new Map<string, { loaderId: string; nodes: Set<number> }>();
    for (const n of model.nodes) {
      let doc = next.get(n.frameId);
      if (!doc) {
        doc = { loaderId: pins.get(n.frameId) ?? "", nodes: new Set() };
        next.set(n.frameId, doc);
      }
      doc.nodes.add(n.node);
    }
    for (const [frameId, doc] of next) this.seen.set(frameId, doc);
  }

  /**
   * Fail closed, with no round trip:
   *   malformed, or never shown in this tab        → 404 UNKNOWN_REF
   *   its frame now holds another document, or is gone → 409 STALE_REF
   */
  resolve(raw: unknown, sessionOf: (targetId: string) => string | null): ResolvedRef {
    const parsed = parseRef(raw);
    const ref = parsed ? refOf(parsed) : null;
    const entry = ref ? this.byRef.get(ref) : undefined;
    if (!ref || !entry)
      throw new BooeyError(
        "UNKNOWN_REF",
        `${JSON.stringify(raw)} was never shown for this tab; take a snapshot`,
      );
    const stale = () =>
      new BooeyError(
        "STALE_REF",
        `${ref} belongs to a page that has since navigated; take a snapshot`,
      );
    if (this.frames.get(entry.frameId) !== entry.loaderId) throw stale();
    if (entry.frame === 0)
      return { ref, node: entry.node, session: null, oopif: null, fp: entry.fp };
    const targetId = this.frameTarget(entry.frame);
    const session = targetId ? sessionOf(targetId) : null;
    if (!targetId || !session) throw stale();
    return { ref, node: entry.node, session, oopif: targetId, fp: entry.fp };
  }
}
