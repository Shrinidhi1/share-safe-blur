# Share-Safe Blur v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `extension/` blur more kinds of private data and whole page regions on common sites. Blur also turns on through meeting mode, a schedule and always-blurred sites, and can be revealed on purpose.

**Architecture:**
- `background.js` stays the single source of truth. Its blur decision moves into a new pure module, `state.js`, so it can be tested.
- Detection stays in `patterns.js`. Per-site region selectors go in a new pure module, `siteRules.js`.
- `content.js` learns to look inside shadow roots, mark site-rule regions and handle Alt+click reveal.
- All logic is tested in headless Chrome through small HTML test pages, with a stub for `chrome.*` where it is needed.

**Tech Stack:** Chrome MV3, plain JavaScript (no build step), headless Chrome for tests.

**Spec:** `docs/superpowers/specs/2026-12-18-share-safe-blur-v2-design.md`

## Global Constraints

- Chrome Manifest V3, `minimum_chrome_version` "111", plain JavaScript, no build step, no npm.
- New permission: `alarms` only.
- Stored settings always go through `normalizeSettings`. Live state stays in `chrome.storage.session`.
- Site rules only add blur. They never turn off pattern scanning.
- Scans of new or changed DOM nodes stay synchronous inside the MutationObserver callback. Deferring them to idle time would show text before it blurs.
- Leave `share-safe-blur/` (the old copy) untouched.
- This folder is not a git repository, so there are no commit steps. Each task ends with its test run instead.
- Reveal durations: Alt+click shows one item for **10 seconds**. "Show this site" lifts blur for **5 minutes**.

## Review Focus

1. **A page that was already open when settings change** (a site rule toggled off, a site added to the always list). Blur should update without a reload. Owner: Task 5, test `settings change re-applies areas`.
2. **A share or meeting tab closed while a reveal is running.** The reveal should expire on time and not leave a site unblurred for good. Owner: Task 3, test `expired reveal is ignored`.
3. **Schedule windows that cross midnight** (22:00–02:00). They should count as active at 01:00 on the next day. Owner: Task 3, test `overnight window`.
4. **Sensitive text inside a shadow root that appears after blur is already on.** It should blur. Owner: Task 5, test `late shadow root content blurs`.
5. **Ordinary numbers, dates and labels** like "File name:" or "Email address:". They should stay readable now that phones and personal data are on by default. Owner: Task 2, the should-not-match table.

---

### Task 1: Test harness

**Files:**
- Create: `tests/harness.js`, `tests/run.sh`, `tests/chrome-stub.js`, `tests/harness-selftest.html`

**Interfaces:**
- Produces, in `tests/harness.js` (globals):
  - `test(name: string, fn: () => void | Promise<void>)`
  - `assert(cond: boolean, msg?: string)`
  - `assertEqual(actual, expected, msg?: string)`: deep-compares using `JSON.stringify`.
  - `tick(ms = 0): Promise<void>`
  - `runTests(): Promise<void>`: runs the tests in order. It writes one line per test into `document.body`, `PASS: name` or `FAIL: name: message`, then a last line `RESULT: PASS n` or `RESULT: FAIL failed/total`.
- Produces, in `tests/chrome-stub.js`, `window.chrome` with:
  - `runtime.id`, `runtime.sendMessage`, `runtime.onMessage.add/removeListener`
  - `storage.local.get/set`, `storage.onChanged.add/removeListener`. `set` fires the `onChanged` listeners with area `'local'`.
  - `dom.openOrClosedShadowRoot(el)`
- Also produces `window.__stub`:
  - `local`: a plain object holding storage.
  - `sent`: messages sent to the background.
  - `respond(msg) => any`: a replaceable reply function. By default `hello` gets `{state: __stub.helloState}`.
  - `deliver(msg)`: calls the `onMessage` listeners.
  - `closedRoots`: a WeakMap. The stub wraps `Element.prototype.attachShadow` before any other script, so closed roots can be found.
- Produces `tests/run.sh [file...]`. It runs each `tests/*.html` (or the files given) using:

  ```
  "/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new --disable-gpu --no-first-run --user-data-dir=<temp dir> --allow-file-access-from-files --virtual-time-budget=30000 --dump-dom file:///<abs path>
  ```

  It prints the `FAIL:` and `RESULT:` lines and exits 1 if any page has a `FAIL:` line or no `RESULT:` line. Use `cygpath -m` to build the file URL, and percent-encode spaces.

- [ ] **Step 1:** Write `tests/harness-selftest.html`, which loads `harness.js`. It has three tests:
  - `passes` does `assertEqual(1+1, 2)`.
  - `async passes` does `await tick(5000)` (this proves virtual time skips the wait), then `assert(true)`.
  - `stub storage round-trips` loads `chrome-stub.js`, does `await chrome.storage.local.set({a:1})`, then `assertEqual((await chrome.storage.local.get('a')).a, 1)`.
- [ ] **Step 2:** Run `bash tests/run.sh tests/harness-selftest.html`. Expected: it fails because the files don't exist yet.
- [ ] **Step 3:** Implement `harness.js`, `chrome-stub.js` and `run.sh` as specified above.
- [ ] **Step 4:** Run `bash tests/run.sh tests/harness-selftest.html`. Expected: `RESULT: PASS 3` and exit 0. Then temporarily change one assertion to fail and confirm exit 1 with a `FAIL:` line. Put the assertion back.

---

### Task 2: Settings and detection rules (`patterns.js`)

**Files:**
- Modify: `extension/patterns.js`
- Create: `tests/patterns.html`, which loads `../extension/patterns.js` and `harness.js`

**Interfaces:**
- Produces `DEFAULT_SETTINGS` with these additions and changes:
  - `categories: {emails:true, secrets:true, accounts:true, ids:true, personal:true, phones:true, ips:false}`
  - `meetingMode: true`
  - `meetingSites: ['meet.google.com', 'zoom.us/wc', 'zoom.us/j']`
  - `schedule: []`
  - `alwaysSites: []`
  - `siteRules: {}`
- Produces `normalizeSettings(raw)`, which also validates the new fields:
  - `meetingSites` and `alwaysSites`: strings, trimmed, lower-cased, `www.` removed, empty entries dropped, at most 100 each.
  - `schedule`: items `{days: int[] in 0..6 (deduplicated, at least one), start: 'HH:MM', end: 'HH:MM'}`. Invalid items are dropped. At most 20.
  - `siteRules`: keeps only boolean values.
- `findMatches` and `maskString` keep their signatures. Each new rule carries `cat` and, where it applies, `check` and a `v` group.
- Produces exported `verhoeff(digits: string) => boolean`.

- [ ] **Step 1: Write the failing tests in `tests/patterns.html`.**

  Helper: `blurred(text, cats?)` runs `findMatches(text, buildConfig({categories: cats}))` and returns the matched substrings.

  Should match (expected blurred substring):

  | Input | Blurred | cat |
  |---|---|---|
  | `Aadhaar 2345 6789 0124` | `2345 6789 0124` | ids |
  | `234567890124` | whole | ids |
  | `PAN: ABCPE1234F` | `ABCPE1234F` | ids |
  | `IFSC HDFC0001234` | `HDFC0001234` | ids |
  | `pay priya.sharma@okhdfcbank now` | `priya.sharma@okhdfcbank` | ids |
  | `9876543210@ybl` | whole | ids |
  | `NI number QQ 12 34 56 C` | `QQ 12 34 56 C` | ids |
  | `AB123456C` | whole | ids |
  | `SSN 123-45-6789` | `123-45-6789` | ids |
  | `+1 415 555 0132` | whole | phones |
  | `+91 98765 43210` | whole | phones |
  | `call 9876543210` | `9876543210` | phones |
  | `Phone: (415) 555-0132` | `(415) 555-0132` | phones |
  | `Name: Priya Sharma` | `Priya Sharma` | personal |
  | `Ship to: 12 MG Road, Bengaluru 560001` | `12 MG Road, Bengaluru 560001` | personal |
  | `DOB: 14/03/1992` | `14/03/1992` | personal |
  | `Date of birth: 14 March 1992` | `14 March 1992` | personal |
  | `AZURE_STORAGE_KEY=abcd1234efgh` | `abcd1234efgh` | secrets |
  | `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=Zm9vYmFyYmF6cXV4==;` | `Zm9vYmFyYmF6cXV4==` | secrets |
  | `sk-proj-abcdefghijklmnopqrstuv` | whole | secrets (existing rule still works) |

  Should NOT match with default settings (each returns `[]`):
  - `234567890125` (fails Verhoeff)
  - `BG123456A`
  - `meet me @ybl later`
  - `2026-12-12`
  - `14:30:00`
  - `185.186.136.162`
  - `Order 1234567890`
  - `File name: report.pdf`
  - `IP address: 10.0.0.1`
  - `Enter your name:`
  - `KEYBOARD_LAYOUT=qwerty-us`
  - `MAX_TOKENS=4096`
  - `4111 1111 1111 1112`
  - `Ask the front desk for a token if you forget your password.`

  Category switches:
  - `blurred('SSN 123-45-6789', {ids:false})` is `[]`. SSN moved out of `accounts`.
  - `blurred('Name: Priya Sharma', {personal:false})` is `[]`.

  `normalizeSettings` tests:
  - `normalizeSettings(null).categories.phones === true`
  - `normalizeSettings({alwaysSites:[' WWW.Bank.com ', '', 5]}).alwaysSites` is `['bank.com']`
  - `normalizeSettings({schedule:[{days:[1,1,9],start:'09:00',end:'17:00'},{days:[],start:'x',end:'y'}]}).schedule` is `[{days:[1],start:'09:00',end:'17:00'}]`
  - `normalizeSettings({siteRules:{'gmail-list':false, x:'no'}}).siteRules` is `{'gmail-list':false}`
  - Old stored settings without the new keys get all the defaults.

- [ ] **Step 2:** Run `bash tests/run.sh tests/patterns.html`. Expected: FAIL lines for the new cases.
- [ ] **Step 3: Implement it in `extension/patterns.js`.**
  - Move the SSN rule to `cat:'ids'`.
  - Rewrite the phone rule to the spec's three conditions: a `+` country code, a label (`Phone|Mob|Mobile|Tel|Cell`), or a 10-digit Indian mobile starting 6–9 that isn't joined to other digits.
  - Personal labels must not follow a word plus a space. Use a lookbehind such as `(?<![A-Za-z] ?)`, which rules out `File name:` and `Email address:`. The value runs to the end of the line, at most 80 characters, and must be non-empty.
  - The env-var rule needs `SECRET|TOKEN|KEY|PASSWORD|PASS|PWD|APIKEY` as a whole `_`-separated segment, and a value of at least 6 characters.
  - UPI handles: `okhdfcbank, okicici, oksbi, okaxis, ybl, ibl, axl, paytm, upi, apl, yapl, ptyes, ptaxis, pthdfc, ptsbi, icici, sbi, axisbank, hdfcbank, kotak, idfcbank, freecharge, jupiteraxis, airtel, jio, waicici, wahdfcbank, wasbi, waaxis`.
  - Confirm that `MAYBE` still lets every new should-match input through.
- [ ] **Step 4:** Run `bash tests/run.sh tests/patterns.html`. Expected: `RESULT: PASS`.

---

### Task 3: Blur decision logic (`state.js`)

**Files:**
- Create: `extension/state.js` (exposes `globalThis.ShareSafeState`, no DOM, no `chrome.*`), `tests/state.html`

**Interfaces:**
- Consumes the `normalizeSettings` output from Task 2.
- Produces:
  - `siteKeyFor(url: string) => string`: the lower-cased hostname with `www.` removed. File URLs give `'local-file'`; anything unparseable gives `''`.
  - `hostMatches(host: string, entryHost: string) => boolean`: an exact match or a subdomain match.
  - `isMeetingUrl(url: string, meetingSites: string[]) => boolean`. An entry is `host` or `host/pathPrefix`. The bare entry `meet.google.com` only matches paths of the form `/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:$|[/?#])/`.
  - `isAlwaysSite(url: string, alwaysSites: string[]) => boolean`
  - `inSchedule(schedule, date: Date) => boolean`. The start is inclusive and the end exclusive. When `end <= start`, the window runs overnight, and the hours after midnight belong to the day *after* a listed day.
  - `tabState(world, tab) => {active: boolean, blurPage: boolean, mask: boolean, reason: 'manual'|'sharing'|'meeting'|'schedule'|'always'|null}`.
    - `world = {settings, manualOn: boolean, sessions: {tabId}[], meetingTabIds: number[], scheduleOn: boolean, reveals: {[siteKey]: untilMs}, now: number}`
    - `tab = {id: number, url: string}`
    - `active` means some global reason is on: manual, sharing, meeting or schedule.
    - `reason` is the first reason that applies to this tab, in priority order manual > sharing > meeting > schedule > always. The sharing tab is skipped for `sharing`, and a meeting tab is skipped for `meeting`, unless `settings.blurSharingTab` is on.
    - `blurPage = reason !== null && !(reveals[siteKeyFor(url)] > now)`
    - `mask = active && settings.maskNotifications`
    - `sharing` requires `settings.autoDetect`, and `meeting` requires `settings.meetingMode`.

- [ ] **Step 1: Write the failing tests in `tests/state.html`.** Tests, with their assertions:
  - `meet code url`: `isMeetingUrl('https://meet.google.com/abc-defg-hij', D)` is true. `.../landing` is false.
  - `zoom web client`: `https://us02web.zoom.us/wc/123/join` is true. `https://zoom.us/pricing` is false.
  - `subdomain always site`: `isAlwaysSite('https://netbanking.hdfcbank.com/x', ['hdfcbank.com'])` is true. `https://nothdfcbank.com` is false.
  - `weekday window`: a 09:00–17:00 Mon–Fri window is on at Wed 10:00, off at Wed 17:00 and off at Sat 10:00.
  - `overnight window`: `{days:[5], start:'22:00', end:'02:00'}` is on at Fri 23:00 and at Sat 01:00, and off at Sat 03:00.
  - `sharing excludes sharing tab`: with a session on tab 1, tab 1 gets `reason null` and tab 2 gets `'sharing'`. With `blurSharingTab:true`, tab 1 gets `'sharing'`.
  - `meeting excludes meeting tab`: the same pattern with `meetingTabIds:[1]`. With `meetingMode:false`, every tab gets `reason null` and `active false`.
  - `manual wins`: manual on and tab 1 sharing gives tab 1 `reason 'manual'`.
  - `always site only`: nothing global is on and the tab URL is on the always list, so the result is `{active:false, blurPage:true, reason:'always', mask:false}`.
  - `reveal lifts blur`: `reveals {'bank.com': now+1000}` gives `blurPage false` while `reason` is still `'always'`.
  - `expired reveal is ignored`: `reveals {'bank.com': now-1}` gives `blurPage true`.
- [ ] **Step 2:** Run `bash tests/run.sh tests/state.html`. Expected: it fails.
- [ ] **Step 3:** Implement `extension/state.js` to the interfaces above, using the same IIFE and `globalThis` style as `patterns.js`.
- [ ] **Step 4:** Run `bash tests/run.sh tests/state.html`. Expected: `RESULT: PASS`.

---

### Task 4: Site rules (`siteRules.js`)

**Files:**
- Create: `extension/siteRules.js` (exposes `globalThis.ShareSafeSiteRules`, pure), `tests/siteRules.html`

**Interfaces:**
- Consumes `hostMatches` and `siteKeyFor` from `state.js`. `siteRules.js` must load after `state.js` everywhere it is used.
- Produces:
  - `RULES: {id: string, site: string, label: string, hosts: string[], path?: RegExp, selectors: string[], note: string}[]`
  - `rulesFor(url: string, enabled: {[id]: boolean}) => string`: a comma-joined selector list. A rule counts as on unless `enabled[id] === false`.
- Rule ids, with starting selectors. These are best-effort, and the user confirms them on real accounts. Each rule's `note` says what it is meant to cover.

  | id | Hosts | Starting selectors |
  |---|---|---|
  | `gmail-list` | `mail.google.com` | `tr.zA` |
  | `gmail-message` | `mail.google.com` | `div.a3s`, `span.gD`, `span.g2` |
  | `outlook-list` | `outlook.office.com`, `outlook.live.com`, `outlook.office365.com` | `[data-app-section="MessageList"]` |
  | `outlook-reading` | same hosts | `#ReadingPaneContainerId` |
  | `slack-sidebar` | `app.slack.com` | `.p-channel_sidebar__list` |
  | `slack-messages` | `app.slack.com` | `.c-virtual_list__scroll_container[role="list"]` |
  | `whatsapp-chats` | `web.whatsapp.com` | `#pane-side` |
  | `whatsapp-conversation` | `web.whatsapp.com` | `#main` |
  | `teams-chats` | `teams.microsoft.com`, `teams.live.com` | `[data-tid="chat-list"]`, `[data-tid="simple-collab-dnd-rail"]` |
  | `discord-dms` | `discord.com` | `nav[aria-label="Private channels"]`, `[aria-label="Direct Messages"]` |
  | `github-settings` | `github.com` | `main`, with path `/(^|\/)settings(\/|$)/` |
  | `aws-account` | `console.aws.amazon.com` (subdomains included) | `[data-testid="awsc-nav-account-menu-button"]`, `#nav-usernameMenu`, `[data-testid="awsc-copy-accountid"]` |

- [ ] **Step 1: Write the failing tests in `tests/siteRules.html`:**
  - `rulesFor('https://mail.google.com/mail/u/0/#inbox', {})` includes `tr.zA` and `div.a3s`.
  - `{'gmail-list': false}` drops `tr.zA` and keeps `div.a3s`.
  - GitHub `https://github.com/me/repo/settings/secrets/actions` includes `main`. `https://github.com/me/repo` gives `''`.
  - `https://us-east-1.console.aws.amazon.com/x` includes `#nav-usernameMenu`.
  - `https://example.com` gives `''`.
  - Every selector in `RULES` parses: `document.createDocumentFragment().querySelector(sel)` doesn't throw.
  - Every rule id is unique.
- [ ] **Step 2:** Run `bash tests/run.sh tests/siteRules.html`. Expected: it fails.
- [ ] **Step 3:** Implement `extension/siteRules.js`.
- [ ] **Step 4:** Run `bash tests/run.sh tests/siteRules.html`. Expected: `RESULT: PASS`.

---

### Task 5: Content script coverage (shadow roots, fields, site-rule areas)

**Files:**
- Modify: `extension/content.js`, `extension/content.css`, `extension/hook.js`, `extension/manifest.json` (the content script `js` becomes `["patterns.js", "state.js", "siteRules.js", "content.js"]`)
- Create: `tests/content.html`. It loads, in order: `chrome-stub.js`, `harness.js`, `../extension/hook.js`, `patterns.js`, `state.js`, `siteRules.js`, `content.js`. Before `content.js` loads, it sets `__stub.helloState = {active:true, blurPage:true, mask:false, reason:'manual'}`.

**Interfaces:**
- Consumes `rulesFor` (Task 4), `findMatches` (Task 2), and the `state` message shape `{active, blurPage, mask, reason}` (Task 3).
- Produces these DOM contracts, which Task 6 relies on:
  - Region elements get `data-ssb-area`. The CSS is `html[data-share-safe-blur~='on'] [data-ssb-area] { filter: blur(9px) !important; }`.
  - Every shadow root the script finds gets a constructed stylesheet with these unconditional rules:
    - `::highlight(share-safe-blur)`, same as in `content.css`
    - `[data-ssb-field],[data-ssb-area],[data-ssb-pick],[data-ssb-text] { filter: blur(...) !important }`
    - `[data-ssb-revealed] { filter: none !important }`

    The sheet is removed from the shadow roots when blur turns off.
  - `hook.js` wraps `Element.prototype.attachShadow`. After the call it dispatches `new CustomEvent('share-safe-blur-shadow', {bubbles: true, composed: true})` on the host element.
  - The content script listens for that event on `document`, in the capture phase. It also checks `chrome.dom.openOrClosedShadowRoot(el)` for every element during `scanTree`.
- Field blurring now also tags (with `data-ssb-field`) inputs whose `autocomplete` contains `name`, `given-name`, `family-name`, `street-address`, `address-line1`, `postal-code`, `tel` or `bday`. Editable regions (`[contenteditable]`) are covered by the normal text scan. Add a test to prove it.
- When `storage.onChanged` fires for `settings` (which includes `siteRules` and `alwaysSites`) or `picks`, the script re-applies everything (the existing `rebuild()`), including areas.

- [ ] **Step 1: Write the failing tests in `tests/content.html`.**

  Helper: `blurredTexts()` returns `[...CSS.highlights.get('share-safe-blur')].map(r => r.toString())`.

  Tests:
  - `light DOM email blurs`: `blurredTexts()` includes the email in a `<p>`.
  - `open shadow root blurs`: a custom element made before `content.js` loads, with an open root containing `tok_f316c6e710603c40`. The text is included.
  - `closed shadow root blurs`: the same with `mode:'closed'`.
  - `late shadow root content blurs`: after start-up, append a host, then `attachShadow`, then put the email inside, then `await tick()`. The email is included. Then change the shadow text node's `data` to another email, `await tick()`, and the new email is included.
  - `shadow root gets stylesheet`: `chrome.dom.openOrClosedShadowRoot(host).adoptedStyleSheets.length >= 1`.
  - `autocomplete name field`: `<input autocomplete="name" value="Priya Sharma">` gets `data-ssb-field`.
  - `contenteditable`: typing `boss@example.com` into a `contenteditable` div (setting a text node, then `tick`) is included.
  - `settings change re-applies areas`: the page is served from `file:`, so `rulesFor` gives `''`. Stub `ShareSafeSiteRules.rulesFor` to return `'#fake-inbox'`, trigger `chrome.storage.local.set({settings: {...}})`, `await tick(50)`. `#fake-inbox` has `data-ssb-area`. After `__stub.deliver({type:'state', state:{active:false, blurPage:false, mask:false, reason:null}})`, no element has `data-ssb-area` and the shadow root's sheets are removed.
- [ ] **Step 2:** Run `bash tests/run.sh tests/content.html`. Expected: the shadow, field and area tests fail.
- [ ] **Step 3: Implement it.**
  - In `content.js`, keep one `MutationObserver` per shadow root, registered in a `Map<ShadowRoot, MutationObserver>` and disconnected in `disableBlur`. Scan each new root.
  - Compute the area selector as `rulesFor(location.href, settings.siteRules)` and apply it in `scanTree` the same way as `pickSelector`.
  - Add the `hook.js` wrapper and the `content.css` rule.
- [ ] **Step 4:** Run `bash tests/run.sh`. Expected: every page prints `RESULT: PASS`, including Tasks 1–4.

---

### Task 6: Reveal (Alt+click and site reveal) in the content script

**Files:**
- Modify: `extension/content.js`, `extension/content.css` (add `html [data-ssb-revealed] { filter: none !important; }`)
- Test: `tests/content.html` (add tests)

**Interfaces:**
- Consumes the DOM contracts from Task 5.
- Produces the behaviour: while `blurOn`, an Alt+click (`click` with `altKey`, capture phase, on `window`) on blurred content shows it for `REVEAL_MS = 10000`.
  - **Highlighted text:** find the range whose `getClientRects()` contain the point. Remove it from the highlight, and after `REVEAL_MS`, rescan its node if it is still connected.
  - **Elements:** use the nearest ancestor with `data-ssb-area`, `data-ssb-pick`, `data-ssb-field` or `data-ssb-text`. Set `data-ssb-revealed` on it, and remove that attribute after `REVEAL_MS`.
  - If something was revealed, call `preventDefault()` and `stopPropagation()`. Otherwise leave the click alone.
  - Site reveal needs nothing in the content script: the background sends `blurPage:false`.

- [ ] **Step 1:** Add these failing tests:
  - `alt-click reveals text for 10s`: dispatch `new MouseEvent('click', {altKey: true, clientX, clientY, bubbles: true})` at the centre of the email range's first rect. `blurredTexts()` no longer includes it. After `await tick(10500)`, it is included again.
  - `alt-click reveals area`: on an element with `data-ssb-area`, the element gets `data-ssb-revealed`, and loses it after `tick(10500)`.
  - `plain click does nothing`: without `altKey`, `blurredTexts()` doesn't change and `defaultPrevented` is false.
- [ ] **Step 2:** Run `bash tests/run.sh tests/content.html`. Expected: the new tests fail.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run `bash tests/run.sh`. Expected: everything passes.

---

### Task 7: Background wiring

**Files:**
- Modify: `extension/background.js` (`importScripts('patterns.js', 'state.js')`), `extension/manifest.json` (add `"alarms"` to permissions)

**Interfaces:**
- Consumes `tabState`, `isMeetingUrl`, `inSchedule` and `siteKeyFor` from Task 3.
- Session storage gains `meetingTabIds: number[]` and `reveals: {[siteKey]: untilMs}`.
- `broadcast()`:
  - builds `world` once, with `scheduleOn = inSchedule(settings.schedule, new Date())`;
  - sends each tab `tabState(world, {id, url})`;
  - sets the badge per tab with `setBadgeText({tabId, text: state.blurPage ? 'ON' : ''})`;
  - sets the title per tab from `reason`.
- Meeting tabs:
  - `tabs.onUpdated`, when `url` changes, adds or removes the tab id from `meetingTabIds` using `isMeetingUrl`.
  - `tabs.onRemoved` removes it.
  - `onStartup` and `onInstalled` rebuild the list from `tabs.query({})`.
  - It broadcasts only when the list actually changed.
- Schedule: `chrome.alarms.create('tick', {periodInMinutes: 1})` on startup and install. On `'tick'`, recompute `scheduleOn` and broadcast only if it changed. Keep the last value in `storage.session.scheduleOn`.
- New messages, all run through `queue()`:
  - `set-always {site: string, on: boolean}` adds `site` to or removes it from `settings.alwaysSites`, then saves the normalized settings. The existing storage listener broadcasts.
  - `reveal-site {site: string}` sets `reveals[site] = now + 5*60*1000`, creates the alarm `reveal:<site>` with `when` at that time, and broadcasts. When that alarm fires, it deletes the key and broadcasts.
  - `unreveal-site {site}` deletes the key, clears the alarm and broadcasts.
  - `get-status {tabId?: number, url?: string}` adds `tab: tabState(...)` when `tabId` is given, plus `meeting: boolean` and `scheduleOn: boolean`, to the existing fields.
- `hello` replies with `tabState` for the sender's tab.

- [ ] **Step 1: Manual check list.** The background script can't be loaded headless, because branded Chrome ignores `--load-extension`, so these checks happen in Chrome. Write them as a `## Manual checks` section at the bottom of `test.html`'s instructions:
  1. Open `https://meet.google.com/abc-defg-hij` in one tab. `test.html` in another tab blurs, and the badge on the Meet tab is blank. Close the Meet tab, and blur stops within 1 second.
  2. Add a schedule window covering the next 2 minutes. Blur starts within 1 minute, and stops within 1 minute after the window ends.
  3. Add `example.com` to the always list. `https://example.com` blurs with nothing else on, and other tabs don't.
  4. On that site, "Show this site for 5 minutes" unblurs it. The alarm re-blurs it after 5 minutes. "Blur it again" ends the reveal early.
  5. Alt+Shift+B and a test share still work as before.
- [ ] **Step 2:** Implement it.
- [ ] **Step 3:** Run `bash tests/run.sh`. Expected: everything passes. Nothing in `tests/` loads `background.js`, but this catches shared-module breakage.
- [ ] **Step 4:** Ask the user to reload the extension and run manual checks 1–5. Record the result.

---

### Task 8: Popup and options UI

**Files:**
- Modify: `extension/popup.html`, `extension/popup.js`, `extension/options.html`, `extension/options.js`, `extension/ui.css` (only if a new element needs styling; reuse the `.row`/`.switch`/`.btn`/`.link` classes)
- Load `state.js` (and `siteRules.js` on the options page) after `patterns.js` in both pages.

**Interfaces:**
- Consumes the `get-status`, `set-always`, `reveal-site` and `unreveal-site` messages from Task 7, `RULES` from Task 4, and `siteKeyFor` from Task 3. Replace the popup's own `siteKeyFor` with this one.

**Popup:**
- The status line uses `tab.reason`:

  | `reason` | Status text |
  |---|---|
  | `manual` | Blurring because Blur now is on. |
  | `sharing` | (the existing sharing description) |
  | `meeting` | Blurring because a meeting is open. |
  | `schedule` | Blurring during your scheduled time. |
  | `always` | This site is always blurred. |

- New switch "Always blur this site" (`id="always"`), sending `set-always`.
- New button "Show this site for 5 minutes" (`id="reveal"`). While a reveal is active, it becomes "Blur this site again" and sends `unreveal-site`. Under it, a note: "Anything you reveal is visible to everyone watching your share."
- Both controls are disabled on pages the extension can't script (the existing `canScript`).

**Options page:**
- "What to blur" gets rows for `categories.ids` ("ID numbers": Aadhaar, PAN, UPI, IFSC, SSN, UK National Insurance) and `categories.personal` ("Labelled names, addresses and dates of birth").
- The phones row loses its "Off by default" text.
- New sections:
  - **Meeting pages:** a switch `meetingMode`, and a textarea `meetingSites`, one entry per line.
  - **Schedule:** a list of windows, each with day checkboxes, start and end times, and Remove. Plus an Add window button.
  - **Always-blurred sites:** a textarea `alwaysSites`, one per line.
  - **Built-in site rules:** one switch per `RULES` entry, keyed `siteRules.<id>`, showing `site` and `label`. The `data-key` handler must treat a missing `siteRules` value as on.
- Update the "Sharing from a desktop app" note to point to meeting mode, the schedule and always-blurred sites.

- [ ] **Step 1:** Implement it.
- [ ] **Step 2:** Run `bash tests/run.sh`. Expected: everything passes.
- [ ] **Step 3:** Ask the user to reload the extension. Open the options page and the popup, toggle each new control once, and confirm `chrome.storage.local.settings` changes in the service worker console (`chrome.storage.local.get('settings').then(console.log)`).

---

### Task 9: Test page and docs

**Files:**
- Modify: `test.html`, `CLAUDE.md`

- [ ] **Step 1:** Update `test.html`:
  - Point the intro at `extension/`.
  - Move the phone example to "Should blur".
  - Add should-blur and should-stay-readable rows for every Task 2 table entry.
  - Add an open and a closed shadow-DOM component, a "Attach a component later" button, a contenteditable box, an `autocomplete="name"` field, and a mock inbox `<div id="fake-inbox">` with instructions to pick it with the area picker.
  - Add the Task 7 manual checks.
  - Remove the `MY_WORDS` reference.
- [ ] **Step 2:** Update `CLAUDE.md`:
  - Add the new modules (`state.js`, `siteRules.js`) and the new message types.
  - Note that `tests/run.sh` runs the headless test pages, and that `content.js` must load after `state.js` and `siteRules.js`.
  - Replace the Node one-liner with `bash tests/run.sh tests/patterns.html`.
- [ ] **Step 3:** Run `bash tests/run.sh`. Expected: every page prints `RESULT: PASS`. Then ask the user to load `extension/`, open `test.html`, and confirm each section behaves as labelled.
