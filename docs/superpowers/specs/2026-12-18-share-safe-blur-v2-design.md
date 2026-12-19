# Share-Safe Blur v2: design

Date: 2026-12-18
Status: draft, waiting for approval

## Intent

Share-Safe Blur blurs private information on web pages while the user shares their screen. The user finds the current version too simple, and it misses private data on many sites. The sites they care about most:

- email and chat apps: Gmail, Outlook web, Slack, WhatsApp Web
- developer and cloud consoles: GitHub, AWS
- banking and shopping sites

They share screens both from browser tabs (Meet, Zoom web) and from desktop apps (the Zoom or Teams app). Chrome cannot see a share started by a desktop app.

Success means:

1. While the user is presenting, the kinds of data listed under Goals stay blurred on those sites, whichever way the share was started.
2. Blurring covers whole regions, such as an inbox list or a chat sidebar, and not just single matched words.

## Goals

1. **More reasons to turn blur on**, beyond the existing share detection and manual toggle:
   - **Meeting mode:** blur turns on in every tab while a meeting page is open in any tab. It also turns on during schedule windows the user sets (days of the week plus a start and end time).
   - **Always-blurred sites:** a list of sites (for example a bank, Gmail or the AWS console) whose tabs are blurred all the time, sharing or not.
2. **Reveal:**
   - Alt+click a blurred item to show it for 10 seconds.
   - A popup button, "Show this site for 5 minutes", lifts the blur on the current site.
   - Both work in every mode. The popup says plainly that whatever is revealed is visible to anyone watching the share.
3. **More data types** in `patterns.js`:
   - Phone numbers on by default, with fewer false alarms. They match when they have a `+` country code, are labelled (`Phone:`, `Mob:`, `Tel:`), or are a 10-digit Indian mobile number (starting with 6 to 9). The date, time, IP and plain-number examples in `test.html` must stay readable.
   - India: Aadhaar (12 digits, first digit 2 to 9, Verhoeff checksum), PAN, IFSC, and UPI IDs. A UPI ID only matches when it ends in a known payment-app handle (`@okhdfcbank`, `@ybl`, `@paytm`, `@upi` and so on), so that @mentions don't match.
   - UK: National Insurance numbers. The US SSN rule already exists.
   - Labelled personal data, where only the value is blurred: names (`Name:`, `Full name:`, `Account holder:`), addresses (`Address:`, `Ship to:`, `Billing address:`, value up to the end of the line), and dates of birth (`DOB:`, `Date of birth:`).
   - More secret formats: Azure keys and connection strings, OpenAI/Anthropic-style keys (partly covered now), `.env`-style lines such as `SOME_SECRET=...`, and `_TOKEN=` or `_KEY=` assignments.
   - New categories: `ids` for government IDs (SSN moves here from `accounts`) and `personal` for the labelled name, address and date-of-birth data. Both are on by default. `normalizeSettings` fills in the new keys for existing users.
4. **Built-in site rules:** CSS selectors that blur whole regions on known sites, kept in a new editable file `siteRules.js`. Each rule can be turned on or off on the options page. Sites covered at launch:

   | Site | What gets blurred |
   |---|---|
   | Gmail | inbox list, open message |
   | Outlook web | message list, reading pane |
   | Slack | channel and DM sidebar, message pane |
   | WhatsApp Web | chat list, conversation |
   | Teams web | chat list |
   | Discord | DM list |
   | GitHub | secrets and settings pages |
   | AWS console | account menu and account ID |

   Banking and shopping sites are handled with the existing area picker or the always-blurred list. Every bank's site is different, so there are no presets for them.
5. **Coverage fixes** on all sites:
   - Look inside shadow roots, open and closed, using `chrome.dom.openOrClosedShadowRoot`. Add the blur stylesheet to each shadow root so that highlights and area blurs take effect inside it.
   - Notice shadow roots attached after an element is already on the page. `hook.js` wraps `Element.prototype.attachShadow` and fires an event on the host element, which the content script listens for.
   - Blur form fields whose `autocomplete` says they hold a name, address, phone number or birth date.
   - Check the values of all text inputs, text areas and editable regions, and blur the field when its value matches a pattern.

## Non-goals

- Detecting shares started by desktop apps automatically, or installing any helper program on Windows. Meeting mode, the schedule, always-blurred sites and Alt+Shift+B cover those shares.
- Recognising unlabelled names or addresses with an AI model.
- Blurring text drawn as images (Google Docs, Sheets, canvas apps).
- A build step, TypeScript or npm.
- Changing the old `share-safe-blur/` folder. (The user later chose to delete it, on 2026-12-18.)

## Anti-goals

These would count as failure even if the features work:

- **Blur that misses on purpose-built sites:** the user relies on it and private data shows anyway. A site rule must never stop pattern scanning on that site. Rules add blur, never remove it.
- **So many false alarms that the page can't be read**, for example blurring every date, time or plain number.
- **Noticeable slowdown** while typing or scrolling on large apps like Gmail and Slack.
- **An extension that is harder to load or test than it is today.**

## Constraints

- Chrome Manifest V3, Chrome 111 or newer, plain JavaScript, no build step.
- New permission: `alarms`, for schedule checks. Tab URLs are already readable through the `<all_urls>` host permission.
- Node is not installed on the dev machine. Testing happens in Chrome.
- `chrome.storage.session` is still the store for live state. Settings stay in `storage.local.settings` and always go through `normalizeSettings`.

## Approaches considered

1. **Improve `extension/` in place (chosen).** It keeps the existing design: the share hook, the background script as the single source of truth, the queued broadcast, the highlight-based blur, the picker and the settings UI. The new work is added inside that design. This is the least risky option and keeps the extension simple to load.
2. **Rewrite with TypeScript, a bundler and automated tests.** It would give cleaner, tested code, but it needs Node and a build step before the extension can load, and it redoes features that already work.
3. **Use an AI model to recognise names and addresses.** It would catch unlabelled names, but it is a large download, slows heavy pages and still makes mistakes. Labels plus site rules cover what the user needs.

The user chose 1.

## How it works (decided)

### Deciding whether a tab is blurred

`background.js` stays the only place that decides. A tab is blurred when any of these is true:

| Reason | Applies to |
|---|---|
| Manual toggle (Alt+Shift+B or popup) | all tabs |
| A share is live and auto-detect is on | all tabs except the sharing tab, unless `blurSharingTab` is set |
| A meeting page is open and meeting mode is on | all tabs except the meeting tab, unless `blurSharingTab` is set |
| Inside a schedule window | all tabs |
| The tab's site is on the always-blurred list | that tab only |

A temporary site reveal (5 minutes) overrides all of these for that site's tabs.

The per-tab state message gains a `reason` field. Possible values: `manual`, `sharing`, `meeting`, `schedule`, `always`.

The toolbar badge becomes per-tab: ON for tabs that are blurred. The popup's status line names the reason.

### Meeting pages

- **Default list:** Google Meet meeting URLs (`meet.google.com/xxx-xxxx-xxx`) and Zoom's web client (`*.zoom.us/wc/...`). The user can edit the list on the options page, as host plus optional path prefix.
- **Teams web is left out by default**, because people keep it open all day for chat. (Builder's call; the user can add it.)
- **Tracking:** the background script follows meeting tabs through `tabs.onUpdated` and `tabs.onRemoved`. It recomputes state at startup.

### Schedule

- Windows are stored as `{days: [0-6], start: "HH:MM", end: "HH:MM"}`.
- A one-minute `chrome.alarms` alarm checks them and re-broadcasts only when the result changes.

### Settings additions

New fields, all handled by `normalizeSettings`:

- `meetingMode` (default on), `meetingSites`
- `schedule` (default empty)
- `alwaysSites` (default empty)
- `siteRules`: which built-in rules are on (default all on)
- `categories.ids`, `categories.personal`
- `categories.phones` now defaults to on

Settings UI:

- **Options page:** new sections for meeting pages, schedule, always-blurred sites and built-in site rules.
- **Popup:** adds two toggles for the current site, "Always blur this site" and "Show this site for 5 minutes".

### Testing

- **`test.html` gets new sections:** each new data type (should and shouldn't match), a shadow-DOM component (open and closed), a shadow root attached later, a contenteditable box, labelled-field examples, and a mock "inbox list" area.
- **New page `tests/patterns.html`:** opened in Chrome, it runs `findMatches` against a table of should-match and should-not-match strings and shows pass/fail. This replaces the Node one-liner, since Node is unavailable.
- **Site rules:** the user checks them by hand on their real accounts. The builder cannot log in to those sites.

## Left to the builder

- **Exact CSS selectors for each site rule.** Prefer stable hooks: ARIA roles, `data-qa`/`data-testid`, ids such as WhatsApp's `#pane-side`. Avoid generated class names. Write down in `siteRules.js` what each rule is meant to cover, so it can be fixed when a site changes.
- **Exact regexes**, within the rules above. Each new rule needs should-match and should-not-match cases in `tests/patterns.html`. Check every new rule against the `MAYBE` pre-check.
- **How Alt+click finds the blurred range under the pointer**, for example with `caretPositionFromPoint` or by checking range client rects.
- **Performance tactics**, such as batching mutation scans in `requestIdleCallback` or throttling input-field checks.
- **Popup and options layout**, within the existing visual style (`ui.css`).
- **Updating `CLAUDE.md`** to describe the new architecture when done.
