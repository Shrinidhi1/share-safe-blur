# Demo page (`test.html`): design

Date: 2026-12-18
Status: approved by the user in conversation

## Intent

Turn `test.html` into a showcase that looks like the real apps the extension protects, so people can watch every feature work on realistic screens. The test controls (start or stop a share, add text later, and so on) stay on the same page.

## Decided

- **App screens**, switched with in-page tabs: Mail (Gmail-style), Chat (Slack-style), Bank, Cloud console, Checkout and Code settings. Each has a short "What to look for" note.
- **Demo data** is realistic but fake, including each data type `patterns.js` detects. Each screen also has ordinary values that must stay readable (dates, order numbers, times).
- **Built-in site rules on the demo.** A `<meta name="share-safe-blur-demo">` tag makes the content script apply every enabled built-in site rule on that page. The Mail and Chat screens use the same markup the Gmail and Slack rules target (`tr.zA`, `div.a3s`, `span.gD`, `.p-channel_sidebar__list`, `.c-virtual_list__scroll_container[role="list"]`). Turning a rule off in Settings visibly unblurs its part of the demo. The tag can only add blur.
- **A sticky control bar** with: Start test share, Stop, Add new email (new text), Pop-up alert, Attach late component (shadow DOM), and status text. The Chat message box is a closed-shadow-root web component.
- **No real logos or brand marks.** Headers read "Mail" and "Chat" in a neutral style, so the page can't pass for the real sites.
- The manual checklist moves into a collapsible section.

## Approaches

The tabs above were the user's choice. For the site rules, three options were considered: a demo tag that applies all rules (chosen), treating the page as every site by its URL, or using the area picker. The tag was chosen because it exercises the real Gmail and Slack rules and their on/off switches, and doesn't depend on the file path.

## Left to the builder

The visual styling, the exact demo data, and the tab mechanics.
