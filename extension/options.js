'use strict';

const P = window.ShareSafeSettings;
const $ = (id) => document.getElementById(id);

let settings = P.normalizeSettings(null);
let savedTimer = 0;

function flashSaved() {
  const el = $('saved');
  el.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => el.classList.remove('show'), 1200);
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => o[k], obj);
  target[last] = value;
}

async function save() {
  settings = P.normalizeSettings(settings);
  await chrome.storage.local.set({ settings });
  flashSaved();
}

function renderSwitches() {
  for (const input of document.querySelectorAll('[data-key]')) {
    const value = getPath(settings, input.dataset.key);
    // Built-in site rules are on unless turned off.
    input.checked = input.dataset.key.startsWith('siteRules.') ? value !== false : !!value;
  }
  const lists = { terms: 'customTerms', 'meeting-sites': 'meetingSites', 'always-sites': 'alwaysSites' };
  for (const [id, key] of Object.entries(lists)) {
    const el = $(id);
    if (document.activeElement !== el) el.value = settings[key].join('\n');
  }
  if (!$('schedule').contains(document.activeElement)) renderSchedule();
  renderAi();
}

/* ---------- built-in site rules ---------- */

function renderSiteRules() {
  const box = $('site-rules');
  for (const rule of window.ShareSafeSiteRules.RULES) {
    const label = document.createElement('label');
    label.className = 'row';
    const text = document.createElement('span');
    text.className = 'row-text';
    const title = document.createElement('span');
    title.className = 'row-title';
    title.textContent = `${rule.site}: ${rule.label}`;
    const sub = document.createElement('span');
    sub.className = 'row-sub';
    sub.textContent = rule.note;
    text.append(title, sub);
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'switch';
    input.dataset.key = `siteRules.${rule.id}`;
    label.append(text, input);
    box.append(label);
  }
}

/* ---------- schedule ---------- */

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function readSchedule() {
  return Array.from($('schedule').querySelectorAll('.window')).map((row) => ({
    days: Array.from(row.querySelectorAll('input[data-day]'))
      .filter((c) => c.checked)
      .map((c) => Number(c.dataset.day)),
    start: row.querySelector('.start').value,
    end: row.querySelector('.end').value,
  }));
}

function saveSchedule() {
  settings.schedule = readSchedule();
  save();
}

function renderSchedule() {
  const box = $('schedule');
  box.textContent = '';
  if (!settings.schedule.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No time windows yet.';
    box.append(empty);
    return;
  }
  settings.schedule.forEach((w, i) => {
    const row = document.createElement('div');
    row.className = 'window';
    const days = document.createElement('span');
    days.className = 'days';
    DAY_NAMES.forEach((name, d) => {
      const label = document.createElement('label');
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.dataset.day = String(d);
      c.checked = w.days.includes(d);
      c.addEventListener('change', saveSchedule);
      label.append(c, name);
      days.append(label);
    });
    const time = (cls, value, aria) => {
      const t = document.createElement('input');
      t.type = 'time';
      t.className = cls;
      t.value = value;
      t.required = true;
      t.setAttribute('aria-label', `${aria}, window ${i + 1}`);
      t.addEventListener('change', saveSchedule);
      return t;
    };
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'link';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove time window ${i + 1}`);
    remove.addEventListener('click', () => {
      row.remove();
      saveSchedule();
    });
    row.append(days, time('start', w.start, 'Start'), '–', time('end', w.end, 'End'), remove);
    box.append(row);
  });
}

async function renderPicks() {
  const { picks = {} } = await chrome.storage.local.get('picks');
  const box = $('picks');
  box.textContent = '';
  const sites = Object.keys(picks)
    .filter((k) => Array.isArray(picks[k]) && picks[k].length)
    .sort();

  if (!sites.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent =
      'No picked areas yet. On any page, open Share-Safe Blur from the toolbar and choose Pick an area to blur.';
    box.append(empty);
    return;
  }

  for (const site of sites) {
    const wrap = document.createElement('div');
    wrap.className = 'site';
    const h = document.createElement('h3');
    h.textContent = site === 'local-file' ? 'Files on this computer' : site;
    wrap.append(h);

    picks[site].forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'pick-item';
      const code = document.createElement('code');
      code.textContent = p.sel;
      code.title = p.sel;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove picked area ${i + 1} on ${site}`);
      remove.addEventListener('click', async () => {
        const fresh = (await chrome.storage.local.get('picks')).picks || {};
        const list = (fresh[site] || []).filter((x) => x.sel !== p.sel);
        if (list.length) fresh[site] = list;
        else delete fresh[site];
        await chrome.storage.local.set({ picks: fresh });
        flashSaved();
      });
      row.append(code, remove);
      wrap.append(row);
    });
    box.append(wrap);
  }
}

async function renderShortcut() {
  try {
    const cmd = (await chrome.commands.getAll()).find((c) => c.name === 'toggle-blur');
    $('shortcut').textContent = cmd && cmd.shortcut ? cmd.shortcut : 'not set';
  } catch (_) {}
}

async function refreshLamp() {
  try {
    const st = await chrome.runtime.sendMessage({ type: 'get-status' });
    document.body.dataset.state = st && st.active ? 'on' : 'off';
  } catch (_) {}
}

renderSiteRules();

for (const input of document.querySelectorAll('[data-key]')) {
  input.addEventListener('change', () => {
    setPath(settings, input.dataset.key, input.checked);
    save();
  });
}

// One-per-line lists, saved half a second after typing stops.
for (const [id, key] of [
  ['terms', 'customTerms'],
  ['meeting-sites', 'meetingSites'],
  ['always-sites', 'alwaysSites'],
]) {
  let timer = 0;
  $(id).addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      settings[key] = $(id).value.split('\n');
      save();
    }, 500);
  });
}

$('add-window').addEventListener('click', () => {
  settings.schedule = readSchedule().concat({ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' });
  save().then(renderSchedule);
});

/* ---------- AI scan ---------- */

const AI_FIELDS = [
  ['claude', 'claudeModel'],
  ['gemini', 'geminiModel'],
];

function renderAi() {
  const ai = settings.ai;
  if (document.activeElement !== $('ai-provider')) $('ai-provider').value = ai.provider;
  for (const [name, key] of AI_FIELDS) {
    const model = ai[key];
    const price = P.aiPrice(ai, model, new Date()) || { input: 0, output: 0 };
    const fields = { [`ai-${name}-model`]: model, [`ai-${name}-in`]: price.input, [`ai-${name}-out`]: price.output };
    for (const [id, value] of Object.entries(fields)) {
      if (document.activeElement !== $(id)) $(id).value = String(value);
    }
  }
}

async function renderAiStatus() {
  try {
    const st = await chrome.runtime.sendMessage({ type: 'ai-status' });
    for (const [name] of AI_FIELDS) {
      const s = st && st[name];
      $(`ai-${name}-status`).textContent = !s
        ? 'Status unknown.'
        : s.ready
          ? 'API key found in .env.'
          : 'No API key in extension/.env — AI detection is off with this model. Add one and reload the extension.';
    }
  } catch (_) {}
}

for (const [name, key] of AI_FIELDS) {
  $(`ai-${name}-model`).addEventListener('change', () => {
    const model = $(`ai-${name}-model`).value.trim();
    if (model && !settings.ai.prices[model]) {
      // Carry the current prices over to a new model name until the user changes them.
      settings.ai.prices[model] = Object.assign({}, settings.ai.prices[settings.ai[key]]);
    }
    settings.ai[key] = model;
    save().then(renderAi);
  });
  for (const [suffix, field] of [
    ['in', 'input'],
    ['out', 'output'],
  ]) {
    $(`ai-${name}-${suffix}`).addEventListener('change', () => {
      const model = settings.ai[key];
      const price = Object.assign({ input: 0, output: 0 }, P.aiPrice(settings.ai, model, new Date()));
      price[field] = Number($(`ai-${name}-${suffix}`).value);
      settings.ai.prices[model] = price;
      save().then(renderAi);
    });
  }
}

$('ai-provider').addEventListener('change', () => {
  settings.ai.provider = $('ai-provider').value === 'gemini' ? 'gemini' : 'claude';
  save().then(renderAi);
});

$('change-shortcut').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    settings = P.normalizeSettings(changes.settings.newValue);
    renderSwitches();
  }
  if (area === 'local' && changes.picks) renderPicks();
  if (area === 'session' || (area === 'local' && changes.settings)) refreshLamp();
});

(async () => {
  const { settings: stored } = await chrome.storage.local.get('settings');
  settings = P.normalizeSettings(stored);
  renderSwitches();
  renderPicks();
  renderShortcut();
  renderAiStatus();
  refreshLamp();
  if (location.hash === '#picks') $('h-picks').scrollIntoView();
})();