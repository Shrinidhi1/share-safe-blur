# AI detection replaces the regex rules (repo copy only)

Approved 2026-12-19. Applies to `share-safe-blur-github/` only; the root `extension/` keeps regex and the simulator.

## Intent
The repo version must really use an AI model to decide what is confidential, both for the automatic blur and
for "Scan with AI". No regex or string-matching detection, no simulated model.

## Decisions (the user's)
- AI only: the regex rules, validators (Luhn, mod-97, Verhoeff), the balance-label trick and the `[hidden]`
  redaction are removed. Raw visible text goes to the provider.
- No simulator in the repo. No key in `extension/.env` means AI detection is off; the popup and Options say
  "No API key in extension/.env — AI detection is off."
- Scans run when blur turns on for a tab, then for changed parts only, throttled to one request batch every
  3 seconds; text already scanned is never sent again. Long pages go in 20,000-character pieces, at most 5 per batch.
- The model for automatic scans is chosen in Options (`settings.ai.provider`, Claude Haiku 5.5 by default).
- Text that has not been scanned yet stays blurred ("waiting" blur), and clears down to the findings when the
  reply arrives. Failed scans keep the text blurred and retry with back-off.

## My calls
- Kept, because they are not text matching: field blur by field type/autocomplete, site area rules and picks
  (page selectors), notification hiding (replaces the whole text), Alt+click reveal.
- Field values are no longer inspected (that was regex); fields blur by type only.
- The tab title is scanned like a block; until its reply arrives the title shows the site name.
- Category switches tell the model what to report and filter its findings. New categories: IP addresses map to
  `ip_address` (added to the schema), plus an "Internal hostnames and codenames" switch (`internal`).
- Custom terms are given to the model in the prompt ("also report these"); no string matching.
- Locating a returned finding on the page (to draw the blur) uses its exact text; the model decides what is
  sensitive, the code only finds where that text sits.
- `patterns.js` becomes `settings.js` (`ShareSafeSettings`): only settings code is left in it.
- "Scan with AI" stays as a manual full-page scan with the model picker. "Clear AI blur" is removed: AI findings
  are now the blur itself. Findings blur while blur is on; turning blur off clears them and the scan cache.
- Blocks are the existing BLOCK_TAGS units. A chunk is block texts joined by newlines.
- At most 3 scans run at once in the service worker; a scan only runs if the sending tab is blurred right now.
- Tests never need a key: unit pages stub the transport; `extension.ps1` intercepts the Anthropic API in the
  service worker over the DevTools protocol and answers with recorded-format SSE.
- `docs/ai-benchmark.md` holds no numbers until `tests/ai-bench.ps1` is run with a key.
