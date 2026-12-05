# Booey

Drive **any number of already-logged-in browsers** from one local process, over
the Chrome DevTools Protocol, through a browser extension that bridges
`chrome.debugger`. There is no `--remote-debugging-port`, no lost session, and no
SMS/IVS re-auth: you attach to the user's *real* browser.

```
caller (CLI / agent) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
```

Booey uses an extension, not `--remote-debugging-port`, for two reasons.
`chrome.debugger`'s `Runtime.evaluate` is privileged: it ignores the page CSP. And
it attaches to the browser you are already logged into. (The cost: Chrome shows an
"an extension is debugging this browser" banner while it is attached.)

One verb does the work: **`booey run`** (HTTP `POST /run`) takes a short script,
one command per line, and prints one result line per command plus a page trailer:

```sh
booey run -b shopA $'open https://shop.example/\nsnap'
booey run -t t4 $'click e61\nwait --text "Added"\nget text e15'
```

```
✓ click e61  button "Add to cart"  +2 req  settled 140ms
✓ wait --text "Added"  appeared 30ms
✓ get text e15  "Cart (1)"
-- t4 shopA https://shop.example/ "Demo Shop"
```

`t4` is a tab handle (unique across browsers); `e61` is a ref a `snap` showed.
Every action waits for the page to settle. The debugger attaches on first use.
`booey run --help` lists every command (`tabs`, `open`, `snap`, `find`, `get`,
`click`, `fill`, `wait`, `net`, `eval`, `shot`, `cdp`, ...).

L3 *(optional)*: cached actions that heal by element identity
(`@wuwe1/booey/heal`, client code on top of `/run`). It pays off only for the
"same action task, run repeatedly, must survive a redesign" pattern. A read-only
or one-shot consumer never touches it.

Booey is **not** an agent: no LLM, no agent loop, no action cache. Those belong to
the caller ([design doc](docs/booey-design.md) §6.3 / §11).

## Multi-browser

One daemon, many browsers, at the same time. **Build the extension once and load
the same build in every browser.** You do not package a separate extension per
browser. Each browser profile mints its own persistent random id on first run.
The profile stores it in that profile's `chrome.storage.local`, which is isolated,
so two browsers that run the identical build stay distinct automatically. Give
each one a human label in the popup (`shopee-A`, `shopee-B`), and address it by
label or by id.

- one WS connection per browser, each scheduled on its own
- browser A's slow command never blocks browser B; within a browser, one tab's
  slow command never blocks another tab (see SPEC's concurrency model)
- works across Chromium-family browsers (Chrome / Edge / Brave / …) and across
  separate profiles of the same browser

## Install

```sh
# from the repo (no registry account needed — the package builds on install)
npm install github:wuwe1/booey#v4.0.0
# or, once published
npm install @wuwe1/booey
```

Or link a checkout onto your PATH: every caller then runs the working tree as it
is now, edits included, with the flake's Node (built once into `.node`, needs nix):

```sh
ln -s ~/repos/booey/bin/booey ~/.local/bin/booey
```

An install from the git tag builds the package itself in `prepare`. pnpm blocks
dependency build scripts by default, so that install fails outright. Allow this
one package to build:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  "@wuwe1/booey": true
```

An install from the npm registry needs none of that, because that tarball is
already built.

**The daemon and the extension must speak the same protocol version.** They ship
in the same tarball, so the one way to get this wrong is to update the package and
not reload the extension. Then the daemon closes the socket with code `4000`, and
the extension stops reconnecting for good. Reload the extension when you bump the
package, and run `booey doctor`, which exists to catch exactly this.

The package version is ordinary semver and moves on its own, apart from the wire.
Each release states its protocol in `package.json` → `booey.protocolVersion`:

| package | protocol |
|---|---|
| 1.x, 2.x | v6 |
| 3.x | v7 |
| 4.x | v8 |

Then load the extension **in each browser**. It cannot ride along with npm,
because Chrome needs a human to point at a directory:

```sh
npx booey ext path      # → …/node_modules/@wuwe1/booey/extension
```

`chrome://extensions` → enable Developer mode → "Load unpacked" → that path. Open
the popup and set a **label**. Repeat per browser or profile.

By default the extension dials the daemon on port 9224. To point a browser at a
daemon on another port (a throwaway headless Chromium, say), load a prepared copy
instead:

```sh
npx booey ext prepare --port 9299 [--out <dir>]   # → a dir to pass to --load-extension
```

It copies `extension/` and adds `booey.json` (`{"port": 9299}`). Port precedence:
`booey.json` in the extension directory, then the built-in 9224. The popup has no
port setting. Without the file nothing changes. `npm run test:e2e` runs this
end to end (own daemon, own headless Chromium) and never touches 9224.

The manifest pins a `key`, so the extension ID is fixed
(`dnjdeckelhabngmngmmmhgjnkfhadabl`) whatever directory you load it from. This
matters because the browser's persistent id and its label live in
`chrome.storage.local`, which is scoped to the extension ID. Without the pin, the
ID comes from the install path, and to move the directory would silently reset
every browser's identity.

```sh
npx booey doctor        # daemon up? extension loaded? protocol versions agreed?
```

## Quick start

```sh
# the first command starts the daemon (one, shared by all browsers)
npx booey tabs
# ✓ tabs  3
#   t1 shopee-A https://seller.shopee.tw/portal/product/list "賣場" *attached
#   t2 shopee-A chrome://newtab/ "New Tab"
#   t3 shopee-B https://seller.shopee.tw/portal/product/list "賣場"

npx booey eval document.title -t t1           # one line = booey run 'eval document.title'
npx booey run -t t3 'snap'                     # another browser, in parallel
npx booey open https://example.com/ -b shopee-A   # a background tab; prints its handle
npx booey activate t4                          # select it in its window (--focus raises the window)
npx booey close t4
```

An agent's loop is: open or pick a tab, `snap` to read it, act on a ref, and read
the receipt. A script runs top to bottom and stops at the first failed step.

```sh
npx booey run -b shopee-A $'open https://shop.example/\nsnap -i'
```

```
✓ open https://shop.example/  t4  loaded 212ms
✓ snap --interactive  1280x720 y=0/2400
  [banner e9]
   e14 link "Home"
   e15 link "Cart (0)"
  [main e88]
   e40 searchbox "Search" =""
   e52 button "Add to cart"
   e61 button "Add to cart"
-- t4 shopee-A https://shop.example/ "Demo Shop"
```

A ref (`e52`) is Chrome's own node id, pinned to the document that showed it: the
same element keeps its ref in every `snap` of that page, two identical buttons
have two refs, and a ref from before a navigation fails `STALE_REF` instead of
clicking a neighbour. `booey run --help` lists every command.

`-t` names the tab (or `BOOEY_TAB`); `-b` names the browser for `open`, `tabs`
and `tab /re/` (or `BOOEY_BROWSER`; optional when one browser is connected).
`--json` prints the structured result. `npx booey daemon start|stop|status`
manage the daemon by hand.

## Using it from code

The typed client ships with the protocol, in this repo, so a wire change and the
client it breaks land in the same commit. It starts the daemon on first use.

```ts
import { booey } from "@wuwe1/booey";

const b = booey({ browser: "shopee-A" });
const r = await b.run("tabs");                  // RunResult: r.ok, r.steps, r.text
const tab = await b.tab(/seller\.shopee\.tw/, { open: "https://seller.shopee.tw/" });

// Ship a function from your own source into the logged-in page.
const skus = await tab.eval((sel) =>
  [...document.querySelectorAll(sel)].map((e) => e.textContent), ".sku");

// Network is recorded from attach on: no subscribe-first ceremony.
const [resp] = await tab.capture(/\/api\/product\/list/, () => tab.do({ cmd: "reload" }));

for await (const ev of tab.events({ filter: /^Runtime\.console/ })) {
  if ("gap" in ev) console.warn(`events ${ev.gap}`);   // a loss never looks like silence
  else console.log(ev.params);
}
```

`run` returns a failed step as data (`ok: false`). `tab.do(step)` resolves with
the step's typed result and throws a `BooeyError` with `.code`, `.retriable` and
`.status` when it fails. Branch on `.code`, never on the message text.

For a repeated action that must survive a redesign, cache it by fingerprint and
replay it with the heal. The LLM and the cache are yours; neither enters the
daemon.

```ts
import { record, replay } from "@wuwe1/booey/heal";

const cached = await myCache.get(key);
const r = cached ? await replay(tab, cached) : null;        // finds each element again, zero LLM
if (!r || r.needsInference) {                               // a miss, or gone, or a tie: never a guess
  const steps = await myLlm.plan((await tab.snap()).text, instruction); // Step[] on refs
  const done = await tab.run(steps);
  if (done.ok) await myCache.set(key, record(done));        // fingerprints, never refs
} else if (r.migrated) {
  await myCache.set(key, r.actions);                        // the site moved; next time hits exactly
}
```

To talk to the daemon over plain HTTP is equally supported: the whole surface is
`POST /run`, `GET /events`, `GET /status`, `POST /shutdown` (see the SPEC).

Package entry points:

| specifier | what |
|---|---|
| `@wuwe1/booey` | the typed client (`booey`, `BooeyError`, the `Step` / `StepResults` / `RunResult` types) |
| `@wuwe1/booey/heal` | L3: `replay`, `record`, `elementHash`, the fuzzy scorer |
| `@wuwe1/booey/daemon` | `createDaemon` — the embeddable daemon (see SPEC's "Embedding the daemon") |
| `@wuwe1/booey/mock-ext` | the protocol test double, to test a consumer without a real browser |
| `@wuwe1/booey/extension/*` | the unpacked extension's files |

## Docs

- [`docs/SPEC.md`](docs/SPEC.md) — protocol v8: the WS/HTTP contract, the
  concurrency model, event subscriptions, sessions, the page model, actions, and
  the error codes.
- [`docs/booey-design.md`](docs/booey-design.md) — why it is shaped this way, with
  the measured numbers behind each choice, and what is deliberately not built
  (Chinese).

## Development

No build step: Node 22.18 or later runs the `.ts` files directly (type stripping).

The repo's `flake.nix` gives a devShell with that Node: with direnv it loads on `cd`
(`.envrc`), otherwise run `nix develop`.

```sh
npm install
node daemon/server.ts 9224          # or: node cli/booey.ts daemon start (any command starts it)
npm run check                        # version sync + typecheck + lint + tests + packaging
```

A build exists only at publish time (`npm run build` → `dist/`), because Node does
not strip types for files under `node_modules`; a consumer needs real `.js` and
`.d.ts`. `npm run test:pack` installs the packed tarball the way a consumer would
and drives the daemon, the client, and the CLI out of `node_modules`.

### Testing without a real browser

```sh
node daemon/server.ts 9229 &
node daemon/test-mock-ext.ts 9229 browser-A shopee-A &
node daemon/test-mock-ext.ts 9229 browser-B shopee-B &
node cli/booey.ts --port 9229 browsers
node cli/booey.ts --port 9229 run -b shopee-A 'tab /seller/
eval document.title'
```

The mocks cover the protocol layer only. Anything that involves a real page — the
snapshot pipeline, actions, OOPIFs — you must check against a browser with the
extension loaded.

### Releasing

1. Bump `version` in `package.json` **and** `extension/manifest.json` (they must
   match). If the wire changed, bump `booey.protocolVersion` with it.
   `npm run version:check` enforces both.
2. Run `npm run check`.
3. Tag `v<version>` and push. CI builds the release and attaches the extension zip
   (`booey ext zip` does the same locally).

## License

MIT — see [LICENSE](LICENSE).
