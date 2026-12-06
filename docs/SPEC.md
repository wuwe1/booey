# Booey SPEC (protocol v8)

This is the contract between the three segments: the caller, the daemon, and the
extension. It covers the HTTP surface, the `/run` language, the wire between the
daemon and the extension, the error codes, and the addressing. It says what the
system is, in the present tense. The reasons, the measured numbers behind them,
and what was rejected live in `docs/design.md`. The prose is Simplified
Technical English; keep it that way.

```
caller (CLI / agent) ──HTTP──▶ daemon ──WS──▶ extension ──chrome.debugger──▶ tab
```

| segment | protocol |
|---|---|
| caller ↔ daemon | HTTP, JSON, synchronous (four routes) |
| daemon ↔ extension | WebSocket, JSON (`daemon/wire.ts`) |
| extension ↔ tab | `chrome.debugger` |

There is no privileged caller. An agent with `curl`, the CLI, and the client in
`clients/ts` all use the same four routes. Two constraints hold throughout: the
daemon binds `127.0.0.1` with no auth (same-host trust), and only one debugger can
attach to a tab.

Two sections below are generated from the code and must not be edited by hand:
the command reference (from `COMMAND_SPECS`, `daemon/run/commands.ts`) and the
error table (from `ERRORS`, `daemon/errors.ts`). `npm run gen` writes them, and
`npm run gen:check` (part of `npm run check`) fails when they are stale.

## Addressing

One daemon serves many browsers at once. Every browser runs the same extension
build. On first run, each profile mints a persistent random **`browserId`** in
`chrome.storage.local`, so per-profile storage makes the ids distinct on its own.
A browser may also carry a user-set **`label`**. Both travel in `hello`.

- **Browser selector.** A caller selects a browser with a `browser` value: its
  `browserId` or its `label`. Without one, the daemon picks the one connected
  browser, and with more than one it fails 400 `AMBIGUOUS_BROWSER`. A selector
  that matches nothing is 404 `UNKNOWN_BROWSER`.
- **Tab handles.** The daemon gives every tab it learns of a handle, `t<n>`, from
  one daemon-wide counter. A handle is unique across browsers and lives as long
  as the tab and the daemon. Every tab list carries it. `/run`'s `tab` and
  `/events`' `tab` take a handle with no `browser` needed. A Chrome tab id also
  works, together with `browser`. A tab id the daemon has not seen makes it read
  the tab list once more (the tab may be moments old); a tab still unknown, or an
  unknown handle, is 404 `UNKNOWN_TAB`. A daemon restart issues new handles: a
  different `boot` in `/status` means every handle and cursor is void.
- **State follows what it models** (`daemon/state.ts`): Registry > Browser > Tab
  > Attachment. A **Browser** outlives its WS connection (a **Link**, which owns
  only the commands in flight). A **Tab** outlives its attachment: it keeps its
  handle, its lane, and its refs. An **Attachment** holds what exists only while
  the debugger is attached: the subscription, the enabled domains, the event
  log, the page watch (settle), and the out-of-process sessions. Detached is
  exactly "no attachment".
- **A browser whose link is down stays addressable** by id or label for
  `BROWSER_GRACE_MS` (120s; `BOOEY_BROWSER_GRACE_MS`). Its commands fail 503
  `EXT_DISCONNECTED` (retriable), not `UNKNOWN_BROWSER`, and `/status` lists it
  with `connected: false`. See Reconnect.

## HTTP surface

```
POST /run      {browser?, tab?, script? | steps?, timeoutMs?, maxOut?}
                 → RunResult; a failed step: that step's status, the body still the RunResult
GET  /events   ?tab=<handle>[&browser=<b>][&cursor=<c>][&filter=<re>][&wait=<ms>]
                 → { events: [{seq, method, params, ts, sessionId?}], cursor, truncated, reset }
GET  /status   → { version, protocol, port, boot,
                   browsers: [{id, label, connected, tabs, attached: [handle], stats}] }
POST /shutdown → { ok: true }
WS   /ext      extensions only (see the wire)
```

Every capability is a `/run` command: tab operations are `tabs`, `tab`, `open`,
`activate` and `close`; raw CDP is `cdp`; extra events are `events`; a
screenshot is `shot`. Any other path is 404 `NOT_FOUND`. Do not add a route for a
capability; add a command.

**Every failure is non-2xx.** A 2xx always means the call did what it asked. The
body of a failure carries `error` (a readable string), `code`, and `retriable`
(see Errors).

**`/status`** answers from the daemon's memory and never touches a browser.
`version` is the package version, `protocol` the wire version, `boot` a random
value per daemon start. `tabs` is how many tabs the daemon knows in that
browser, `attached` the handles of its attached tabs, and `stats` the event
counters from the extension's last `pong` (`matchedEvents`, `filteredEvents`,
`droppedEvents`; null before the first one).

**`/shutdown`** answers, then stops the daemon. The standalone daemon exits the
process; an embedded one only closes (see Embedding the daemon).

**Attach on first use.** `/run` and `/events` attach an unattached tab first, in
one round trip, with the base subscription (see Events). A command that Chrome
answers with "Debugger is not attached" never reached the page (the debugger went
away and no `detached` push said so yet), so the daemon attaches again and sends
it once more: a retry before dispatch, never after. `tabs`, `/status` and
`close` never attach.

**The first browser.** A `/run` within 30s of the daemon's start waits for a
browser to connect, up to `BOOEY_FIRST_BROWSER_MS` (default 20000), before it
runs. With none connected, a step that needs a browser fails 503 `NO_BROWSER`,
and the message says to load the extension. This covers a daemon that the client
or the CLI started a moment ago.

### GET /events

`/events` reads one tab's event log. Reading the events of an unattached tab
attaches it, so the cursor it returns covers everything from then on.

- **Incremental.** Pass the previous answer's `cursor` back as `cursor` to get
  only what is new. Without one, the answer holds everything the log holds.
  `filter` is a regex matched against `method`.
- **Long-poll.** With `wait=<ms>` (at most 30000; a larger value is cut to
  30000), a read that finds nothing new holds the request until an event lands
  that `filter` takes, the attachment ends, or the wait runs out. It parks on
  the log; nothing polls, so it answers within a few ms of the event. An answer
  with `truncated` or `reset` never waits (that is news). An empty answer still
  moves `cursor` to the head, past the events the filter skipped. A caller that
  hangs up ends the wait.
- **The cursor** is `boot.gen.seq`: the daemon boot, the attachment's
  generation, and the last seq read. Treat it as opaque. Each attachment takes a
  new generation from a daemon-wide counter and numbers its events from 1.
- **`reset: true`**: your cursor is from another attachment (a detach, a new
  attach, an adopted session) or another daemon boot, or was never issued. You
  got everything this attachment holds.
- **`truncated: true`**: events after your cursor are gone. The ring overwrote
  them, or a gap lost them. A dropped link that the attachment survived is a gap:
  events from while the link was down never arrived. A gap takes one seq that is
  never stored, so a reader behind it sees `truncated: true` once, even before
  any new event arrives, and reads on whole from the cursor it got.

Without these two flags, lost events and silence look the same.

The log is per attachment, a ring buffer (capacity 1000; `BOOEY_EVENT_CACHE_CAP`).
An event for a tab that is not attached (for example, one still on the wire after
a detach) is dropped. It does not recreate any per-tab state. An event from an
out-of-process frame carries its `sessionId`.

## /run

```
POST /run {browser?, tab?, script? | steps?, timeoutMs?, maxOut?}
  → RunResult { ok, steps: [StepOutcome], tab: TabSummary | null, text }

StepOutcome = {i, line, cmd, step, ok: true,  ms, result}
            | {i, line, cmd, step, ok: false, ms, error: {error, code, retriable}}
            | {i, line, cmd, step, skipped: true}
TabSummary  = {tab, browser, url, title, status, active, attached}
```

`/run` is the main path. It takes a short script, one command per line, and runs
it in order against one browser session. `steps` is the same command list
already parsed (the `Step` union in `daemon/run/ast.ts`). Give exactly one of
`script` and `steps`. Both go through the one grammar table, `COMMAND_SPECS`
(`daemon/run/commands.ts`), and `booey run --help` prints it. `tab` is the
starting current tab; `browser` is the default browser for `open`, `tabs` and
`tab /re/`. Each outcome's `step` is the step as parsed, so a caller can replay
it; its `result` is the command's typed result (`StepResults` in `ast.ts`).
`TabSummary.browser` is the browser's label, or its id when it has none.

**Grammar.** One command per line. Blank lines and `#` comments are skipped (an
unquoted token that starts with `#` ends the line). Arguments split on spaces;
`"double quotes"` group, with `\"` and `\\` escapes. Flags are `--name value` or
`--name`; an unknown flag is an error. `eval <js>` and `cdp <Method> [json]` take
the rest of the line verbatim, so their flags come first (`cdp --frame f1
Runtime.evaluate {...}`). The whole script is parsed, and every tab-scoped step
checked for a current tab, before anything is sent. A problem is 400 `BAD_SCRIPT`
with `errors: [{line, col, message}]`, and nothing runs.

**Current tab.** `tab` in the request starts it. `open`, `tab t7`, `tab /re/
[--open url]` and `activate` change it; `close` with no handle clears it. It lives
in the script. The daemon holds no current tab between scripts. Every command
needs a current tab except `browsers`, `tabs`, `tab`, `open`, `wait <ms>`, and a
`close` or `activate` that names a handle.

### Commands

Every command marked "settles" waits for the page after it runs (see Settle)
unless it carries `--no-settle`; `--settle ms` sets another cap. A `<ref>` is a
ref that a snapshot of the page showed (see Refs).

<!-- BEGIN GENERATED: commands (scripts/gen-spec.mjs; do not edit) -->
| command | what it does | settles |
|---|---|---|
| `browsers` | list connected browsers |  |
| `tabs [--browser b]` | list tabs (every browser when omitted) |  |
| `tab t7 \| tab /re/ [--open url] [--browser b]` | make a tab current: by handle, or the one tab whose URL matches (or open url if none) |  |
| `open <url> [--browser b] [--no-wait]` | open a background tab, wait for its load; it becomes current |  |
| `close [t7]` | close a tab (the current one when omitted) |  |
| `activate [t7] [--focus]` | select a tab in its window (the current one when omitted); it becomes current; --focus also raises the window |  |
| `goto <url>` | navigate the current tab and wait for the load | ✓ |
| `back` | go back in history | ✓ |
| `forward` | go forward in history | ✓ |
| `reload` | reload the current tab | ✓ |
| `snap [ref] [--all] [--chars N] [--new] [-i] [--fp] [--ax]` | page text with refs; scoped to ref's subtree; --new only nodes new since the last snap; --fp also every ref in scope with its fingerprint (JSON result, for heal); --ax roles and names from Chrome's accessibility tree (slower; when a name looks wrong) |  |
| `find <text> [--role r] [--chars N]` | refs whose name or text contains text, with their heading/landmark context |  |
| `get text\|value\|html [ref] \| get attr <ref> <name> \| get url\|title` | read text, a value, HTML, an attribute, the URL, or the title |  |
| `click <ref>\|--find text [--role r] [--double] [--right]` | click the element's visible centre, after a hit test; --find acts on the one element find would list (none or several fail) | ✓ |
| `hover <ref>\|--find text [--role r]` | move the pointer over the element | ✓ |
| `fill <ref>\|--find text [--role r] <text> [--submit]` | focus, replace the value, fire input events; --submit presses Enter | ✓ |
| `type <text> [ref]` | type into the focused element (or focus ref first, the caret at its end) | ✓ |
| `press <key>` | press a key or chord: Enter, Escape, Control+A, Shift+Tab | ✓ |
| `select <ref>\|--find text [--role r] <value-or-label>` | choose an option by value, then by label | ✓ |
| `check <ref>\|--find text [--role r]` | make a checkbox or radio checked (clicks it if it is not) | ✓ |
| `uncheck <ref>\|--find text [--role r]` | make a checkbox unchecked (clicks it if it is checked) | ✓ |
| `scroll <ref> \| scroll up\|down [px]` | scroll an element into view, or the page by px (default one viewport) | ✓ |
| `dialog accept [text] \| dialog dismiss` | answer the open JS dialog (text answers a prompt) | ✓ |
| `wait <ms> \| wait <ref> \| wait --text s \| --gone s \| --url re \| --response re [--chars N] \| --idle  [--timeout ms]` | wait for one condition (default timeout 10s): a fixed time, a ref visible, body text shown or gone, the URL, a response, or no load and no request for 100ms |  |
| `net [--filter re] [--bodies] [--chars N] \| net body <requestId> [--chars N]` | the requests seen since the attach (the last 500): id, status, method, type, url; --bodies adds each response body; net body prints one |  |
| `eval [--chars N] <js>` | run JS in the page (the rest of the line); prints the JSON result |  |
| `shot [ref] [--full] [--out path]` | screenshot to a file; prints the path |  |
| `events +sel -sel ...` | add or remove extra event selectors on the tab (Page/Network/Target are always on) |  |
| `cdp [--frame f1] <Domain.method> [json]` | raw CDP on the tab (escape hatch), or in out-of-process frame f1's session; the rest of the line is the params |  |
| `detach` | release the debugger (removes the yellow banner); the next use attaches again |  |
<!-- END GENERATED: commands -->

### The transcript

`text` is one line per step: `✓` done (with its receipt), `✗` failed (`code` and
message), `-` skipped. Output a step prints sits indented under it. A trailer
`-- t4 shopA <url> "<title>"` names the current tab, its URL and title read from
the page when it is attached and no dialog blocks it (`-- no current tab`
without one).

```
✓ snap  1280x720 y=0/2400
  e52 button "Add to cart"
✓ click e52  button "Add to cart"  +2 req, dom changed  settled 184ms
✗ click e99: UNKNOWN_REF "e99" was never shown for this tab; take a snapshot
- get title  skipped
-- t4 shopA https://shop.example/ "Demo Shop"
```

An action's receipt says what the settle saw: `navigated → <url>` (or
`navigated in page → <url>`), `+N req`, `dom changed`, `quiet` when nothing
happened, or `still busy at the <ms>ms cap`; then `settled <ms>ms`.
`--no-settle` prints `dispatched`. A dialog the action opened prints `dialog
open: alert "<message>"; answer with dialog accept|dismiss`.

**Failure.** The run stops at the first failed step; later steps are `skipped`.
The response then has the failed step's status, and its body is the error fields
(`error`, `code`, `retriable`) together with the whole RunResult. Nothing is
retried after it reached the page.

**Budgets.** Every budget counts characters, never items. One `snap` or `find`:
6000 characters (`--chars N`; `--all` means 60000, and no budget goes above
60000). One `get`, `eval` or `cdp` value, one `net` step, one response body: 4000
(`--chars N` where the command takes it). `find`'s receipt counts every match,
also those the budget cut (`3 matches, 1 shown`). The flag was `--max` (the JSON
field `max`) before; the old spelling is 400 `BAD_SCRIPT` naming the new one. The whole transcript: `maxOut`
(30000). The run: `timeoutMs` (60000), then 504 `TIMEOUT`. One `wait`: 10000
(`--timeout ms`). A cut is always printed, with how to see the rest.

**Lease.** A run holds each tab it acts on (see Concurrency): another caller's
action on that tab waits for the run to end, up to 10s, then fails 409
`TAB_BUSY`. Reads still run.

### Tab operations

Tab operations go through `chrome.tabs`, not the debugger, and need no attachment.

- `open <url>` opens a **background** tab (`active: false`), makes it current,
  and waits for its load (up to 10s; `--no-wait` returns at once). A tab that a
  page's `window.open` opens comes to the foreground, which interrupts the person
  who uses the browser; `open` never does.
- `close [t7]` closes the tab. When the close succeeds, the daemon forgets the
  tab at once: its handle, its attachment, and all its state. It does not wait for
  the `detached` push. A command queued or in flight on that tab fails
  `UNKNOWN_TAB`, and so does the next command to it.
- `activate [t7] [--focus]` selects the tab in its window and makes it current.
  Only `--focus` also raises the window, because that takes OS focus from the
  person who uses the browser. A tab's `active` (`*active` in `tabs`) is
  Chrome's: the selected tab of its window, so a browser with two windows has
  two.
- `tab /re/ [--open url]` makes current the one tab whose URL matches. Several
  matches are 400 `AMBIGUOUS_TAB`. None is 404 `UNKNOWN_TAB`, unless `--open`
  names a URL to open instead.

### Waits

`wait` takes exactly one condition and a budget (`--timeout ms`, default 10000). A
condition not reached in time is 504 `WAIT_TIMEOUT` (retriable), with what it
waited for in the message. Nothing polls.

| condition | holds when | how |
|---|---|---|
| `wait <ms>` | that much time passed | a timer |
| `wait --idle` | no load in progress and no request in flight for 100ms (see Settle) | events |
| `wait --url re` | the main frame's URL matches (at once if it already does) | events |
| `wait --response re [--chars N]` | a response finished whose URL matches, to a request that started after the previous step began (after the wait began, when it is the first step); the result carries the record and its body (cut to `--chars`, default 4000) | events |
| `wait --text s` | the main frame's `document.body.innerText` contains `s` (case-sensitive) | page |
| `wait --gone s` | it no longer does (at once if it never did) | page |
| `wait <ref>` | the ref's element is attached, has a non-empty box, and is not `visibility:hidden` | page |

`url` and `response` take a regex source (no slashes needed: `/cart` matches a
URL that contains `/cart`). "Text" is rendered text: `display:none` and
`visibility:hidden` text does not count, and text inside iframes and shadow roots
is not seen. A `<ref>` wait works in any frame, an out-of-process one included.

The event waits check again on every event of the attachment. A page wait is one
`Runtime.evaluate` (for `<ref>`, `Runtime.callFunctionOn` on the element) with
`awaitPromise`, run shared: a MutationObserver in the page resolves it, and the
call's budget is the deadline. Chrome never answers that call once its document
is gone (measured: a navigation leaves it pending until the budget runs out), so
when the main frame commits a new document, the daemon sends it again in the new
one. A `<ref>` wait whose element's document navigated is `STALE_REF`. A JS
dialog that opens during a page wait ends it with `DIALOG_OPEN`. The page wait's
call is in flight for the whole wait, so another caller's exclusive command on
that tab waits behind it, as it would behind the run's lease.

### Requests

`net [--filter re] [--bodies] [--chars N]` lists the requests the attachment saw
since it attached, the last 500, one line each: `<requestId> <status|pending|failed
reason> <method> <type> <url>  <ms>`. A line above them says how many older ones
were let go. Network is a base event, so there is nothing to subscribe first.
`--filter` is a regex on the URL. `--bodies` puts each finished response's body
under it (`Network.getResponseBody`); `net body <requestId>` prints one. A body
Chrome no longer holds (an earlier document's, or after a detach) reads `(no
body: <Chrome's reason>)`; a binary body is named, not printed. `--chars` (default
4000) caps each body and the step's whole text, and the cut is printed. The
result carries the records with `body`, `base64`, `cut`, and `json` when the body
parses. `net body` of a request never seen is 404 `NOT_FOUND`.

## Settle

Waiting for the page is decided in the daemon, from
the base events, with no polling. The attachment's page watch
(`daemon/page/settle.ts`) folds them into the main frame's load state, its
navigations, the requests in flight (WebSocket and EventSource excluded; a new
main-frame document retires the old one's), and an open dialog.

**After an action** (every command marked "settles", unless `--no-settle`): send
one more command on the tab's session (`Page.enable`, a barrier: Chrome can
answer an input before the `Page.frameRequestedNavigation` it caused, and the
barrier's answer comes after it). If the action is a navigation itself (`goto`,
`back`, `forward`, `reload`) or the page requested a main-frame navigation in
this tab, wait up to 150ms for it to start; otherwise wait for none. If one
started, wait for its load; then wait until neither the load nor any request that started after the action
has been going for 100ms. All of it within 5000ms (`--settle ms`). Running out is
a fact (`quiet: false`, "still busy at the 5000ms cap"), not a failure. An open
dialog ends the settle at once. The receipt states the outcome:

```
SettleReceipt { navigated: {url, sameDocument} | null, requests, dialog, quiet, ms }
ActReceipt    { target?: {ref, tag, role, name, attrs, tagPath}, settle: SettleReceipt | null, dom: boolean | null }
```

`navigated.sameDocument` is true for a navigation within the document
(`history.pushState`, a fragment) and false for a new document. A navigation
the page starts later than 150ms after the action, with no request in flight
in between, is not waited for. `requests` counts the requests started since the action. `dom` comes from one
MutationObserver counter per document, read before and after the action (null
when unknown, with `--no-settle`, or when the action navigated).

**`wait --idle`** is the same loop with no action: no load in progress and no
request in flight for 100ms. The window may have begun before the call. The tab
is watched from the attach on, and the attach reads the page's resource timing,
so a page whose last request ended before the attach is idle at once (unless the
timing buffer is full). The window never begins before the attach's setup
answered, unless the page's timing says when its last request ended, and never
before the last load ended. A request that was already in flight when the attach
turned Network on is not seen until it ends.

These are browser-process events, so a throttled background tab does not stall
them.

## Page model

A snapshot is one `DOMSnapshot.captureSnapshot` per renderer, merged and rendered
in the daemon (`daemon/page/`). The extension has no snapshot command: the daemon
sends the CDP calls itself, all at once:

```
DOMSnapshot.captureSnapshot {computedStyles:["visibility","opacity","cursor"],
                             includeDOMRects:false, includePaintOrder:false}
Page.getLayoutMetrics                                   // viewport + scroll
Page.getFrameTree                                       // each session, ahead of its capture
DOM.getFrameOwner {frameId}                             // one per OOPIF in the pool
DOMSnapshot.captureSnapshot (same params), sessionId    // one per OOPIF in the pool
```

All of them are shared reads. One capture already flattens shadow DOM (open and
closed) and holds every in-process child document (same-origin and same-site
cross-origin iframes) through `contentDocumentIndex`. An out-of-process iframe is
a separate renderer: it is captured on its flat session (see Sessions) and
spliced under the host element that `DOM.getFrameOwner` names, never by URL. At
most 20 out-of-process frames are captured per snapshot. Up to 20, all of them
are captured in the same burst as the main frame. Past 20, the daemon first reads
every owner, then captures the 20 with the largest visible host (a frame with no
visible host is skipped) and says how many it left out. A frame whose capture
fails is left out and counted too.

Layout bounds are in each document's own coordinate space: a scrolled page does
not move them (measured on Chromium). A child document's bounds are shifted by its
host's content box into the main document's space. A node is in the viewport when
its box meets the `Page.getLayoutMetrics` layout viewport.

Roles and names are derived in the daemon from the capture (a subset of the ARIA
and accname rules). `snap --ax` takes them from Chrome instead: it also sends
`Accessibility.getFullAXTree` for each in-process frame (by `frameId`, on the
tab's session) and on each out-of-process frame's session, and where Chrome has a
node that is not ignored, its name (cut to 100 characters) replaces the derived
one, and its role does too when it is an ARIA role (lowercase; not `generic` or
`none`). Visibility, interactivity and refs stay derived, so `--ax` shows the same
refs. It is the fallback when a derived name is wrong; `test:e2e` checks on every
run that the two agree on the fixture pages.

`snap [ref] [--all] [--chars N] [--new] [-i] [--fp] [--ax]` captures, renders, and records
the refs it shows. Its result:

```jsonc
{
  "url": "https://shop.example/", "title": "Demo Shop",
  "text": "[main e51]\n h1 \"Products\"\n e52 button \"Add to cart\"\n…",
  "cut": { "lines": 186, "hint": "all: true, or scope to e51" },   // null when nothing was cut
  "refs": [ … ]                                                     // only with --fp (see Heal)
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
own AX names on the bench fixtures, this matches every interactive node Chrome
names (548 of 548, whitespace-normalized); `test/capture.test.ts` holds the check.

Within the budget, lines in the viewport come first, then the rest of the
structure and controls in document order, then the rest of the text. With `--all`,
document order alone. Whatever is left out is counted on a final `… N more lines`
line, and in `cut`. Silence never means "nothing there". A `ref` scope renders
only that element's subtree; a scope not on the page is 404 `NOT_FOUND`. `-i`
(`--interactive`) prints only interactive lines and the landmarks and frames
around them. `--new` prints only nodes that the previous snapshot of the same
document did not have (a document seen for the first time is all new), with the
landmarks and frames around them.

The refs live in `text` only; the result carries no separate list unless `--fp`
asks for one. Nothing else is cached: there is no snapshot to read back.
`find <text> [--role r]` renders only the refs whose name or text contains
`text`, with their heading and landmark context.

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
a new attach, a ref of a document that is still loaded works again. It keeps the
newest 20000 refs.

## Input

An action names its element by a ref that a snapshot of the page as it is now
showed (see Refs). `press`, `type` without a ref, and `scroll up|down` go to
whatever has focus, or to the page.

**`--find`.** `click`, `hover`, `fill`, `select`, `check` and `uncheck` take
`--find text [--role r]` in place of the ref: the element `find` would list (a
visible interactive element whose name, text or value contains `text`, any case;
of that role), found in a capture of the page as it is. Exactly one match acts,
by its ref, as any ref does; the receipt names it (`→ e52 button "Add to
cart"`). None is 404 `NO_MATCH` (retriable: it may not be rendered yet). Several
is 400 `AMBIGUOUS_MATCH`, nothing runs, and the message lists up to 10 of them
with their refs, which the next step can use. Never both a ref and `--find`;
`--role` goes with `--find` only. `--find` comes before the other arguments
(`fill --find Email a@b.example`), so the text is not read as a ref. An action
cached by L3 (`record`) keeps neither: its fingerprint names the element.

**Step references (v5).** In an action's ref position, `$N` is the result of the
script's step N, and `$_` is the previous step's; the parser writes `$_` as its
number, so a parsed step, its `step` field and the transcript only hold `$N`.
Only `find` gives a result an action can take: the refs of every element it
matched, each pinned like a snapshot's. `$N` must name an earlier step, and that
step must be a `find`, or the script is 400 `BAD_SCRIPT` and nothing runs. At run
time the `find` must have matched exactly one element: none is 404 `NO_MATCH`,
several is 400 `AMBIGUOUS_MATCH`. `click --find text` is `find text` then `click
$_` in one step, with the same rule and the same errors. `find`'s text starts
with the count (`1 match`, `3 matches`). The v4 daemon refuses a `$N` with 400
`BAD_SCRIPT` ("step references need v5").

**Input is node-addressed** (`daemon/page/input.ts`). A pointer action (`click`,
`click --double`, `hover`, and the click of `check` / `uncheck`) calls
`DOM.scrollIntoViewIfNeeded` and `DOM.getContentQuads` with the element's
backendNodeId on its own session, takes the centre of the first quad with area,
adds the host iframe's content-box origin for an out-of-process frame, and
hit-tests that point with `DOM.getNodeForLocation`. Quads are in viewport
coordinates but the hit test takes document coordinates, so the daemon adds the
frame's scroll offset from `Page.getLayoutMetrics` (measured). For an
out-of-process frame, the tab's session must hit the host iframe, and the frame's
own session hit-tests the frame-local point. The hit must be the element or one of
its descendants (through shadow roots); otherwise the action is 409
`NOT_INTERACTABLE`, and its message names the cover (`div#cookie-banner`). While
the element has no box or is covered, these steps retry for up to
`BOOEY_ACTIONABLE_MS` (default 2000). A dispatched input is never retried. The
mouse events go to the tab's session in top-level viewport coordinates, so Chrome
routes them into whatever frame is under the point. A refused node-addressed call
is diagnosed: a node that no longer resolves, or is no longer connected, is
`STALE_REF`; one that is connected but not rendered is `NOT_INTERACTABLE`.

- `fill` scrolls the element into view, focuses it (`DOM.focus`), selects what it
  holds, and types the text with `Input.insertText` (an empty string deletes).
  `--submit` then presses Enter.
- `type` focuses the element when one is named and inserts the text.
- `press` sends full key events: a named key (`Enter`, `Escape`, `Tab`,
  `Backspace`, `Delete`, `Space`, the arrows, `Home`, `End`, `PageUp`,
  `PageDown`, `F1`–`F12`) or one character, after `+`-joined modifiers
  (`Control`, `Shift`, `Alt`, `Meta`): `Control+A`, `Shift+Tab`. A chord with
  `Control`, `Alt` or `Meta` carries no text. An unknown key is 400 `BAD_SCRIPT`.
- `select` picks the option whose value matches, else whose label does, and
  fires `input` and `change`. No such option is `NOT_INTERACTABLE`.
- `check` / `uncheck` click only when the state differs; otherwise they print
  `already checked` / `already unchecked`.
- `scroll <ref>` scrolls the element into view.

Every fresh attachment turns on `Emulation.setFocusEmulationEnabled`, so a
background tab takes input as a focused one does.

**What an action reports.** `target` (when it named an element) is the element's
ref and fingerprint, read from what the snapshot showed:

```jsonc
{
  "ref": "e52",
  "tag": "button", "role": "button", "name": "加入购物车",
  "attrs": { "id": "add-cart", "type": "submit" },  // the identity whitelist
  "tagPath": "/html/body/div/button"  // tags from the root, through shadow roots and child documents
}
```

## Events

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
is how the daemon learns the document changed), dialogs, waits, and `net` read
them, so no subscription can leave them blind. Requests are recorded from the
attach on; nothing is retroactive. `Network.dataReceived` is left out on purpose:
it fires per data chunk, it is the largest single source of event volume, and
nothing reads it.

A caller can only **add** extras, with `events +x` in `/run`, and take them away
again with `events -x`; the base stays. A **selector** is `Domain.method` or
`Domain.*`, or one of these presets (`EVENT_PRESETS`):

| preset | selectors |
|---|---|
| `console` | `Runtime.consoleAPICalled` `Runtime.exceptionThrown` |
| `dom` | `DOM.documentUpdated` |
| `ws` | `Network.webSocketCreated` `Network.webSocketClosed` `Network.webSocketFrameReceived` `Network.webSocketFrameSent` |

`Runtime` is off unless asked for: it exists to deliver console events, and
`Runtime.evaluate` does not need the domain enabled.

The selector list drives two things, and the daemon owns both:

| | derived from | controls | sent as |
|---|---|---|---|
| **domains to enable** | the `Domain` part of every selector | what Chrome generates at all | `X.enable` / `X.disable` calls in `attach.setup` |
| **methods to forward** | the whole selector | what crosses the extension → daemon wire | the compiled `attach.filter` |

The extension knows no presets, selectors, or domains. It runs the compiled filter
(`matchesFilter`, generated from `daemon/wire.ts`) before it stringifies, sends,
or stores an event. An event that nobody subscribed to costs one filter lookup and
nothing more.

**Ownership is per tab, last writer wins.** There is no refcounting. A tab
already has one owner for focus, navigation, and dialogs, and the daemon is the
only event subscriber. (The popup is a status panel, not a consumer.) On the wire
a change is another `attach` for the attached tab: the new filter, plus a setup
that enables the domains the new list adds and disables the ones it drops.

**Validation.** A malformed selector, an unknown preset, or `-x` of a base event
is 400 `BAD_SCRIPT`. Only the browser can catch a well-formed selector that names
a domain that does not exist (`Netwrok.*`), so a refused `Domain.enable` in the
setup comes back in the step's `failed` (and the transcript says `refused:`). A
typo'd domain must not become a subscription that silently matches nothing.

## Concurrency

```
between browsers   parallel   separate Browsers
between tabs       parallel   separate lanes
within one tab     mixed      exclusive commands serialize,
                              shared reads overlap up to 8
```

Scheduling is data, in `daemon/sched.ts`. Each wire command has an entry with a
**scope** (the tab's lane, or the browser's lane) and an **order** (exclusive or
shared). The table is total over the wire's commands, so a new command without an
entry does not compile. There is no shared or global queue.

A CDP command is exclusive by default. It is shared only when its method is in
`CDP_READS`: pure reads (`DOMSnapshot.captureSnapshot`, `DOM.getContentQuads`,
`DOM.getNodeForLocation`, `Page.getLayoutMetrics`, `Network.getResponseBody`,
`Page.captureScreenshot`, and so on). An exclusive command holds its tab alone:
it waits until the lane is empty, and no command starts behind it until it
answers. This covers every command that can conflict in a tab: input dispatch,
navigation, focus, and dialogs. A snapshot sends one capture per renderer at once;
to serialize those reads would cost one full relay round trip each. `attach` and
`detach` are exclusive on the tab's lane. The `tabs.*` commands are shared on the
browser's lane, and so is `Page.handleJavaScriptDialog`: while a JS dialog is
open, the input that opened it gets no answer until the dialog closes, so an
answer queued behind that input on the tab's lane would wait for itself.

No caller can override a command's class. The daemon's own page reads in `/run`
(`get`, the DOM probe, the trailer, a page-side `wait`) run shared. A page-side
`wait` gives up its call as soon as its round ends (the condition held, a
navigation re-armed it, or it timed out), so a call Chrome will never answer does
not hold the lane.

**An open dialog blocks the page.** While a JS dialog is open on the main frame,
Chrome answers only the commands it handles in the browser process
(`ANSWERS_DURING_DIALOG` in `daemon/sched.ts`, measured:
`Page.handleJavaScriptDialog`, `Page.navigate`, `Page.reload`,
`Page.getNavigationHistory`, `Page.navigateToHistoryEntry`, `Page.bringToFront`,
`Network.getCookies`, `Input.dispatchKeyEvent`, `Input.dispatchMouseEvent`).
Anything else on the tab's own session (`Runtime.*`, `DOM.*`, `DOMSnapshot`,
`Page.captureScreenshot`, `Network.getResponseBody`, every `X.enable`, ...) gets
no answer until the dialog closes. So the daemon refuses it at once with 409
`DIALOG_OPEN`, which names the dialog's type and message, instead of letting it
wait out the command timeout. This holds for every `/run` step, raw `cdp`
included. Answer the dialog (`dialog accept|dismiss`; `goto` and `reload` dismiss
it) and retry. Commands on an out-of-process frame's session are not blocked.

**Leases.** A `/run` holds each tab it acts on: its first exclusive command on a
tab takes that lane's lease, and the run keeps it until it ends. While a lease is
held, another caller's exclusive CDP command waits in the queue (commands behind
it may pass) for up to `BOOEY_LEASE_WAIT_MS` (default 10000), then fails 409
`TAB_BUSY` (retriable). Shared reads from anyone still run between the holder's
commands, and `attach` is never held back. So no other caller's action lands
between a run's click and its next step, and there is still no global queue.

**Giving up on a command.** Two things retire a command before it answers. In
both cases the daemon retires the id, so the answer goes nowhere
(`chrome.debugger` may still deliver it).

- **Timeout.** No response within `CMD_TIMEOUT_MS` (default 30s;
  `BOOEY_CMD_TIMEOUT_MS`; a malformed value is ignored with a warning) is 504
  `TIMEOUT`.
- **Tab detached.** A `detached` push from the extension fails that tab's
  in-flight and queued commands at once with 409 `TAB_DETACHED`, and leaves the
  other tabs' lanes running. Without this, one tab that loses its debugger (most
  often because the user opens DevTools) would make callers wait out the full
  timeout.

## daemon ↔ extension (WS over JSON)

WS path: `ws://127.0.0.1:<port>/ext`. A connection from anywhere but the local
host is closed with `4001`. The wire is one TypeScript union, `daemon/wire.ts`.
The daemon and the mock import it, and the extension's `background.js` is
type-checked against it (`// @ts-check`, JSDoc types, `npm run typecheck`).
`extension/wire.gen.js` is generated from it (`PROTOCOL_VERSION`,
`DEFAULT_PORT`, `matchesFilter`, `classifyChromeError`); `npm run gen:check`
fails when that file is stale. The extension dials `DEFAULT_PORT` (9224), unless
a `booey.json` beside its manifest names another port (`booey ext prepare`).

Every command carries a monotonic `id` (a number, per connection), and its
response quotes it. The shape of a message tells it apart:

- has a numeric `id`: a **command** (daemon → extension) or a **response**
  (extension → daemon)
- has `type` and no numeric `id`: a **push** (`hello`, `event`, `tabs`,
  `detached`, `pong`, `ping`)

Ids make more than one command in flight possible. They also make it safe to give
up on a command: the daemon drops a response that quotes a **retired id**.

The extension does **not** serialize commands. It answers whatever the daemon
sends, in whatever order the answers come back. The daemon makes all ordering
decisions.

### Hello (the first message after connect, required)

```js
{ type: "hello", version: 8, browser: "<browserId>", label: "<string>",
  tabs: [{ tab, url, title, status, active }, ...],  // status: "loading" | "complete" | "unloaded"
  attached: [{ tab, filter: { exact, wild } | null }, ...] }
```

`attached` lists the debugger sessions the extension holds right now. After a WS
drop with the service worker alive, each carries the filter in force. After a
service worker restart, Chrome keeps the extension's sessions (measured on real
Chromium: the session, its enabled domains, and its events carry on into the new
worker), but the worker's memory is gone. So on start the extension lists the
tabs `chrome.debugger.getTargets()` marks attached, and probes each with a
harmless `sendCommand` (`Runtime.evaluate "0"`): only a session this extension
owns answers it. Those are reported with `filter: null`, and their events are
dropped until the daemon installs a filter.

`version` must equal `8`, and `browser` must be a non-empty string. If not, the
daemon closes with code `4000`, and the extension stops reconnecting. `label` may
be `""`. A second hello on the same connection is allowed (for example, after the
user edits the label) and updates the label in place.

`type` and `version` keep their v7 names on purpose. A daemon of any version
reads them and closes a mismatched extension with `4000`. If the handshake fields
moved, an old daemon would drop the new hello as unknown and the extension would
wait for nothing.

### Daemon → extension

```js
{ id, type: "cdp",    tab, method, params?, session? }   // forward any CDP command
{ id, type: "attach", tab, filter: { exact: [method], wild: [domain] }, setup: [{ method, params?, session? }] }
{ id, type: "detach", tab }
{ id, type: "tabs.list" }                    // → { tabs: [{ tab, url, title, status, active }] }
{ id, type: "tabs.open",     url }           // → { tab }
{ id, type: "tabs.close",    tab }           // → {}
{ id, type: "tabs.activate", tab, focus }    // → { tab }
{ type: "ping" }                             // push: no id, answered by `pong`
```

`attach` attaches the debugger if the tab is not attached yet, installs `filter`,
then runs every `setup` call at once (`Promise.all`) and answers `{ setup:
[Outcome] }`, one outcome per call, in order. The filter is installed before the
setup runs, so the events the setup itself causes are filtered too. The policy
is the daemon's. For a new attachment the setup holds, in one round trip:

- `X.enable` for each subscribed domain (`Page` and `Network` for the base;
  never `Target`, which has no `enable` and answers `-32601`)
- `Emulation.setFocusEmulationEnabled {enabled: true}`
- `Target.setAutoAttach {autoAttach: true, flatten: true, waitForDebuggerOnStart: false}`
- `Page.getFrameTree`: the documents refs pin to
- `Runtime.evaluate` of the page's load state and when its last request ended
  (see Settle)

The daemon marks a tab attached before the `attach` goes out, because the setup's
own events (an auto-attached frame) arrive ahead of its answer. An attached tab
skips the debugger attach and still installs the filter and runs the setup, so a
subscription change is the same command.

The `tabs.*` commands use `chrome.tabs`, not `chrome.debugger`. They need no
attachment, and they run on the browser's lane, not the tab's lane, even when
they name a tab. So a close does not wait behind a command that hangs in that tab.

- `tabs.open` calls `chrome.tabs.create({url, active: false})`.
- `tabs.close` calls `chrome.tabs.remove`. If the tab is attached, Chrome also
  detaches the debugger, and the extension sends `detached` (`target_closed`).
  Chrome does not order that push against the response.
- `tabs.activate` calls `chrome.tabs.update(tab, {active: true})`, which selects
  the tab in its window. Only `focus: true` also calls
  `chrome.windows.update(windowId, {focused: true})`.

`params` may be omitted (treated as `{}`). The extension ignores a command
without an `id`.

### Extension → daemon

```js
// command response: `id` is the id of the command it answers
{ id, ok: true,  result: {...} }
{ id, ok: false, err: { kind, message, cdpCode? } }

// pushes (no corresponding request)
{ type: "hello", version: 8, browser, label, tabs, attached }
{ type: "event", tab, method, params, session? }   // session: from an out-of-process frame or a worker
{ type: "tabs", tabs: [{ tab, url, title, status, active }] }  // the full list, debounced; on open, close, url/title/status/active change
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
| `no_session` | CDP error `-32001` (no session with that id) | `CDP_ERROR` 422 |
| `cdp` | any other CDP error; `sendCommand` reports it as the JSON `{"code":…,"message":…}` | `CDP_ERROR` 422 |
| `chrome` | anything else a chrome API threw | `CDP_ERROR` 422 |

For `cdp` and `no_session`, `message` is the CDP error's own message and
`cdpCode` its code. The daemon prefixes the command, so a caller reads
`Bogus.enable: 'Bogus.enable' wasn't found`. A `no_tab` answer also makes the
daemon forget the tab.

Chrome says `Another debugger is already attached` when **this extension**
already holds the tab's session (measured: a second attach from the same worker
gets it, while a Playwright or DevTools client on the same tab does not block an
attach). That happens after a service worker restart forgot the session. So on
that answer the extension probes the tab (see Hello); a session that answers is
its own, and the attach succeeds on it. Only a session that does not answer is
`debugger_busy`.

`pong` carries the extension's event counters. The ratio of `matched` to
`filtered` is the whole reason the subscription filter exists. `shed` counts
events dropped under WS backpressure. They surface on `/status` as
`matchedEvents`, `filteredEvents` and `droppedEvents`.

### Heartbeat and close codes

Three mechanisms keep the MV3 service worker up. The last is the weakest:

1. **Offscreen heartbeat** (in the extension). An offscreen document holds a
   runtime Port and posts on it every 1s. Port traffic resets the service
   worker's idle timer, so the countdown never starts. This is prevention.
2. **Daemon → extension `ping` every 25s**, answered with `pong`. It has the same
   effect while a daemon is connected. It is also the daemon's liveness probe.
3. **`chrome.alarms`**: resurrection, not prevention. It wakes a service worker
   that already died, so it can reconnect. Chrome clamps alarm periods to a
   **30s minimum**, so recovery can take up to about 30s whatever you request.
   That gap is why (1) exists.

The extension reconnects with a backoff that caps at 5s. The daemon closes a
connection that is silent for 60s.

| close code | meaning |
|---|---|
| `4000` | version or id mismatch in `hello`; the extension stops reconnecting for good |
| `4001` | the connection is not from the local host |
| `4002` | replaced: the same browser id said hello on a new connection |
| `4003` | silent for 60s |
| `1001` | the daemon is closing |

After any code but `4000`, the extension reconnects.

## Sessions (out-of-process iframes)

A tab's attachment cannot see inside an out-of-process iframe. This is verified on
a page at `127.0.0.1` that frames `example.com` (a different eTLD+1, so Chrome
puts it in its own process):

```
DOM.getDocument {depth:-1, pierce:true} on the tab session
  → sees the host page's elements
  → does NOT see anything inside the iframe
```

The way in is a flat auto-attach (`Target.setAutoAttach {autoAttach, flatten:
true, waitForDebuggerOnStart: false}`), then a command addressed to the session
it announces (`Target.attachedToTarget` carries the `sessionId`).
`DOM.getDocument` with that `sessionId` answers the iframe's own document, and
only that. The daemon does this itself: snapshots, refs (`f1e33`), input and
`wait <ref>` reach into these frames. The `cdp` step addresses the tab's own
session, or, with `--frame f1` (`frame: 1` in a JSON step), the session of the
out-of-process frame whose refs are `f1eNNN`. The ordinal comes from a snapshot;
a frame no capture saw, or one whose session has since detached, is 404
`NOT_FOUND`.

`chrome.debugger.sendCommand` takes a `DebuggerSession` (Chrome 125+), so it
honours the `sessionId`. A bogus one answers `-32001 Session with given id not
found.`

### The session pool

Every fresh attachment sends `Target.setAutoAttach{flatten:true}` in its setup
(the Target events are base events) and keeps a pool per tab from the Target
events. Nothing polls. A session that detaches (`Target.detachedFromTarget`)
leaves the pool, and its frame leaves the next snapshot.

The pool is **keyed on `targetId`, not `sessionId`**. The debugger issues a new
sessionId on every reattach, but the targetId keeps naming the same live frame.
**Neither id survives a reload.** The frame is destroyed and a new one is
created, so both ids change (measured: `B359EA19D0` → `2B3BA7C45B` across one
`Page.reload`). Neither id is a durable handle on "that iframe".

The pool belongs to the attachment: a new attachment starts it empty, and it ends
with the attachment, because those invalidate every sessionId in it. It survives
a dropped link that the attachment survives.

**Cross-origin is not enough; it must be cross-site.** Site isolation works on
scheme + eTLD+1, so `a.example.com` framed in `example.com` stays in the same
process and never appears in the pool. Its content is already in the tab's own
DOM tree. A frame on another port of the same host also stays in-process.

**The lane is still the tab.** An out-of-process frame's session shares the
tab's focus, dialogs, and navigation, so the daemon decides ordering per tab. A
session is an address, not a concurrency domain.

## Reconnect

A link drops when the WS closes: the daemon went away, the network blipped, or
the extension's service worker restarted. Every command in flight on it fails 503
`EXT_DISCONNECTED` (retriable), and so does every command queued for that
browser. The Browser and its tabs stay.

When the same browser says hello on a new link, `planReconcile`
(`daemon/state.ts`, pure) compares `hello.attached` with the daemon's
attachments:

| daemon | extension | plan | what happens |
|---|---|---|---|
| attached | attached | **keep** | one `attach` round trip installs the filter again (gone after a worker restart) and reads every frame tree (main, and each out-of-process session) and the load state again; the log gets a gap; the page watch starts over |
| attached | not attached | **end** | the session died with the worker: no attachment. The next command attaches afresh (a new generation, so old cursors read `reset`) |
| not attached | attached | **adopt** | the daemon restarted while the extension stayed attached: a new attachment with the reported filter's extras (the base alone when `null`), and the setup of a fresh attachment in one `attach` round trip |

Refs live on the tab, not the attachment. A ref is pinned to its frame's
document, and backendNodeIds outlive a debugger session (measured on real
Chromium: a node's id and the frame's loaderId are the same after a detach and a
new attach). The frame table is unobserved while detached or while the link is
down, so the daemon forgets it then and reads it again on every attach and every
keep. A ref whose document is still loaded works again; one whose frame
navigated meanwhile is `STALE_REF`, even when the new document reuses the node
id. A ref waits for that read before it resolves.

## Errors

**Every failure is non-2xx.** A 2xx always means the call did what it asked. Every
error response carries three fields:

```jsonc
{ "error": "no tab 1734 in browser shopee-A", "code": "UNKNOWN_TAB", "retriable": false }
```

- **`error`**: human-readable, and only that. It gets reworded, so nothing should
  parse it. (`code` exists because callers would otherwise regex the message, and
  then a rewording breaks them without a sign.)
- **`code`**: the closed set below. Branch on this.
- **`retriable`**: whether the same call could plausibly work on a retry.

A failed `/run` step adds the whole RunResult to these fields; a `BAD_SCRIPT`
adds `errors: [{line, col, message}]`. The table is `ERRORS` in
`daemon/errors.ts`, the only place a status number appears. A `BooeyError` takes
its status and `retriable` from its code, so the two cannot disagree.

<!-- BEGIN GENERATED: errors (scripts/gen-spec.mjs; do not edit) -->
| code | HTTP | retriable | when |
|---|---|---|---|
| `BAD_REQUEST` | 400 |  | a malformed body or query: bad JSON, not exactly one of `script` and `steps`, a bad `/events` filter regex, cursor or `wait`; `shot` of an element in a cross-site frame |
| `BAD_SCRIPT` | 400 |  | `/run`: the script or steps did not parse, or a tab-scoped step has no current tab; nothing ran; `errors: [{line, col, message}]` |
| `AMBIGUOUS_BROWSER` | 400 |  | no `browser` given and more than one is connected, or the selector matched several |
| `AMBIGUOUS_TAB` | 400 |  | `tab /re/` matched several tabs |
| `AMBIGUOUS_MATCH` | 400 |  | an action's `--find` matched several elements, or (v5) its `$N` names a `find` that did; the message lists them with their refs (now usable) |
| `NOT_FOUND` | 404 |  | an unknown route; a `snap` scope not on the page; `back`/`forward` with no such history entry; `net body` of a request never seen; `cdp --frame` of a frame no snapshot showed, or whose session is gone |
| `UNKNOWN_BROWSER` | 404 |  | the selector matched no browser |
| `UNKNOWN_TAB` | 404 |  | no tab with that handle or id, or it closed; `tab /re/` matched none (without `--open`) |
| `UNKNOWN_REF` | 404 |  | a malformed ref, or one no snapshot of this tab showed |
| `NO_MATCH` | 404 | ✓ | an action's `--find` matched no visible interactive element, or (v5) its `$N` names a `find` that matched none (it may not be rendered yet) |
| `TAB_DETACHED` | 409 | ✓ | the debugger went away mid-command (DevTools opened on the tab, or it closed) |
| `STALE_REF` | 409 |  | the ref's document is gone (its frame navigated), or its node is |
| `NOT_INTERACTABLE` | 409 | ✓ | the element has no box or something covers it (the message names the cover), `select` found no such option, or `shot <ref>` found no box |
| `TAB_BUSY` | 409 | ✓ | another run held the tab past `BOOEY_LEASE_WAIT_MS` |
| `DEBUGGER_BUSY` | 409 |  | Chrome refused the attach, and the session is not this extension's |
| `NO_DIALOG` | 409 |  | `dialog` with no JS dialog open |
| `DIALOG_OPEN` | 409 | ✓ | a JS dialog blocks the page and the command needs the page; the message names the dialog; answer it, then retry |
| `CDP_ERROR` | 422 |  | Chrome refused the command; the message is Chrome's reason |
| `PAGE_ERROR` | 422 |  | `eval` threw in the page; the message is the exception text |
| `UNKNOWN_LEASE` | 404 |  | v5: the lease was released, ran out its TTL with no run, or belongs to an earlier daemon process |
| `DAEMON_RESTARTED` | 409 |  | v5: a cursor (`since`) from an earlier daemon process; its tabs and leases are gone too |
| `CANCELLED` | 409 |  | v5: the caller closed the request; the run stopped at a line boundary, never mid-dispatch |
| `EXPECT_FAILED` | 422 |  | v5 `expect`: the predicate did not hold (a value at once, a state or an event within its window); the message says what was expected, the window, and the closest thing seen |
| `PAUSED` | 423 |  | v5: the person paused booey in this browser (popup); nothing runs until they resume it |
| `STOPPED` | 409 |  | v5: the person stopped booey on this tab (popup) while the step ran |
| `INTERNAL` | 500 |  | a daemon bug |
| `NAV_FAILED` | 502 | ✓ | `goto`: Chrome answered `net::ERR_*` |
| `NO_BROWSER` | 503 | ✓ | no browser is connected (the message says to load the extension) |
| `EXT_DISCONNECTED` | 503 | ✓ | the browser's link is down, mid-command or while it reconnects |
| `TIMEOUT` | 504 | ✓ | a command got no answer within its budget, or the run went over `timeoutMs` |
| `WAIT_TIMEOUT` | 504 | ✓ | `wait`: the condition was not reached within `--timeout` |
<!-- END GENERATED: errors -->

The client adds one code of its own, `UNREACHABLE` (retriable): nothing answers on
the port and `autoStart` is `false`.

**A page exception through raw `cdp` is not an error.** `cdp Runtime.evaluate`
returns a 200 with `exceptionDetails` in the result: the relay worked; the page
said no. The `eval` step is different: a throw there is that step's 422
`PAGE_ERROR`, which the client throws as a `BooeyError`.

## Idempotency

- `attach` (on the wire) of an attached tab installs the filter and runs the setup
  again; nothing else changes. An attach the extension answers "already attached"
  for a session it owns succeeds on that session.
- `detach` of a tab that is not attached is a ✓ that does nothing.
- `events +x` of an extra already on, or `-x` of one not on, changes nothing.
- `close` of a tab that is gone is 404 `UNKNOWN_TAB`.
- `booey daemon start` when a daemon answers prints `{"running":true,"already":true,…}`
  and exits 0.

## Heal (L3, in the client)

> **L3 is the optional top layer.** To read data, use `/run` (`get`, `eval`,
> `snap`, `net`); L3 adds nothing there. It pays off for one pattern only: **the
> same action task, run repeatedly, that must survive a site redesign.** A
> read-only or one-shot consumer never needs it.

The heal is client code (`clients/ts/heal.ts`, imported as `@wuwe1/booey/heal`) on
top of `/run`. The daemon supplies the fingerprints and acts on refs; it never
hashes, scores, or caches a fingerprint, and it calls no LLM.

`snap --fp` (`fp: true`) adds `refs: [{ref, tag, role, name, attrs, tagPath}]` to
the result: every node in the scope that can carry a ref (interactive, or a
landmark), out-of-process frames included, whatever the text budget kept, and each
is shown, so it resolves like a ref in the text. The whole set matters: a twin the
budget left out would make a match look unique.

`record(run)` turns a run's successful action steps into cache entries `{step,
fp}`: the step without its ref, and the fingerprint of its `target` (null for a
step that named no element). A cache never holds refs; a ref dies with its
document.

`replay(tab, cached)` runs the entries in order. For each element it reads the
page's fingerprints with one `snap --interactive --fp`, taken again after any step
whose receipt does not say "settled, no navigation, DOM unchanged" (that step may
have brought the next element in), and finds the element:

```
1.  exactly one element has the same elementHash   → act on its ref       zero LLM
2.  else one clear fuzzy winner                    → act on it, migrated  zero LLM
3.  else                                           → needsInference       the caller infers again
```

`elementHash` is sha256 of the tag path, the sorted attributes (the `class`
filtered through 20 dynamic-state substrings such as `hover` / `focus` /
`loading`) and the name, first 16 hex characters: browser-use's
`compute_stable_hash`. Identical twins share it, so level 1 takes only a unique
match, and two or more stop at level 3. Level 2 scores every candidate
(Sørensen–Dice on name, attrs and tag path, weighted toward the name and a stable
`id`) and acts only when the best clears `0.72` **and** leads the next by `0.12`
(`npm run calibrate` measures both). To click the wrong element is not
reversible, so an unclear match never acts.

The result is `{ok, needsInference, migrated, actions, results, stopped?}`.
`actions` is the cache with each acted element's fingerprint as found now; when
`migrated` is true, the caller writes it back, so the next replay hits exactly. A
step that fails stops the replay with `ok: false` and its run last in `results`.

## Clients

`clients/ts` is the supported client. It lives here, not in each consumer, so a
protocol change updates it in the same commit that breaks it. Node runs the `.ts`
directly (native type stripping, no build step). Its published types never import
`ws`.

```ts
import { booey } from "@wuwe1/booey";       // published package
const b = booey({ browser: "shopee-A" });    // port: $BOOEY_PORT or 9224
const r = await b.run("tabs");               // RunResult; a failed step is data
const tab = await b.tab(/seller\.shopee/, { open: "https://seller.shopee.tw/" });
const title = await tab.eval(() => document.title);
await tab.do({ cmd: "click", ref: "e52" });   // throws BooeyError on failure
```

- `booey({port?, autoStart?, browser?})` gives `run(script | steps, {tab?,
  browser?, timeoutMs?, maxOut?})`, `tab(handle | RegExp, {browser?, open?})`,
  `open(url, {browser?})`, `tabs({browser?})` and `status()`. `run` throws only
  when nothing ran (`BAD_SCRIPT` with `errors`, an unknown starting tab) or the
  daemon is unreachable.
- **Auto-start.** When the port refuses the connection and `autoStart` is not
  `false`, the client starts `daemon/server` detached (log
  `/tmp/booey-<port>.log`; the daemon writes `/tmp/booey-<port>.pid` once it
  listens and removes it on exit), waits until it answers, and retries. Two
  callers that start it at once are safe: the loser cannot bind and exits. With
  `autoStart: false`, an unreachable daemon is a `BooeyError` with code
  `UNREACHABLE`.
- `BooeyTab`: `handle`; `info` (the latest `TabSummary` a result gave for it);
  `run`; `do(step)`, which resolves with `ResultOf<S>`, the step's typed result,
  and throws `BooeyError` with the step's `code`, `retriable`, `status` and the
  `run`; `activate({focus?})`; `snap({ref?, chars?, all?, interactive?, new?,
  fp?})`; `eval(fn, ...args)` or `eval(expression)` (the function ships as
  source with JSON args; a page exception throws `PAGE_ERROR`); `capture(urlRe,
  during, {idleCapMs?})`, which runs `during`, waits for `wait --idle` (at most
  `idleCapMs`, default 15000, then reads anyway), and returns every finished
  response matching `urlRe` that started after the call began, bodies included;
  and `events({filter?, cursor?})`, an async iterator over long-polled `GET
  /events` that yields `{gap: "truncated"}` or `{gap: "reset"}` before the events
  after a loss, so a loss never looks like silence.
- L3 is a separate entry, `@wuwe1/booey/heal`: `record(run)`, `replay(tab,
  cached, {minScore?, minMargin?})`, `elementHash(fp)`, and the scorer
  (`scoreFingerprint`, `locate`). See Heal. The LLM and the cache are the
  caller's; the module holds neither.

### Embedding the daemon

The daemon can run in-process instead of as a separate `node daemon/server.ts`
process. A consumer that is the daemon's only caller can skip the standalone
process (and its PID and port management):

```ts
import { createDaemon } from "@wuwe1/booey/daemon";
const daemon = await createDaemon({ port: 9224 });   // resolves once listening
// ... talk to 127.0.0.1:9224 as usual (booey(), the CLI, raw HTTP) ...
await daemon.close();                                 // frees the port
```

`createDaemon` installs no signal handlers and never calls `process.exit`. It
rejects on `EADDRINUSE`. Port `0` picks a free port (`daemon.port`). The extension
still connects over the `/ext` WS, so the embedding process hosts that port:
embedding removes the separate process, not the port. `daemon/server.ts` is the
thin standalone entry built on this.

## CLI surface

```
booey run [-t t7] [-b <id|label>] [--timeout ms] [--max-out N] [--json] '<script>' | -f file | -
                                  # /run; exit 1 = a step failed, 2 = BAD_SCRIPT
booey <command> [args] [-t t7] [-b <id|label>] [--json]
                                  # one line: the same as booey run '<command> args'
booey daemon start|stop|status    # any command starts the daemon when none answers
booey ext path                    # the dir to "Load unpacked"
booey ext prepare [--out <dir>]   # a copy that dials --port N (booey.json); prints the dir
booey ext zip [<out.zip>]
booey doctor                      # daemon + extension + protocol-version check
```

Every command takes `--port N` (else `BOOEY_PORT`, else 9224). `-t` (`--tab`)
also reads `BOOEY_TAB`; `-b` (`--browser`) reads `BOOEY_BROWSER` and is the run's
default browser for `open`, `tabs` and `tab /re/`. The one-line form quotes each
argument that would read differently in a script (spaces, a leading `"` or `#`);
`eval` and `cdp` take the rest of the line as it is. The transcript prints as it
is; `--json` prints the `RunResult` (or the error body). A `BAD_SCRIPT` prints
each problem once, with its line and column. `doctor` exits 1 when it finds a
problem.

## File structure

```
booey/
├── docs/SPEC.md          # this file (two blocks generated by scripts/gen-spec.mjs)
├── docs/design.md       # why it is shaped this way, with the measured numbers (Chinese)
├── clients/ts/index.ts   # the typed client (the package root): booey(), BooeyTab, auto-start
├── clients/ts/heal.ts    # L3 heal: replay / record, elementHash, fuzzy scorer (@wuwe1/booey/heal)
├── daemon/
│   ├── wire.ts           # the daemon ↔ extension wire union, PROTOCOL_VERSION, filter + error classifier
│   ├── errors.ts         # ERRORS (code → status, retriable, when) + BooeyError
│   ├── sched.ts          # lane scheduling as data: CDP_READS, ANSWERS_DURING_DIALOG, a table per wire command
│   ├── config.ts         # timeouts, /run budgets, SETTLE, BASE_EVENTS + extra presets, filter/domain compile
│   ├── state.ts          # Registry > Browser > Tab > Attachment; planReconcile; handles; attach on first use
│   ├── link.ts           # Link: one WS: the commands in flight, settle, decode
│   ├── events.ts         # EventLog: ring + generation cursors (reset / truncated) + long-poll readEvents; Pulse; NetTracker
│   ├── page/capture.ts   # captureSnapshot per renderer (+ OOPIF fan-out) → PageModel: roles, names
│   ├── page/render.ts    # PageModel → agent text: refs, viewport first, budget, scope, new
│   ├── page/refs.ts      # RefTable: refs pinned to the shown document; UNKNOWN_REF / STALE_REF; Fingerprint
│   ├── page/input.ts     # node-addressed input: quads, OOPIF offset, hit test, keys
│   ├── page/settle.ts    # PageWatch (load, navigations, requests, dialog) + settleAfter / waitIdle / waitLoad
│   ├── page/wait.ts      # wait conditions: page-side WAIT_FN (text, element shown), `until` on events, response match
│   ├── run/              # /run: ast.ts (Step, StepResults), commands.ts (COMMAND_SPECS), parse.ts, exec.ts (EXEC), run.ts
│   ├── create.ts         # createDaemon(): the embeddable daemon (router + WS + heartbeat)
│   ├── server.ts         # standalone entry: port/signals/exit over createDaemon
│   ├── test-mock-ext.ts  # protocol test double (one process per fake browser)
│   └── test-mock-snapshot.ts  # the double's captureSnapshot answers, in Chrome's shape
├── extension/            # plain JS, shipped uncompiled
│   ├── manifest.json     # pins `key`: the extension ID is dnjdeckelhabngmngmmmhgjnkfhadabl
│   ├── background.js     # identity + daemon WS client + chrome.debugger bridge (// @ts-check)
│   ├── wire.gen.js       # GENERATED from daemon/wire.ts (npm run gen; gen:check guards it)
│   ├── port.js           # the port to dial: booey.json beside the manifest, else 9224
│   ├── offscreen-heartbeat.{html,js}  # service worker keep-alive Port
│   └── popup.{html,js}   # status and identity panel (daemon state, counters, label editor)
├── scripts/              # check-versions.mjs, gen-wire.mjs, gen-spec.mjs
└── cli/booey.ts          # argv → client.run (and one-line sugar); daemon / ext / doctor
```

Everything in `daemon/`, `clients/`, and `cli/` is TypeScript that Node runs
directly (type stripping, no build step in development). `npm run build` emits
`dist/` for publishing only. Node will not strip types under `node_modules`, so
the published package must carry real `.js` and `.d.ts` files.

PID and log files are per port: `/tmp/booey-<port>.pid` and `/tmp/booey-<port>.log`.
