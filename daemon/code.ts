// The daemon's code identity: a client compares it with its own to tell a
// daemon that runs other code (the working tree edited since it started,
// another install) from one that runs the same. `time` orders two of them: a
// client replaces only a daemon whose code is older than its own, so two
// installs on one port never take turns replacing each other.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface CodeId {
  /** A hash of every file the daemon runs: core/, lang/, daemon/. */
  id: string;
  /** The newest of those files' mtimes (ms). */
  time: number;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["core", "lang", "daemon"];
const CODE = /\.(ts|js|booey)$/;

/** The identity of the code under `root` (by default the tree this module is in). */
export function codeId(root = ROOT): CodeId {
  const h = createHash("sha256");
  let time = 0;
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const path = join(rel, name);
      const st = statSync(join(root, path));
      if (st.isDirectory()) walk(path);
      else if (CODE.test(name)) {
        h.update(`${path}\0`)
          .update(readFileSync(join(root, path)))
          .update("\0");
        time = Math.max(time, st.mtimeMs);
      }
    }
  };
  for (const d of DIRS) if (existsSync(join(root, d))) walk(d);
  return { id: h.digest("hex").slice(0, 16), time };
}
