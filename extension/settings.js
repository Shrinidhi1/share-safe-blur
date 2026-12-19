// Share-Safe Blur: settings. What counts as sensitive is decided by the AI model (aiScan.js), not here.
// Shared by the content script, the service worker, the popup and the options page.
// No DOM or chrome.* use, so it can be tested on its own (see tests/settings.html).
(function (root) {
  'use strict';

  const SETTINGS_VERSION = 2;

  const DEFAULT_SETTINGS = {
    settingsVersion: SETTINGS_VERSION,
    autoDetect: true,
    categories: { emails: true, secrets: true, accounts: true, ids: true, personal: true, phones: true, internal: true, ips: false },
    customTerms: [],
    blurFields: true,
    blurAlerts: true,
    maskTitles: true,
    neutralTitles: false,
    maskNotifications: true,
    blurSharingTab: false,
    meetingMode: true,
    meetingSites: ['meet.google.com', 'zoom.us/wc', 'zoom.us/j'],
    schedule: [],
    alwaysSites: [],
    siteRules: {},
    // AI scan. These defaults repeat ShareSafeAIProviders' so this file doesn't depend on it.
    ai: {
      provider: 'claude',
      claudeModel: 'claude-haiku-5-5',
      geminiModel: 'gemini-3.8-flash',
      prices: {
        'claude-haiku-5-5': { input: 0.1, output: 0.5 },
        'gemini-3.8-flash': { input: 0.75, output: 3.75 },
      },
    },
  };

  // Each category switch, and the finding categories (ShareSafeAISchema.CATEGORIES) it covers.
  // "other" (including the user's own words) is always on.
  const CATEGORY_KINDS = {
    emails: ['email'],
    secrets: ['secret'],
    accounts: ['account'],
    ids: ['id_number'],
    personal: ['name', 'address'],
    phones: ['phone'],
    internal: ['internal'],
    ips: ['ip_address'],
  };

  /** The finding categories the model should report under these settings. */
  function enabledKinds(settings) {
    const cats = (settings && settings.categories) || DEFAULT_SETTINGS.categories;
    const out = [];
    for (const [cat, kinds] of Object.entries(CATEGORY_KINDS)) if (cats[cat]) out.push(...kinds);
    out.push('other');
    return out;
  }

  const BOOLEAN_KEYS = Object.keys(DEFAULT_SETTINGS).filter((k) => typeof DEFAULT_SETTINGS[k] === 'boolean');
  const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

  // "https://www.Bank.com/" -> "bank.com". Keeps a path when keepPath is true ("zoom.us/wc").
  function cleanSite(value, keepPath) {
    if (typeof value !== 'string') return '';
    let s = value.trim().toLowerCase();
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '');
    if (!keepPath) s = s.split(/[/?#]/)[0];
    s = s.replace(/\/+$/, '');
    return s;
  }

  function cleanSiteList(list, keepPath) {
    if (!Array.isArray(list)) return null;
    const out = [];
    for (const item of list) {
      const s = cleanSite(item, keepPath);
      if (s && !out.includes(s)) out.push(s);
      if (out.length >= 100) break;
    }
    return out;
  }

  function cleanSchedule(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const w of list) {
      if (!w || typeof w !== 'object') continue;
      const days = Array.isArray(w.days)
        ? [...new Set(w.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
        : [];
      if (!days.length || !TIME.test(w.start) || !TIME.test(w.end) || w.start === w.end) continue;
      out.push({ days, start: w.start, end: w.end });
      if (out.length >= 20) break;
    }
    return out;
  }

  function normalizeSettings(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    for (const key of BOOLEAN_KEYS) {
      if (typeof s[key] === 'boolean') out[key] = s[key];
    }
    if (s.categories && typeof s.categories === 'object') {
      for (const cat of Object.keys(out.categories)) {
        if (typeof s.categories[cat] === 'boolean') out.categories[cat] = s.categories[cat];
      }
    }
    if (Array.isArray(s.customTerms)) {
      out.customTerms = s.customTerms
        .filter((t) => typeof t === 'string')
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
        .slice(0, 200);
    }
    const meeting = cleanSiteList(s.meetingSites, true);
    if (meeting) out.meetingSites = meeting;
    const always = cleanSiteList(s.alwaysSites, false);
    if (always) out.alwaysSites = always;
    out.schedule = cleanSchedule(s.schedule);
    if (s.siteRules && typeof s.siteRules === 'object') {
      for (const [id, on] of Object.entries(s.siteRules)) {
        if (typeof on === 'boolean') out.siteRules[id] = on;
      }
    }
    out.ai = cleanAi(s.ai, out.ai);
    return out;
  }

  /** settings.ai: provider, model names and per-model prices (dollars per million tokens). */
  function cleanAi(raw, defaults) {
    const ai = raw && typeof raw === 'object' ? raw : {};
    const out = JSON.parse(JSON.stringify(defaults));
    if (ai.provider === 'claude' || ai.provider === 'gemini') out.provider = ai.provider;
    for (const key of ['claudeModel', 'geminiModel']) {
      const v = typeof ai[key] === 'string' ? ai[key].trim() : '';
      if (v && v.length <= 80 && /^[\w.:@/-]+$/.test(v)) out[key] = v;
    }
    const okPrice = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1000;
    if (ai.prices && typeof ai.prices === 'object') {
      for (const [model, p] of Object.entries(ai.prices)) {
        if (!p || typeof p !== 'object' || model.length > 80) continue;
        const base = out.prices[model] || {};
        const input = okPrice(p.input) ? p.input : base.input;
        const output = okPrice(p.output) ? p.output : base.output;
        if (input !== undefined && output !== undefined) out.prices[model] = { input, output };
      }
    }
    return out;
  }

  // Announced price changes: from that local date, a price still at its old default moves to the new one.
  // Gemini 3.8 Flash's launch price ends on 2026-12-31 (checked 2026-12-19).
  const PRICE_CHANGES = {
    'gemini-3.8-flash': [{ from: '2027-01-01', was: { input: 0.75, output: 3.75 }, now: { input: 1.5, output: 7.5 } }],
  };

  /** The price per million tokens to charge for `model` on `date`, or null if none is known. */
  function aiPrice(ai, model, date) {
    let p = (ai && ai.prices && ai.prices[model]) || null;
    const d = date || new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    for (const c of PRICE_CHANGES[model] || []) {
      if (day >= c.from && (!p || (p.input === c.was.input && p.output === c.was.output))) p = c.now;
    }
    return p ? { input: p.input, output: p.output } : null;
  }

  /**
   * One-time upgrade of stored settings, run by the service worker on install/update.
   * v1 saved phones as off by default; v2 turns them on (an explicit v1 "off" can't be told apart).
   */
  function migrateSettings(raw) {
    const s = raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : {};
    if (s.settingsVersion !== SETTINGS_VERSION) {
      s.categories = Object.assign({}, s.categories, { phones: true });
      s.settingsVersion = SETTINGS_VERSION;
    }
    return normalizeSettings(s);
  }

  root.ShareSafeSettings = {
    DEFAULT_SETTINGS,
    CATEGORY_KINDS,
    enabledKinds,
    normalizeSettings,
    aiPrice,
    migrateSettings,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
