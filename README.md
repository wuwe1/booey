# Booey

Drive **your own, already-logged-in browsers** from one local daemon, without
taking them from you. A browser extension bridges `chrome.debugger`, so there is
no `--remote-debugging-port` and no lost session, and `Runtime.evaluate` ignores
the page's CSP. (The cost: Chrome shows an "an extension is debugging this
browser" banner while it is attached.)

```
caller (agent, CLI, clients/ts) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
```

The browser stays the person's. booey works in an agent window of its own, never
takes the focus, opens `target=_blank` links behind, undoes a focus change it did
not ask for, and the extension's popup can stop or pause it at any time, with or
without the daemon.

## One verb

Everything is **`booey run`** (HTTP `POST /run`): a short script in a small
language, one line per step. The whole script is checked before anything runs.

```sh
booey run $'open https://shop.example/\nclick --find "Add to cart"\nexpect text "1 item"\nexpect response /api\\/cart/'
```

```
✓ open https://shop.example/ → t4, navigated → https://shop.example/, +14 req
✓ click --find "Add to cart" → e61 +2 req
✓ expect text "1 item" → held after 40ms
✓ expect response /api\/cart/ → held at once: 200 POST https://shop.example/api/cart
-- t4 work https://shop.example/ "Demo Shop"
```

- `t4` is a tab handle; `e61` a ref a `snap` or `find` showed. A ref of a page
  that navigated away is `STALE_REF`, never a click on something else.
- Every action waits for the page to settle and says what happened.
- `expect` is the one way to wait and to assert: a value now, a page state until
  it holds, or an event since the last action.
- The verbs (`click`, `fill`, `select`, `check`, `gettext`, `goto`, ...) are
  definitions written in the language itself (`lang/prelude.booey`); a script can
  define its own with `def`.

`booey run --help` lists everything; `docs/SPEC.md` is the contract.

## From code

Control flow stays in your language; each call is one checked run.

```ts
import { booey, byText } from "@wuwe1/booey";

const b = booey();                                  // starts the daemon if needed
const t = await b.open("https://shop.example/");
for (const sku of ["A1", "B2"]) {
  await t.fill(byText("Search"), sku);              // values are bound, never spliced
  await t.click(byText("Add to cart", "button"));
  await t.expect`response ${/api\/cart/}`;          // sees the previous call's request
}
const { total } = await t.batch((s) => ({ total: s.gettext(byText("Total")) })); // one run
await t.hold(async (h) => { /* nobody else acts on this tab meanwhile */ });
```

The methods are typed from the kernel table and the prelude
(`clients/ts/sigs.gen.ts`): a wrong argument is a type error, not a 400.

## Install

Link the checkout onto your PATH. Every caller then runs the working tree with
the flake's Node:

```sh
ln -s ~/repos/booey/bin/booey ~/.local/bin/booey
```

Or install the package from the git tag (`npm install github:wuwe1/booey#v5.0.0`;
it builds in `prepare`, so pnpm needs `allowBuilds: {"@wuwe1/booey": true}`).

Then load the extension **in each browser** (Chrome needs a person to point at a
directory): `chrome://extensions` → Developer mode → "Load unpacked" → the
directory `booey ext path` prints. Set a label in its popup.

- The daemon listens on **9225**. Nobody has to start it: the first call does,
  it ends after 30 minutes unused, and a call from newer code (an edited
  checkout) replaces it. `booey ext prepare --port N` writes a copy of the
  extension that dials another port.
- The manifest pins a `key`, so the extension ID (and with it each browser's id
  and label in `chrome.storage.local`) stays the same whatever directory you load.
- The daemon and the extension must speak the same protocol. After an update,
  reload the extension; `booey doctor` says what is wrong.

## Development

Node comes from the flake (`direnv` loads it; or `nix develop`). No build step:
Node 22.18+ runs the `.ts` files directly.

```sh
npm install
npx playwright-core install chromium   # once per playwright-core bump
npm run check                          # versions, generated files, types, lint, unit, e2e, pack
npm run gen                            # after a wire, kernel, prelude or error change
```

`npm run test:e2e` drives real headless Chromium with this extension and its own
daemon on a free port. It never touches 9225.

To release: bump `package.json` and `extension/manifest.json` together, run
`npm run check`, tag `v<version>`, push the tag. The release workflow attaches the
extension zip; the npm publish waits for the repository variable `NPM_PUBLISH`.

## License

MIT
