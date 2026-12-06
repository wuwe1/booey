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

Node comes from the flake's devShell (`flake.nix`, pinned by `flake.lock`).
direnv loads it when you `cd` into the repo (`.envrc`: `use flake`); nothing is
installed globally. Without direnv: `nix develop`. Agents in other repos call
`booey` through a link to `bin/booey` (`ln -s ~/repos/booey/bin/booey
~/.local/bin/booey`): it runs this working tree with the flake's node (`nix build
.#node` into `.node`, a GC root, rebuilt when `flake.lock` changes), so an edit
here is live for every caller at once.

```sh
npm install                                      # `ws` (runtime) + typescript/biome/@types/{node,chrome} (dev)
npm run check                                     # THE gate: version:check + gen:check + typecheck + lint + unit + test + test:pack
npm test                                          # integration + client (see Testing)
npm run test:pack                                 # packs the tarball, installs it, drives it from node_modules
npm run version:check                             # package/manifest/PROTOCOL_VERSION agree; manifest icons exist, right size
npm run icons                                     # extension/icons/icon.svg → the PNGs the manifest names (pinned Chromium)
npm run gen / npm run gen:check                   # write / verify wire.gen.js (from wire.ts) and SPEC's generated blocks
npm run typecheck                                 # tsc --noEmit — strict; plus background.js against wire.ts
npm run lint / npm run format                     # biome (lint / format)
npm run build                                     # dist/ — publish-time only, never needed to develop
npm run calibrate                                 # measure heal.ts's fuzzy level (thresholds/weights)
node test/record-capture.mjs                      # re-record test/fixtures/capture from real Chromium
npm run bench -- --mode mock|real [--root dir]...  # cost per scenario (HTTP/WS counts, wall ms); see test/bench.mjs

node daemon/server.ts [port]                     # run the daemon (default 9224)
node daemon/test-mock-ext.ts <port> <id> <label> # a fake browser (protocol test double)
node cli/booey.ts run [-t t7] [-b label] [--json] '<script>'  # the agent path: one command per line; `run --help`
node cli/booey.ts <command> [args] [-t t7] [-b label]  # one line: same as `run '<command> args'`
node cli/booey.ts daemon start|stop|status [--port N]  # any command starts the daemon anyway
node cli/booey.ts ext path                   # where to point "Load unpacked"
node cli/booey.ts ext prepare --port N       # copy of extension/ with booey.json {port}; prints the dir
npm run test:e2e                             # real headless Chromium + own daemon on a free port (CI runs it too); v4, then v5
node v5/daemon/server.ts [port]              # the v5 daemon (default 9225, beside v4's 9224); v5/extension is its extension
npx playwright-core install chromium         # once per playwright-core bump: the Chromium test:e2e runs
node cli/booey.ts doctor                     # daemon/extension/protocol-version check
```

Development needs no build step. Node 22.18 or later runs the `.ts` files
directly, because it strips the types. A build is only for publishing (see
Distribution): Node does not strip types under `node_modules`, so the tarball
must carry real `.js` and `.d.ts` files. No file in the repo imports `dist/`. If
you must build to test something, that is a defect in what you test.

## Layout

```
clients/ts/         the supported typed client — ships with the protocol, not vendored per
                    consumer. Node runs the .ts directly.
  index.ts         booey() → run/tab/open/tabs/status, BooeyTab, auto-start
  heal.ts          L3 (`@wuwe1/booey/heal`): replay(tab, cached) / record(run), elementHash,
                   the fuzzy scorer; on top of /run, never inside the daemon
daemon/
  wire.ts          the daemon ↔ ext wire union (DaemonCmd, ExtMsg, WireResults, ExtErr),
                   PROTOCOL_VERSION, DEFAULT_PORT, matchesFilter, classifyChromeError
  errors.ts        ERRORS (code → status, retriable, when) + BooeyError; the only status numbers
  sched.ts         lane scheduling as data: CDP_READS + one entry per wire command
  config.ts        timeouts, /run budgets, SETTLE, BASE_EVENTS + extra presets, compileFilter
  state.ts         Registry > Browser > Tab > Attachment: tabs, handles, auto-attach,
                   planReconcile (pure) + reconnect, snapshot, selector (id|label) resolution
  link.ts          Link — one WS: the commands in flight, settle, decode
  events.ts        EventLog — a ring per attachment, read through boot.gen.seq cursors,
                   long-poll readEvents; Pulse (a waiter's wake-up) and NetTracker
  page/capture.ts  one DOMSnapshot.captureSnapshot per renderer (+ OOPIF fan-out, cap 20)
                   → PageModel: visibility, roles, daemon-side accname, interactivity
  page/render.ts   PageModel → agent text: eNNN/f1eNNN refs, viewport first, budget, scope, new
  page/refs.ts     RefTable: refs pinned to the frame document that showed them (fail closed)
  page/input.ts    node-addressed input: quads + OOPIF offset + hit test, fill, KEY_TABLE
  run/ast.ts       the /run vocabulary: Step union, StepResults (EXEC is typed by it), RunResult,
                   TabHandle, Status; no import reaches `ws`, so the client's .d.ts never does
  run/commands.ts  COMMAND_SPECS: one grammar entry per command (parse, JSON check, help)
  run/parse.ts     script ⇄ Step[], JSON steps → Step[], the static current-tab check
  run/exec.ts      EXEC: one function per command; act() = mark, dispatch, settle
  run/run.ts       POST /run: parse, lease, run, transcript (✓ ✗ - lines + trailer)
  page/settle.ts   PageWatch (load state, navigations, requests, dialog from base
                   events) + settleAfter / waitIdle / waitLoad; PAGE_EXPR
  page/wait.ts     wait conditions: page-side WAIT_FN (text, element shown), `until`
                   on the page watch's pulse, response matching
  create.ts        createDaemon(): the embeddable daemon (router + WS + heartbeat)
  server.ts        standalone entry; port/signals/exit over createDaemon; writes
                   /tmp/booey-<port>.pid once it listens, removes it on exit
  test-mock-ext.ts protocol test double; pass id/label to simulate a browser
  test-mock-snapshot.ts  the double's captureSnapshot / getLayoutMetrics, in Chrome's shape
extension/          MV3: background.js (identity + WS client + debugger bridge; // @ts-check),
                    wire.gen.js (GENERATED from daemon/wire.ts; never edit by hand),
                    port.js (resolvePort; booey.json port beats DEFAULT_PORT 9224),
                    offscreen-heartbeat.{html,js}, popup.{html,js}, manifest.json,
                    icons/ (icon.svg is the source; the PNGs are `npm run icons` output, committed)
cli/booey.ts        argv → client.run (one-line sugar too), plus daemon / ext / doctor
bin/booey           the linked launcher: this checkout's cli/booey.ts with the flake's node
cli/exit.ts         the CLI's one way out: exit once stdout/stderr flushed
lint/*.grit         biome GritQL rules (biome.json `overrides`); each message says the fix
scripts/check-versions.mjs  package/manifest/protocol numbers agree (wire.ts + wire.gen.js); manifest icons
scripts/gen-icons.mjs  extension/icons/icon.svg → icon-<size>.png for each size the manifest names,
                      and icon-off-<size>.png (greyed) for each toolbar size
scripts/gen-wire.mjs  daemon/wire.ts → extension/wire.gen.js (`--check`: fail when stale)
scripts/gen-spec.mjs  COMMAND_SPECS + ERRORS → the two generated blocks of docs/SPEC.md (`--check`)
scripts/gen-sdk.mjs  v5's kernel table + prelude defs → v5/client/sigs.gen.ts, the verbs' signatures
                      (`--check`; biome skips the generated file so the check sees what was written)
scripts/ax-diff.mjs  a real tab: refs whose derived name differs from Chrome's (snap --fp vs --ax)
scripts/measure-focus.mjs  headful, by hand (macOS): agent-tab liveness under focus emulation and
                      what takes focus; numbers in docs/design.md §2, re-run after a Chrome bump
tsconfig.extension.json  type-checks background.js (classic SW scripts) against wire.ts
test/integration.mjs  protocol-level end-to-end harness
test/client.mjs       drives clients/ts against the daemon
test/*.test.ts        unit tests (capture, refs, heal, create-daemon, wire-gen, events, reconcile,
                      run-parse, port, settle)
test/calibrate-fuzzy.mjs  precision/recall of heal.ts's fuzzy level on mutated pages (npm run calibrate)
test/record-capture.mjs  records real Chromium capture output → test/fixtures/capture/*.json.gz
test/pack.mjs         packs + installs the tarball, drives it from node_modules
test/bench.mjs        old-vs-new cost benchmark over any checkout; scenarios S1–S8 (fixtures in
                      test/fixtures/bench/), counted by HTTP/WS proxies, never by the code under test
test/bench-adapters.mjs  the client API per package major; scenarios call only these ops
v5/                 the v5 core, built beside v4 (design doc §17, issue #10); v4 stays the shipped path
  core/            facts.ts (the fact union), log.ts (FactLog: mark / since / until / read),
                   world.ts (the projection, one apply), queries.ts (settled, repairs: the invariant)
  daemon/          browser.ts (log + world + link), run.ts (compile, then one envelope per line: guard, mark,
                   dispatch racing a dialog, barrier, settle, receipt, repair), ops.ts (the kernel's page and
                   tab work: capture, refs, settle, the guard, query), expect.ts (expect's three kinds), server.ts,
                   guard.ts (the new-tab guard: an isolated-world listener armed for one click)
  extension/       v5's copy: forwards tab/window changes as facts, a closed chrome.* list, pause/stop;
                   popup.{html,js} for the browser's owner (state + one fix, label, Show/Stop per tab, Pause)
  lang/            the language (docs/design.md §6–§8): syntax.ts (tokens, def/fn blocks), kernel.ts
                   (every primitive's signature, result type, effect), predicate.ts (expect's three kinds),
                   expand.ts (hygienic macro expansion + every static check → the IR), ir.ts,
                   args.ts (the caller's `args` as typed literals: values never enter the text),
                   prelude.booey (the verbs, written in the language), prelude.ts
  client/          the typed SDK (docs/design.md §13): index.ts (booey() → open / tab / run / log;
                   Tab: one method per verb, typed from sigs.gen.ts, each call one /run carrying the
                   previous call's mark as `since`; `batch` several lines in one run with Pending values;
                   `hold` a lease; tagged templates bind every `${}` as an argument), sigs.gen.ts (generated)
  wire.ts          protocol 9 (gen-wire.mjs copies it into extension/wire.gen.js)
  test/            core.test.ts (facts only, no browser), sdk.test.ts (every verb's line against the
                   real compiler), sdk-types.ts (tsc only: `@ts-expect-error` on each wrong call),
                   e2e.mjs (real Chromium, part of test:e2e),
                   measure-log.mjs (by hand: the log's bytes per fact kind on request-heavy pages)
docs/SPEC.md        protocol contract (authoritative)
docs/design.md      why it is shaped this way: principles, measured numbers, sources (Chinese)
.github/workflows/  ci (checks on push) + release (tag → GH release + ext zip)
dist/               build output, gitignored, publish only
```

## Architecture notes

- **State has one owner per layer** (`daemon/state.ts`): Registry > Browser >
  Tab > Attachment. A Browser outlives its WS (`Link`, which owns only the wire
  ids in flight); a same-id reconnect swaps `browser.link`. A Tab outlives its
  attachment and keeps its handle, lane, and refs. Detached is exactly
  `tab.attachment = null` (`Tab.end`, the one way it ends). Do not add per-tab
  maps on the browser or a second cleanup path. The HTTP surface is four routes:
  `POST /run` (every command), `GET /events` (`tab=`), `GET /status`, `POST
  /shutdown`. Do not add a route for a capability: add a /run command. A thrown `BooeyError`
  becomes its status and body.
- **Attach on first use.** `Tab.cdp`, `snapshot`, `/run`, and `/events` call
  `ensureAttached` (one shared attach, the base subscription). A `not_attached`
  answer means the command never reached the page, so `Tab.cdp` re-attaches and
  retries once. Never retry after a command reached the page.
- **Reconnect is reconciled, not guessed.** `hello.attached` lists the
  extension's live debugger sessions; `planReconcile` (pure) gives keep / end /
  adopt. Keep re-installs the filter, re-reads every frame tree and the load
  state, marks a log gap, and starts the page watch over, in one `attach` round
  trip. A Browser whose link is down
  stays addressable for `BROWSER_GRACE_MS`, failing `EXT_DISCONNECTED`.
- **Tab handles** (`t<n>`) come from one daemon-wide counter: unique across
  browsers, alive as long as the tab and the daemon. A tab vanishes from a full
  tab list, a successful close, or a `no_tab` answer (`Browser.forget`); its
  handle goes with it and its commands fail `UNKNOWN_TAB`.
- **The wire is one union, `daemon/wire.ts`.** The daemon and the mock import it;
  the mock's handlers are typed `WireHandlers`, so it cannot drift. The extension
  is checked against it through JSDoc (`// @ts-check`, `tsconfig.extension.json`)
  and gets its constants and two pure functions from `wire.gen.js`, generated by
  `scripts/gen-wire.mjs`. Change the wire in `wire.ts`, then `npm run gen`. A
  function copied to the extension must stay self-contained (no imports, no other
  module names).
- **Concurrency has three levels.** Browsers run in parallel (separate
  Browsers). Tabs run in parallel (one lane per Tab). In one tab,
  exclusive commands run one at a time, but listed reads overlap. The
  classification is data in `daemon/sched.ts`: a table entry per wire command
  (scope: tab or browser lane; order: exclusive or shared), total over the
  union, and `CDP_READS` for CDP methods. A CDP command is exclusive by default.
  Add a method to `CDP_READS` only if it is a pure read with no focus, input, or
  navigation effect. Do not add a shared or global command queue.
- **`/run` is the agent path** (`daemon/run/`). `COMMAND_SPECS` is the one
  grammar table: a new command is an entry there (the type forces it), a Step
  variant in `ast.ts`, and an `EXEC` function (the type forces that too). The whole
  script is parsed and checked (the current tab statically) before anything is
  sent; a problem is 400 `BAD_SCRIPT` with line and column. The current tab is
  script-local (`-t`, `open`, `tab`); the daemon holds none between scripts. A
  failed step stops the run; the response has its status and still carries the
  whole `RunResult`. Nothing is retried after it reached the page. An action
  names its element by ref or by `--find` (`Tab.locate`: the one match of
  `matchesOf`, the rule `find` prints by; then the ref path as usual). Keep one
  matching rule; do not add a second locator syntax. The grammar also takes a
  step reference (`$N`, `$_`) there; `bindStepRefs` checks it names an earlier
  `find`, and v4 refuses it with `BAD_SCRIPT` (v5 runs it: `--find` is `find`
  then `$_`).
- **A run leases each tab it acts on** (`sched.ts`). Its first exclusive command
  on a tab takes the lane's lease until the run ends; another caller's exclusive
  CDP command is stepped over in the queue for up to `BOOEY_LEASE_WAIT_MS`
  (10s), then fails 409 `TAB_BUSY`. Shared reads from anyone still go, and the
  run's own reads of the page (`get`, the DOM probe, the trailer) are issued
  `shared` because the daemon wrote them. `attach` is never held back.
  `Page.handleJavaScriptDialog` rides the browser lane: while a dialog is open
  the input that opened it gets no answer, so an answer queued behind it on the
  tab lane would wait for itself.
- **Settle is daemon-side and event-driven** (`page/settle.ts`). The attachment's
  `PageWatch` folds base events into the main frame's load state, navigations,
  the requests in flight (`NetTracker`, numbered so a settle counts only those
  that started after its mark), and an open dialog; every event fires its
  `Pulse`. After an action: a `Page.enable` barrier (the input's answer can beat
  the `Page.frameRequestedNavigation` it caused; Playwright's
  `inputActionEpilogue`), then up to 150ms for a navigation to start only if the
  step navigates itself (`goto`, `back`, `forward`, `reload`) or the page
  requested one; its load if one did; then 100ms with no request in flight,
  capped at 5s (`--settle ms`, `--no-settle`). A plain click settles in about
  100ms. That the barrier brings the request in first, through chrome.debugger,
  the extension and the WS, is checked on real Chromium (anchor, form GET/POST,
  `location.href`, `pushState`); Chrome reports a `pushState` as a load start
  too, so a commit, not a start, makes a navigation a new document. The receipt says what happened (`navigated →`, `+N req`,
  `dom changed` from a per-document MutationObserver counter, `quiet`). An open
  dialog ends the dispatch and the settle at once. A quiet window never begins
  before the last load ended (`PageWatch.loadEnded`). `wait --idle` dates it from
  the page's own resource timing when that says the page was quiet before the
  attach, else from the attach setup's answer: requests between the attach's
  start and `Network.enable` pass unseen, so a slow attach must not count as
  quiet. Nothing polls.
- **Condition waits never poll** (`page/wait.ts`, the `WAITS` table in
  `run/exec.ts`, total over `WaitCond`). `--url` and `--response` re-check on
  the page watch's pulse. `--text`, `--gone` and `<ref>` are one page-side
  MutationObserver promise (`WAIT_FN`, sent by identity so the mock answers
  it), awaited by one shared call whose budget is the deadline. Chrome never
  answers that call once its document is gone (measured), so a main-frame
  commit re-arms it; do not wait for an error that never comes. `--response`
  looks at requests that started after the previous step began, so `click` then
  `wait --response` works even when the click's settle already saw it finish.
  A condition not met in time is 504 `WAIT_TIMEOUT`; `TIMEOUT` stays "a command
  got no answer".
- **Tab operations use `chrome.tabs`, not the debugger.** The `open`, `close`,
  `activate`, `tabs` and `tab /re/ --open` steps send `tabs.*` wire commands; a new one is a
  command in `wire.ts` and a handler in the extension's `COMMANDS` table (the
  types force both). The `tabs.*` wire commands run on the browser lane even when
  they name a tab, so a close never waits behind a hung command in that tab. A
  successful close forgets the tab at once (`Browser.forget`) and does not wait
  for the `detached` push. `activate` raises the window only with `--focus`
  (that takes the person's OS focus).
- **Chrome's error text is read once, in the extension.** `classifyChromeError`
  turns it into an `ExtErr` kind next to the API that raised it (`No tab with id`
  and `No tab with given id` → `no_tab`, attach's `already attached` →
  `debugger_busy`, the JSON of a CDP error → `cdp` with its code). The daemon maps
  kinds (`fromExtErr` in `errors.ts`); it never regexes Chrome's messages.
- **Every command carries a message id.** `Link.settle(id, …)` is the one exit path
  for a command in flight (response, timeout, detach, disconnect). The daemon
  drops a response that quotes a retired id. That is what makes it safe to give up
  on a command.
- **Browser identity** is a persistent random value. Each profile mints it in
  `chrome.storage.local` on first run. Every browser runs the same extension
  build. Per-profile storage makes the ids distinct on its own. Never put an id in
  the build: the build id is the same in every browser.
- **The daemon subscribes to events; it does not take a firehose.** Every
  attachment carries `BASE_EVENTS` (Page lifecycle and dialogs, the four Network
  request events, Target): settle, refs, dialogs, and request capture read them,
  so no subscription can leave them blind. A caller can only add extras
  (`events +console` in /run); there is no replace-all and no `nav`/`net` preset. The
  daemon owns the domains: one wire `attach` carries the compiled filter and a
  `setup` list (the `X.enable` / `X.disable` diff, and on a fresh attachment
  focus emulation, flat auto-attach, the frame tree, and the load state) that the
  extension runs in parallel, in one round trip. The extension knows no presets
  or domains; it drops an unsubscribed event before it stringifies, sends, or
  stores it. The daemon marks a tab attached before the wire `attach` goes out,
  because the setup's own events (an auto-attached frame) arrive ahead of its
  answer. Ownership is per tab, last writer wins. Do not add refcounting.
  `Runtime` stays off by default: `Runtime.evaluate` is a command and does not
  need the domain enabled.
- **The event log is per attachment** (`events.ts`): a ring, O(1) push, its
  generation from a daemon-wide counter. The cursor is `boot.gen.seq`. A cursor
  from another attachment or boot reads `reset: true`; seqs the reader missed
  (ring overwrite, or a `gap()` from a dropped link the attachment survived) read
  `truncated: true`. A gap takes a seq that is never stored, so the same
  arithmetic sees it. Never drop either flag: lost events and silence must not
  look the same. `/events?wait=` parks on the log's own `Pulse` (it outlives a
  `PageWatch`, which a gap replaces); never turn it into a poll loop.
- **L3 is the optional top layer, not the main path, and it lives in the
  client.** To read data, use `/run` (`get`, `eval`, `snap`, `net`). L3
  (`clients/ts/heal.ts`) is worth it only for a repeated action that must
  survive a redesign: `record(run)` turns a run's actions into fingerprints,
  `replay(tab, cached)` finds each element again (unique elementHash, else one
  clear fuzzy winner, else `needsInference`) and acts by ref through `/run`. The
  daemon only reports fingerprints (`snap --fp`, an action's `target`); it never
  scores, hashes, or caches one. Keep it that way. A read-only or one-shot
  consumer never imports heal.
- **The extension serializes nothing.** It answers each command as it arrives and
  quotes the id back. The daemon makes all ordering decisions.
- **A snapshot is raw CDP from the daemon, not an extension command.** The daemon
  sends `DOMSnapshot.captureSnapshot` (tab session, and each OOPIF session from
  the pool), `Page.getLayoutMetrics`, and `DOM.getFrameOwner` through `cdp`, all
  unordered reads, then builds the model and the text itself
  (`daemon/page/`). No AX tree by default: roles and names are derived in the
  daemon and checked against Chrome's AX names, on recorded fixtures
  (`test/capture.test.ts`) and live in `test:e2e` (`snap --fp` against `snap --fp
  --ax` on `test/fixtures/aria.html`, shop and twins; then `fill --find` and
  `check --find` there, and a `--find` two buttons match). `snap --ax` is the escape
  hatch: names and ARIA roles from `Accessibility.getFullAXTree`, the same refs.
  A name a real page gets wrong: `node scripts/ax-diff.mjs t4`, then add the
  pattern to `test/fixtures/aria.html`.
  OOPIFs splice under the host `DOM.getFrameOwner` names, never by URL. A
  `snap` result carries the text (and, with `--fp`, the fingerprints) only.
  Nothing is cached.
- **A ref is a backendNodeId pinned to a document, and fails closed.** An action
  resolves a ref only through the tab's `RefTable` (`page/refs.ts`): never shown
  → 404 `UNKNOWN_REF`; its frame's loaderId changed → 409 `STALE_REF`, with no
  round trip. Pins are the frame table as it stood before the capture was sent
  (plus `Page.getFrameTree`, sent ahead of each `captureSnapshot` on its session,
  for unseen frames), so a navigation racing a capture only ever yields
  `STALE_REF`. Do not pin to values read after the capture. Input is
  node-addressed (`page/input.ts`): quads, host offset for an OOPIF, then a hit
  test that must land on the element or a descendant, else 409
  `NOT_INTERACTABLE`. Never act on a position or a path; that is how an inserted
  twin drew the click before. Do not add retries after dispatch. The RefTable
  lives on the Tab: backendNodeIds outlive a debugger session (measured), so a
  ref of a document still loaded works after a re-attach or a reconnect. The
  frame table is unobserved while detached or disconnected, so it is forgotten
  then and re-read (`Page.getFrameTree`) on every attach and every keep; an entry
  an event wrote is never overwritten by an answer. Each step's
  `DOM.resolveNode` objects go in their own object group, released after it
  (`withGroup` in `run/exec.ts`).
- **Every failure is non-2xx, and goes through `ERRORS`** (`daemon/errors.ts`).
  Throw a `BooeyError(code, message)`; its status and `retriable` come from the
  table, so they cannot disagree. Chrome refusing a command is 422 `CDP_ERROR`
  (v7 answered 200 `ok:false`). Never answer a failure with a 2xx.
- **Error responses keep `error` as a plain string.** `code` and `retriable` are
  extra fields next to it. Any caller can print `json.error` and get a readable
  message. If that field became an object, a naive caller would print
  `[object Object]`. Branch on `code`, never on the message.
- **A page exception is `PAGE_ERROR` for `eval`, a success for raw `cdp`.** The
  `eval` step turns `exceptionDetails` into 422 `PAGE_ERROR`; `cdp
  Runtime.evaluate` keeps Chrome's answer as it is (the relay worked; the page
  said no).
- **The client starts the daemon; the daemon waits for the first browser.**
  `booey()` spawns `daemon/server.{ts,js}` detached when the port refuses the
  connection (`/tmp/booey-<port>.log`); the daemon writes its own pid file only
  after it binds, so a start that lost a race claims nothing. A `/run` within
  30s of the daemon's start waits up to `BOOEY_FIRST_BROWSER_MS` (20s) for a
  browser before `NO_BROWSER`, whose message says to load the extension. The
  extension's reconnect backoff caps at 5s for the same reason.
- **The client's types never reach `ws`.** `clients/ts/index.ts` imports types
  only from modules that do not import `state.ts`, `link.ts` or `create.ts`
  (`TabHandle` lives in `run/ast.ts` for this). `test/pack.mjs` walks the
  published `.d.ts` closure and fails on a `ws` import.

## Distribution

The package is `@wuwe1/booey`, from `github.com/wuwe1/booey`. A consumer can also
install the git tag directly; `prepare` builds it on install. So the npm registry
is optional.

- **The package version and the protocol version are independent.** The package
  uses normal semver (1.0.0 is the first release). `PROTOCOL_VERSION` is a wire
  number; it moves only when the wire moves. `package.json` →
  `booey.protocolVersion` states which protocol a release speaks.
  `scripts/check-versions.mjs` checks it against `daemon/wire.ts` and its
  generated copy `extension/wire.gen.js`, and checks package.json against
  `extension/manifest.json`. It runs first in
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
  gives up for good, and the symptom is "nothing happens". The toolbar button
  says it too (`showLink` in background.js): grey while no daemon is connected,
  grey with a red "!" after a `4000`, the title saying what to do.
- To release: bump both versions, run `npm run check`, tag `v<version>`, and push.
  `.github/workflows/release.yml` builds the GH release. The npm publish is gated
  on the repo variable `NPM_PUBLISH`.

## Testing

`npm test` runs two suites in order. Expect `PASS=261` (protocol) and `PASS=69`
(client), both with `FAIL=0` and exit 0.
`npm run test:pack` is separate (`PASS=20`) because it builds a tarball — see
Distribution. It also checks that the client's published `.d.ts` closure (heal
included) never imports `ws`, that `@wuwe1/booey/heal` imports, and that `booey run` from node_modules on a free port starts the
packaged daemon and runs once a browser joins. `npm run test:unit` runs the
pure-function unit tests (117, v5's 31 among them, and among
them heal.ts against a scripted tab (an exact replay, a fuzzy one that migrates,
twins and a failed step that stop, an element a previous step brought in), the
event-log cursors and the long-poll `readEvents`, `planReconcile`, `wait --idle`'s quiet
window (not before the last load ends, not from the attach's start), and the /run grammar: every
`COMMAND_SPECS` example round-trips script → steps → script and through JSON,
parse errors carry line and column, a renamed flag (`--max`, now `--chars`)
names its new spelling, an action takes a ref or `--find` (never both, `--find`
first), a step reference (`$N`, `$_` written as its number) names an earlier
`find` or the script is `BAD_SCRIPT`, and `wait` / `net` take one shape each; the
generated `wire.gen.js` is loaded in a vm and checked against `wire.ts`). The
capture tests run on real Chromium output recorded into `test/fixtures/capture`
(`node test/record-capture.mjs` re-records them; the mock's capture answers are
checked against that shape).
`npm run test:e2e` then runs `v5/test/e2e.mjs` (`PASS=130`, scripts in the new language: open in an agent window
that leaves the person's window alone, snap, click receipts, `expect text` (held at once, held
after N ms, 422 `EXPECT_FAILED` saying what and how long), `expect response` already in the
window since the click's mark (a window from the expect itself fails it), `expect no request`,
`query requests`, `gettext` and a value expect, a def in the script, `find` then `click $_`,
`click --find` naming its ref, `AMBIGUOUS_MATCH` for a `$1` or a `--find` that matched two
(an `onlyRef` that takes the first fails both), `NO_MATCH`; on a form page fill, `type $_`
(appended at the caret's end), select, check twice (the second skips its click by `--unless`; an
ignored `--unless` fails it), uncheck, hover, press,
scroll, with no repair, and Enter on a focused `target=_blank` link opened behind (a press
with no guard fails it and the no-repair check), a `target=_blank` click
opened behind by the new-tab guard with no focus or activation fact (a guard that never arms
fails four checks: the page's tab comes to the front and the agent window takes focus), a link
the page handles itself left alone, a file input that opens no dialog, STALE_REF, the fact log and its long-poll, the popup's state and tab list,
`BAD_SCRIPT` naming every line, its Stop ending a run's expect at once with 409 `STOPPED`, pause →
423 `PAUSED` and resume; and the measured Chrome behaviours ported from v4: `cdp Bogus.enable` is
422 `CDP_ERROR` with Chrome's reason, an inserted identical twin leaves its ref on the original,
a button below the fold, a covered element 409 `NOT_INTERACTABLE` naming the cover, a ref of the
same document after a detach (resolving before the attach fails it), a session attached behind
the worker's back taken back, a service-worker restart that keeps the attachment and its refs,
`PAGE_ERROR` vs raw `cdp`, every way a click navigates reported, a plain click with no 150ms
grace, an alert ending the click at once and `accept`, `expect` text / not text / hidden /
across a navigation / `visible` / `value` on an input event, `query requests --bodies` and an
earlier document's dropped bodies, `cdp --frame` and a frame-ref click in a cross-site frame,
derived names equal to Chrome's AX names, `--find` on aria.html, `ANSWERS_DURING_DIALOG`
measured, and the toolbar button's three looks; and the SDK's wire (docs/design.md §13): `args`
bound as values (a quote, a newline and a `#` stay text), each line's `value`, an argument as a
flag's value and in a predicate, a `lib` def and its no-shadowing, `since` carrying the event
window across calls (and without it the response is not in the window), 409 `DAEMON_RESTARTED`
and `/log`'s `reset` for another process's cursor, a lease held across runs (another caller waits,
then 409 `TAB_BUSY`; goes once released; 404 `UNKNOWN_LEASE` after; a TTL that ends an unused
one), and a caller that went away stopping the run at the next line. A lease released at each
run's end fails the `TAB_BUSY` check; no line-boundary cancel fails the last. Then the SDK on the
same daemon: open, `find` as `Ref` objects, a read, a tagged template whose value carries a quote,
`--find` and a newline, an expect in the next call that still sees the click's response (an SDK
that sends no `since` fails it), a `batch` handing back named values, `call` with arguments,
`query`, a `BooeyError` with code, status and run, `hold` keeping another caller out until its
function ends, and `log()` yielding the next fact. The `Page.enable` barrier has no check with
teeth on real Chrome (issue #12).
Before that it drives real headless Chromium with the repo's extension
(`PASS=84`). The Chromium is the build of the pinned `playwright-core`
(devDependency, exact version; `chromium.executablePath()`, `BOOEY_CHROME`
overrides), so the browser moves only when package-lock moves. CI's `e2e` job
runs it on every push, and dependabot proposes a `playwright-core` bump weekly:
each bump is a Chrome upgrade checked against what the code holds as measured.
It reads the toolbar button (connected; each of `showLink`'s three looks
loads its icons, badge and title) and, after everything else, stops the daemon
and sees the button turn grey. Before that, in a tab of its own, it measures `ANSWERS_DURING_DIALOG` ("dialog probe"): with an alert open, each
candidate method goes through the extension's session past the `DIALOG_OPEN`
guard, and the set that answers within 1.5s must equal the table (the failure
prints the set to paste). It runs /run against the bench shop page served locally: open,
snap, a click whose receipt says `dom changed`, `get text`, a click that waits
for its five requests, `goto` and a link click that report `navigated →`, eval
throwing 422 `PAGE_ERROR` while raw `cdp Runtime.evaluate` keeps
`exceptionDetails`, an alert that ends the click at once and `dialog accept`,
`wait --idle` answering at once on a quiet page and timing out on one that fetches
back to back (504 `WAIT_TIMEOUT`); `wait --text` for text added 300ms later, `wait --gone`,
`display:none` text that never counts, `wait --text` found in the next document
after a script navigation (Chrome refuses the old call "Execution context was
destroyed" about half the time, and never answers it after `Page.navigate`),
`wait <ref>` for an element made visible again, `wait --response` after a
click with its JSON body, `net --bodies` (this document's five bodies; an
earlier document's say "no body"), `net body`, and the v4 client's `do()` of a
`wait --text` (resolves, and throws 504 `WAIT_TIMEOUT`); on bench S8's fixture,
`cdp --frame` evaluating in the cross-site frame and seeing the frame-ref click.
(Playwright, the harness's own CDP client, dismisses every dialog nobody listens
for, so the test adds an empty listener.) It stops the extension's service worker
(`ServiceWorker.stopWorker`) and asserts that the new worker finds its debugger
session again, the daemon keeps the attachment, its cursor (truncated, not
reset), and a ref, and events flow again; that an attach Chrome answers "already
attached" for our own session succeeds; and that a ref works after a detach and
an auto re-attach. Chrome's refusal of a CDP method is 422 `CDP_ERROR` with its reason
parsed out of Chrome's JSON error text, a ref still clicks
its button after an identical twin goes in above it, heal.ts on a real page
(identical twins: `replay` stops with `needsInference` and clicks neither; a
cached click after a redesign under new wrappers with churned classes and a
look-alike promo heals, says `migrated`, and the live region shows its effect), a
button below the fold, fill, a covered element (`NOT_INTERACTABLE`), a ref across a navigation (`STALE_REF`),
a click in a background tab, `activate` making it the window's one active tab in
Chrome and in `tabs`, and live-region text. Under Playwright a background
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
a cross-site iframe) pass since actions take refs. The v3 adapter speaks both v3
action shapes (by index while snapshots were cached, by ref since), so `--root`
can still compare those checkouts on S1–S6. A checkout whose client no longer
exports `collectNetRecords` has the daemon's waits: its S3 capture is one `/run`
(the trigger, `wait --response`, `wait --idle`, `net --bodies`). The `wait
--response` matters: idle alone answers at once when the trigger's request
starts late, as the mock's does (its burst lands 200ms after the attach).

`test/integration.mjs` spawns the real daemon and two mock-ext processes. It
asserts multi-browser addressing (by id, by label, and by tab handle with no
selector), attach on first use and the one retry on `not_attached`, the error
codes (400 ambiguous, 404 unknown, 404 `UNKNOWN_TAB` with no zero-filled body,
422 `CDP_ERROR`, 409 `DEBUGGER_BUSY` with no half-attached tab left), that no
response in the whole suite is a 2xx
with `ok:false`, that a v7-shaped hello is closed with 4000, event-cache
isolation, the three
concurrency levels, response pairing across a give-up, detach-cancels-inflight,
event subscription and filtering, the `/events` cursor (`reset` across a
re-attach or another boot, `truncated` on overwrite), the `/events?wait=`
long-poll (three reads each answer within 20ms of the event, an unmatched
filter answers empty when the wait runs out), the tab operations (open,
activate and `*active` in `tabs`, close, 404 `UNKNOWN_TAB`), that every removed
route (v7's and the v3 L3 one) is 404 `NOT_FOUND`, an action's `target` fingerprint and the parsed
`step` on its outcome, `snap --ax` taking names from the AX tree (the mock's
carry " (ax)") with the same refs, `find` counting the matches its budget
cut, `click --find` (one match acts and names its ref; none 404 `NO_MATCH`;
several 400 `AMBIGUOUS_MATCH` listing refs that then work), `snap --fp` listing every ref (an OOPIF's too) past a cut
text, and those refs resolving, `cdp --frame` in the fake OOPIF's session (404
for a frame never seen or detached), reconnect (WS drop with the worker alive
keeps the attachment, refs, and cursor with `truncated`; a navigation during the
drop makes the ref `STALE_REF`; a worker restart with the session kept re-pushes
the filter; one with the session lost or not found ends the attachment, and the
next use re-attaches with `reset`; a browser whose link is down is 503
`EXT_DISCONNECTED`), released object groups, refs failing closed (inserted
twin, never shown, node gone, navigated, covered, a navigating click mid-batch, a
frame ref), a fresh attach holding the frame its own auto-attach announced,
the base subscription (always on; extras added and removed; the old presets
400), /run (`BAD_SCRIPT` with every line and column and nothing sent, counted by
`Test.received`; a step reference refused as v5-only; the static current-tab check; JSON steps through the same
table; `PAGE_ERROR` vs raw `cdp`; a failed step's status, transcript, skipped
lines and trailer; settle receipts `quiet`, `+2 req`, `dom changed`,
`navigated →` with the next step `STALE_REF`; the lease; `DIALOG_OPEN` at once
for get, eval, cdp and click while a dialog is open, then `dialog dismiss`;
`wait --text` / `--gone` / `<ref>` resolving when the mock's page changes,
`--text` re-arming across a navigation, `WAIT_TIMEOUT` with its message,
`--url`, a stale `<ref>`, `--response` after a click and as a first step;
`net` lines, bodies, `net body`, 404 for an unknown id, and its visible cut; `tab /re/` and
`AMBIGUOUS_TAB`; open and close; `events +x -x`; a re-armed wait that lets go of
the old document's call), a frame whose session detached leaving the snapshot,
the CLI (`booey run` exits 1 on a failed step, 2 on `BAD_SCRIPT` printed once;
the one-line sugar, its quoting, `--json`, a 200KB `--json` result read whole
through a pipe), and same-id reconnect.

`test/client.mjs` drives `clients/ts` against the daemon and one mock browser
(then two): `run` (failures as data, `BAD_SCRIPT` and an unknown starting tab
thrown), `tab` by handle and by regex (and `{open}`), `open`, `tabs`, `status`,
`do` (typed result; a failed step throws `BooeyError` with the step's code,
status, `retriable` and run), `eval` (function with args, expression,
`PAGE_ERROR`), `snap` (cut, scope 404, `new`, a cross-site frame), `capture`
(only responses that started after the call), `events()` (a `truncated` gap
first over an overflowed ring, parks until the next event, a `reset` gap for
another boot's cursor), `activate()`, L3 heal (`record`, also of a `click --find`; an exact `replay`; a
replay after the mock's `redesign` page heals, says `migrated`, and the migrated
cache then hits exactly; twins stop with `needsInference`), `AMBIGUOUS_BROWSER`, and the
daemon process: `UNREACHABLE` with `autoStart: false`, auto-start on a free port
(the daemon's own pid file, `NO_BROWSER` with the fix after
`BOOEY_FIRST_BROWSER_MS`, then the browser that joins), reuse by a second client
(same boot, same pid, one "daemon up" in the log), and `/shutdown` taking the
pid file with it.

The daemon under test uses `BOOEY_CMD_TIMEOUT_MS=500` (give-up path),
`BOOEY_EVENT_CACHE_CAP=4` (ring truncation), `BOOEY_ACTIONABLE_MS=200` (the
covered-element wait) and `BOOEY_LEASE_WAIT_MS=1000` (`TAB_BUSY`), so all four
are reachable in the suite.
The timing assertions have teeth, checked by mutation: an empty `CDP_READS` fails
"intra-tab reads overlap"; positional response pairing fails "next command gets
its OWN answer"; a `matchesFilter` that passes everything (the filter the mock
imports and the extension gets generated) fails "unsubscribed method never
crosses the wire"; putting `tabs.close` on the tab lane in `sched.ts` fails
"close does not queue behind the tab's wedged command"; dropping `forget`
from `closeTab` fails "a closed tab leaves the attached list at once"; a
`planReconcile` that always adopts, or always ends, fails the reconnect checks;
a cursor without its generation fails "a cursor from before a re-attach reads
reset"; no `gap()` on a kept attachment fails "reports the gap as truncated";
keeping the frame table across a drop fails "a navigation while the link was
down: the ref is STALE_REF"; a keep that re-installs no filter fails "the filter
is installed again"; no retry on `not_attached` fails "re-attaches and runs
once"; no object-group release fails "each action releases the page objects";
clearing the refs when an attachment ends fails "a ref of the same document
still clicks"; dropping a browser at once on link loss fails "503
EXT_DISCONNECTED, not 404". On real Chromium, removing the extension's startup
probe fails "the daemon kept the attachment", and removing the attach-time
adoption too makes every command after a worker restart 409 `DEBUGGER_BUSY`;
marking a
tab attached only after the wire `attach` answers fails "a fresh attach with
sessions holds the frame its own setup announced"; answering a CDP refusal with a
200 `ok:false` fails "422 CDP_ERROR" and the no-`ok:false` sweep; a hand edit
to `wire.gen.js` fails `gen:check`; dropping `Network.getCookies` from
`ANSWERS_DURING_DIALOG` and adding `Runtime.evaluate` fails "what Chrome answers
while an alert is open is ANSWERS_DURING_DIALOG"; a missing `icon-off-32.png` fails "each link
state's icons load"; no `setLink("down")` on a close fails "when the daemon goes
away, the toolbar button says so"; a `nameOf` that ignores
`aria-label` fails "contract: derived names equal Chrome's AX names" and lists
each element with both names; no `Page.enable` barrier in
`act` fails "a click whose navigation starts 120ms later: navigated →, seen
through the barrier"; a `find` receipt that counts only the
lines shown fails "find counts every match"; a `locate` that remembers no
candidate fails "...and those refs work in the next run"; a `record` that keeps
`--find` fails "record of a click --find keeps neither"; a grace on every action fails "a click that requested no
navigation pays no 150ms grace"; dropping the loaderId check fails "a ref from before a
navigation is 409 STALE_REF"; skipping the hit test fails "a covered element is
409 NOT_INTERACTABLE"; clicking where the snapshot saw the element (by position)
fails "an identical twin inserted before the target: the original is clicked";
resolving refs no snapshot showed fails "a ref no snapshot showed is 404
UNKNOWN_REF"; no lease (`leasedAway` always false) fails "another run's click
waits for the holder to end" and `TAB_BUSY`; a lease that holds back reads too
fails "another run's read overlaps the holder"; skipping the static current-tab
check fails "BAD_SCRIPT before anything runs" and "still nothing sent"; dropping
the `exceptionDetails` check in `eval` fails the `PAGE_ERROR` checks; no
`DIALOG_OPEN` guard in `Tab.cdp` fails the four "dialog open" checks (each waits
out the 500ms timeout); an `act` that counts an already-open dialog as "the
click opened one" fails "a click (it never lands, so it is no ✓)"; a
`readEvents` that re-reads on a 100ms interval instead of the log's pulse fails
"long-poll: answered <= 20ms after the event landed" (about 50ms each); no
re-arm on a main-frame commit fails "wait --text re-arms in the new document"
(it times out at 2000ms); rethrowing every CDP refusal of the page-side call
fails "...also when Chrome refuses the old call" (422); `wait --response`
looking from the attach instead of
the previous step fails "as a first step waits for a new one" (answered at 1ms
with an old response); a page-side wait that keeps its call in flight after a
re-arm fails "a re-armed wait lets go of the old document's call" (3005ms); a
`detachedFromTarget` that evicts nothing fails "a frame whose session detached
leaves the snapshot"; a CLI that calls `process.exit` right after printing
(macOS pipes take writes asynchronously) fails "CLI --json output past a pipe's
64KB buffer arrives whole", and `lint/no-process-exit.grit` refuses it in `cli/`. In the client suite, dropping the `truncated` or the
`reset` marker from `events()` fails its gap checks; in the pack suite, a client
that exports a type from `state.ts` fails "the client's .d.ts closure never
imports ws". Keep them that way. An assertion that passes under the bug it names is worse than none.

Mock-ext test hooks: a method with a numeric `params.ms` answers after that
delay, but it does not change what it answers. So a test can time a real method
with its real ordered/unordered class. `Test.noReply` never answers.
`Test.detach` pushes `detached` and never answers. `tabs.close` answers first,
then pushes `detached` (50ms) and the tab list (150ms, the extension's debounce),
the worst order Chrome allows. `tabs.activate` makes that tab the only active
one and pushes the list 150ms later. Like Chrome, a command to a tab without our
session answers "Debugger is not attached", and one to an unknown tab "No tab
with given id N."; the mock keeps Chrome's sessions (`held`) apart from the
worker's memory (`attached`, the filters). `Test.loseDebugger` drops the session
with no push; `Test.reconnect {mode: ws|sw|sw-unprobed|debugger, navigate?}`
drops the WS and says hello again with what that mode leaves behind;
`Test.objects` counts unreleased `DOM.resolveNode` objects; `Test.received`
counts the commands that arrived since its last call (a probe sent as a run
also counts that run's trailer read, which lands after it). `Test.dialog {type,
message}` opens a JS dialog: like Chrome, the tab's own session then answers only
its own measured browser-side list (not the daemon's table), and the rest wait
until `Page.handleJavaScriptDialog`, `Page.navigate` or `Page.reload` closes it.
A page-side wait (`WAIT_FN`, answered by identity on the button model) resolves
when `Test.page` / `Test.insertTwin` / `Test.cover` makes it hold; a navigation
leaves it unanswered, and `Test.navigate {fromPage: true}` refuses it "Execution
context was destroyed." before the commit event (Chrome does both). The fetch
button's requests answer `responseReceived` (200) before `loadingFinished`. The
mock's handlers are typed by `WireHandlers` (`daemon/wire.ts`), it runs the same
`matchesFilter` as the real extension (or the filter tests assert nothing), and
it classifies its errors with the same `classifyChromeError`, on the text Chrome
would give. It runs an `attach`'s setup calls at once, like the extension, and
announces the fake OOPIF on `Target.setAutoAttach` before that call answers, as
Chrome does. `Bogus.enable` and `Target.enable` answer `-32601`; `Test.devtools`
makes the tab's next attach fail "already attached" with a session that is not
ours. It re-emits its
event burst on every `attach` (a subscription change is one), so a test can
advance the `/events` cursor without a reattach. Its main frame is a small button model
(`PAGES`): `Test.page` swaps it with no event (buttons that leave become detached
nodes), `Test.navigate` is a new document (new loaderId, `Page.frameNavigated`)
that reuses the old backendNodeIds as a new renderer would (`{tab}` navigates
another tab, so a test can send it on a free lane), `Test.insertTwin`
inserts an identical button with a new id (a navigation, `Test.navigate`, a
navigating button 20ms after its click, or `Page.navigate`, pushes Chrome's
sequence: `frameStartedLoading`, `frameNavigated`, then DOMContentLoaded, load
and `frameStoppedLoading`), `PAGES.settle` has a button that does nothing, one
that starts two requests (80ms each), one that changes the DOM (the
`PAGE_EXPR` counter the mock answers), and one that navigates 120ms after its
click (a navigating click's `Page.frameRequestedNavigation` goes out only just
before the tab's next answer, the way Chrome can let it trail the input's), `PAGES.redesign` rebuilds the add-cart
button as a new node with a churned class beside a promo (heal's fuzzy level), `Test.cover` lays `div#cookie-banner`
over the add-cart button, and `Test.clicks` reports what a click hit and what
text was inserted. The `DOM.*` methods answer by backendNodeId in Chrome's shapes
and with Chrome's errors (quads in viewport coordinates, a hit test in document
coordinates, `scrollIntoViewIfNeeded` scrolls; a detached node has no quads and
refuses `scrollIntoViewIfNeeded`); `PAGES.far` sits below the fold;
`Runtime.callFunctionOn` answers each `PAGE_FN` by identity.
`Accessibility.getFullAXTree` answers from the same model, each button's or
input's name plus " (ax)" so a test can tell the two sources apart.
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
- **A protocol change is a four-file edit.** Bump `PROTOCOL_VERSION` in
  `daemon/wire.ts` and run `npm run gen` (the mock imports it; the extension
  reads `wire.gen.js`). Bump `booey.protocolVersion` in `package.json`. Bump the
  package version and the `extension/manifest.json` version together when you
  release (semver, independent of the wire number). Then update `docs/SPEC.md`.
  `version:check` and `gen:check` catch every number but SPEC's. A daemon and an
  extension on different versions do not talk.
- **Keep `docs/SPEC.md` in sync** with any change to the WS messages, the HTTP
  endpoints, the error codes, or the addressing. It is the contract other code is
  written against. Drift is a real defect.
- **Two docs, two jobs. Do not merge them and do not duplicate across them.**
  `docs/SPEC.md` is normative and present-tense: what the wire, the endpoints, and
  the error codes are, in English. `docs/design.md` is the reasoning: why this
  shape, with the measured numbers and the sources, in Chinese. Neither keeps a
  history: when the design changes, rewrite the doc to say what is true now. The
  superseded reasoning lives in git, not in the doc.
- **LLM 推理与动作缓存是调用方的**（docs/design.md §1、§9）。daemon 提供快照、按 ref
  执行和指纹（`snap --fp`、动作的 `target`）；愈合在客户端的 `clients/ts/heal.ts`
  （`replay` / `record`），不内置 LLM、不内置 `key → CachedAction[]` 缓存 KV——调用方
  自己存、命中就重放、`needsInference` 时用自己的 LLM 重新推理、`record` 后写回。别把
  这几层拖回 daemon。
- **Every measured Chrome behavior has three things**: one owner in the code
  (a table or a function, written once), a check on real Chromium in
  `test:e2e` that fails when Chrome changes, and an escape hatch for the caller
  (`cdp`, `eval`, a flag). A constant that says "measured" without the second is
  how it rots silently: CI runs e2e on every push, and a `playwright-core` bump
  is a Chrome upgrade.
- Match the style of the code around you (small functions, early returns, the
  same comment density).

## Gotchas

- **Commands attach on first use, with the base events.** Requests are recorded
  from the attach on, so attach (any use does) before the traffic you want to
  see. Extras (`console`, `dom`, `ws`) are not retroactive either. Reading
  `/events` of an unattached tab attaches it; `tabs` and `/status` never do.
- **An exclusive command waits for its lane to drain**, a long page-side wait
  included (`wait --text` holds a shared call for up to its timeout). Another
  caller's click on that tab waits behind it. In tests, send mock hooks on
  another tab's lane (`Test.page` is global; `Test.navigate {tab}`).
- **A ref works only after a snapshot showed it, in that document.** A ref from
  before a navigation is `STALE_REF`. Across a detach and a new attach, or a
  reconnect, it works again while its document is still loaded. Re-snapshot;
  never store refs in a cache (store the fingerprint: heal.ts `record`).
- **`Page.frameNavigated` is in every subscription** (`BASE_EVENTS`): the ref
  table depends on it. An OOPIF's navigations arrive only on its own session, so
  the daemon sends that session `Page.enable` when it attaches.
- **An open JS dialog blocks the page.** Chrome answers only browser-process
  commands until it closes (`ANSWERS_DURING_DIALOG` in `sched.ts`, measured;
  `Runtime.*`, `DOM.*`, `Network.getResponseBody`, the enables all hang).
  `Tab.cdp` refuses the rest at once with 409 `DIALOG_OPEN` while
  `PageWatch.dialog` is set, the daemon skips its own probes, and a run answers
  it with `dialog accept|dismiss` (browser lane). A second CDP client (DevTools,
  Playwright) may answer it first; then Chrome says "No dialog is showing".
- **A request already in flight when the attach turns Network on is unseen**
  until it ends. Settle and `wait --idle` cannot count it, and `net` never lists
  it. Attach (any use does) before the traffic you want to wait for.
- **A navigation drops the old document's response bodies.** `net` lists every
  request since the attach, but `Network.getResponseBody` for one from an
  earlier document answers "No resource with given identifier found"; the step
  prints `(no body: ...)` for it instead of going silent.
- **A detach drops the response-body buffer.** Network is a base event, so a
  subscription change never disables it, but `detach` does. Fetch the bodies
  first.
- **`hello` must carry a non-empty `browser`, the current `version`, and
  `attached`.** If the first two are wrong,
  the daemon closes with `4000` and the extension stops reconnecting for good.
  The hello keeps v7's `type`/`version` names so an old daemon or extension still
  gets a clean 4000; do not rename them.
- **"Another debugger is already attached" means our own session** (measured: a
  second `chrome.debugger.attach` from the same extension gets it; a Playwright
  CDP client on the tab does not block an attach). It happens after a service
  worker restart: Chrome keeps the extension's sessions, their domains, and their
  events, but the worker's `attachedTabs` and filters are gone. The extension
  probes (`ownsSession`: a `sendCommand` reaches only a session it owns) on
  worker start (`findOwnSessions`, reported in `hello.attached` with
  `filter: null`) and on that attach error (adopt, else `DEBUGGER_BUSY`). Do not
  turn "already attached" back into a plain refusal: on real Chromium every
  command after a worker restart then fails 409.
- **`chrome.debugger.getTargets()` marks a tab attached whoever holds it**
  (Playwright included). Only the probe tells ours.
- **`Target` has no `enable` method** (`-32601`). Its events come from
  `setAutoAttach`. `NO_ENABLE_DOMAINS` (`daemon/config.ts`, `domainsOf`) keeps it
  out of every setup, so it lands in neither `enabled` nor `failed`. The mock rejects `Target.enable` for the same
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
  `Target.setAutoAttach{flatten:true}` and a `sessionId` on the command. The
  daemon does both; raw CDP reaches such a frame with `cdp --frame f1`. Key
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
