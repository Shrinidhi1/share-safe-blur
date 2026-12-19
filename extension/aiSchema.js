// Share-Safe Blur: the JSON format the AI scan must reply in, and the checks on it.
// Pure: no DOM, no chrome.* APIs. Shared through globalThis as ShareSafeAISchema.
(function (root) {
  'use strict';

  const CATEGORIES = ['name', 'address', 'email', 'phone', 'id_number', 'account', 'secret', 'internal', 'ip_address', 'other'];
  const MAX_ITEMS = 50;
  const ITEM_KEYS = ['text', 'category', 'reason'];
  const HIDDEN = '[hidden]';
  const FENCE = /^`{3}[a-z]*[ \t]*\n?([\s\S]*?)\n?`{3}$/i;

  /** The first problem with one finding, as a sentence the model can act on, or null. */
  function checkItem(item, pageText) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return 'must be an object with "text", "category" and "reason".';
    }
    for (const k of Object.keys(item)) {
      if (!ITEM_KEYS.includes(k)) return `has an unexpected key "${k}"; only "text", "category" and "reason" are allowed.`;
    }
    const { text, category, reason } = item;
    if (typeof text !== 'string' || text.length < 2 || text.length > 200) {
      return '"text" must be a string of 2 to 200 characters.';
    }
    if (text.includes(HIDDEN)) return '"text" must not contain [hidden]; that text is already blurred.';
    if (!String(pageText || '').toLowerCase().includes(text.toLowerCase())) {
      return `"text" ("${text}") does not appear in the page; copy it exactly as written.`;
    }
    if (!CATEGORIES.includes(category)) return `"category" must be one of: ${CATEGORIES.join(', ')}.`;
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 160) {
      return '"reason" must be a string of 1 to 160 characters.';
    }
    return null;
  }

  /** Checks a whole reply. Returns {ok: true, items} or {ok: false, error}. */
  function validate(raw, pageText) {
    const fail = (error) => ({ ok: false, error });
    let t = String(raw == null ? '' : raw).trim();
    const fenced = FENCE.exec(t);
    if (fenced) t = fenced[1].trim();
    if (!t.startsWith('{') || !t.endsWith('}')) return fail('Reply with only the JSON object, no other text.');
    let value;
    try {
      value = JSON.parse(t);
    } catch (e) {
      return fail(`The reply is not valid JSON: ${e.message}.`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.items)) {
      return fail('The reply must be an object with an "items" array.');
    }
    for (const k of Object.keys(value)) {
      if (k !== 'items') return fail(`The reply has an unexpected key "${k}"; only "items" is allowed.`);
    }
    if (value.items.length > MAX_ITEMS) {
      return fail(`"items" has ${value.items.length} entries; at most ${MAX_ITEMS} are allowed.`);
    }
    const seen = new Map();
    for (let i = 0; i < value.items.length; i++) {
      const err = checkItem(value.items[i], pageText);
      if (err) return fail(`item ${i + 1} ${err}`);
      const key = value.items[i].text.toLowerCase();
      if (seen.has(key)) return fail(`item ${i + 1} is a duplicate of item ${seen.get(key) + 1} ("${value.items[i].text}").`);
      seen.set(key, i);
    }
    return { ok: true, items: value.items };
  }

  /**
   * Picks finished objects out of the "items" array while the reply is still streaming in.
   * push(delta) returns the objects completed by that delta (not yet checked with checkItem).
   */
  class ItemStream {
    constructor() {
      this.buf = '';
      this.started = false;
      this.dead = false;
      this.depth = 0;
      this.inString = false;
      this.escape = false;
      this.stringStart = -1;
      this.lastString = null;
      this.arrayDepth = -1;
      this.objectStart = -1;
    }

    push(delta) {
      const out = [];
      if (this.dead || !delta) return out;
      let text = String(delta);
      if (!this.started) {
        const at = text.indexOf('{'); // skip any prose or code fence before the JSON
        if (at < 0) return out;
        this.started = true;
        text = text.slice(at);
      }
      const from = this.buf.length;
      this.buf += text;
      for (let j = from; j < this.buf.length; j++) {
        const c = this.buf[j];
        if (this.inString) {
          if (this.escape) this.escape = false;
          else if (c === '\\') this.escape = true;
          else if (c === '"') {
            this.inString = false;
            this.lastString = this.buf.slice(this.stringStart + 1, j);
          }
          continue;
        }
        if (c === '"') {
          this.inString = true;
          this.stringStart = j;
        } else if (c === '{' || c === '[') {
          if (c === '[' && this.depth === 1 && this.lastString === 'items' && this.arrayDepth < 0) {
            this.arrayDepth = 2;
          }
          if (c === '{' && this.depth === this.arrayDepth) this.objectStart = j;
          this.depth++;
        } else if (c === '}' || c === ']') {
          this.depth--;
          if (c === '}' && this.depth === this.arrayDepth && this.objectStart >= 0) {
            try {
              const obj = JSON.parse(this.buf.slice(this.objectStart, j + 1));
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
            } catch (_) {
              // Broken object: the final validation decides what happens.
            }
            this.objectStart = -1;
          }
          if (this.depth <= 0) {
            this.dead = true; // the top-level object is closed; ignore anything after it
            break;
          }
        }
      }
      return out;
    }
  }

  root.ShareSafeAISchema = { CATEGORIES, MAX_ITEMS, checkItem, validate, ItemStream };
})(typeof globalThis !== 'undefined' ? globalThis : self);
