# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Share-Safe Blur is a Chrome Manifest V3 extension. While the user is presenting, an AI model (Claude Haiku or Gemini Flash, picked in Options) reads each blurred tab's visible text and decides what is confidential: names, addresses, emails, phones, ID and account numbers, secrets, internal hosts and codenames, the user's own words. That text blurs. **There is no regex or string-matching detection and no simulated model in this repo**; without a key in `extension/.env`, AI detection is off. Not AI, because they are not text matching: field blur by field type, site-rule regions and picked areas (selectors), notification hiding.

Everything is plain JavaScript, with no build step, package manager or linter.

The extension lives in `extension/`. (An older minimal copy, `share-safe-blur/`, was deleted on 2026-12-18.)

**Watch out for stripped characters.** The files in `extension/` once had every `*` and `\` stripped out, probably by copying them through a markdown renderer. That left unclosed comments, broken regexes and `postMessage(…, '')`. `tests/syntax.html` exists to catch that kind of damage. If you paste code from elsewhere, run it.

## Running and testing

- **Automated tests:** run `bash tests/run.sh` (all pages) or `bash tests/run.sh tests/settings.html` (one page). Each `tests/*.html` page runs in headless Chrome (`--virtual-time-budget=180000`, so timers, including the 3 s scan batching, are fast-forwarded) and prints `PASS:`/`FAIL:` lines and a final `RESULT:` line. The script exits 1 on any failure. Node is not needed. Override the browser path with `CHROME=…`.
  - `settings.html`: settings normalisation and the category switches.
  - `state.html`: the blur decision logic. `siteRules.html`: the site rules.
  - `content.html`: the real `hook.js` and `content.js`, against `tests/chrome-stub.js` with a stand-in model answering `ai-detect`. Covers waiting blur, batching, the scan cache, retries, no key, shadow DOM, fields, areas and Alt+click reveal.
  - `ui.html` and `options-ui.html`: smoke tests for the popup and options page.
  - `syntax.html`: parses every extension script and checks that CSS comments are closed.
  - `aiSchema.html`, `aiProviders.html`, `aiScan.html`: the AI modules (validator, request builders and SSE parsers against recorded fixtures in `tests/fixtures/`, the prompt and the attempt-and-retry loop).
  - `bench.html`: the benchmark task set and scoring.
  - `demo.html`: loads `test.html` with the content scripts injected at the top of `<head>`, with a stand-in model, and checks what blurs and what stays readable on each demo screen.
- **Live-site check** (needs updating: with no model behind it, pages only show areas and waiting blur): `powershell -NoProfile -ExecutionPolicy Bypass -File tests\live.ps1 [url ...]` opens real public pages (AWS docs, Wikipedia, GitHub) in headless Chrome over the DevTools protocol. It injects the real content scripts with blur forced on and reports what was blurred. It needs internet access and isn't part of `run.sh`, because live sites change.
- **Real-extension check:** `powershell -NoProfile -ExecutionPolicy Bypass -File tests\extension.ps1` loads `extension/` unpacked into headless **Edge** (branded Chrome ignores `--load-extension`; override the path with `EDGE=…`). It serves the project with `python -m http.server` and drives `test.html`, `tests/fixtures/share-page.html` and the popup over the DevTools protocol. It's the only automated test of `background.js`, real share detection and the keyboard shortcut. It isn't part of `run.sh`. It loads a temp copy of `extension/` with a dummy key in `.env`, and replaces `fetch()` in the service worker with a stand-in Anthropic API that streams Messages-API SSE, so the real AI pipeline runs with no real call. It checks automatic detection on the demo, the popup's scan totals and Scan this page now. Anything it can't reach (meeting mode, schedule, badges, pressing the shortcut) is in the "Manual checks" list at the bottom of `test.html`.
- **AI benchmark:** `powershell -NoProfile -ExecutionPolicy Bypass -File tests\ai-bench.ps1` opens `extension/bench.html` in headless Edge, runs the 12 tasks in `extension/bench/tasks.js` on both providers, and writes `docs/ai-benchmark.md`. **With keys in `extension/.env` it makes real API calls and costs money**, so it is never part of `run.sh`. Providers without a key are skipped; with none it does nothing.
- **Shortcut:** the default is `Ctrl+Shift+Y`. Chrome and Edge silently leave a command unassigned when its `suggested_key` clashes with a browser shortcut (Alt+Shift+B and Alt+Shift+X both do), and suggested keys only apply on a fresh install. `extension.ps1` checks the assignment.
- **Load the extension unpacked:** go to `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `extension/`. Chrome 111 or newer is required. After editing, click reload on the extension card.
  - `onInstalled` re-injects the scripts only into tabs already open on `http`/`https` pages, so reload `file://` pages such as `test.html` yourself.
  - A re-injected `hook.js` does nothing (it marks itself with a non-configurable `__shareSafeBlurHook` flag), so reload the page after changing it.
- **`test.html` is the showcase and manual test page.** For `file://` pages, turn on "Allow access to file URLs".
  - It has tabbed lookalike screens (Mail, Chat, Bank, Cloud console, Checkout, Code settings, Notes, Edge cases) with fake data, and a control bar to start or stop a share, add content later, and so on.
  - Its `<meta name="share-safe-blur-demo">` makes the content script apply every enabled built-in site rule (`allRules`). So the Mail and Chat screens use the real Gmail and Slack selectors, and the rule switches in Settings visibly take effect.
  - The Notes screen holds unlabelled names, a codename, internal hosts and an address: text with no label or fixed format, for the AI model to find.
  - Never use `<main>` or `id="main"` on the demo outside the Code settings screen, because the GitHub and WhatsApp rules would blur it.

## Architecture (`extension/`)

Pure modules, shared through `globalThis` and free of DOM or `chrome.*` code:
- **`settings.js` (`ShareSafeSettings`):** `DEFAULT_SETTINGS`, `normalizeSettings` (always run stored settings through it), `migrateSettings`, `aiPrice`, and `CATEGORY_KINDS`/`enabledKinds` (which finding categories each switch covers; `other` is always on).
- **`state.js` (`ShareSafeState`):** `tabState(world, tab)` returns `{active, blurPage, mask, reason}`.
  - `reason` is one of `manual > sharing > meeting > schedule > always`, in that order of priority.
  - The sharing tab and meeting tabs are left out of the `sharing` and `meeting` reasons unless `blurSharingTab` is on, or the session has `blurSelf` (set by `content.js` for shares started on the demo page).
  - A reveal (`reveals[siteKey] > now`) lifts the blur.
  - Also here: `isMeetingUrl`, `inSchedule` (overnight windows are supported), `siteKeyFor`, `hostMatches`.
- **`siteRules.js` (`ShareSafeSiteRules`):** `RULES` holds per-site region selectors, and `rulesFor(url, settings.siteRules)` returns the selectors for a page, and `allRules(enabled)` returns every rule's selectors (used for the demo page). A rule is on unless it's set to `false`. Rules only add blur.

Runtime pieces:
1. **`hook.js` (MAIN world, `document_start`)** does three jobs:
   - wraps `getDisplayMedia` to detect shares (it notices the end through the track `ended` event, `stop`/`clone` and a 1.5s poll);
   - wraps `Notification` and `showNotification` to hide notification text while masking is on;
   - wraps `attachShadow`, so each new shadow root fires a `share-safe-blur-shadow` event on its host.
2. **`content.js` (ISOLATED world)** loads after `settings.js`, `state.js` and `siteRules.js`, in the order the manifest lists them. It applies the `state` it receives:
   - splits the page into blocks (`BLOCK_TAGS`), sends each unseen block's text to the background (`ai-detect`, batched: at most 5 requests of 20,000 characters, one batch per 3 s) and keeps the text blurred in the `share-safe-blur-wait` highlight until its reply arrives; what the model reports goes into the `share-safe-blur` highlight wherever it appears. Scanned texts are cached until blur turns off. A failed scan keeps its text blurred and retries with back-off; `no-key` stops waiting;
   - sets tokens on `<html data-share-safe-blur="on fields alerts">`, without which `content.css` does nothing;
   - tags elements with `data-ssb-field`, `data-ssb-pick` (user picks, saved in `storage.local.picks` by hostname) and `data-ssb-area` (site rules);
   - masks `document.title` (shown as the site name until the model has checked it), runs the area picker, and handles Alt+click reveal (10s, `data-ssb-revealed`).

   It also looks inside open and closed shadow roots (`chrome.dom.openOrClosedShadowRoot`), giving each its own `MutationObserver` and a constructed stylesheet, both removed when blur turns off. New text is put in the waiting highlight synchronously in the observer callback, so it never shows before the model has seen it.
3. **`background.js` (service worker)** is the single source of truth.
   - **Storage:** `storage.session` holds `sessions` (keyed `tabId:frameId:id`), `manualOn`, `meetingTabIds`, `reveals` and `scheduleOn`. `storage.local.settings` holds the settings.
   - **Changes:** all go through the promise `queue()`. `broadcast()` then sends each tab its `tabState` and sets a per-tab badge and title.
   - **Alarms:** a 1-minute `tick` alarm checks the schedule, and a `reveal:<site>` alarm ends each 5-minute site reveal.
   - **AI scans** run here too (see below), so a scan finishes even when the popup closes.

Share-prep agent ("Get ready to share (AI agent)" in the popup opens `agent.html`), on the model picked in Options:
- **`agent.js` (`ShareSafeAgent`):** `TOOLS` (name, description, JSON schema), `SYSTEM_PROMPT`, `checkInput` (helpful errors for bad tool input) and `runAgent`: calls the model in a loop (at most 10 steps), each call carrying the whole history (`user`, `assistant {text, toolCalls, raw}`, `tool {results}`), and emits `step`, `thought`, `tool_call`, `tool_result`, `usage`, `final`, `error`.
- **`agentModels.js` (`ShareSafeAgentModels`):** `buildAgentRequest`/`parseAgentReply`/`callModel` for Claude (Messages API tool use, not streamed) and Gemini (`generateContent` function calling; **unconfirmed against a real key**). `raw` is the provider's reply content, sent back unchanged: Claude needs its thinking blocks, Gemini its thought signatures.
- **Tools** live in `background.js` (`AGENT_TOOLS`): `list_open_tabs`, `read_tab_text {tabId}` (30,000 characters of `get-page-text {whole: true}`, hidden screens and areas included), `blur_on_tab {tabId, texts}` (sends `ai-items`, category `other`), `always_blur_site {site}`, `turn_on_blur` (same as Blur now). They only add blur. The `agent` port is for extension pages only; closing the agent page stops the run. `agent-page.js` renders the chain. Tested in `tests/agent.html` and `tests/extension.ps1` (scripted stand-in model).

AI detection (`importScripts` in `background.js`; all pure except the transport):
- **`aiSchema.js` (`ShareSafeAISchema`):** `validate(raw, pageText)` is the only gate for a reply: one object `{items: [{text, category, reason}]}`, at most 50 items, every `text` copied from the page. Its error messages go back to the model in the retry, so keep them plain. `ItemStream` emits each item as soon as it is complete in the streamed text.
- **`aiProviders.js` (`ShareSafeAIProviders`):** request builders and SSE parsers for Claude (Messages API, `claude-haiku-5-5`) and Gemini (Interactions API, `gemini-3.8-flash`), error mapping, `cost`, `parseEnv` and `streamText` (raw `fetch`, no SDK). **The Gemini request body and event names are unconfirmed**, written from the docs without a key; check them against a real response first.
- **`aiScan.js` (`ShareSafeAIScan`):** `buildSystemPrompt({kinds, customTerms})` (only the enabled categories; custom terms are reported as `other`) and `runScan`, which also drops findings outside `kinds`: at most two attempts, the second carrying the validation error. Transport errors are not retried. Reports `metrics {attempts, firstValid, finalValid, ttftMs, totalMs, input, output, cost}`.
- **Keys:** `background.js` fetches `extension/.env` (git-ignored; `extension/.env.example` shows the format) and keeps keys in worker memory only. They never reach pages, the content script, the popup or storage. Never commit a real key; `tests/syntax.html` scans for key-shaped strings.
- **`aiDetect` in `background.js`:** runs a scan only if the sending tab is blurred right now, with the Options model; at most 3 calls at once; streams `ai-items` to the sending frame and keeps per-tab totals for the popup (`ai-status {tabId}`).
- **Page text** goes to the provider raw (passwords included); areas and picks are left out. "Scan this page now" in the popup (`collectPageText()`, first 20,000 characters) adds its findings to the same blur.

Message protocol:
- **Page ↔ content script:** `window.postMessage(…, '*')` with `{'share-safe-blur': true, dir: 'up'|'down', type}`, using `share-start`, `share-stop`, `hook-ready`, `mask` and `sync`.
- **To background:**
  - from the content script: `hello` (the reply carries `state`), `share-start`, `share-stop`;
  - from the popup and options page: `get-status` (pass `{tabId, url}` to get `tab` and `revealUntil`), `set-manual`, `set-always {site, on}`, `reveal-site {site}`, `unreveal-site {site}`, `ai-status` (`{provider, claude: {ready, model}, gemini: {...}, tab}`).
  - the `ai-scan` port (extension pages only): post `{type: 'scan', tabId, provider}` (popup) or `{type: 'scan-text', pageText, provider}` (benchmark); it sends back `start`, `delta`, `item`, `retry`, then `done {items, metrics}` or `error {message}`.
  - from the content script: `ai-detect {text}`, answered `{ok, items}` or `{ok: false, code: 'off'|'no-key'|'error', error}`.
- **Background → content script:** `state`, `ai-items {items}` (any frame), and `get-page-text` (top frame). The popup sends `start-picker` and `ai-state` straight to the tab's top frame. The content script also answers `ping`, and re-applies itself when `settings` or `picks` change in storage.
