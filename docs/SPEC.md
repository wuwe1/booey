# Booey SPEC (protocol v8)

This is the contract between the three segments: daemon, extension, and CLI. It
covers only the contract — the message schema, the HTTP endpoints, the error
codes, and the addressing. The design rationale and the history live in the git
log. The prose is Simplified Technical English; keep it that way.

```
caller (CLI / agent) ──HTTP──▶ daemon ──WS──▶ ext ──chrome.debugger──▶ tab
```

| segment | protocol |
|---|---|
| CLI ↔ daemon | HTTP (synchronous) |
| daemon ↔ ext | WebSocket (JSON) |
| ext ↔ tab | chrome.debugger |

## Concurrency model

```
between browsers   parallel   separate Browsers
between tabs       parallel   separate lanes
within one tab     mixed      ordered commands serialize,
                              listed reads overlap up to 8
```

Scheduling is data, in `daemon/sched.ts`. Each wire command has an entry with a
**scope** (the tab's lane, or the browser's lane) and an **order** (exclusive or
shared). The table is total over the wire's commands, so a new command without an
entry does not compile.

A CDP command is exclusive (ordered) by default. It is shared (unordered) only
when its method is in `CDP_READS`. An exclusive command holds its tab alone: it
waits until the lane is empty, and no command starts behind it until it answers.
This covers every command that can conflict in a tab: input dispatch, navigation,
focus, and dialogs. `CDP_READS` holds pure reads (`Accessibility.*`,
`DOMSnapshot.captureSnapshot`, `DOM.get*`, `Page.captureScreenshot`, and so on).
A snapshot sends one capture per renderer at once, and to serialize those reads
would cost one full relay round-trip each. `attach` and `detach` are exclusive on
the tab's lane. The `tabs.*` commands are shared on the browser's lane, and so
is `Page.handleJavaScriptDialog`: while a JS dialog is open, the input that
opened it gets no answer until the dialog closes, so an answer queued behind
that input on the tab's lane would wait for itself.

**An open dialog blocks the page.** While a JS dialog is open on the main
frame, Chrome answers only the commands it handles in the browser process
(`ANSWERS_DURING_DIALOG` in `daemon/sched.ts`, measured: `Page.handleJavaScriptDialog`,
`Page.navigate`, `Page.reload`, `Page.getNavigationHistory`,
`Page.navigateToHistoryEntry`, `Page.bringToFront`, `Network.getCookies`,
`Input.dispatchKeyEvent`, `Input.dispatchMouseEvent`). Anything else on the tab's
own session (`Runtime.*`, `DOM.*`, `DOMSnapshot`, `Page.captureScreenshot`,
`Network.getResponseBody`, every `X.enable`, ...) gets no answer until the dialog
closes, so the daemon refuses it at once with 409 `DIALOG_OPEN`, naming the
dialog's type and message, instead of letting it wait out the command timeout.
This holds for `/run` steps and `/send` alike. Answer the dialog (`dialog
accept|dismiss`; `goto` and `reload` dismiss it) and retry. Commands on an
out-of-process frame's session are not blocked.

`POST /send` accepts `"ordered": true|false` to override the class for one
command. The daemon's own page reads in `/run` (`get`, the settle probe, the
trailer) run shared.

**Leases.** A `/run` holds each tab it acts on: its first exclusive command on a
tab takes that lane's lease, and the run keeps it until it ends. While a lease is
held, another caller's exclusive CDP command waits in the queue (commands behind
it may pass) for up to `BOOEY_LEASE_WAIT_MS` (default 10000), then fails 409
`TAB_BUSY` (retriable). Shared reads from anyone still run between the holder's
commands, and `attach` is never held back. So no other caller's action lands
between a run's click and its next step, and there is still no global queue.

## Event subscriptions

Every attachment carries the **base events** (`BASE_EVENTS` in
`daemon/config.ts`), whatever a caller asks for:

```
Page.frameStartedLoading  Page.frameNavigated  Page.navigatedWithinDocument
Page.domContentEventFired Page.loadEventFired  Page.frameStoppedLoading
Page.javascriptDialogOpening  Page.javascriptDialogClosed
Network.requestWillBeSent Network.responseReceived
Network.loadingFinished   Network.loadingFailed
Target.attachedToTarget   Target.detachedFromTarget  Target.targetInfoChanged
```

Settle, refs (a ref is pinned to its frame's document, and `Page.frameNavigated`
is how the daemon learns the document changed), dialogs, and request capture read
them, so no subscription can leave them blind. A command that needs the debugger
attaches the tab on first use with the base. Requests are recorded from the
attach on; nothing is retroactive. `Network.dataReceived` is left out on purpose:
it fires per data chunk, it is the largest single source of event volume, and
nothing reads it.

A caller can only **add** extras: `events +console` in `/run`, or the `events`
list of `/attach` and `/events/subscribe` (the extras in force; the base stays).
A **selector** is `Domain.method` or `Domain.*`, or one of these presets
(`EVENT_PRESETS`):

| preset | selectors |
|---|---|
| `console` | `Runtime.consoleAPICalled` `Runtime.exceptionThrown` |
| `dom` | `DOM.documentUpdated` |
| `ws` | `Network.webSocketCreated` `Network.webSocketClosed` `Network.webSocketFrameReceived` `Network.webSocketFrameSent` |

There is no `nav`, `net`, or `targets` preset any more (a 400). `Runtime` is off
unless asked for: it exists to deliver console events, and `Runtime.evaluate`
does not need the domain enabled.

The selector list drives two things, and the daemon owns both:

| | derived from | controls | sent as |
|---|---|---|---|
| **domains to enable** | the `Domain` part of every selector | what Chrome generates at all | `X.enable` / `X.disable` calls in `attach.setup` |
| **methods to forward** | the whole selector | what crosses the ext → daemon wire | the compiled `attach.filter` |

The extension knows no presets, selectors, or domains. It runs the compiled filter
(`matchesFilter`, generated from `daemon/wire.ts`) before it stringifies, sends,
or stores an event. An event that nobody subscribed to costs one filter lookup and
nothing more. Every fresh attachment also turns on flat auto-attach, so
out-of-process frames become sessions (see Sessions).

**Ownership is per tab, last writer wins.** There is no refcounting. A tab
already has one owner for focus, navigation, and dialogs, and the daemon is the
only event subscriber. (The popup is a status panel, not a consumer.) On the
wire a change is another `attach` for the attached tab: the new filter, plus a
setup that enables the domains the new list adds and disables the ones it drops.
`/run`'s `events -x` removes an extra; removing a base event is a 400
`BAD_SCRIPT`.

**Validation.** A malformed selector or an unknown preset is a 400. Only the
browser can catch a well-formed selector that names a domain that does not exist
(`Netwrok.*`). So a refused `Domain.enable` in the setup comes back in
`result.failed`. A typo'd domain must not become a subscription that silently
matches nothing.

## Settle

There is no page revision. Waiting for the page is decided in the daemon, from
the base events, with no polling. The attachment's page watch folds them into
the main frame's load state, its navigations, the requests in flight (WebSocket
and EventSource excluded; a new main-frame document retires the old one's), and
an open dialog.

**After an action** (`click`, `fill`, `goto`, ... unless `--no-settle`): wait up
to 150ms for a main-frame navigation to start; if one did, wait for its load;
then wait until no request that started after the action has been in flight for
100ms. All within 5000ms (`--settle ms`); running out is a fact (`quiet: false`,
"still busy at the 5000ms cap"), not a failure. An open dialog ends the settle at
once. The receipt states the outcome:

```
SettleReceipt { navigated: {url, sameDocument} | null, requests, dialog, quiet, ms }
ActReceipt    { target?: {ref, tag, role, name}, settle: SettleReceipt | null, dom: boolean | null }
```

`dom` comes from one MutationObserver counter per document, read before and
after the action (null when unknown or when the action navigated).

**`wait --idle`**: no load in progress and no request in flight for 100ms. The
window may have begun before the call: the tab is watched from the attach on,
and the attach reads the page's resource timing, so a page whose last request
ended before the attach is idle at once (unless the timing buffer is full). A
wait that runs out is 504 `WAIT_TIMEOUT`.

These are browser-process events, so a throttled background tab does not stall
them.

```
GET /page?browser=<>&tabId=N  → { tabId, handle, attached, events, url }
```

`/page` reads state the daemon holds and never attaches the tab.

## Multi-browser model

One daemon serves many browsers at once. Every browser runs the same extension
build. On first run, each profile mints a persistent random **`browserId`** in
`chrome.storage.local`, so per-profile storage makes the ids distinct on its own.
A browser may also carry a user-set **`label`**. Both travel in `hello`.

- **State follows what it models** (`daemon/state.ts`): Registry > Browser > Tab
  > Attachment. A **Browser** outlives its WS connection (a **Link**, which owns
  only the commands in flight). A **Tab** outlives its attachment: it keeps its
  handle, its lane, and its refs. An **Attachment** holds what exists only
  while the debugger is attached: the subscription, the enabled domains, the
  event log, the page watch (settle), and the out-of-process sessions. Detached is exactly
  "no attachment".
- **No shared queue across browsers.** Each browser schedules on its own lanes.
- **Addressing.** A caller selects a target with a `browser` value: its
  `browserId` or its `label`. If the caller omits it, the daemon auto-selects when
  exactly one browser is connected, and otherwise returns a 400.
- **Tab handles.** The daemon gives every tab it learns of a handle, `t<n>`. A
  handle is unique across browsers and lives as long as the tab and the daemon.
  Every tab list carries it, and every route that takes `tabId` also takes a
  handle in its place, with no `browser` needed. A daemon restart issues new
  handles.
- **Reconnect keeps identity and state.** A browser that drops and reconnects
  sends the same `browserId`. The daemon swaps the link (a still-open stale one is
  closed with `4002`) and keeps the tabs, handles, refs, and attachments; see
  Reconnect. While the link is down, the browser stays addressable by id or
  label for `BROWSER_GRACE_MS` (120s; `BOOEY_BROWSER_GRACE_MS`): its commands
  fail `EXT_DISCONNECTED` (503, retriable), not `UNKNOWN_BROWSER`. `/browsers`
  lists connected browsers only.

Two constraints hold throughout: the daemon binds `127.0.0.1` with no auth
(same-host trust), and only one debugger can attach to a tab.

## daemon ↔ ext (WS over JSON)

WS path: `ws://127.0.0.1:<port>/ext`. The wire is one TypeScript union,
`daemon/wire.ts`. The daemon and the mock import it, and the extension's
`background.js` is type-checked against it (`// @ts-check`, JSDoc types,
`npm run typecheck`). `extension/wire.gen.js` is generated from it
(`PROTOCOL_VERSION`, `DEFAULT_PORT`, `matchesFilter`, `classifyChromeError`);
`npm run gen:check` fails when that file is stale.

Every command carries a monotonic `id` (a number, per connection), and its
response quotes it. The shape of a message tells it apart:

- has a numeric `id` → a **command** (daemon→ext) or a **response** (ext→daemon)
- has `type`, no numeric `id` → a **push** (`hello` / `event` / `tabs` / `detached` / `pong` / `ping`)

Ids make more than one command in flight possible. They also make it safe to give
up on a command: the daemon drops a response that quotes a **retired id**.

The extension does **not** serialize commands. It answers whatever the daemon
sends, in whatever order the answers come back. The daemon makes all ordering
decisions.

### Hello (first message after connect, required)

```js
{ type: "hello", version: 8, browser: "<browserId>", label: "<string>",
  tabs: [{ tab, url, title, status }, ...],          // status: "loading" | "complete" | "unloaded"
  attached: [{ tab, filter: { exact, wild } | null }, ...] }
```

`attached` is the debugger sessions the extension holds right now. After a WS
drop with the service worker alive, each carries the filter in force. After a
service worker restart, Chrome keeps the extension's sessions (measured on real
Chromium: the session, its enabled domains, and its events carry on into the new
worker), but the worker's memory is gone. So on start the extension lists
`chrome.debugger.getTargets()` tabs marked attached and probes each with a
harmless `sendCommand` (`Runtime.evaluate "0"`): only a session this extension
owns answers it. Those are reported with `filter: null`, and their events are
dropped until the daemon installs a filter.

`version` must equal `8`, and `browser` must be a non-empty string. If not, the
daemon closes with code `4000` (version/id mismatch), and the extension stops
reconnecting. `label` may be `""`. A second hello on the same connection is
allowed (for example, after the user edits the label) and updates the label in
place.

`type` and `version` keep their v7 names on purpose. A daemon of any version
reads them and closes a mismatched extension with `4000`. If the handshake fields
moved, an old daemon would drop the new hello as unknown and the extension would
wait for nothing.

### Daemon → Ext

```js
{ id, type: "cdp",    tab, method, params?, session? }   // forward any CDP command
{ id, type: "attach", tab, filter: { exact: [method], wild: [domain] }, setup: [{ method, params?, session? }] }
{ id, type: "detach", tab }
{ id, type: "tabs.list" }                    // → { tabs: [{ tab, url, title }] }
{ id, type: "tabs.open",     url }           // → { tab }
{ id, type: "tabs.close",    tab }           // → {}
{ id, type: "tabs.activate", tab, focus }    // → { tab }
{ type: "ping" }                             // push: no id, answered by `pong`
```

`attach` attaches the debugger if the tab is not attached yet, installs `filter`,
then runs every `setup` call at once (`Promise.all`) and answers
`{ setup: [Outcome] }`, one outcome per call, in order. The filter is installed
before the setup runs, so the events the setup itself causes are filtered too.
The policy is the daemon's. For a new attachment the setup holds the `X.enable`
of each subscribed domain (never `Target`, which has no `enable`),
`Emulation.setFocusEmulationEnabled {enabled:true}`, and, with `sessions`,
`Target.setAutoAttach {autoAttach, flatten, waitForDebuggerOnStart:false}`. That
is one round trip. An attached tab skips the attach and still installs the filter
and runs the setup, so a subscription change is the same command.

The `tabs.*` commands use `chrome.tabs`, not `chrome.debugger`. They need no
attachment, and they run on the browser's lane, not the tab's lane, even when
they name a tab. So a close does not wait behind a command that hangs in that
tab.

- `tabs.open` calls `chrome.tabs.create({url, active: false})`.
- `tabs.close` calls `chrome.tabs.remove`. If the tab is attached, Chrome also
  detaches the debugger, and the extension sends `detached` (`target_closed`).
  Chrome does not order that push against the response.
- `tabs.activate` calls `chrome.tabs.update(tab, {active: true})`. This selects
  the tab in its window. Only `focus: true` also calls
  `chrome.windows.update(windowId, {focused: true})`, because that takes OS focus
  from the person who uses the browser.

`params` may be omitted (treated as `{}`). The extension ignores a command
without an `id`.

### Ext → Daemon

```js
// command response — `id` is the id of the command it answers
{ id, ok: true,  result: {...} }
{ id, ok: false, err: { kind, message, cdpCode? } }

// pushes (no corresponding request)
{ type: "hello", version: 8, browser, label, tabs, attached }
{ type: "event", tab, method, params, session? }   // session ⇒ from an OOPIF/worker
{ type: "tabs", tabs: [{ tab, url, title, status }] }  // the full list, debounced; on url/title/status change
{ type: "detached", tab, reason }
{ type: "pong", stats: { matched, filtered, shed } }
```

**Errors are classified once, in the extension**, next to the chrome API that
raised them (`classifyChromeError`). The daemon maps the `kind`; it never reads
Chrome's text.

| `kind` | Chrome said | daemon code |
|---|---|---|
| `no_tab` | `No tab with id: N.` (chrome.tabs), `No tab with given id N.` (chrome.debugger) | `UNKNOWN_TAB` 404 |
| `not_attached` | `Debugger is not attached to the tab …` | `TAB_DETACHED` 409 |
| `debugger_busy` | attach: `Another debugger is already attached …`, and the probe shows the session is not ours | `DEBUGGER_BUSY` 409 |

Chrome says `Another debugger is already attached` when **this extension**
already holds the tab's session (measured: a second attach from the same
worker gets it, while a Playwright or DevTools client on the same tab does not
block an attach). That happens after a service worker restart forgot the
session. So on that answer the extension probes the tab (see Hello); a session
that answers is its own, and the attach succeeds on it. Only a session that
does not answer is `debugger_busy`.

A `no_tab` answer to a command also makes the daemon forget the tab.
| `no_session` | CDP error `-32001` (no session with that id) | `CDP_ERROR` 422 |
| `cdp` | any other CDP error; `sendCommand` reports it as the JSON `{"code":…,"message":…}` | `CDP_ERROR` 422 |
| `chrome` | anything else a chrome API threw | `CDP_ERROR` 422 |

For `cdp` and `no_session`, `message` is the CDP error's own message and
`cdpCode` its code. The daemon prefixes the command, so a caller reads
`Bogus.enable: 'Bogus.enable' wasn't found`.

`pong` carries the extension's event counters. The ratio of `matched` to
`filtered` is the whole reason the subscription filter exists. `shed` counts
events dropped under WS backpressure. They surface on `/status` as
`matchedEvents` / `filteredEvents` / `droppedEvents`.

### Heartbeat / liveness

Three mechanisms keep the MV3 service worker up. The last is the weakest:

1. **offscreen heartbeat** (ext-local). An offscreen document holds a runtime
   Port and posts on it every 1s. Port traffic resets the SW idle timer, so the
   countdown never starts. This is prevention.
2. **daemon → ext `ping` every 25s**, answered with `pong`. It has the same
   effect while a daemon is connected. It is also the daemon's liveness probe.
3. **`chrome.alarms`** — resurrection, not prevention. It wakes a SW that already
   died, so it can reconnect. Chrome clamps alarm periods to a **30s minimum**, so
   recovery can take up to about 30s whatever you request. That gap is why (1)
   exists.
- The daemon closes a connection that is silent for 60s (`4003`).
- Close codes: `4000` version/id mismatch (permanent stop) · `4001` non-local
  origin · `4002` replaced by same-id reconnect · `4003` silent.

## CLI ↔ daemon (HTTP)

Every browser-scoped endpoint takes an optional `browser` selector (`?browser=`
on GET, a `"browser"` field on POST). Omit it when only one browser is connected.

```
GET  /browsers                                   → { browsers: [{id, label, attached:[tabId], tabCount, inflight}] }  (connected only)
GET  /status                                     → { port, version, browserCount, browsers:[...] }
POST /shutdown                                   → { ok: true }

GET  /tabs?browser=<id|label>[&fresh=0]          → { tabs: [{tabId, handle, url, title, status}] }
POST /run            {browser?, tab?, script? | steps?, timeoutMs?, maxOut?}
                                                 → RunResult   (see /run; a failed step: its status, body still the RunResult)
GET  /page?browser=<>&tabId=N                    → { tabId, handle, attached, events, url }
POST /snapshot       {browser?, tabId, scope?, max?, all?, interactive?, new?}
                                                 → { ok: true, result: Snapshot }
POST /act            {browser?, tabId, actions:[{ref?, method, args?, elementHash?, fingerprint?}]}
                                                 → { ok: true, result:{ results:[ActionResult] } }
GET  /sessions?browser=<>&tabId=N                → { tabId, sessions: [{sessionId, targetId, type, url, openedAt}] }
POST /tabs/open     {browser?, url}              → { ok: true, result:{tab} }
POST /tabs/close    {browser?, tabId}            → { ok: true }
POST /tabs/activate {browser?, tabId, focus?}    → { ok: true, result:{tab} }
POST /attach        {browser?, tabId, events?}   → { ok: true, result:{events, enabled, failed} }   (events = extras)
POST /detach        {browser?, tabId}            → { ok: true }
POST /send          {browser?, tabId, method, params?, ordered?, timeoutMs?, sessionId?}
                                                 → { ok: true, result }   (Chrome's refusal: 422 CDP_ERROR)

POST /events/subscribe {browser?, tabId, events} → { ok: true, result:{events, enabled, failed} }   (sets the extras)
GET  /events/subscribe?browser=<>&tabId=N        → { tabId, events: [selector] }
GET  /events?browser=<>&tabId=N&cursor=<c>&filter=<re>&wait=<ms>
                                                 → { events:[{seq, method, params, ts, sessionId?}],
                                                     cursor, truncated, reset }
POST /events/clear  {browser?, tabId}            → { ok: true }
```

**Tabs.** `tabId` is Chrome's tab id in the selected browser, or a handle
(`t7`) in its place. A tab id the daemon has not seen makes it read the tab list
again once (the tab may be moments old); a tab still unknown, or an unknown
handle, is 404 `UNKNOWN_TAB`. No route answers a zero-filled body for a tab that
does not exist.

**Attach on first use.** `/run`, `/send`, `/snapshot`, `/act`, `/events`, and
`/events/subscribe` attach an unattached tab first (one round trip, the base
subscription). A `/send` that Chrome answers with "Debugger is
not attached" never reached the page (the debugger went away and no `detached`
push said so yet), so the daemon re-attaches and sends it once more: a retry
before dispatch, never after. `/page`, `/sessions`, `GET /events/subscribe`,
`/events/clear`, and `/detach` read or end state and never attach.

`fresh=0` on `/tabs` returns the snapshot the extension pushes on every tab
change, instead of a round-trip to it. This is one fewer hop, and up to one
debounce interval stale.

`/tabs/*` are the tab operations. They need no attachment.

- `/tabs/open` opens a background tab. CDP has no browser-level target creation
  that a per-tab attachment can reach. A tab that a page's `window.open` opens
  comes to the foreground, which interrupts the user.
- `/tabs/close` closes the tab. When the close succeeds the daemon forgets the
  tab at once: its handle, its attachment, and all its state. It does not wait
  for the `detached` push. A command queued or in flight on that tab fails with
  `UNKNOWN_TAB`, and so does the next command to it.
- `/tabs/activate` selects the tab in its window. It does not raise the window
  unless `focus` is `true`.

An unknown `tabId` on `/tabs/close` or `/tabs/activate` is a 404
`UNKNOWN_TAB`.

`timeoutMs` on `/send` overrides `CMD_TIMEOUT_MS` for one command.

## /run

```
POST /run {browser?, tab?, script? | steps?, timeoutMs?, maxOut?}
  → RunResult { ok, steps: [StepOutcome], tab: TabSummary | null, text }
StepOutcome = {i, line, cmd, ok: true, ms, result} | {i, line, cmd, ok: false, ms, error}
            | {i, line, cmd, skipped: true}
```

The agent's main path: a short script, one command per line, run in order
against one browser session. `steps` is the same command list already parsed
(the `Step` union in `daemon/run/ast.ts`); both go through the one grammar table
(`COMMAND_SPECS`, `daemon/run/commands.ts`), and `booey run --help` prints it.

**Grammar.** One command per line; blank lines and `#` comments are skipped (an
unquoted token that starts with `#` ends the line). Arguments split on spaces;
`"double quotes"` group, with `\"` and `\\` escapes. Flags are `--name value` or
`--name`; an unknown flag is an error. `eval <js>` and `cdp <Method> [json]` take
the rest of the line verbatim. The whole script is parsed, and every tab-scoped
step checked for a current tab, before anything is sent: a problem is 400
`BAD_SCRIPT` with `errors: [{line, col, message}]`, and nothing runs.

**Current tab.** `tab` (a handle, or a Chrome tab id with `browser`) starts it;
`open`, `tab t7`, and `tab /re/ [--open url]` change it; `close` with no handle
clears it. It lives in the script. The daemon holds no current tab between
scripts.

**Commands** (this daemon): `browsers`, `tabs`, `tab`, `open`, `close`, `goto`,
`back`, `forward`, `reload`, `snap`, `find`, `get text|value|html|attr|url|title`,
`click`, `hover`, `fill`, `type`, `press`, `select`, `check`, `uncheck`, `scroll`,
`dialog accept|dismiss`, `wait`, `net`, `eval`, `shot`, `events +sel -sel`,
`cdp`, `detach`. Every input and navigation step settles (see Settle) unless
`--no-settle`.

**Waits.** `wait` takes exactly one condition and a budget (`--timeout ms`,
default 10000). A condition not reached in time is 504 `WAIT_TIMEOUT`
(retriable), with what it waited for in the message. Nothing polls.

| condition | holds when | how |
|---|---|---|
| `wait <ms>` | that much time passed | a timer |
| `wait --idle` | no load in progress and no request in flight for 100ms (see Settle) | events |
| `wait --url re` | the main frame's URL matches (at once if it already does) | events |
| `wait --response re [--max N]` | a response to a request that started after the previous step began (after the wait began, when it is the first step) finished, its URL matching; the result carries the record and its body (cut to `--max`, default 4000) | events |
| `wait --text s` | the main frame's `document.body.innerText` contains `s` (case-sensitive) | page |
| `wait --gone s` | it no longer does (at once if it never did) | page |
| `wait <ref>` | the ref's element is attached, has a non-empty box, and is not `visibility:hidden` | page |

`url` and `response` take a regex source (no slashes needed: `/cart` matches a
URL that contains `/cart`). "Text" is rendered text: `display:none` and
`visibility:hidden` text does not count, and text inside iframes and shadow roots
is not seen. A `<ref>` wait works in any frame, an out-of-process one included.

The event waits re-check on every event of the attachment. A page wait is one
`Runtime.evaluate` (for `<ref>`, `Runtime.callFunctionOn` on the element) with
`awaitPromise`, run shared: a MutationObserver in the page resolves it, and the
call's budget is the deadline. Chrome never answers that call once its document
is gone (measured: a navigation leaves it pending until the budget runs out), so
when the main frame commits a new document the daemon sends it again in the new
one. A `<ref>` wait whose element's document navigated is `STALE_REF`. A JS
dialog that opens during a page wait ends it with `DIALOG_OPEN`. Since the page
wait's call is in flight for the whole wait, another caller's exclusive command
on that tab waits behind it, as it would behind the run's lease.

**Requests.** `net [--filter re] [--bodies] [--max N]` lists the requests the
attachment saw since it attached (Network is a base event, so nothing to
subscribe first), the last 500, one line each: `<requestId> <status|pending|failed
reason> <method> <type> <url>  <ms>`. A line above them says how many older ones
were let go. `--filter` is a regex on the URL. `--bodies` puts each finished
response's body under it (`Network.getResponseBody`); `net body <requestId>`
prints one. A body Chrome no longer holds (an earlier document's, or after a
detach) reads `(no body: <Chrome's reason>)`; a binary body is named, not
printed. `--max` (default 4000) caps each body and the step's whole text, with
the cut printed; the result carries the records with `body`, `base64`, `cut`,
and `json` when the body parses. `net body` of a request never seen is 404
`NOT_FOUND`.

**Failure.** The run stops at the first failed step; later steps are `skipped`.
The response then has the failed step's status, and the body is the error
fields (`error`, `code`, `retriable`) and the whole RunResult. Nothing is retried
after it reached the page.

**Budgets.** One `snap` / `find` 6000 characters (`--max N`, `--all`); one `get`
/ `eval` / `cdp` value, one `net` step or response body 4000; the whole transcript `maxOut` (30000); the run
`timeoutMs` (60000); one `wait` 10000 (`--timeout`). A cut is always printed.

**Transcript** (`text`): one line per step, `✓` done (with its receipt), `✗`
failed (`code` and message), `-` skipped; indented output under a step; then a
trailer `-- t4 shopA <url> "<title>"` naming the current tab, read from the page
when it is attached and no dialog blocks it.

```
✓ snap  1280x720 y=0/2400
  e52 button "Add to cart"
✓ click e52  button "Add to cart"  +2 req, dom changed  settled 184ms
✗ click e99: UNKNOWN_REF "e99" was never shown for this tab; take a snapshot
- get title  skipped
-- t4 shopA https://shop.example/ "Demo Shop"
```

**Lease.** A run holds each tab it acts on (see Concurrency model): another
caller's action waits for it, up to 10s, then 409 `TAB_BUSY`; reads still run.

## Sessions (out-of-process iframes)

A tab-scoped attachment cannot see inside an out-of-process iframe. This is
verified on a page at `127.0.0.1` that frames `example.com` (a different eTLD+1,
so Chrome puts it in its own process):

```
DOM.getDocument {depth:-1, pierce:true} on the tab session
  → sees the host page's elements
  → does NOT see anything inside the iframe
```

The way in is a flat auto-attach, then to address the session it produces:

```jsonc
POST /send {"tabId":N, "method":"Target.setAutoAttach",
            "params":{"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":false}}

// subscribe to "Target.*" and read the event:
{ "method":"Target.attachedToTarget",
  "params":{ "sessionId":"14ECF1C2BE72…", "targetInfo":{"type":"iframe","url":"https://example.com/"} } }

POST /send {"tabId":N, "method":"DOM.getDocument", "sessionId":"14ECF1C2BE72…"}
  → the iframe's own document, and only that
```

`chrome.debugger.sendCommand` takes a `DebuggerSession` (Chrome 125+), so it
honours the `sessionId` and does not ignore it. A bogus one answers
`-32001 Session with given id not found.`

An event from such a session carries `sessionId` next to `tabId`.

### The session pool

Every fresh attachment sends `Target.setAutoAttach{flatten:true}` in its setup
(the Target events are base events) and keeps a pool per tab from the Target
events. Nothing polls.

```
GET  /sessions?browser=<>&tabId=N                → { tabId, sessions: [Session] }

Session = { sessionId, targetId, type, url, openedAt }
```

The pool is **keyed on `targetId`, not `sessionId`**. The debugger reissues a
sessionId on every reattach, but the targetId keeps naming the same live frame.
**Neither id survives a reload.** The frame is destroyed and a new one is created,
so both ids change (measured: `B359EA19D0` → `2B3BA7C45B` across one
`Page.reload`). Stable across a reattach is not stable across a navigation.
Neither id is a durable handle on "that iframe".

The pool belongs to the attachment: a new attachment starts it empty, and it
ends with the attachment, because those invalidate every sessionId in it. It
survives a dropped link the attachment survives.

**`Target` has no `enable` method.** Its events come from `setAutoAttach`, so the
daemon never puts `Target.enable` in a setup, and it appears in neither `enabled`
nor `failed`. (`Target.enable` answers `-32601`. A permanent entry in `failed`
would teach callers to ignore a field whose whole job is to flag a typo'd domain.)

**Cross-origin is not enough; it must be cross-site.** Site isolation works on
scheme + eTLD+1, so `a.example.com` framed in `example.com` stays in the same
process and never appears in the pool. Its content is already in the tab's own DOM
tree. Of 13 real tabs surveyed, the three with "cross-origin" iframes were all
same-site subdomains; a genuine OOPIF needed a purpose-built page.

`waitForDebuggerOnStart` is off. To pause every new target until we release it
would stall page loads the caller never asked us to inspect.

**The lane granularity is still the tab.** An OOPIF's session shares the tab's
focus, dialogs, and navigation, so the daemon decides ordering per tab. A session
is an address, not a concurrency domain.

Note that `sessionId` changes across a detach/reattach, but `targetInfo.targetId`
does not. Key anything that must survive a reattach on the target.

`/events` is an **incremental pull**: pass the previous read's `cursor` back as
`cursor` to get only what is new. Without one it returns everything held.
`filter` is a regex matched against `method`. Reading the events of an
unattached tab attaches it (so the cursor it returns covers everything from
then on).

**Long-poll.** With `wait=<ms>` (at most 30000; a larger value is cut to
30000), a read that finds nothing new holds the request until an event lands
that `filter` takes, the attachment ends, or the wait runs out, and then
answers. It parks on the log; nothing polls, so it answers within a few ms of
the event. An answer with `truncated` or `reset` never waits (that is news),
and an empty answer still moves `cursor` to the head, past the events the
filter skipped. A caller that hangs up ends the wait.

A cursor is `boot.gen.seq`: the daemon boot, the attachment's generation, and the
last seq read. Treat it as opaque. Each attachment takes a new generation from a
daemon-wide counter and numbers its events from 1.

- **`reset: true`** — your cursor is from another attachment (a detach, a
  re-attach, an adopted session) or another daemon boot, or was never issued. You
  got everything this attachment holds.
- **`truncated: true`** — events after your cursor are gone: the ring overwrote
  them, or a gap lost them. A dropped link the attachment survived is a gap:
  events from while the link was down never arrived. A gap takes one seq that is
  never stored, so a reader behind it sees `truncated: true` once, even before any
  new event arrives, and reads on whole from the cursor it got.

Without these, lost events and silence look the same.

The event log is per attachment, a ring buffer (cap 1000; override with
`BOOEY_EVENT_CACHE_CAP`). `events/clear` drops what it holds; the numbering goes
on, so a reader that had not read everything gets `truncated: true`. The
session pool and the refs stay. An event for a tab that is not
attached (for example, one still on the wire after a detach) is dropped. It does
not recreate any per-tab state.

## Reconnect

A link drops when the WS closes: the daemon went away, the network blipped, or
the extension's service worker restarted. Every command in flight on it fails
`EXT_DISCONNECTED` (503, retriable), and so does every command queued for that
browser. The Browser and its tabs stay.

When the same browser says hello on a new link, `planReconcile`
(`daemon/state.ts`, pure) compares `hello.attached` with the daemon's
attachments:

| daemon | extension | plan | what happens |
|---|---|---|---|
| attached | attached | **keep** | one `attach` round trip re-installs the filter (gone after a worker restart) and re-reads every frame tree (main, and each out-of-process session) and the load state; the log gets a gap; the page watch starts over |
| attached | not attached | **end** | the session died with the worker: no attachment. The next command attaches afresh (a new generation, so old cursors read `reset`) |
| not attached | attached | **adopt** | the daemon restarted while the extension stayed attached: a new attachment with the reported filter (the default when `null`), and one `attach` round trip for focus emulation and the frame tree |

Refs live on the tab, not the attachment. A ref is pinned to its frame's
document, and backendNodeIds outlive a debugger session (measured on real
Chromium: a node's id and the frame's loaderId are the same after a detach and a
re-attach). The frame table is unobserved while detached or while the link is
down, so the daemon forgets it then and reads it again on every attach and every
keep. A ref whose document is still loaded works again; one whose frame
navigated meanwhile is `STALE_REF`, even when the new document reuses the node
id. A ref waits for that re-read before it resolves.

## Page model (snapshot)

A snapshot is one `DOMSnapshot.captureSnapshot` per renderer, merged and rendered
in the daemon. The extension has no snapshot command: the daemon sends the CDP
calls itself through `cdp`, all at once:

```
DOMSnapshot.captureSnapshot {computedStyles:["visibility","opacity","cursor"],
                             includeDOMRects:false, includePaintOrder:false}
Page.getLayoutMetrics                                   // viewport + scroll
DOM.getFrameOwner {frameId}                             // one per OOPIF in the pool
DOMSnapshot.captureSnapshot (same params), sessionId    // one per OOPIF in the pool
```

All four are unordered reads. One capture already flattens shadow DOM (open and
closed) and holds every in-process child document (same-origin and same-site
cross-origin iframes) through `contentDocumentIndex`. An out-of-process iframe is
a separate renderer: it is captured on its flat session (see Sessions) and spliced
under the host element that `DOM.getFrameOwner` names. At most 20 OOPIF frames are
captured per snapshot. Up to 20, all of them are captured in the same burst as the
main frame. Past 20, the daemon first reads every owner, then captures the 20 with
the largest visible host (a frame with no visible host is skipped) and says how
many it left out. A frame whose capture fails is left out and counted too.

Layout bounds are in each document's own coordinate space: a scrolled page does
not move them (measured on Chromium). A child document's bounds are shifted by its
host's content box into the main document's space. A node is in the viewport when
its box meets the `Page.getLayoutMetrics` layout viewport.

```
POST /snapshot {browser?, tabId, scope?, max?, all?, interactive?, new?}
  → { ok: true, result: Snapshot }          // captures, renders, records the refs it shows
```

```jsonc
{
  "url": "https://shop.example/", "title": "Demo Shop",
  "viewport": { "w": 1280, "h": 720, "scrollX": 0, "scrollY": 0, "contentH": 2400 },
  "frames": [{ "ordinal": 0, "url": "https://shop.example/" }, { "ordinal": 1, "url": "https://pay.example/" }],
  "text": "[main e51]\n h1 \"Products\"\n e52 button \"Add to cart\"\n…",
  "cut": { "lines": 186, "hint": "all: true, or scope to e51" }   // null when nothing was cut
}
```

`text` is what an agent reads. One node per line, one space of indent per level:

```
[main e88]                          landmark; always has a ref (it can be a scope)
[navigation "Primary" e14]          named landmark
h2 "Products"                       heading, no ref
e52 button "Add to cart"            interactive element: ref, role, quoted name
e40 searchbox "Search" ="usb"       current value (a password shows •••)
e9 checkbox "Remember" [x]          checked; [ ] unchecked; [-] disabled
"Wireless Mouse" "$19.99"           the visible text runs of one block, folded
iframe "Help center"                in-process frame; its refs stay eNNN
f1: iframe "Feedback" (pay.example) out-of-process frame; its refs are f1eNNN
… 186 more lines outside the viewport (all: true, or scope to e51)
… 3 more frames not captured (over the frame cap)
```

A ref is `e<backendNodeId>` for the tab's own renderer (in-process frames
included: one renderer, one id space) and `f<n>e<backendNodeId>` inside the
out-of-process frame with ordinal `n`. Ordinals are per tab, assigned on first
sight, and not reused while the attachment lives. The same element keeps the same
ref in every snapshot of its document. A line without a ref is context.

What is interactive: an element with an interactive role (`button`, `link`,
`textbox`, `searchbox`, `checkbox`, `radio`, `combobox`, `listbox`, `option`,
`menuitem*`, `tab`, `switch`, `slider`, `spinbutton`, `treeitem`), a `tabindex`
of 0 or more, a `contenteditable` host, or, when it holds no interactive
descendant and is not a `label`, a JS click listener (Chrome's `isClickable`) or
the element where `cursor: pointer` starts. A clickable container around real
controls is event delegation and gets no ref. Rows and cells are not interactive
unless one of those rules says so. A node is rendered when it has a laid-out box
with area, `visibility` is not `hidden`, and no ancestor (or itself) has
`opacity: 0` or `aria-hidden="true"`.

The role is the first token of an explicit `role`, else implicit from the tag and
`type`. The name is a simplified accname: `aria-labelledby` > `aria-label` >
`<label for>` or a wrapping label (controls) > the `value` of a button-type input
> `alt` (img) > `legend` (fieldset) > visible content (name-from-content roles and
any clickable element) > `title` > `placeholder` (controls). Whitespace collapses;
the cap is 100 characters. No Accessibility domain call is made. Against Chrome's
own AX names on the bench fixtures this matches every interactive node Chrome
names (548 of 548, whitespace-normalized); test/capture.test.ts holds the check.

Budget: `text` stays within 6000 characters by default, `max` sets another, and
`all: true` means 60000 (no budget goes above 60000). Within the budget, lines in
the viewport come first, then the rest of the structure and controls in document
order, then the rest of the text. With `all`, document order alone. Whatever is
left out is counted on a final `… N more lines` line, and in `cut`. Silence never
means "nothing there". `scope` (a ref) renders only that element's subtree; a
scope not on the page is a 404. `interactive: true` prints only interactive lines
and the landmarks and frames around them. `new: true` prints only nodes that the
previous snapshot of the same document did not have (a document seen for the
first time is all new), with the landmarks and frames around them.

The refs live in `text` only; the response carries no separate list (it would
repeat a fifth of the bytes). Nothing else is cached: there is no snapshot to read
back.

### Refs

A ref resolves only through the tab's ref table (`daemon/page/refs.ts`). Each
snapshot records the refs its text shows, each pinned to the document (frameId,
loaderId) it was shown in. A ref then fails closed, never onto a neighbour:

| the ref | answer |
|---|---|
| malformed, or no snapshot of this tab showed it | 404 `UNKNOWN_REF` |
| its frame now holds another document, or its out-of-process frame is gone | 409 `STALE_REF` |
| its node was removed or detached from the document | 409 `STALE_REF` |
| its element has no box, or something else is on top of its centre | 409 `NOT_INTERACTABLE` |

The first two need no round trip. backendNodeIds restart in a new renderer
process, so after a cross-process navigation `e1847` can name an unrelated node;
the loaderId pin turns that into `STALE_REF`. The frame table follows
`Page.frameNavigated` (always subscribed). An out-of-process frame's navigations
arrive only on its own session, so the daemon sends that session `Page.enable`
when it attaches. Its `Target.detachedFromTarget` drops the frame. A capture sends
`Page.getFrameTree` on each session just ahead of its `captureSnapshot`, which
fills in frames the table has not seen. Refs are pinned to the table as it stood
before the capture: a navigation that races a capture leaves the refs on the old
document, so they read `STALE_REF`, never the new renderer's nodes. An inserted
identical twin is a new node with a new id; the old ref still names the original.

The table is per tab and outlives attachments (see Reconnect): after a detach and
a re-attach, a ref of a document that is still loaded works again. It keeps the
newest 20000 refs.

## Actions (L3)

> **L3 is the optional top layer.** To read data, use L1 (`send` / `evalFn`) and
> L2 (`snapshot`); L3 adds nothing there. L3 pays off for one pattern only: **the
> same action task, run repeatedly, that must survive a site redesign.** Its value
> is the heal and the cache migration below, not the action vocabulary
> (an agent can click through L1 `Input.dispatchMouseEvent`). A read-only or
> one-shot consumer never needs to call `/act`.

`POST /act` runs a batch of actions. An action names its element in one of two ways:

- `{ref, method, args?}`: a ref a snapshot of the page as it is now showed (see
  Refs). This is how an agent acts on what it just read.
- `{method, args?, elementHash, fingerprint?}`: a cached action being replayed. A
  ref lives only as long as its document, so a cache stores the element's identity
  instead, from an earlier result's `target`.

`press` may name neither; it then goes to whatever has focus. The method vocabulary
is closed: `click / fill / type / press / scrollTo / selectOption / hover /
doubleClick`. A batch that names any other method, or an element method with no
element, is a 400 `BAD_REQUEST`, and the daemon runs none of its actions.

**Input is node-addressed** (`daemon/page/input.ts`). A pointer action
(`click`, `doubleClick`, `hover`) calls `DOM.scrollIntoViewIfNeeded` and
`DOM.getContentQuads` with the element's backendNodeId on its own session, takes
the centre of the first quad with area, adds the host iframe's content-box origin
for an out-of-process frame, and hit-tests that point with `DOM.getNodeForLocation`.
Quads are in viewport coordinates but the hit test takes document coordinates, so
the daemon adds the frame's scroll offset from `Page.getLayoutMetrics` (measured).
For an out-of-process frame the tab's session must hit the host iframe, and the
frame's own session hit-tests the frame-local point.
The hit must be the element or one of its descendants (through shadow roots);
otherwise the action is a 409 `NOT_INTERACTABLE` whose message names the cover
(`div#cookie-banner`). While the element has no box or is covered, these steps
retry for up to `BOOEY_ACTIONABLE_MS` (default 2000); a dispatched input is never
retried. The mouse events go to the tab's session in top-level viewport
coordinates, so Chrome routes them into whatever frame is under the point. A
refused node-addressed call is diagnosed: a node that no longer resolves, or is
no longer connected, is `STALE_REF`; one that is connected but not rendered is
`NOT_INTERACTABLE`.

- `fill` scrolls the element into view, focuses it (`DOM.focus`), selects what it
  holds, and types `args[0]` with `Input.insertText` (an empty string deletes).
- `type` focuses the element when one is named and inserts `args[0]`.
- `press` sends full key events for `args[0]`: a named key (`Enter`, `Escape`,
  `Tab`, `Backspace`, `Delete`, `Space`, the arrows, `Home`, `End`, `PageUp`,
  `PageDown`, `F1`–`F12`) or one character, after `+`-joined modifiers (`Control`,
  `Shift`, `Alt`, `Meta`): `Control+A`, `Shift+Tab`. A chord with `Control`, `Alt`
  or `Meta` carries no text. An unknown key is a 400.
- `selectOption` picks the option whose value is `args[0]`, else whose label is,
  and fires `input` and `change`. No such option is `NOT_INTERACTABLE`.
- `scrollTo` scrolls the element into view.

`attach` turns on `Emulation.setFocusEmulationEnabled`, so a background tab takes
input as a focused one does.

**The heal (cached actions).** For an action with `elementHash`, the daemon takes a
fresh capture of the whole page (design doc §6.2):

```
1.  exactly one element has the elementHash          → act on it        zero LLM
2.  else fuzzy-match the fingerprint (similarity)    → act on it        ★ zero LLM
3.  else                                             → needsInference   one LLM (caller re-infers)
```

The element found becomes a ref like any a snapshot showed, and the action goes
through the same node-addressed input. Identical twins share a hash, so level 1
accepts only a unique match. Level 2 scores every visible or interactive node
against the fingerprint `{tag, role, name, attrs, tagPath, parentBranchHash}`
(Sørensen–Dice on name, attrs, and tag path, weighted toward the name and the
stable attrs) and uses the top match only when it clears `0.72` **and** leads the
runner-up by `0.12`. To click the wrong element is not reversible, so an unclear
match defers to the LLM instead of a guess.

The heal's identity fields come from the element's `NodeRecord`:

```jsonc
{
  "tag": "button", "role": "button", "name": "加入购物车",
  "attrs": { "id": "add-cart", "type": "submit" },  // whitelist
  "tagPath": "/html/body/div/button",  // tags from the root, through shadow roots and child documents
  "elementHash": "9f3a…",      // sha256(tagPath|sortedAttrs|name) first 16 hex
  "parentBranchHash": "7c2b…"  // sha256(tagPath) first 16 hex
}
```

`elementHash` is the stable identity (design doc §5.3c), cut to the first 16 hex
characters of a sha256. The `class` attribute is first filtered through the 20
dynamic-state substrings (`hover`/`focus`/`loading`/…), so page-state churn does
not change it. Both hashes follow browser-use's `compute_stable_hash` /
`parent_branch_hash`.

**Results.** The daemon runs the actions in order and stops at the first that does
not succeed. `result.results` holds one entry per requested action, in request
order: `{ok, method, target?, healed?, healMethod?, score?, relocated?,
needsInference?, skipped?, error?}`. `target` (on every action that named an
element) is `{ref, elementHash, fingerprint}`: what the action landed on, and the
identity a caller stores to replay it. `healed: true` with `healMethod: "fuzzy"`
and `score` marks a level-2 heal; `relocated` then carries the element's new
identity `{elementHash, fingerprint}`, which the caller writes back so the identity
migrates with the site. `needsInference` marks level 3. Every action after one
that did not succeed gets `{ok: false, skipped: true, error}`.

An action that fails with an error code (`UNKNOWN_REF`, `STALE_REF`,
`NOT_INTERACTABLE`, `CDP_ERROR`, `TAB_DETACHED`, …) ends the request with that
code's status.
The error body also carries `results` for the actions that ran before it. So a
navigating click followed by an action on a ref from the old page answers 409
`STALE_REF` with the click's result in `results`.

The LLM side (`observe`/`extract`) is the caller's: the daemon supplies the
snapshot and the heal; it does not call an LLM.

## Idempotency

- `attach` when already attached → 200 with the subscription in force (no-op
  unless the call names `events` or `sessions`). An attach the extension answers
  "already attached" for a session it owns succeeds on that session.
- `detach` when not attached → 200 `{ok:true}` (no-op)
- `daemon start` when already running → the CLI errors `daemon already running`, exit 1

## Giving up on a command

Two things retire a command before it answers. In both cases the daemon retires
the id, so the answer goes nowhere (chrome.debugger may still deliver it).

- **Timeout.** No response within `CMD_TIMEOUT_MS` (default 30s; override with the
  `BOOEY_CMD_TIMEOUT_MS` env var; a malformed value is ignored with a warning)
  → 504.
- **Tab detached.** An ext `detached` push fails that tab's in-flight and queued
  commands at once with a 409, and leaves the other tabs' lanes running. Without
  this, one tab that loses its debugger (most often the user opens DevTools) would
  leave callers to wait out the full timeout.

## Errors

**Every failure is non-2xx.** A 2xx always means the call did what it asked. Every
error response carries three fields:

```jsonc
{ "error": "no tab 1734 in browser shopee-A", "code": "UNKNOWN_TAB", "retriable": false }
```

- **`error`** — human-readable, and only that. It gets reworded, so nothing should
  parse it. (`code` exists because callers would otherwise regex the message, and
  then a rewording breaks them without a sign.)
- **`code`** — the closed set below. Branch on this.
- **`retriable`** — whether the same call could plausibly work on a retry.

The table is `ERRORS` in `daemon/errors.ts`, the only place a status number
appears. A `BooeyError` takes its status and `retriable` from its code, so the two
cannot disagree.

| code | HTTP | when | retriable |
|---|---|---|---|
| `BAD_REQUEST` | 400 | malformed body, bad selector, bad regex, unknown action method | |
| `BAD_SCRIPT` | 400 | `/run`: the script or steps did not parse, or a tab-scoped step has no current tab; nothing ran; `errors: [{line, col, message}]` | |
| `AMBIGUOUS_BROWSER` | 400 | selector omitted with >1, or matched several | |
| `AMBIGUOUS_TAB` | 400 | `/run` `tab /re/` matched several tabs | |
| `NOT_FOUND` | 404 | unknown path; a snapshot `scope` not on the page | |
| `UNKNOWN_BROWSER` | 404 | selector matched no browser | |
| `UNKNOWN_TAB` | 404 | no tab with that id or handle, or it closed | |
| `UNKNOWN_REF` | 404 | `/act` ref malformed, or no snapshot of the tab showed it | |
| `TAB_DETACHED` | 409 | debugger taken away (DevTools opened, tab closed) | ✓ |
| `STALE_REF` | 409 | `/act` ref whose document navigated, or whose node is gone | |
| `NOT_INTERACTABLE` | 409 | `/act` element has no box, is covered, or has no such option | ✓ |
| `TAB_BUSY` | 409 | another run held the tab past `BOOEY_LEASE_WAIT_MS` | ✓ |
| `DEBUGGER_BUSY` | 409 | Chrome refused the attach and the session is not ours | |
| `NO_DIALOG` | 409 | `/run` `dialog` with no JS dialog open | |
| `DIALOG_OPEN` | 409 | a JS dialog blocks the page and the command needs the page (see Concurrency); the message names the dialog | ✓ |
| `CDP_ERROR` | 422 | Chrome refused the command | |
| `PAGE_ERROR` | 422 | `/run` `eval` threw in the page (the exception text) | |
| `INTERNAL` | 500 | | |
| `NAV_FAILED` | 502 | `/run` `goto`: Chrome answered `net::ERR_*` | ✓ |
| `NO_BROWSER` | 503 | nothing connected | ✓ |
| `EXT_DISCONNECTED` | 503 | the browser's link is down (mid-command, or while it reconnects) | ✓ |
| `TIMEOUT` | 504 | no answer within the command budget | ✓ |
| `WAIT_TIMEOUT` | 504 | `/run` `wait`: the condition was not reached within `--timeout` | ✓ |

`CDP_ERROR` replaces v7's `DEBUGGER_ERROR`, which was a 200 with `ok:false`. That
made a refusal look like a success to any caller that checked only the status.

A **page-level JavaScript exception through `/send` or `/run`'s `cdp` is not an
error here.** `Runtime.evaluate` there returns a 200 with `exceptionDetails` in
the result. (`/run`'s `eval` is the exception: a throw is that step's 422
`PAGE_ERROR`.) The relay
worked; the page said no. Clients turn that into their own error type
(`PageJsError` in `clients/ts`).

## Clients

`clients/ts` is the supported client. It lives here, not in each consumer, so a
protocol change updates it in the same commit that breaks it. Node runs the `.ts`
directly (native type stripping, no build step).

```ts
import { RelayClient } from "@wuwe1/booey";        // published package
// import { RelayClient } from "../clients/ts/index.ts";   // in-repo
const relay = new RelayClient({ browser: "shopee-A" });
const tab = await relay.findOrOpenTab(/seller\.shopee\.tw/, "https://seller.shopee.tw/");
await relay.attach(tab.tabId, { events: ["net"] });
const title = await relay.evalFn(tab.tabId, () => document.title);
```

### Ergonomic helpers

`clients/ts` adds thin helpers over L1, L2 and `/run`. None of them polls: each
waiting helper is one daemon wait.

- `relay.openTab(url, {timeoutMs?})` — open a background tab and return its
  `TabInfo` with the real URL: from the tab list when Chrome already reports it
  (the usual case), else after `/run` `wait --url` sees its first document
  commit (that attaches the tab). A timeout returns the blank tab.
- `relay.withTab(target, fn, {events?, openUrl?})` — attach the tab, run `fn`,
  and detach. It detaches only a tab it attached (or opened) itself; it leaves a
  pre-attached tab as found. `target` is a URL regex, a tabId, or a `TabInfo`.
- `relay.waitForSelector(tabId, selector, {timeoutMs?, visible?})` — one shared
  `Runtime.evaluate` awaiting a MutationObserver promise in the page, with the
  daemon's command budget as the deadline; `visible` also wants a non-zero box.
  It throws a `RelayError` with code `WAIT_TIMEOUT` if it does not match in time
  (a navigation meanwhile included).
- `relay.settled(tabId, {timeoutMs?})` — `/run` `wait --idle` (see Settle):
  `{quiet: true, ms}`, or `{quiet: false}` when the timeout ran out.
- `relay.run(script | steps, {tab?, timeoutMs?})` — `POST /run`; a failed step
  comes back as data (`ok: false`), not a throw.
- `relay.waitForResponse(tabId, urlRe, {timeoutMs?})` — `/run` `wait
  --response`: the next response whose URL matches (a request that starts after
  the call), body included (`json` set when it parses). To catch one your own
  action starts, put both in one `run()`. Only `urlRe.source` crosses the wire.
- `relay.captureResponses(tabId, urlRe, {timeoutMs?})` — `/run` `wait --idle`
  then `net --filter --bodies`: every matching response since the attach, with
  its body; a page that never goes idle is read as it is at the timeout, and a
  response whose body Chrome no longer holds is left out.

### The agent loop (`relay.agent`)

For the L3 action flow, `relay.agent({ llm, cache })` wraps the whole
self-maintaining loop — snapshot → infer → act → heal → migrate cache. You
**inject** the LLM and the cache; neither enters the daemon. This is a
client-side convenience over the bare layers:

```ts
const agent = relay.agent({ llm, cache });   // llm: {infer(ctx)}, cache: {get,set}
const r = await agent.do(tab.tabId, "add the first item to the cart");
// r: { ok, fromCache, reinferred, results, actions, summary }
```

`do()` keys the cache on `cacheKey(normalizeUrl(url), instruction)` (it strips
volatile query params). The cache holds element identities, never refs. A cache
hit **replays** the stored actions with no LLM; `/act`'s heal finds each element
again in a fresh capture, and any `relocated` result
migrates the cache in place. A miss (or a replay that returns `needsInference`)
takes a snapshot, calls `llm.infer({ instruction, text, url, snapshot })`,
executes, and writes back each action's `target`. `cacheKey`, `normalizeUrl`, and
`summarizeActions` are exported for a caller that wants the pieces without the
loop.

### Embedding the daemon

The daemon can run in-process instead of as a separate `node daemon/server.ts`
process. A consumer that is the daemon's only caller can skip the standalone
process (and its PID/port management):

```ts
import { createDaemon } from "@wuwe1/booey/daemon";
const daemon = await createDaemon({ port: 9224 });   // resolves once listening
// ... talk to 127.0.0.1:9224 as usual (RelayClient, CLI, raw HTTP) ...
await daemon.close();                                 // frees the port
```

`createDaemon` installs no signal handlers and never calls `process.exit`. It
rejects on `EADDRINUSE`. The extension still connects over the `/ext` WS, so the
embedding process hosts that port: embedding removes the separate process, not the
port. `daemon/server.ts` is the thin standalone entry built on this.

## File structure

```
booey/
├── docs/SPEC.md          # this file
├── clients/ts/index.ts   # supported typed client (published as the package root)
├── daemon/
│   ├── wire.ts           # the daemon ↔ ext wire union, PROTOCOL_VERSION, filter + error classifier
│   ├── errors.ts         # ERRORS (code → status, retriable) + BooeyError
│   ├── sched.ts          # lane scheduling as data: CDP_READS + a table per wire command
│   ├── config.ts         # timeouts, /run budgets, SETTLE, BASE_EVENTS + extra presets, filter/domain compile
│   ├── state.ts          # Registry > Browser > Tab > Attachment; planReconcile; handles; auto-attach
│   ├── link.ts           # Link: one WS — the commands in flight, settle, decode
│   ├── events.ts         # EventLog: ring + generation cursors (reset / truncated) + long-poll readEvents; Pulse; NetTracker
│   ├── page/capture.ts   # captureSnapshot per renderer (+ OOPIF fan-out) → PageModel: roles, names
│   ├── page/render.ts    # PageModel → agent text: refs, viewport first, budget, scope, new
│   ├── page/refs.ts      # RefTable: refs pinned to the shown document; UNKNOWN_REF / STALE_REF
│   ├── page/input.ts     # node-addressed input: quads, OOPIF offset, hit test, keys
│   ├── page/settle.ts    # PageWatch (load, navigations, requests, dialog) + settleAfter / waitIdle
│   ├── page/wait.ts      # wait conditions: page-side WAIT_FN (text, element shown), `until` on events, response match
│   ├── page-model.ts     # PageModel → NodeRecord (tagPath, elementHash) for the heal; fuzzy relocate
│   ├── actions.ts        # the closed action vocabulary + action/result types
│   ├── act.ts            # /act: resolve ref or heal a cached identity, then page/input.ts
│   ├── run/              # /run: ast.ts (Step), commands.ts (COMMAND_SPECS), parse.ts, exec.ts (EXEC), run.ts
│   ├── create.ts         # createDaemon(): embeddable daemon (router + WS + heartbeat)
│   ├── server.ts         # standalone entry: port/signals/exit over createDaemon
│   ├── test-mock-ext.ts  # protocol test double (multi-instance)
│   └── test-mock-snapshot.ts  # the double's captureSnapshot answers, in Chrome's shape
├── extension/            # plain JS, shipped uncompiled
│   ├── manifest.json
│   ├── background.js     # identity + daemon WS client + chrome.debugger bridge (// @ts-check)
│   ├── wire.gen.js       # GENERATED from daemon/wire.ts (npm run gen; gen:check guards it)
│   ├── offscreen-heartbeat.{html,js}  # SW keep-alive Port
│   ├── popup.html
│   └── popup.js          # status / identity panel (daemon state, counters, label editor)
└── cli/booey.ts      # entry; subcommands
```

Everything in `daemon/`, `clients/`, and `cli/` is TypeScript that Node runs
directly (type stripping, no build step in development). `npm run build` emits
`dist/` for publishing only. Node will not strip types under `node_modules`, so
the published package must carry real `.js` and `.d.ts` files.

PID/log per port: `/tmp/booey-<port>.pid` · `/tmp/booey-<port>.log`.

## CLI surface

```
booey daemon start|stop|status [--port 9224]
booey browsers                                # list connected browsers

booey tabs [--browser <id|label>]
booey open <url> [--browser <id|label>]                 # background tab
booey close <tabId> [--browser <id|label>]
booey activate <tabId> [--focus] [--browser <id|label>]
booey run [-t t7] [-b <id|label>] [--timeout ms] [--max-out N] [--json] '<script>' | -f file | -
                                              # /run; -t/-b also read BOOEY_TAB / BOOEY_BROWSER;
                                              # exit 1 = a step failed, 2 = BAD_SCRIPT
booey attach <tabId> [--events console,dom] [--browser <id|label>]
booey detach <tabId> [--browser <id|label>]
booey events show|subscribe <tabId> [<selectors>]
booey eval <tabId> <js> [--await] [--browser <id|label>]
booey net <tabId> {list|body|clear} [--filter <url-re>] [--cursor <c>] [<requestId>] [--browser <id|label>]
booey screenshot <tabId> [<path>] [--browser <id|label>]
booey nav <tabId> <url> [--browser <id|label>]
booey reload|back|forward <tabId> [--browser <id|label>]
booey page <tabId> [--browser <id|label>]
booey send <tabId> <Method> [<params-json>] [--browser <id|label>]

booey snapshot <tabId> [<ref>] [--all] [--max N] [-i] [--new] [--full] [--browser <id|label>]
                                              # agent text; <ref> = that subtree, -i = interactive
                                              # only, --new = only nodes the last snapshot lacked,
                                              # --full = the whole Snapshot JSON
booey sessions <tabId> [--browser <id|label>]
booey act <tabId> "<ref> <method> [arg]" [--browser <id|label>]   # e.g. "e52 click"
booey act <tabId> --json '[{ref, method, args?}]' [--browser <id|label>]

booey ext path|zip [<out.zip>]                # locate / package the extension
booey doctor                                  # daemon + extension + protocol-version check
```

`reload`, `back`, and `forward` go through `/send` (`Page.reload`, and
`Page.getNavigationHistory` + `Page.navigateToHistoryEntry`), so they attach the
tab on first use, the same as `nav` (the CLI command). Every `<tabId>` may be a handle (`t7`)
instead, which needs no `--browser`.

`booey net list` folds the tab's `Network.*` events into one record per request.
`--filter` is a regex on the request URL. The URL comes from
`requestWillBeSent`, or from `responseReceived` when the ring no longer holds the
former. (`GET /events?filter=` stays a regex on the event method.)

`booey act` acts on refs a `booey snapshot` of the page as it is now showed. The
single-action form takes everything after the method as one argument. A failure
prints the HTTP status and the code.

`--browser` may also come from the env var `BOOEY_BROWSER`. Output is JSON-line by
default (`--pretty` for human reading).
