// Share-Safe Blur content script (ISOLATED world). Loaded after settings.js, state.js and siteRules.js.
// Applies the per-tab state the service worker sends. While blurring, it sends the page's text to the AI
// model (through the service worker) and blurs what the model reports; text the model hasn't checked yet
// stays blurred until its reply arrives. Also blurs form fields, site-rule regions and picked areas,
// masks the tab title, and runs the area picker.
(() => {
  'use strict';
  const P = globalThis.ShareSafeSettings;
  const R = globalThis.ShareSafeSiteRules;
  if (!P || !R) return;

  // Replace an older copy of this script (after an extension update or re-injection).
  const previous = window.__shareSafeBlur;
  if (previous && typeof previous.teardown === 'function') {
    try {
      previous.teardown();
    } catch (_) {}
  }

  const TAG = 'share-safe-blur';
  const HL = 'share-safe-blur';
  const ROOT_ATTR = 'data-share-safe-blur';
  const FIELD_ATTR = 'data-ssb-field';
  const PICK_ATTR = 'data-ssb-pick';
  const AREA_ATTR = 'data-ssb-area';
  const TEXT_ATTR = 'data-ssb-text';
  const MARK_ATTRS = [FIELD_ATTR, PICK_ATTR, AREA_ATTR, TEXT_ATTR];
  const IS_TOP = window === window.top;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'TITLE', 'OPTION']);
  const TEXT_INPUT = /^(?:text|search|email|tel|url|password|number|)$/i;
  // Fields that hold personal data whatever their value is.
  const PRIVATE_AUTOCOMPLETE =
    /\b(?:name|given-name|family-name|additional-name|street-address|address-line[123]|postal-code|tel|tel-national|bday|bday-day|bday-month|bday-year)\b/i;

  // Rules for inside shadow roots: page CSS can't reach in, and html[...] can't be seen from there,
  // so this sheet is only added while blur is on, and built from the current settings.
  const SHADOW_BASE_CSS = `
::highlight(share-safe-blur), ::highlight(share-safe-blur-wait) {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  text-shadow: 0 0 7px rgba(120, 134, 142, 0.95) !important;
  background-color: rgba(120, 134, 142, 0.2) !important;
}
[data-ssb-pick], [data-ssb-area], [data-ssb-text] { filter: blur(9px) !important; }
[data-ssb-field] { filter: blur(5px) !important; }
`;
  // Same selectors as content.css, without the html[...] prefix.
  const SHADOW_FIELDS_CSS = `
input[type='password'], input[type='email'], input[autocomplete~='cc-number'], input[autocomplete~='cc-csc'],
input[autocomplete~='one-time-code'], input[autocomplete~='email'] { filter: blur(5px) !important; }
`;
  const SHADOW_ALERTS_CSS = `
[role='alert'], [role='alertdialog'], [role='status'], [aria-live='polite'], [aria-live='assertive'] {
  filter: blur(8px) !important;
}
`;
  const SHADOW_REVEAL_CSS = `[data-ssb-revealed] { filter: none !important; }`;

  function shadowCss() {
    return (
      SHADOW_BASE_CSS +
      (settings.blurFields ? SHADOW_FIELDS_CSS : '') +
      (settings.blurAlerts ? SHADOW_ALERTS_CSS : '') +
      SHADOW_REVEAL_CSS
    );
  }

  let settings = P.normalizeSettings(null);
  let pickSelector = '';
  let areaSelector = '';
  let areaHref = '';
  let state = { active: false, blurPage: false, mask: false, reason: null };
  let dead = false;

  /* ---------- helpers ---------- */

  function alive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function send(msg) {
    if (!alive()) return Promise.resolve(null);
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  function siteKey() {
    return location.hostname || (location.protocol === 'file:' ? 'local-file' : location.protocol);
  }

  function validSelector(sel) {
    try {
      document.createDocumentFragment().querySelector(sel);
      return true;
    } catch (_) {
      return false;
    }
  }

  function computeAreaSelector() {
    areaHref = location.href;
    let sel = '';
    try {
      // The demo page (test.html) asks for every built-in rule; a page can only add blur this way.
      const demo = !!document.querySelector('meta[name="share-safe-blur-demo"]');
      sel = (demo ? R.allRules(settings.siteRules) : R.rulesFor(location.href, settings.siteRules)) || '';
    } catch (_) {}
    areaSelector = sel && validSelector(sel) ? sel : '';
  }

  async function loadSettings() {
    try {
      const data = await chrome.storage.local.get(['settings', 'picks']);
      settings = P.normalizeSettings(data.settings);
      const list = (data.picks && data.picks[siteKey()]) || [];
      pickSelector = list
        .map((p) => p && p.sel)
        .filter((s) => typeof s === 'string' && validSelector(s))
        .join(', ');
    } catch (_) {}
    computeAreaSelector();
  }

  function shadowRootOf(el) {
    try {
      if (chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el) || null;
    } catch (_) {}
    return el.shadowRoot || null;
  }

  /* ---------- AI detection ---------- */
  // The page is split into blocks (paragraphs, cells, list items...). Each block's text goes to the model
  // once; until its reply arrives the block is blurred whole ("waiting"). What the model reports is then
  // blurred wherever it appears. The model decides what is sensitive: this code only finds where the
  // reported text sits on the page.

  const WAIT_HL = 'share-safe-blur-wait';
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
    'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
    'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
  ]);
  const CHUNK_MAX = 20000; // characters per request
  const BATCH_CHUNKS = 5; // requests per batch
  const MIN_GAP_MS = 3000; // between batches
  const SETTLE_MS = 600; // wait for a burst of changes to finish
  const SCANNED_MAX = 5000; // checked texts remembered per page
  const LONG_OVERLAP = 200; // characters shared by neighbouring pieces of one long block
  const LONG_PIECES = 10; // pieces of one block at most (about 200,000 characters)
  const PAGE_TEXT_MAX = 20000;
  const AGENT_TEXT_MAX = 30000;
  const RAW_TEXT_MAX = 200000;

  let blurOn = false;
  let findHL = null;
  let waitHL = null;
  let observer = null;
  const shadowRoots = new Map(); // ShadowRoot -> MutationObserver
  let shadowSheet = null;
  let pruneTimer = 0;
  const blocks = new Map(); // block -> {find: Range[], wait: Range[]}
  const scanned = new Set(); // texts the model has checked
  const queued = new Set(); // texts waiting to be sent
  const inflight = new Set(); // texts sent, reply pending
  const tooLong = new Set(); // texts longer than LONG_PIECES pieces: their end was never checked, so they stay blurred
  let terms = []; // what the model found: [{text, category}]
  let termRegex = null;
  let aiOff = false; // no API key: nothing to wait for
  let aiError = '';
  let failures = 0;
  let flushTimer = 0;
  let lastFlush = 0;

  const norm = (t) => t.replace(/\s+/g, ' ').trim();

  function setRootTokens() {
    const html = document.documentElement;
    if (!html) return;
    if (!blurOn) {
      html.removeAttribute(ROOT_ATTR);
      return;
    }
    const tokens = ['on'];
    if (settings.blurFields) tokens.push('fields');
    if (settings.blurAlerts) tokens.push('alerts');
    html.setAttribute(ROOT_ATTR, tokens.join(' '));
  }

  // Fields blur by what they are for (their type or autocomplete), never by their value.
  function checkField(el) {
    if (!settings.blurFields) return;
    if (el.nodeName === 'INPUT' && !TEXT_INPUT.test(el.type || '')) return;
    if (PRIVATE_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '')) el.setAttribute(FIELD_ATTR, '');
  }

  function markMatches(root, selector, attr) {
    if (!selector) return;
    try {
      if (root.nodeType === 1 && root.matches(selector)) root.setAttribute(attr, '');
      for (const el of root.querySelectorAll(selector)) el.setAttribute(attr, '');
    } catch (_) {}
  }

  function isBlock(n) {
    return n.nodeType !== 1 || BLOCK_TAGS.has(n.nodeName);
  }
  function blockOf(node) {
    let n = node.nodeType === 3 ? node.parentNode : node;
    while (n && n.nodeType === 1 && !BLOCK_TAGS.has(n.nodeName) && n.parentNode) n = n.parentNode;
    return n;
  }

  // A space in a finding matches any whitespace on the page (NBSP, line breaks) or none at all: text either
  // side of a <br> joins with no space in the DOM, though the model saw a line break there.
  function buildTermRegex(list) {
    const words = list.map((t) => t.text).sort((a, b) => b.length - a.length);
    if (!words.length) return null;
    const alt = words.map((t) => t.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')).join('|');
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'giu');
  }

  /** Adds what the model reported (in a category that is switched on). */
  function addTerms(items) {
    const kinds = P.enabledKinds(settings);
    const seen = new Set(terms.map((t) => t.text.toLowerCase()));
    let added = false;
    for (const i of Array.isArray(items) ? items : []) {
      const text = i && typeof i.text === 'string' ? i.text.trim() : '';
      if (text.length < 2 || text.length > 200 || !kinds.includes(i.category) || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      terms.push({ text, category: i.category });
      added = true;
    }
    terms = terms.slice(-300);
    if (added) termRegex = buildTermRegex(terms);
    return added;
  }

  // The block's own text nodes (not those of blocks inside it), skipping areas and picks, which are
  // already blurred and never sent.
  function blockText(block) {
    const nodes = [];
    const starts = [];
    let text = '';
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: (n) => {
        if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        if (SKIP.has(n.nodeName) || BLOCK_TAGS.has(n.nodeName) || n.hasAttribute(AREA_ATTR) || n.hasAttribute(PICK_ATTR)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      },
    });
    let n;
    while ((n = walker.nextNode())) {
      nodes.push(n);
      starts.push(text.length);
      text += n.data;
    }
    return { nodes, starts, text };
  }

  function clearBlock(block) {
    const e = blocks.get(block);
    if (!e) return;
    if (findHL) for (const r of e.find) findHL.delete(r);
    if (waitHL) for (const r of e.wait) waitHL.delete(r);
    blocks.delete(block);
  }

  function scanBlock(block) {
    if (!block) return;
    clearBlock(block);
    if (!blurOn || !findHL || !block.isConnected) return;
    // Inside an area or a pick: already blurred whole, and never sent.
    if (block.nodeType === 1 && block.closest(`[${AREA_ATTR}], [${PICK_ATTR}]`)) return;
    const { nodes, starts, text } = blockText(block);
    const key = norm(text);
    if (key.length < 2) return;
    const entry = { find: [], wait: [] };
    if (termRegex) {
      // Offset in the joined text -> [node, offset in node]. `end` prefers the earlier node at a boundary.
      const locate = (pos, end) => {
        let i = nodes.length - 1;
        while (i > 0 && (starts[i] > pos || (end && starts[i] === pos))) i--;
        return [nodes[i], pos - starts[i]];
      };
      termRegex.lastIndex = 0;
      let m;
      while ((m = termRegex.exec(text)) !== null) {
        if (!m[0]) {
          termRegex.lastIndex++;
          continue;
        }
        const r = new Range();
        r.setStart(...locate(m.index, false));
        r.setEnd(...locate(m.index + m[0].length, true));
        findHL.add(r);
        entry.find.push(r);
      }
    }
    if (!aiOff && !scanned.has(key)) {
      for (const n of nodes) {
        if (!n.data.trim()) continue;
        const r = new Range();
        r.selectNodeContents(n);
        waitHL.add(r);
        entry.wait.push(r);
      }
      if (!tooLong.has(key)) enqueue(key);
    }
    if (entry.find.length || entry.wait.length) blocks.set(block, entry);
  }

  function enqueue(key) {
    if (aiOff || scanned.has(key) || inflight.has(key) || queued.has(key)) return;
    queued.add(key);
    schedule();
  }

  function schedule() {
    if (flushTimer || aiOff || !queued.size) return;
    const backoff = failures ? Math.min(60000, 5000 * 2 ** (failures - 1)) : 0;
    const wait = Math.max(SETTLE_MS, lastFlush + MIN_GAP_MS - Date.now(), backoff);
    flushTimer = setTimeout(flush, wait);
  }

  // Sends the waiting texts as up to BATCH_CHUNKS requests of up to CHUNK_MAX characters each.
  function flush() {
    flushTimer = 0;
    if (dead || !blurOn || aiOff || !queued.size) return;
    if (inflight.size) {
      flushTimer = setTimeout(flush, SETTLE_MS); // one batch at a time
      return;
    }
    lastFlush = Date.now();
    const chunks = [];
    let cur = [];
    let size = 0;
    for (const key of queued) {
      const len = Math.min(key.length, CHUNK_MAX) + 1;
      if (cur.length && size + len > CHUNK_MAX) {
        chunks.push(cur);
        cur = [];
        size = 0;
        if (chunks.length >= BATCH_CHUNKS) break;
      }
      cur.push(key);
      size += len;
    }
    if (cur.length && chunks.length < BATCH_CHUNKS) chunks.push(cur);
    for (const keys of chunks) {
      for (const k of keys) {
        queued.delete(k);
        inflight.add(k);
      }
      sendChunk(keys);
    }
  }

  async function sendChunk(keys) {
    // One block longer than a request goes in overlapping pieces, so a finding cut at a seam is still seen.
    // It counts as checked only when every piece was.
    const texts = [];
    if (keys.length === 1 && keys[0].length > CHUNK_MAX) {
      const step = CHUNK_MAX - LONG_OVERLAP;
      for (let at = 0; at < keys[0].length && texts.length < LONG_PIECES; at += step) texts.push(keys[0].slice(at, at + CHUNK_MAX));
    } else {
      texts.push(keys.join('\n'));
    }
    const replies = await Promise.all(texts.map((text) => send({ type: 'ai-detect', text })));
    const bad = replies.find((r) => !r || !r.ok);
    const res = bad !== undefined ? bad : { ok: true, items: [].concat(...replies.map((r) => r.items || [])) };
    for (const k of keys) inflight.delete(k);
    if (dead || !blurOn) return;
    if (res && res.ok) {
      failures = 0;
      aiError = '';
      for (const k of keys) {
        if (k.length > LONG_PIECES * (CHUNK_MAX - LONG_OVERLAP) + LONG_OVERLAP) tooLong.add(k);
        else scanned.add(k);
      }
      // Long-lived pages (chats) keep changing: forget the oldest checked texts beyond a limit.
      if (scanned.size > SCANNED_MAX) for (const k of [...scanned].slice(0, scanned.size - SCANNED_MAX)) scanned.delete(k);
      addTerms(res.items);
    } else if (res && res.code === 'no-key') {
      // Nothing can check the page: stop waiting, so the page isn't blurred for good.
      aiOff = true;
      aiError = res.error || '';
      queued.clear();
    } else {
      // Network or model trouble: the text stays blurred and is sent again later.
      failures++;
      aiError = (res && res.error) || 'The AI scan did not answer.';
      for (const k of keys) queued.add(k);
    }
    rescanAll();
    if (titlesWanted()) refreshTitle(true);
    schedule();
  }

  function rescanAll() {
    if (!blurOn) return;
    scanTree(document);
    for (const sr of shadowRoots.keys()) scanTree(sr);
  }

  // Adds our sheet to a shadow root if it isn't there (pages may replace adoptedStyleSheets).
  function ensureSheet(sr) {
    if (!blurOn || !shadowRoots.has(sr)) return;
    try {
      if (!shadowSheet) {
        shadowSheet = new CSSStyleSheet();
        shadowSheet.replaceSync(shadowCss());
      }
      if (!sr.adoptedStyleSheets.includes(shadowSheet)) sr.adoptedStyleSheets = [...sr.adoptedStyleSheets, shadowSheet];
    } catch (_) {}
  }

  function attachShadowRoot(sr) {
    if (!blurOn || !sr || shadowRoots.has(sr)) return;
    const mo = new MutationObserver(onMutations);
    mo.observe(sr, { childList: true, subtree: true, characterData: true });
    shadowRoots.set(sr, mo);
    ensureSheet(sr);
    // Libraries such as Lit set adoptedStyleSheets right after attachShadow(), dropping ours.
    queueMicrotask(() => ensureSheet(sr));
    setTimeout(() => ensureSheet(sr), 0);
    scanTree(sr);
  }

  // Scans the blocks, fields, areas and shadow roots in a node and everything under it.
  function scanTree(root) {
    if (root.nodeType === 3) {
      scanBlock(blockOf(root));
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      const sr = shadowRootOf(root);
      if (sr) attachShadowRoot(sr);
      if (SKIP.has(root.nodeName)) return;
    }
    if (root.querySelectorAll) {
      // Areas and picks first: their text is left out of the blocks.
      markMatches(root, pickSelector, PICK_ATTR);
      markMatches(root, areaSelector, AREA_ATTR);
      if (settings.blurFields) {
        if (root.nodeType === 1 && (root.nodeName === 'INPUT' || root.nodeName === 'TEXTAREA')) checkField(root);
        for (const el of root.querySelectorAll('input, textarea')) checkField(el);
      }
    }
    scanBlock(root.nodeType === 1 && !isBlock(root) ? blockOf(root) : root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n;
    while ((n = walker.nextNode())) {
      if (BLOCK_TAGS.has(n.nodeName)) scanBlock(n);
      const sr = shadowRootOf(n);
      if (sr) attachShadowRoot(sr);
    }
  }

  function prune() {
    pruneTimer = 0;
    if (!alive()) {
      teardown();
      return;
    }
    for (const block of [...blocks.keys()]) if (!block.isConnected) clearBlock(block);
    for (const [sr, mo] of shadowRoots) {
      if (!sr.host || !sr.host.isConnected) {
        mo.disconnect();
        shadowRoots.delete(sr);
      }
    }
  }

  // Recomputes the site-rule selector and re-marks areas if it changed.
  function refreshAreas() {
    const before = areaSelector;
    computeAreaSelector();
    if (areaSelector === before) return;
    for (const el of document.querySelectorAll(`[${AREA_ATTR}]`)) el.removeAttribute(AREA_ATTR);
    rescanAll();
  }

  // Runs before the page paints, so new text is blurred (waiting) before anyone can see it.
  function onMutations(records) {
    if (!blurOn) return;
    // Single-page apps change the URL without reloading; site rules can depend on the path.
    let areasStale = location.href !== areaHref;
    for (const r of records) {
      const rootNode = r.target.getRootNode();
      if (rootNode !== document && shadowRoots.has(rootNode)) ensureSheet(rootNode);
      if (r.type === 'characterData') {
        if (r.target.nodeType === 3) scanBlock(blockOf(r.target));
      } else {
        // Text removed from or added to a block changes that block's text.
        scanBlock(r.target.nodeType === 1 && !isBlock(r.target) ? blockOf(r.target) : r.target);
        for (const n of r.addedNodes) {
          if (n === document.documentElement) setRootTokens();
          // The demo page's <meta> is parsed after this script starts (document_start).
          if (n.nodeName === 'META' && n.getAttribute('name') === 'share-safe-blur-demo') areasStale = true;
          scanTree(n);
        }
      }
    }
    if (areasStale) refreshAreas();
    if (!pruneTimer) pruneTimer = setTimeout(prune, 3000);
  }

  function onField(e) {
    const t = e.composedPath ? e.composedPath()[0] : e.target;
    if (t && (t.nodeName === 'INPUT' || t.nodeName === 'TEXTAREA')) checkField(t);
  }

  function onShadowAnnounced(e) {
    const host = e.composedPath ? e.composedPath()[0] : e.target;
    if (host && host.nodeType === 1) {
      const sr = shadowRootOf(host);
      if (sr) attachShadowRoot(sr);
    }
  }

  function matchesSafe(el, selector) {
    if (!selector) return false;
    try {
      return el.matches(selector);
    } catch (_) {
      return false;
    }
  }

  function hiddenElement(el) {
    if (typeof el.checkVisibility !== 'function' || el.checkVisibility()) return false;
    // display: contents has no box of its own but its children still show.
    return getComputedStyle(el).display !== 'contents';
  }

  /**
   * The page's visible text, for Scan with AI in the popup. Areas and picks are left out.
   * whole (the share-prep agent): everything, hidden screens, areas and picks included.
   */
  function collectPageText(whole) {
    const max = whole ? AGENT_TEXT_MAX : PAGE_TEXT_MAX;
    const out = [];
    let size = 0;
    const walk = (node) => {
      for (let n = node.firstChild; n && size < Math.max(RAW_TEXT_MAX, max); n = n.nextSibling) {
        if (n.nodeType === 3) {
          if (n.data.trim()) {
            const t = n.data.replace(/\s+/g, ' ');
            out.push(t);
            size += t.length;
          }
          continue;
        }
        if (n.nodeType !== 1 || SKIP.has(n.nodeName)) continue;
        if (n.hasAttribute('data-ssb-ui')) continue;
        if (!whole && (n.hasAttribute(AREA_ATTR) || n.hasAttribute(PICK_ATTR))) continue;
        if (!whole && (matchesSafe(n, areaSelector) || matchesSafe(n, pickSelector) || hiddenElement(n))) continue;
        const block = BLOCK_TAGS.has(n.nodeName);
        if (block) out.push('\n');
        const sr = shadowRootOf(n);
        if (sr) walk(sr);
        walk(n);
        if (block) out.push('\n');
      }
    };
    if (document.body) walk(document.body);
    const text = out.join('').replace(/[ \t]*\n\s*/g, '\n').trim();
    const truncated = text.length > max;
    return { text: truncated ? text.slice(0, max) : text, truncated };
  }

  function enableBlur() {
    if (blurOn) return;
    blurOn = true;
    aiOff = false; // a key may have been added since
    failures = 0;
    // The page may have navigated in place (single-page app) while blur was off.
    computeAreaSelector();
    if (typeof Highlight === 'function' && window.CSS && CSS.highlights) {
      findHL = new Highlight();
      waitHL = new Highlight();
      CSS.highlights.set(HL, findHL);
      CSS.highlights.set(WAIT_HL, waitHL);
    }
    setRootTokens();
    observer = new MutationObserver(onMutations);
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    document.addEventListener('input', onField, true);
    document.addEventListener('change', onField, true);
    window.addEventListener('click', onRevealClick, true);
    scanTree(document);
  }

  function disableBlur() {
    if (!blurOn) return;
    blurOn = false;
    if (observer) observer.disconnect();
    observer = null;
    clearTimeout(pruneTimer);
    pruneTimer = 0;
    clearTimeout(flushTimer);
    flushTimer = 0;
    document.removeEventListener('input', onField, true);
    document.removeEventListener('change', onField, true);
    window.removeEventListener('click', onRevealClick, true);
    for (const [name, h] of [[HL, findHL], [WAIT_HL, waitHL]]) {
      if (h && window.CSS && CSS.highlights && CSS.highlights.get(name) === h) CSS.highlights.delete(name);
    }
    findHL = null;
    waitHL = null;
    blocks.clear();
    // Findings and the scan cache go too: the next share scans the page afresh.
    scanned.clear();
    tooLong.clear();
    queued.clear();
    terms = [];
    termRegex = null;
    endReveals();
    const roots = [document, ...shadowRoots.keys()];
    for (const [sr, mo] of shadowRoots) {
      mo.disconnect();
      try {
        sr.adoptedStyleSheets = sr.adoptedStyleSheets.filter((s) => s !== shadowSheet);
      } catch (_) {}
    }
    shadowRoots.clear();
    shadowSheet = null; // rebuilt from the current settings next time
    setRootTokens();
    const marked = MARK_ATTRS.map((a) => `[${a}]`).join(',');
    for (const root of roots) {
      for (const el of root.querySelectorAll(marked)) for (const a of MARK_ATTRS) el.removeAttribute(a);
    }
  }


  /* ---------- tab titles ---------- */

  let titleObserver = null;
  let ourTitle = null;
  let pageTitle = null;
  let lastSeen = null;

  function titlesWanted() {
    return IS_TOP && state.blurPage && (settings.maskTitles || settings.neutralTitles);
  }

  function neutralTitle() {
    return (location.hostname || 'Page').replace(/^www\./, '');
  }

  function refreshTitle(force) {
    const cur = document.title;
    if (!force && cur === lastSeen) return;
    const mine = ourTitle !== null && cur === ourTitle;
    if (mine && !force) {
      lastSeen = cur;
      return;
    }
    if (!mine) pageTitle = cur;
    const source = pageTitle !== null ? pageTitle : cur;
    const next = settings.neutralTitles ? neutralTitle() : maskTitle(source);
    if (next !== cur) {
      document.title = next;
      ourTitle = document.title;
      lastSeen = ourTitle;
    } else {
      ourTitle = mine ? cur : null;
      lastSeen = cur;
    }
  }

  // The title goes to the model like a block; until its reply arrives only the site name shows.
  function maskTitle(source) {
    const key = norm(source || '');
    if (key.length < 2 || aiOff) return source;
    if (!scanned.has(key)) {
      enqueue(key);
      return neutralTitle();
    }
    return termRegex ? source.replace(termRegex, '\u2022\u2022\u2022') : source;
  }

  function startTitles() {
    if (!titleObserver) {
      titleObserver = new MutationObserver(() => refreshTitle(false));
      titleObserver.observe(document, { childList: true, subtree: true, characterData: true });
    }
    refreshTitle(true);
  }

  function stopTitles() {
    if (titleObserver) titleObserver.disconnect();
    titleObserver = null;
    if (ourTitle !== null && document.title === ourTitle && pageTitle !== null) document.title = pageTitle;
    ourTitle = null;
    pageTitle = null;
    lastSeen = null;
  }

  /* ---------- notification masking (relayed to the page-world hook) ---------- */

  let sentMask = null;
  function sendMask(force) {
    const on = !!state.mask;
    if (!force && on === sentMask) return;
    sentMask = on;
    window.postMessage({ [TAG]: true, dir: 'down', type: 'mask', on }, '*');
  }

  /* ---------- state ---------- */

  function applyState(s) {
    if (dead || !s) return;
    state = { active: !!s.active, blurPage: !!s.blurPage, mask: !!s.mask, reason: s.reason || null };
    if (state.blurPage) enableBlur();
    else disableBlur();
    if (titlesWanted()) startTitles();
    else stopTitles();
    sendMask(false);
  }

  function rebuild() {
    if (blurOn) {
      disableBlur();
      enableBlur();
    }
    stopTitles();
    if (titlesWanted()) startTitles();
  }

  /* ---------- reveal (Alt+click) ---------- */
  // Alt+click on something blurred shows it for REVEAL_MS, then blurs it again.

  const REVEAL_MS = 10000;
  const REVEALED_ATTR = 'data-ssb-revealed';
  const revealTimers = new Set();

  function later(fn) {
    const t = setTimeout(() => {
      revealTimers.delete(t);
      fn();
    }, REVEAL_MS);
    revealTimers.add(t);
  }

  function rangeAt(x, y) {
    for (const [block, e] of blocks) {
      for (const [list, hl] of [[e.find, findHL], [e.wait, waitHL]]) {
        for (const r of list) {
          for (const rect of r.getClientRects()) {
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return { block, range: r, hl };
          }
        }
      }
    }
    return null;
  }

  function markedElementIn(path) {
    for (const el of path) {
      if (el.nodeType === 1 && MARK_ATTRS.some((a) => el.hasAttribute(a))) return el;
    }
    return null;
  }

  function onRevealClick(e) {
    if (!blurOn || !e.altKey) return;
    let done = false;
    const hit = findHL ? rangeAt(e.clientX, e.clientY) : null;
    if (hit) {
      hit.hl.delete(hit.range);
      later(() => {
        if (blurOn) scanBlock(hit.block);
      });
      done = true;
    } else {
      const el = markedElementIn(e.composedPath ? e.composedPath() : [e.target]);
      if (el) {
        el.setAttribute(REVEALED_ATTR, '');
        later(() => el.removeAttribute(REVEALED_ATTR));
        done = true;
      }
    }
    if (done) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function endReveals() {
    for (const t of revealTimers) clearTimeout(t);
    revealTimers.clear();
    for (const root of [document, ...shadowRoots.keys()]) {
      for (const el of root.querySelectorAll(`[${REVEALED_ATTR}]`)) el.removeAttribute(REVEALED_ATTR);
    }
  }

  /* ---------- area picker (top frame only) ---------- */

  let picker = null;
  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; pointer-events: none; }
    .box {
      position: fixed; left: 0; top: 0; width: 0; height: 0;
      border: 2px solid #D3264F; border-radius: 3px;
      background: rgba(211, 38, 79, 0.10);
      backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
      transition: left 60ms linear, top 60ms linear, width 60ms linear, height 60ms linear;
    }
    .tip {
      position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%);
      max-width: min(560px, calc(100vw - 32px));
      padding: 10px 14px; border-radius: 6px;
      background: #17252E; color: #F4F7F8;
      font: 500 13px/1.45 "Bahnschrift", "DIN Alternate", "Segoe UI", sans-serif;
      box-shadow: 0 8px 28px rgba(10, 20, 26, 0.35);
    }
    .tip b { color: #FF7A96; font-weight: 700; }
    @media (prefers-reduced-motion: reduce) { .box { transition: none; } }
  `;

  function makeLayer() {
    const host = document.createElement('div');
    host.setAttribute('data-ssb-ui', '');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(UI_CSS);
      root.adoptedStyleSheets = [sheet];
    } catch (_) {
      const st = document.createElement('style');
      st.textContent = UI_CSS;
      root.append(st);
    }
    (document.body || document.documentElement).append(host);
    return { host, root };
  }

  function toast(text) {
    const { host, root } = makeLayer();
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.setAttribute('role', 'status');
    tip.textContent = text;
    root.append(tip);
    setTimeout(() => host.remove(), 2800);
  }

  function stableId(id) {
    return (
      !!id &&
      /^[A-Za-z][\w-]{0,63}$/.test(id) &&
      !/\d{4,}/.test(id) &&
      !/^(?:ember|react|radix|headlessui|mui)/i.test(id)
    );
  }

  function selectorFor(el) {
    if (stableId(el.id) && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
      return '#' + CSS.escape(el.id);
    }
    for (const a of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-tid']) {
      const v = el.getAttribute(a);
      if (v && v.length <= 80) return `${CSS.escape(el.localName)}[${a}="${v.replace(/["\\]/g, '\\$&')}"]`;
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && parts.length < 10) {
      if (cur !== el && stableId(cur.id)) {
        parts.unshift('#' + CSS.escape(cur.id));
        cur = null;
        break;
      }
      let part = CSS.escape(cur.localName);
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.localName === cur.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    if (cur === document.body) parts.unshift('body');
    return parts.join(' > ');
  }

  async function savePick(sel) {
    const key = siteKey();
    const { picks = {} } = await chrome.storage.local.get('picks');
    const list = Array.isArray(picks[key]) ? picks[key] : [];
    if (!list.some((p) => p.sel === sel)) list.push({ sel, added: Date.now() });
    picks[key] = list;
    await chrome.storage.local.set({ picks });
  }

  function preview(el) {
    if (blurOn) return;
    const prev = el.style.getPropertyValue('filter');
    const prevPriority = el.style.getPropertyPriority('filter');
    el.style.setProperty('filter', 'blur(9px)', 'important');
    setTimeout(() => {
      if (prev) el.style.setProperty('filter', prev, prevPriority);
      else el.style.removeProperty('filter');
    }, 1600);
  }

  function startPicker() {
    if (picker || !IS_TOP) return;
    const { host, root } = makeLayer();
    const box = document.createElement('div');
    box.className = 'box';
    const tip = document.createElement('div');
    tip.className = 'tip';
    const lead = document.createElement('b');
    lead.textContent = 'Pick an area. ';
    tip.append(lead, 'Click the part of the page to blur whenever you share. Up arrow picks a larger area, Esc cancels.');
    root.append(box, tip);

    let hovered = null;
    let target = null;
    const stack = [];

    const place = () => {
      if (!target || !target.isConnected) {
        box.style.width = '0px';
        return;
      }
      const r = target.getBoundingClientRect();
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
    };
    const setTarget = (el) => {
      target = el;
      place();
    };
    const block = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const onMove = (e) => {
      const t = document.elementFromPoint(e.clientX, e.clientY);
      if (t && t !== hovered && t !== host) {
        hovered = t;
        stack.length = 0;
        setTarget(t);
      }
    };
    const choose = (el) => {
      if (!el || el === document.body || el === document.documentElement) {
        tip.textContent = 'That is the whole page. Pick a smaller area, or press Esc to cancel.';
        return;
      }
      const sel = selectorFor(el);
      stop();
      savePick(sel)
        .then(() => {
          preview(el);
          toast('Saved. This area blurs whenever you share your screen.');
        })
        .catch(() => toast('Could not save this area. Reload the page and try again.'));
    };
    const onClick = (e) => {
      block(e);
      choose(target || document.elementFromPoint(e.clientX, e.clientY));
    };
    const onKey = (e) => {
      if (e.key === 'Escape') stop();
      else if (e.key === 'ArrowUp' && target && target.parentElement && target.parentElement !== document.documentElement) {
        stack.push(target);
        setTarget(target.parentElement);
      } else if (e.key === 'ArrowDown' && stack.length) setTarget(stack.pop());
      else if (e.key === 'Enter' && target) choose(target);
      else return;
      block(e);
    };
    const swallow = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu', 'auxclick'];

    function stop() {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place, true);
      swallow.forEach((t) => window.removeEventListener(t, block, true));
      host.remove();
      picker = null;
    }

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place, true);
    swallow.forEach((t) => window.addEventListener(t, block, true));
    picker = { stop };
  }

  /* ---------- wiring ---------- */

  function onWindowMessage(e) {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d[TAG] !== true || d.dir !== 'up') return;
    if (d.type === 'hook-ready') {
      sendMask(true);
      return;
    }
    if ((d.type === 'share-start' || d.type === 'share-stop') && typeof d.id === 'string' && d.id.length <= 64) {
      const surface = ['monitor', 'window', 'browser'].includes(d.surface) ? d.surface : 'unknown';
      const msg = { type: d.type, id: d.id, surface };
      // On the demo page the tab that shares is the one being shown, so it should blur too.
      if (d.type === 'share-start' && document.querySelector('meta[name="share-safe-blur-demo"]')) msg.blurSelf = true;
      send(msg);
    }
  }

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state') applyState(msg.state);
    else if (msg.type === 'start-picker' && IS_TOP) {
      startPicker();
      sendResponse({ ok: true });
    } else if (msg.type === 'ping') sendResponse({ ok: true });
    else if (msg.type === 'get-page-text' && IS_TOP) sendResponse(collectPageText(msg.whole === true));
    else if (msg.type === 'ai-items') {
      // Findings streaming in from a scan of this frame (or from Scan with AI in the popup).
      if (addTerms(msg.items)) {
        rescanAll();
        if (titlesWanted()) refreshTitle(true);
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'ai-state') {
      sendResponse({ blurOn, aiOff, error: aiError, waiting: queued.size + inflight.size, findings: terms.length });
    }
  }

  function onStorage(changes, area) {
    if (area !== 'local' || !(changes.settings || changes.picks)) return;
    loadSettings().then(rebuild);
  }

  function teardown() {
    dead = true;
    try {
      disableBlur();
      stopTitles();
      if (picker) picker.stop();
    } catch (_) {}
    window.removeEventListener('message', onWindowMessage);
    document.removeEventListener('share-safe-blur-shadow', onShadowAnnounced, true);
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch (_) {}
  }

  window.__shareSafeBlur = { teardown };
  window.addEventListener('message', onWindowMessage);
  document.addEventListener('share-safe-blur-shadow', onShadowAnnounced, true);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener(onStorage);

  (async () => {
    await loadSettings();
    const res = await send({ type: 'hello' });
    if (res && res.state) applyState(res.state);
    // Re-announce any share that was already running (for example after an extension update).
    window.postMessage({ [TAG]: true, dir: 'down', type: 'sync' }, '*');
    sendMask(true);
  })();
})();
