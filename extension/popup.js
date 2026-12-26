'use strict';

const P = window.ShareSafeSettings;
const S = window.ShareSafeState;
const $ = (id) => document.getElementById(id);

const SURFACE = {
  monitor: 'your entire screen',
  window: 'a window',
  browser: 'a tab',
  unknown: 'your screen',
};

let activeTab = null;
let site = '';
let revealUntil = 0;

function canScript(url) {
  return /^(https?|file):/i.test(url || '') && !/^https:\/\/chromewebstore\.google\.com/i.test(url);
}

function describeSharing(st) {
  const s = st.sessions[0] || {};
  const what = SURFACE[s.surface] || SURFACE.unknown;
  const from = s.site ? ` from ${s.site}` : '';
  const more = st.sessions.length > 1 ? ` (${st.sessions.length} shares)` : '';
  return `Blurring while you share ${what}${from}${more}.`;
}

function describe(st) {
  const tab = st.tab || { reason: null, blurPage: false };
  if (tab.reason && !tab.blurPage) return 'You revealed this site. It is not blurred right now, even while you share.';
  switch (tab.reason) {
    case 'manual':
      return 'Blurring because Blur now is on. Turn it off when you finish presenting.';
    case 'sharing':
      return describeSharing(st);
    case 'meeting':
      return 'Blurring because a meeting is open.';
    case 'schedule':
      return 'Blurring during your scheduled time.';
    case 'always':
      return 'This site is always blurred.';
  }
  if (st.sharing) return 'Not blurring this tab, because it is the one sharing your screen.';
  if (st.meeting) return 'Not blurring this tab, because it is the meeting. Other tabs are blurred.';
  if (!st.autoDetect) return 'Off. Turn on Blur now before you share, or let it start on its own below.';
  return 'Off. Blur starts on its own when you share from Chrome or open a meeting.';
}

async function refresh() {
  let st;
  try {
    st = await chrome.runtime.sendMessage({
      type: 'get-status',
      tabId: activeTab ? activeTab.id : undefined,
      url: activeTab ? activeTab.url : '',
    });
  } catch (_) {
    st = null;
  }
  if (!st) {
    $('status').textContent = 'The extension is restarting. Close this and open it again.';
    return;
  }
  const blurred = st.tab ? st.tab.blurPage : st.active;
  document.body.dataset.state = blurred ? 'on' : 'off';
  $('lamp').setAttribute('aria-label', blurred ? 'Blurring' : 'Not blurring');
  $('status').textContent = describe(st);
  $('manual').checked = st.manualOn;
  $('auto').checked = st.autoDetect;
  revealUntil = st.revealUntil || 0;
  renderReveal();
}

function renderReveal() {
  const btn = $('reveal');
  if (revealUntil > Date.now()) {
    const mins = Math.max(1, Math.ceil((revealUntil - Date.now()) / 60000));
    btn.textContent = `Blur this site again (${mins} min left)`;
  } else {
    btn.textContent = 'Show this site for 5 minutes';
  }
}

async function refreshAlways() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = P.normalizeSettings(settings);
  $('always').checked = !!site && s.alwaysSites.some((entry) => S.hostMatches(site, entry));
}

async function refreshPicks() {
  if (!activeTab) return;
  const key = S.siteKeyFor(activeTab.url);
  const { picks = {} } = await chrome.storage.local.get('picks');
  // Picks are saved under the page's full hostname (www. included), so check both.
  const host = (() => {
    try {
      return new URL(activeTab.url).hostname;
    } catch (_) {
      return key;
    }
  })();
  const list = picks[host] || picks[key];
  const n = Array.isArray(list) ? list.length : 0;
  $('picked-count').textContent = n === 0 ? '' : n === 1 ? '1 picked area on this site' : `${n} picked areas on this site`;
}

async function showShortcut() {
  try {
    const cmds = await chrome.commands.getAll();
    const cmd = cmds.find((c) => c.name === 'toggle-blur');
    const el = $('shortcut');
    el.textContent = '';
    if (cmd && cmd.shortcut) {
      const k = document.createElement('kbd');
      k.textContent = cmd.shortcut;
      el.append('Shortcut: ', k);
    } else {
      // Chrome leaves it empty when the suggested key clashes with another shortcut.
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'link';
      b.id = 'set-shortcut';
      b.textContent = 'Set a shortcut';
      b.addEventListener('click', (e) => {
        e.preventDefault(); // the row is a <label>: don't flip the switch
        chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
      });
      el.append('No shortcut yet. ', b);
    }
  } catch (_) {}
}

function setupSiteControls() {
  const ok = activeTab && canScript(activeTab.url) && site && site !== 'local-file';
  $('always').disabled = !ok;
  $('reveal').disabled = !ok;
  if (ok) {
    $('always-title').textContent = `Always blur ${site}`;
  } else {
    $('reveal-note').textContent = 'These work on regular web pages, not on Chrome’s own pages or files.';
  }
}

function setupPick() {
  const btn = $('pick');
  const note = $('pick-note');
  if (!activeTab || !canScript(activeTab.url)) {
    btn.disabled = true;
    note.textContent = 'Picking works on regular web pages, not on Chrome’s own pages.';
    return;
  }
  btn.textContent = site && site !== 'local-file' ? `Pick an area to blur on ${site}` : 'Pick an area to blur on this page';
  note.textContent = 'Use it for chat lists, inbox previews or anything the AI misses.';
  btn.addEventListener('click', async () => {
    try {
      await chrome.tabs.sendMessage(activeTab.id, { type: 'start-picker' }, { frameId: 0 });
      window.close();
    } catch (_) {
      note.textContent = 'This page was open before the extension. Reload it, then try again.';
    }
  });
  refreshPicks();
}

$('manual').addEventListener('change', async (e) => {
  await chrome.runtime.sendMessage({ type: 'set-manual', on: e.target.checked });
  refresh();
});

$('auto').addEventListener('change', async (e) => {
  const { settings } = await chrome.storage.local.get('settings');
  const next = P.normalizeSettings(settings);
  next.autoDetect = e.target.checked;
  await chrome.storage.local.set({ settings: next });
});

$('always').addEventListener('change', async (e) => {
  await chrome.runtime.sendMessage({ type: 'set-always', site, on: e.target.checked });
  refresh();
});

$('reveal').addEventListener('click', async () => {
  const type = revealUntil > Date.now() ? 'unreveal-site' : 'reveal-site';
  await chrome.runtime.sendMessage({ type, site });
  refresh();
});

/* ---------- Scan with AI ---------- */

let aiStatus = {};
let aiPort = null;

function aiProvider() {
  return $('ai-provider').value === 'gemini' ? 'gemini' : 'claude';
}

function renderAiPrivacy() {
  const st = aiStatus[aiProvider()];
  const company = aiProvider() === 'gemini' ? 'Google' : 'Anthropic';
  $('ai-privacy').textContent = st && st.ready
    ? `While blur is on, ${company}’s model reads this page’s visible text (passwords and keys included) and decides what to blur. Text it hasn’t checked yet stays blurred.`
    : 'No API key in extension/.env — AI detection is off. Only fields, site areas and your picks blur.';
}

// What the automatic scans on this tab have done so far.
async function renderAiAuto() {
  if (!activeTab || !canScript(activeTab.url)) return;
  let page = null;
  try {
    page = await chrome.tabs.sendMessage(activeTab.id, { type: 'ai-state' }, { frameId: 0 });
  } catch (_) {}
  let t = null;
  try {
    const st = await chrome.runtime.sendMessage({ type: 'ai-status', tabId: activeTab.id });
    t = (st && st.tab) || null;
  } catch (_) {}
  const parts = [];
  if (page && page.blurOn) {
    parts.push(page.waiting ? `Checking ${page.waiting} part${page.waiting === 1 ? '' : 's'} of the page…` : 'Page checked.');
    parts.push(`${page.findings} finding${page.findings === 1 ? '' : 's'} blurred`);
  }
  if (t) parts.push(`${t.scans} scan${t.scans === 1 ? '' : 's'} with ${t.model}, $${t.cost.toFixed(5)}`);
  const err = (page && page.error) || (t && t.error);
  if (err) parts.push(err);
  $('ai-auto').textContent = parts.join(' · ');
}

async function setupAi() {
  const select = $('ai-provider');
  try {
    aiStatus = (await chrome.runtime.sendMessage({ type: 'ai-status', tabId: activeTab ? activeTab.id : undefined })) || {};
  } catch (_) {
    aiStatus = {};
  }
  const { settings } = await chrome.storage.local.get('settings');
  const ai = P.normalizeSettings(settings).ai;
  select.textContent = '';
  for (const [value, name] of [
    ['claude', 'Claude'],
    ['gemini', 'Gemini'],
  ]) {
    const st = aiStatus[value] || {};
    const model = st.model || (value === 'gemini' ? ai.geminiModel : ai.claudeModel);
    select.append(new Option(`${name} · ${model}`, value));
  }
  select.value = ai.provider;
  renderAiPrivacy();
  renderAiAuto();
  setInterval(renderAiAuto, 1500);
  if (!activeTab || !canScript(activeTab.url)) {
    $('ai-scan').disabled = true;
    $('ai-note').textContent = 'AI scan works on regular web pages, not on Chrome’s own pages.';
  }
}

function addAiItem(item) {
  const li = document.createElement('li');
  const text = document.createElement('span');
  text.textContent = item.text;
  const cat = document.createElement('small');
  cat.textContent = ` ${String(item.category || '').replace('_', ' ')}`;
  li.append(text, cat);
  $('ai-items').append(li);
}

function endAiScan() {
  $('ai-scan').disabled = false;
  if (aiPort) {
    try {
      aiPort.disconnect();
    } catch (_) {}
  }
  aiPort = null;
}

let aiTruncated = false;

function onAiEvent(e) {
  if (!e || typeof e !== 'object') return;
  if (e.type === 'start') {
    aiTruncated = !!e.truncated;
    if (e.model) $('ai-note').textContent = `Scanning with ${e.model}…`;
  } else if (e.type === 'delta') {
    const live = $('ai-live');
    live.hidden = false;
    live.textContent += e.text;
    live.scrollTop = live.scrollHeight;
  } else if (e.type === 'item') {
    addAiItem(e.item);
  } else if (e.type === 'retry') {
    $('ai-note').textContent = `The reply didn’t match the format (${e.error}) Retrying once with that error…`;
    $('ai-live').textContent = '';
  } else if (e.type === 'done') {
    $('ai-items').textContent = '';
    e.items.forEach(addAiItem);
    const m = e.metrics || {};
    const n = e.items.length;
    $('ai-note').textContent =
      `${n === 1 ? '1 finding' : `${n} findings`}, blurred while blur is on · ${((m.totalMs || 0) / 1000).toFixed(1)} s · ` +
      `${m.attempts === 2 ? '2 attempts' : '1 attempt'} · $${(m.cost || 0).toFixed(5)}` +
      (aiTruncated ? ' · The page is long: only its first 20,000 characters were scanned.' : '');
    endAiScan();
  } else if (e.type === 'error') {
    $('ai-error').textContent = e.message;
    $('ai-note').textContent = '';
    endAiScan();
  }
}

$('ai-provider').addEventListener('change', async () => {
  renderAiPrivacy();
  const { settings } = await chrome.storage.local.get('settings');
  const next = P.normalizeSettings(settings);
  next.ai.provider = aiProvider();
  await chrome.storage.local.set({ settings: next });
});

$('ai-scan').addEventListener('click', () => {
  if (!activeTab) return;
  $('ai-scan').disabled = true;
  $('ai-items').textContent = '';
  $('ai-live').textContent = '';
  $('ai-live').hidden = true;
  $('ai-error').textContent = '';
  $('ai-note').textContent = 'Reading the page…';
  // A port, not a message: the reply streams in as several events. The scan carries on if the popup closes.
  aiPort = chrome.runtime.connect({ name: 'ai-scan' });
  aiPort.onMessage.addListener(onAiEvent);
  aiPort.postMessage({ type: 'scan', tabId: activeTab.id, provider: aiProvider() });
});

$('open-settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' || (area === 'local' && changes.settings)) refresh();
  if (area === 'local' && changes.settings) refreshAlways();
  if (area === 'local' && changes.picks) refreshPicks();
});

(async () => {
  // ?tab=<id> lets tests open the popup as a page aimed at a given tab.
  const tabParam = Number(new URLSearchParams(location.search).get('tab'));
  if (tabParam && chrome.tabs.get) activeTab = await chrome.tabs.get(tabParam).catch(() => null);
  else [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  site = activeTab ? S.siteKeyFor(activeTab.url) : '';
  setupSiteControls();
  setupPick();
  $('agent').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('agent.html') }));
  refreshAlways();
  showShortcut();
  setupAi();
  refresh();
})();
