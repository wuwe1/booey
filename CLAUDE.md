# CLAUDE.md

Guidance for AI coding agents in this repo. Keep it correct. Update it in the
same change that makes it wrong. The prose is Simplified Technical English (short
active sentences, one idea each); keep it that way.

## What this is

Booey is an independent tool for agents to drive browsers. It drives many
already-logged-in browsers from one local process. It has no privileged
consumer: an agent, the CLI, and `clients/ts` all use the same HTTP surface. It
uses the Chrome DevTools Protocol. A browser extension bridges `chrome.debugger`. One
daemon controls many browsers. It addresses each browser by id or label. The
browsers run at the same time. Booey does not use `--remote-debugging-port`, and
it does not lose sessions.

Segments: `caller (CLI/agent) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab`.

`docs/SPEC.md` is the protocol contract: the wire schema, the HTTP endpoints, the
addressing, the error codes, and the close codes. Read it before you change the
daemon, the extension, or the CLI. This file is orientation. SPEC.md is the
source of truth.

## Commands

```sh
npm install                                      # `ws` (runtime) + typescript/biome/@types/node (dev)
npm run check                                     # THE gate: version:check + typecheck + lint + unit + test + test:pack
npm test                                          # integration + client (see Testing)
npm run test:pack                                 # packs the tarball, installs it, drives it from node_modules
npm run version:check                             # package/manifest/PROTOCOL_VERSION agree
npm run typecheck                                 # tsc --noEmit — strict
npm run lint / npm run format                     # biome (lint / format)
npm run build                                     # dist/ — publish-time only, never needed to develop
npm run calibrate                                 # measure the 2.5-level fuzzy relocate (thresholds/weights)
node test/record-capture.mjs                      # re-record test/fixtures/capture from real Chromium
npm run bench -- --mode mock|real [--root dir]...  # cost per scenario (HTTP/WS counts, wall ms); see test/bench.mjs

node daemon/server.ts [port]                     # run the daemon (default 9224)
node daemon/test-mock-ext.ts <port> <id> <label> # a fake browser (protocol test double)
node cli/booey.ts <command> [--browser <id|label>] [--port N]   # the CLI; `cli/booey help`
node cli/booey.ts ext path                   # where to point "Load unpacked"
node cli/booey.ts ext prepare --port N       # copy of extension/ with booey.json {port}; prints the dir
npm run test:e2e                             # real headless Chromium + own daemon on a free port (fails w/o Playwright)
node cli/booey.ts doctor                     # daemon/extension/protocol-version check
```

Development needs no build step. Node 22.18 or later runs the `.ts` files
directly, because it strips the types. A build is only for publishing (see
Distribution): Node does not strip types under `node_modules`, so the tarball
must carry real `.js` and `.d.ts` files. No file in the repo imports `dist/`. If
you must build to test something, that is a defect in what you test.

## Layout

```
clients/ts/         the supported typed client — ships with the protocol,
                    not vendored per consumer. Node runs the .ts directly.
daemon/
  config.ts        protocol constants + event presets + selector expansion
  http-error.ts    Error + httpCode + machine-readable `code` / `retriable`
  ring-buffer.ts   O(1) fixed-capacity FIFO (event cache)
  ext-conn.ts      ExtConn — one browser: serial scheduler + attach + event cache + snapshot
                   + per-tab RefTable / frame table
  registry.ts      ExtRegistry — Map<id,ExtConn> + selector (id|label) resolution
  page/capture.ts  one DOMSnapshot.captureSnapshot per renderer (+ OOPIF fan-out, cap 20)
                   → PageModel: visibility, roles, daemon-side accname, interactivity
  page/render.ts   PageModel → agent text: eNNN/f1eNNN refs, viewport first, budget, scope, new
  page/refs.ts     RefTable: refs pinned to the frame document that showed them (fail closed)
  page/input.ts    node-addressed input: quads + OOPIF offset + hit test, fill, KEY_TABLE
  page-model.ts    PageModel → NodeRecord (tagPath, elementHash) for the heal; fuzzy relocate
  actions.ts       the closed action vocabulary + action/result types
  act.ts           /act over one tab's capabilities (ActTab): ref or heal → page/input.ts
  create.ts        createDaemon(): the embeddable daemon (router + WS + heartbeat)
  server.ts        standalone entry; port/signals/exit over createDaemon
  test-mock-ext.ts protocol test double; pass id/label to simulate a browser
  test-mock-snapshot.ts  the double's captureSnapshot / getLayoutMetrics, in Chrome's shape
extension/          MV3: background.js (identity + WS client + debugger bridge),
                    port.js (resolvePort; booey.json port beats DEFAULT_PORT 9224),
                    offscreen-heartbeat.{html,js}, popup.{html,js}, manifest.json
cli/booey.ts        Node CLI over the HTTP API
scripts/check-versions.mjs  the one number that lives in five files
test/integration.mjs  protocol-level end-to-end harness
test/client.mjs       drives clients/ts against the daemon
test/*.test.ts        unit tests (capture, page-model, refs, fuzzy, agent, create-daemon)
test/record-capture.mjs  records real Chromium capture output → test/fixtures/capture/*.json.gz
test/pack.mjs         packs + installs the tarball, drives it from node_modules
test/bench.mjs        old-vs-new cost benchmark over any checkout; scenarios S1–S8 (fixtures in
                      test/fixtures/bench/), counted by HTTP/WS proxies, never by the code under test
test/bench-adapters.mjs  the client API per package major; scenarios call only these ops
docs/SPEC.md        protocol contract (authoritative)
docs/booey-design.md  why it is shaped this way + measured numbers (Chinese)
.github/workflows/  ci (checks on push) + release (tag → GH release + ext zip)
dist/               build output, gitignored, publish only
```

## Architecture notes

- **One WS connection per browser**, wrapped in an `ExtConn`. The daemon's HTTP
  layer is a thin router: it resolves the target browser through `ExtRegistry`, it
  calls that `ExtConn`, and it maps `httpCode` to the response.
- **Concurrency has three levels.** Browsers run in parallel (separate
  `ExtConn`s). Tabs run in parallel (separate lanes in one `ExtConn`). In one tab,
  ordered commands run one at a time, but listed reads overlap. The classification
  is in `UNORDERED_CDP_METHODS` (`daemon/config.ts`). A command is ordered by
  default. Add a method to that list only if it is a pure read with no focus,
  input, or navigation effect. Do not add a shared or global command queue.
- **Tab operations use `chrome.tabs`, not the debugger.** `POST /tabs/<op>`
  (open, close, activate) routes through the `TAB_OPS` table in
  `daemon/create.ts`. Add an op there and as a `tabs.<op>` case in the
  extension's `runCommand`; do not grow the POST if-chain. The `tabs.*` wire
  commands run on the browser lane even when they name a tab, so a close never
  waits behind a hung command in that tab. A successful close drops the tab's
  state at once (`ExtConn.dropTab`) and does not wait for the `detached` push.
  The extension maps nothing: the daemon turns Chrome's `No tab with id: N.` into
  a 404 `TAB_NOT_FOUND` where it reads responses (`ExtConn._onMessage`).
- **Every command carries a message id.** `_settle(id, …)` is the one exit path
  for a command in flight (response, timeout, detach, disconnect). The daemon
  drops a response that quotes a retired id. That is what makes it safe to give up
  on a command.
- **Browser identity** is a persistent random value. Each profile mints it in
  `chrome.storage.local` on first run. Every browser runs the same extension
  build. Per-profile storage makes the ids distinct on its own. Never put an id in
  the build: the build id is the same in every browser.
- **The daemon subscribes to events; it does not take a firehose.** `attach`
  takes an `events` list of selectors or presets (default `nav`). The extension
  enables only the implied domains. It drops an unsubscribed event before it
  stringifies, sends, or stores it. Ownership is per tab, last writer wins. Do not
  add refcounting. `Runtime` stays off by default: `Runtime.evaluate` is a
  command and does not need the domain enabled.
- **The event cache** is a ring buffer per `(browserId, tabId)`
  (`ring-buffer.ts`), O(1) push, with a monotonic seq. `/events?since=` is an
  incremental pull. `truncated` tells the caller the ring overwrote events it had
  not read. Never drop that flag: lost events and silence must not look the same.
- **L3 is the optional top layer, not the main path.** To read data, use L1
  (`send`/`evalFn`) and L2 (`snapshot`). L3 (`/act`, `agent()`) is worth it only
  for a repeated action that must survive a redesign. Its value is the heal and
  the cache migration, not the action vocabulary. Do not route reads
  through `/act`. A read-only or one-shot consumer never calls it.
- **The extension serializes nothing.** It answers each command as it arrives and
  quotes the id back. The daemon makes all ordering decisions.
- **A snapshot is raw CDP from the daemon, not an extension command.** The daemon
  sends `DOMSnapshot.captureSnapshot` (tab session, and each OOPIF session from
  the pool), `Page.getLayoutMetrics`, and `DOM.getFrameOwner` through `cdp`, all
  unordered reads, then builds the model and the text itself
  (`daemon/page/`). No AX tree: roles and names are derived in the daemon and
  checked against Chrome's AX names on recorded fixtures (`test/capture.test.ts`).
  OOPIFs splice under the host `DOM.getFrameOwner` names, never by URL. The
  `/snapshot` response carries text and refs only. Nothing is cached.
- **A ref is a backendNodeId pinned to a document, and fails closed.** `/act`
  resolves a ref only through the tab's `RefTable` (`page/refs.ts`): never shown
  → 404 `UNKNOWN_REF`; its frame's loaderId changed → 409 `STALE_REF`, with no
  round trip. Pins are the frame table as it stood before the capture was sent
  (plus `Page.getFrameTree`, sent ahead of each `captureSnapshot` on its session,
  for unseen frames), so a navigation racing a capture only ever yields
  `STALE_REF`. Do not pin to values read after the capture. Input is
  node-addressed (`page/input.ts`): quads, host offset for an OOPIF, then a hit
  test that must land on the element or a descendant, else 409
  `NOT_INTERACTABLE`. Never act on a position or a path; that is how an inserted
  twin drew the click before. Do not add retries after dispatch.
- **Error responses keep `error` as a plain string.** `code` and `retriable` are
  extra fields next to it. Any caller can print `json.error` and get a readable
  message. If that field became an object, a naive caller would print
  `[object Object]`. Branch on `code`, never on the message.
- **A `Runtime.evaluate` page exception stays a 200 with `exceptionDetails`.** The
  relay worked; the page said no. A client splits relay errors from page errors
  by that field (`RelayError` vs `PageJsError` in `clients/ts`).
- **`/tabs?fresh=0` must not round-trip to the extension.** It returns the tab list
  the extension last pushed. The mock adds an extra tab only on a real
  `tabs.list`, which keeps that assertion honest.

## Distribution

The package is `@wuwe1/booey`, from `github.com/wuwe1/booey`. A consumer can also
install the git tag directly; `prepare` builds it on install. So the npm registry
is optional.

- **The package version and the protocol version are independent.** The package
  uses normal semver (1.0.0 is the first release). `PROTOCOL_VERSION` is a wire
  number; it moves only when the wire moves. `package.json` →
  `booey.protocolVersion` states which protocol a release speaks.
  `scripts/check-versions.mjs` checks it against the three in-code constants, and
  checks package.json against `extension/manifest.json`. It runs first in
  `npm run check`. The daemon and the extension ship together, so a version
  mismatch almost always means a human did not reload the extension. That is why
  `doctor` exists.
- **Node does not strip types under `node_modules`**
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). That one fact is why `dist/`
  exists. `tsconfig.build.json` turns on `rewriteRelativeImportExtensions`, so the
  source keeps honest `./config.ts` specifiers and the build emits `./config.js`.
  Never "fix" this by rewriting imports to `.js`.
- **A git-tag install builds on the consumer's machine** (`prepare`). pnpm blocks
  dependency build scripts by default. The install then fails until the consumer
  allows this package to build (`allowBuilds` in `pnpm-workspace.yaml`; verified
  on pnpm 11, both the failure and the fix). npm has no such gate. A registry
  publish removes the whole problem, because that tarball arrives prebuilt. That
  is the strongest reason to turn on `NPM_PUBLISH`.
- **`test/pack.mjs` is the only test that sees the published shape.** It packs the
  tarball, extracts it into a `node_modules`, and drives the daemon, the client,
  and the CLI from there. A packaging mistake is invisible everywhere else and
  shows up in the consumer on install day.
- **The extension cannot reach a browser through npm.** Chrome needs a human to
  point "Load unpacked" at a directory. The extension rides in the tarball anyway,
  and `booey ext path` prints where it landed. The tag's GH release carries a zip.
- **`extension/manifest.json` pins `key`.** This fixes the extension ID at
  `dnjdeckelhabngmngmmmhgjnkfhadabl`. `chrome.storage.local` holds the browserId
  and the label, scoped to that ID. An unpinned (path-derived) ID means that
  moving the directory wipes every browser's identity. `version:check` fails if
  the key is removed or yields a different ID. To change it on purpose, update
  `EXTENSION_ID` in `scripts/check-versions.mjs` and relabel every browser by
  hand. The private key is `extension-key.pem` at the repo root. It is gitignored.
  You do not need it for "Load unpacked", only to pack a CRX with this same ID.
  Keep a backup outside the repo. Never commit or publish it.
- **`booey doctor`** exists for the typical failure here: you update the daemon,
  you do not reload the extension, the socket closes with `4000`, the extension
  gives up for good, and the symptom is "nothing happens".
- To release: bump both versions, run `npm run check`, tag `v<version>`, and push.
  `.github/workflows/release.yml` builds the GH release. The npm publish is gated
  on the repo variable `NPM_PUBLISH`.

## Testing

`npm test` runs two suites in order. Expect `PASS=111` (protocol) and `PASS=111`
(client), both with `FAIL=0` and exit 0.
`npm run test:pack` is separate (`PASS=13`) because it builds a tarball — see
Distribution. `npm run test:unit` runs the pure-function unit tests (49). The
capture tests run on real Chromium output recorded into `test/fixtures/capture`
(`node test/record-capture.mjs` re-records them; the mock's capture answers are
checked against that shape).
`npm run test:e2e` drives real headless Chromium (`PASS=21`): a ref still clicks
its button after an identical twin goes in above it, twins defer to inference, a
button below the fold, fill, a covered element (`NOT_INTERACTABLE`), a ref across a navigation (`STALE_REF`),
a click in a background tab, and live-region text. Under Playwright a background
tab reads `visibilityState` "visible" even without booey's focus emulation
(Playwright emulates focus on every page), so the e2e checks the tab is not
active through `chrome.tabs` and cannot prove the emulation is needed.

`npm run bench` is not part of `check`. Its scenarios call the client only through
`test/bench-adapters.mjs`. The adapter is picked by the checkout's package major,
so one scenario measures old and new side by side (`--root a --root b`). A
checkout with no adapter fails; it is never skipped. A new client API needs a new
adapter, not new scenarios. A scenario can name a `knownFail` per major: a run
that fails that way is reported as `known-fail` with its evidence and does not
fail the process. Any other failure exits 1, and so does a pass where a known
failure was expected. Then drop that entry. No scenario has a known failure now:
S7 (click the original after an identical twin is inserted) and S8 (click inside
a cross-site iframe) pass since `/act` takes refs. The v3 adapter speaks both v3
`/act` shapes (by index while snapshots were cached, by ref since), so `--root`
can still compare those checkouts on S1–S6.

`test/integration.mjs` spawns the real daemon and two mock-ext processes. It
asserts multi-browser addressing (by id and by label), the error codes (400
ambiguous, 404 unknown, 409 not-attached), event-cache isolation, the three
concurrency levels, response pairing across a give-up, detach-cancels-inflight,
event subscription and filtering, the `/events` cursor, the tab operations
(open, close, activate, 404 `TAB_NOT_FOUND`), refs failing closed (inserted
twin, never shown, node gone, navigated, covered, a navigating click mid-batch, a
frame ref), the CLI round-trip, and same-id reconnect.

The daemon under test uses `BOOEY_CMD_TIMEOUT_MS=500` (give-up path),
`BOOEY_EVENT_CACHE_CAP=4` (ring truncation) and `BOOEY_ACTIONABLE_MS=200` (the
covered-element wait), so all three are reachable in the suite.
The timing assertions have teeth, checked by mutation: an empty
`UNORDERED_CDP_METHODS` fails "intra-tab reads overlap"; positional response
pairing fails "next command gets its OWN answer"; removing the extension-side
event filter fails "unsubscribed method never crosses the wire"; putting
`tabs.*` on the tab lane fails "tabs/close does not queue behind the tab's wedged
command"; dropping `dropTab` from `closeTab` fails "send right after close is 409
TAB_NOT_ATTACHED"; dropping the loaderId check fails "a ref from before a
navigation is 409 STALE_REF"; skipping the hit test fails "a covered element is
409 NOT_INTERACTABLE"; clicking where the snapshot saw the element (by position)
fails "an identical twin inserted before the target: the original is clicked";
resolving refs no snapshot showed fails "a ref no snapshot showed is 404
UNKNOWN_REF". Keep them that way. An assertion that passes under the bug it names is worse than none.

Mock-ext test hooks: a method with a numeric `params.ms` answers after that
delay, but it does not change what it answers. So a test can time a real method
with its real ordered/unordered class. `Test.noReply` never answers.
`Test.detach` pushes `detached` and never answers. `tabs.close` of an attached
tab pushes `detached` 50ms after it answers, the worst order Chrome allows. The mock runs the same
subscription filter as the real extension (or the filter tests assert nothing). It
re-emits its event burst on every subscription change, so a test can advance the
`/events` cursor without a reattach. Its main frame is a small button model
(`PAGES`): `Test.page` swaps it with no event (buttons that leave become detached
nodes), `Test.navigate` is a new document (new loaderId, `Page.frameNavigated`)
that reuses the old backendNodeIds as a new renderer would, `Test.insertTwin`
inserts an identical button with a new id, `Test.cover` lays `div#cookie-banner`
over the add-cart button, and `Test.clicks` reports what a click hit and what
text was inserted. The `DOM.*` methods answer by backendNodeId in Chrome's shapes
and with Chrome's errors (quads in viewport coordinates, a hit test in document
coordinates, `scrollIntoViewIfNeeded` scrolls; a detached node has no quads and
refuses `scrollIntoViewIfNeeded`); `PAGES.far` sits below the fold;
`Runtime.callFunctionOn` answers each `PAGE_FN` by identity.
`DOMSnapshot.captureSnapshot` is built from the same model (`daemon/test-mock-snapshot.ts`, Chrome's column
shape); with a `sessionId` it answers the fake OOPIF's document, and
`DOM.getFrameOwner` names the main frame's iframe as its host. `Test.strayEvent`
and `Test.dirtyOnSnapshot` push an event for an unattached tab and mid-capture.

- The suites await readiness by `setTimeout` polling, not by shell `sleep`. Some
  sandboxes block foreground `sleep`, which breaks timing-based shell tests
  without a message.
- The mocks cover the protocol layer only. A real-browser end-to-end test needs
  you to load `extension/` into a real browser with a logged-in session. It
  cannot be self-verified here.

## Conventions

- **TypeScript in `daemon/`, `cli/`, `clients/`; plain JS in `extension/`.** Node
  22.18 or later runs the `.ts` files directly (type stripping, no build step), so
  use only erasable syntax: no `enum`, `namespace`, decorators, or
  parameter-properties, and import with real `.ts` extensions. Keep JSDoc where it
  helps an editor. Keep runtime dependencies near zero (`ws` only); the
  typecheck/lint tools are dev-only.
- **A protocol change is a six-file edit.** Bump `PROTOCOL_VERSION` in
  `daemon/config.ts`, `extension/background.js`, and `daemon/test-mock-ext.ts`
  (all three must match, or the daemon closes with code `4000`). Bump
  `booey.protocolVersion` in `package.json`. Bump the package version and the
  `extension/manifest.json` version together (semver, independent of the wire
  number). Then update `docs/SPEC.md`. `npm run version:check` catches five of the
  six. A daemon and an extension on different versions do not talk.
- **Keep `docs/SPEC.md` in sync** with any change to the WS messages, the HTTP
  endpoints, the error codes, or the addressing. It is the contract other code is
  written against. Drift is a real defect.
- **Two docs, two jobs. Do not merge them and do not duplicate across them.**
  `docs/SPEC.md` is normative and present-tense: what the wire, the endpoints, and
  the error codes are, in English. `docs/booey-design.md` is the reasoning: why
  this shape, what was measured (with numbers), what was rejected, and what is
  left unbuilt, in Chinese. They cover the same features on purpose. When they
  disagree, SPEC wins and the design doc gets a dated revision note; do not
  silently rewrite it, because the superseded reasoning is the useful part.
- **LLM 推理与动作缓存是调用方的**（设计文档 §6.3 / §11）。daemon 提供快照、`/act`
  按 ref 执行 + 按身份愈合，不内置 LLM、不内置 `key → Action[]` 缓存 KV——调用方自己存、
  命中就重放、`needsInference` 时重新推理并写回。别把这两层拖回 daemon。
- Match the style of the code around you (small functions, early returns, the
  same comment density).

## Gotchas

- **`/send` needs the tab attached first.** If it is not, you get a 409. Attach
  before you eval. The CLI's `nav`, `reload`, `back`, and `forward` go through
  `/send` too. The `/tabs/*` operations need no attach.
- **A ref works only after a snapshot showed it, in that document.** A ref from
  before a navigation is `STALE_REF`, one from before a detach/attach is
  `UNKNOWN_REF`. Re-snapshot; never store refs in a cache (store `target`'s
  elementHash + fingerprint).
- **`Page.frameNavigated` is in every subscription** (`REQUIRED_EVENTS`): the ref
  table depends on it. An OOPIF's navigations arrive only on its own session, so
  the daemon sends that session `Page.enable` when it attaches.
- **The page `revision` sees only what is subscribed.** An unsubscribed dirtying
  event never reaches the daemon, so `nav` alone under-reports document swaps.
  Never present the revision as more precise than the subscription allows.
- **Subscriptions are not retroactive.** Subscribe before the traffic you want.
  `booey net list` fails loudly when Network is not subscribed, rather than
  return an empty list that reads like "no requests happened".
- **`Network.disable` drops the response-body buffer.** Fetch the bodies before
  you narrow a subscription away from Network.
- **`hello` must carry a non-empty `id` and the current `version`.** If not, the
  daemon closes with `4000` and the extension stops reconnecting for good.
- **One debugger per tab.** If the user opens DevTools on an attached tab, Chrome
  detaches us (`onDetach`).
- **`Target` has no `enable` method** (`-32601`). Its events come from
  `setAutoAttach`. `NO_ENABLE_DOMAINS` in the extension skips it, so it lands in
  neither `enabled` nor `failed`. The mock rejects `Target.enable` for the same
  reason; without that, nothing holds the skip in place.
- **`DOM.getNodeForLocation` takes document coordinates; `DOM.getContentQuads`
  answers viewport ones.** Add the frame's scroll offset (`Page.getLayoutMetrics`
  on that session) before a hit test, or every element below the fold reads as
  covered. In an OOPIF, the tab's session hits the host iframe; the frame's own
  session finds the element.
- **Cross-origin is not cross-site.** Site isolation is scheme + eTLD+1, so
  `a.example.com` inside `example.com` stays in one process and never becomes an
  OOPIF. Do not test OOPIF handling against a subdomain iframe. Measured: a frame
  on another port of the same host stays in-process and arrives inside the main
  `captureSnapshot` (`contentDocumentIndex`), closed shadow roots included.
- **captureSnapshot bounds are document coordinates**, not viewport: scrolling
  does not change them. A child document's bounds start at its own origin; the
  daemon shifts them by the host's box.
- **A tab attachment does not reach into out-of-process iframes.** Anything
  cross-site (payments, embedded logins, ad slots) needs
  `Target.setAutoAttach{flatten:true}` and a `sessionId` on the command. Key
  long-lived state on `targetId`, not `sessionId`; the sessionId changes on
  reattach.
- **`Runtime.evaluate` through `chrome.debugger` bypasses page CSP.** That is the
  whole reason for this design. Do not switch to `executeScript` injection, which
  the page CSP controls.
- **chrome.debugger shows a yellow "an extension is debugging this browser"
  banner** while attached. You cannot hide it. It is an accepted cost.
- **The MV3 service worker dies after about 30s idle.** Keep all three defenses:
  the offscreen-document heartbeat (a 1s Port message — prevention), the
  daemon-to-extension 25s ping, and `chrome.alarms` (resurrection only). Chrome
  clamps alarm periods to a 30s floor, so the alarm cannot prevent SW death; it
  only shortens the outage after it. A request for 0.4min gives you 0.5min.
- **Same-id reconnect** kicks the stale connection (`4002`) and keeps the
  identity. State is keyed on the persistent id, not the connection order. Do not
  change that.
- PID and log files are per port: `/tmp/booey-<port>.{pid,log}`.

## Git

One developer. Commit to `main` directly (no branch, no PR). The commit subject is
`type: description`. Do not add a `Co-Authored-By` trailer. Push only when the
user asks.

Tags are releases: `v<version>`, matching `package.json`. Tag only when the user
asks. A pushed tag triggers `.github/workflows/release.yml`.

## Working with the user

- **Verify before you say done and before you commit.** `npm run check` must be
  green (version sync, typecheck, lint, unit tests, all suites, and the packaging
  test). An edit can mis-apply without a message on a large file, so re-read the
  region after you edit it.
- **Observation is not inference.** Confirm command output by reading the files.
  Do not trust a terminal echo that may be scrambled.
- **Explain before you edit.** For non-trivial work, state what and why, then stop
  for the user's go-ahead before you implement or deploy.
- **Ask in plain text.** Do not use structured question UIs.
- **Look at open-source precedents before you design.** Dispatch a background
  subagent to research, with sources, rather than invent from scratch. The
  `browserbase/stagehand` and `browser-use` checkouts live in
  `~/Developer/browser_agent/`; the design doc holds the measured numbers behind
  the v3/v4/v6 choices.
- Early stage: breaking changes are fine at the protocol layer and at the HTTP
  surface. The daemon and the extension ship together, and `clients/ts` and the
  CLI ship in the same package. There is no external consumer to protect. Make a
  breaking HTTP change together with the protocol bump, and say so in SPEC.md.
