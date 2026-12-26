// Share-Safe Blur service worker: the single source of truth for whether each tab is blurred.
// The decision itself lives in state.js (tabState); this file gathers the inputs and sends results.
importScripts('settings.js', 'state.js', 'aiSchema.js', 'aiProviders.js', 'aiScan.js', 'agent.js', 'agentModels.js');
const P = self.ShareSafeSettings;
const S = self.ShareSafeState;
const AP = self.ShareSafeAIProviders;
const AIS = self.ShareSafeAIScan;
const AG = self.ShareSafeAgent;
const AGM = self.ShareSafeAgentModels;
const SIGNAL = '#D3264F';
const REVEAL_SITE_MS = 5 * 60 * 1000;

const TITLES = {
  manual: 'Share-Safe Blur: blurring every tab (Blur now is on)',
  sharing: 'Share-Safe Blur: blurring while you share',
  meeting: 'Share-Safe Blur: blurring while a meeting is open',
  schedule: 'Share-Safe Blur: blurring during your scheduled time',
  always: 'Share-Safe Blur: this site is always blurred',
};

// Run state changes one at a time so overlapping messages can't lose updates.
let chain = Promise.resolve();
function queue(fn) {
  const p = chain.then(() => fn());
  chain = p.catch(() => {});
  return p;
}

async function load() {
  const [session, local] = await Promise.all([
    chrome.storage.session.get(['sessions', 'manualOn', 'meetingTabIds', 'reveals', 'scheduleOn']),
    chrome.storage.local.get('settings'),
  ]);
  return {
    sessions: session.sessions || {},
    manualOn: !!session.manualOn,
    meetingTabIds: Array.isArray(session.meetingTabIds) ? session.meetingTabIds : [],
    reveals: session.reveals || {},
    scheduleOn: !!session.scheduleOn,
    settings: P.normalizeSettings(local.settings),
  };
}

function worldFrom(st) {
  return {
    settings: st.settings,
    manualOn: st.manualOn,
    sessions: Object.values(st.sessions),
    meetingTabIds: st.meetingTabIds,
    scheduleOn: S.inSchedule(st.settings.schedule, new Date()),
    reveals: st.reveals,
    now: Date.now(),
  };
}

function titleFor(state) {
  if (state.reason && !state.blurPage) return 'Share-Safe Blur: shown for now (you revealed this site)';
  if (state.reason) return TITLES[state.reason];
  return 'Share-Safe Blur: watching for screen sharing';
}

async function setTabBadge(tabId, state) {
  try {
    await chrome.action.setBadgeText({ tabId, text: state.blurPage ? 'ON' : '' });
    await chrome.action.setTitle({ tabId, title: titleFor(state) });
  } catch (_) {
    // The tab closed meanwhile.
  }
}

async function sendToTab(world, tab) {
  const state = S.tabState(world, { id: tab.id, url: tab.url || '' });
  await setTabBadge(tab.id, state);
  await chrome.tabs.sendMessage(tab.id, { type: 'state', state }).catch(() => {});
}

async function broadcast() {
  const st = await load();
  const world = worldFrom(st);
  if (world.scheduleOn !== st.scheduleOn) await chrome.storage.session.set({ scheduleOn: world.scheduleOn });
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((t) => sendToTab(world, t)));
}

async function removeSessions(match) {
  const { sessions = {} } = await chrome.storage.session.get('sessions');
  let changed = false;
  for (const [key, s] of Object.entries(sessions)) {
    if (match(s, key)) {
      delete sessions[key];
      changed = true;
    }
  }
  if (changed) await chrome.storage.session.set({ sessions });
  return changed;
}

/** Adds or removes one tab from the meeting list. Returns true if the list changed. */
async function updateMeetingTab(tabId, url) {
  const st = await load();
  const isMeeting = !!url && S.isMeetingUrl(url, st.settings.meetingSites);
  const has = st.meetingTabIds.includes(tabId);
  if (isMeeting === has) return false;
  const next = isMeeting ? [...st.meetingTabIds, tabId] : st.meetingTabIds.filter((id) => id !== tabId);
  await chrome.storage.session.set({ meetingTabIds: next });
  return true;
}

/** Rebuilds the meeting list from every open tab (start-up, install, meeting list edited). */
async function rescanMeetingTabs() {
  const st = await load();
  const tabs = await chrome.tabs.query({});
  const ids = tabs.filter((t) => S.isMeetingUrl(t.url || '', st.settings.meetingSites)).map((t) => t.id);
  await chrome.storage.session.set({ meetingTabIds: ids });
}

async function ensureTickAlarm() {
  const existing = await chrome.alarms.get('tick');
  if (!existing) await chrome.alarms.create('tick', { periodInMinutes: 1 });
}

function hostOf(url) {
  return S.siteKeyFor(url || '');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;
  const tabId = sender.tab ? sender.tab.id : undefined;
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : 0;

  switch (msg.type) {
    case 'hello': {
      if (tabId === undefined) return;
      if (frameId === 0) aiTabStatus.delete(tabId); // a new page: its scan totals start again
      queue(async () => {
        // A fresh document can't still be sharing, so forget what its frame had before.
        const changed = await removeSessions((s) => s.tabId === tabId && (frameId === 0 || s.frameId === frameId));
        const st = await load();
        const state = S.tabState(worldFrom(st), { id: tabId, url: sender.tab.url || '' });
        sendResponse({ state });
        if (frameId === 0) await setTabBadge(tabId, state);
        if (changed) await broadcast();
      });
      return true;
    }
    case 'share-start': {
      if (tabId === undefined || typeof msg.id !== 'string') return;
      queue(async () => {
        const { sessions = {} } = await chrome.storage.session.get('sessions');
        sessions[`${tabId}:${frameId}:${msg.id}`] = {
          tabId,
          frameId,
          surface: msg.surface || 'unknown',
          blurSelf: msg.blurSelf === true, // only adds blur, so a page may ask for it
          site: hostOf(sender.tab.url || sender.url || ''),
          startedAt: Date.now(),
        };
        await chrome.storage.session.set({ sessions });
        await broadcast();
      });
      return;
    }
    case 'share-stop': {
      if (tabId === undefined || typeof msg.id !== 'string') return;
      queue(async () => {
        const key = `${tabId}:${frameId}:${msg.id}`;
        if (await removeSessions((_s, k) => k === key)) await broadcast();
      });
      return;
    }
    case 'get-status': {
      queue(async () => {
        const st = await load();
        const world = worldFrom(st);
        const out = {
          manualOn: st.manualOn,
          autoDetect: st.settings.autoDetect,
          active: world.manualOn || world.scheduleOn || (st.settings.autoDetect && world.sessions.length > 0) ||
            (st.settings.meetingMode && world.meetingTabIds.length > 0),
          sharing: st.settings.autoDetect && world.sessions.length > 0,
          meeting: st.settings.meetingMode && world.meetingTabIds.length > 0,
          scheduleOn: world.scheduleOn,
          sessions: world.sessions,
        };
        if (typeof msg.tabId === 'number') {
          const url = typeof msg.url === 'string' ? msg.url : '';
          out.tab = S.tabState(world, { id: msg.tabId, url });
          const until = st.reveals[S.siteKeyFor(url)];
          out.revealUntil = typeof until === 'number' && until > world.now ? until : 0;
        }
        sendResponse(out);
      });
      return true;
    }
    case 'set-manual': {
      queue(async () => {
        await chrome.storage.session.set({ manualOn: !!msg.on });
        await broadcast();
        sendResponse({ ok: true });
      });
      return true;
    }
    case 'set-always': {
      if (typeof msg.site !== 'string' || !msg.site) return;
      queue(async () => {
        const { settings } = await chrome.storage.local.get('settings');
        const next = P.normalizeSettings(settings);
        // Turning it off removes every entry that covers this site (bank.com covers netbanking.bank.com).
        const list = next.alwaysSites.filter((s) => s !== msg.site && !S.hostMatches(msg.site, s));
        if (msg.on) list.push(msg.site);
        next.alwaysSites = list;
        // The storage listener below broadcasts the change.
        await chrome.storage.local.set({ settings: P.normalizeSettings(next) });
        sendResponse({ ok: true });
      });
      return true;
    }
    case 'reveal-site': {
      if (typeof msg.site !== 'string' || !msg.site) return;
      queue(async () => {
        const { reveals = {} } = await chrome.storage.session.get('reveals');
        const until = Date.now() + REVEAL_SITE_MS;
        reveals[msg.site] = until;
        await chrome.storage.session.set({ reveals });
        await chrome.alarms.create('reveal:' + msg.site, { when: until });
        await broadcast();
        sendResponse({ ok: true, until });
      });
      return true;
    }
    case 'unreveal-site': {
      if (typeof msg.site !== 'string' || !msg.site) return;
      queue(async () => {
        await endReveal(msg.site);
        sendResponse({ ok: true });
      });
      return true;
    }
    case 'ai-status': {
      if (!fromExtensionPage(sender)) return;
      (async () => {
        const { settings } = await chrome.storage.local.get('settings');
        const out = { provider: P.normalizeSettings(settings).ai.provider };
        for (const provider of ['claude', 'gemini']) {
          const c = await aiConfig(provider);
          out[provider] = { ready: c.ready, model: c.model };
        }
        if (typeof msg.tabId === 'number') out.tab = aiTabStatus.get(msg.tabId) || null;
        sendResponse(out);
      })();
      return true;
    }
    case 'ai-detect': {
      // From a content script while its tab is blurred: one piece of page text for the model to check.
      if (tabId === undefined || fromExtensionPage(sender)) return;
      const text = typeof msg.text === 'string' ? msg.text.slice(0, AI_CHUNK_MAX) : '';
      if (!text.trim()) {
        sendResponse({ ok: true, items: [] });
        return;
      }
      aiDetect(tabId, frameId, sender.tab.url || '', text).then(sendResponse, (e) =>
        sendResponse({ ok: false, code: 'error', error: (e && e.message) || String(e) })
      );
      return true;
    }
  }
});

/* ---------- AI detection and Scan with AI ---------- */
// Keys come only from extension/.env, read once per service-worker start and kept in memory here:
// never stored, never sent to a page, the content script or the popup.

const AI_SCAN_MS = 90 * 1000;
const AI_CHUNK_MAX = 20000;
const AI_PARALLEL = 3;
const NO_KEY = 'No API key in extension/.env — AI detection is off.';
const aiTabStatus = new Map(); // tabId -> {model, scans, findings, cost, error, at}

// At most AI_PARALLEL model calls at once, across every tab.
let aiRunning = 0;
const aiWaiting = [];
function aiSlot() {
  if (aiRunning < AI_PARALLEL) {
    aiRunning++;
    return Promise.resolve();
  }
  return new Promise((resolve) => aiWaiting.push(resolve));
}
function aiRelease() {
  const next = aiWaiting.shift();
  if (next) next();
  else aiRunning--;
}

function noteTabScan(tabId, model, result) {
  const t = aiTabStatus.get(tabId) || { model, scans: 0, findings: 0, cost: 0, error: '', at: 0 };
  t.model = model;
  t.scans++;
  t.findings += result.ok ? result.items.length : 0;
  t.cost += (result.metrics && result.metrics.cost) || 0;
  t.error = result.ok ? '' : result.error || 'The scan failed.';
  t.at = Date.now();
  aiTabStatus.set(tabId, t);
}

/** One automatic scan of page text from a blurred tab, with the model chosen in Options. */
async function aiDetect(tabId, frameId, url, text) {
  const st = await load();
  // Only a tab that is blurred right now may spend tokens.
  if (!S.tabState(worldFrom(st), { id: tabId, url }).blurPage) return { ok: false, code: 'off' };
  const provider = st.settings.ai.provider;
  const cfg = await aiConfig(provider);
  if (!cfg.ready) return { ok: false, code: 'no-key', error: NO_KEY };
  const kinds = P.enabledKinds(st.settings);
  await aiSlot();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_SCAN_MS);
  try {
    const result = await AIS.runScan({
      provider,
      model: cfg.model,
      pageText: text,
      key: cfg.key,
      price: cfg.price,
      transport: AP.streamText,
      system: AIS.buildSystemPrompt({ kinds, customTerms: st.settings.customTerms }),
      kinds,
      signal: ctrl.signal,
      onEvent(e) {
        // Each finding blurs as soon as it has streamed in.
        if (e.type === 'item') chrome.tabs.sendMessage(tabId, { type: 'ai-items', items: [e.item] }, { frameId }).catch(() => {});
      },
    });
    if (!result.ok && ctrl.signal.aborted) result.error = `The model did not finish within ${AI_SCAN_MS / 1000} seconds.`;
    noteTabScan(tabId, cfg.model, result);
    return result.ok ? { ok: true, items: result.items } : { ok: false, code: 'error', error: result.error };
  } finally {
    clearTimeout(timer);
    aiRelease();
  }
}
let aiKeysPromise = null;

function aiKeys() {
  if (!aiKeysPromise) {
    aiKeysPromise = fetch(chrome.runtime.getURL('.env'))
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => '')
      .then((text) => AP.parseEnv(text));
  }
  return aiKeysPromise;
}

async function aiConfig(provider) {
  const keys = await aiKeys();
  const { settings } = await chrome.storage.local.get('settings');
  const ai = P.normalizeSettings(settings).ai;
  const model = provider === 'gemini' ? ai.geminiModel : ai.claudeModel;
  const key = keys[AP.PROVIDERS[provider].envKey] || '';
  return { model, key, ready: !!key, price: P.aiPrice(ai, model, new Date()) || AP.DEFAULT_PRICES[model] || null };
}

/** The popup, options and benchmark pages, never a web page or content script. */
function fromExtensionPage(sender) {
  return !!sender && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

async function runAiScan(msg, post) {
  const provider = msg && msg.provider === 'gemini' ? 'gemini' : 'claude';
  const cfg = await aiConfig(provider);
  const meta = { provider, model: cfg.model };
  if (!cfg.ready) {
    post(Object.assign({ type: 'error', message: NO_KEY }, meta));
    return;
  }
  const { settings: stored } = await chrome.storage.local.get('settings');
  const settings = P.normalizeSettings(stored);
  // The benchmark (scan-text) uses the full default prompt, so every run is comparable.
  const kinds = msg && msg.type === 'scan' ? P.enabledKinds(settings) : undefined;
  const system = kinds ? AIS.buildSystemPrompt({ kinds, customTerms: settings.customTerms }) : AIS.SYSTEM_PROMPT;
  let tabId = null;
  let pageText = '';
  let truncated = false;
  if (msg && msg.type === 'scan' && typeof msg.tabId === 'number') {
    tabId = msg.tabId;
    try {
      const page = await chrome.tabs.sendMessage(tabId, { type: 'get-page-text' }, { frameId: 0 });
      pageText = (page && page.text) || '';
      truncated = !!(page && page.truncated);
    } catch (_) {
      post(Object.assign({ type: 'error', message: 'This page was open before the extension. Reload it, then try again.' }, meta));
      return;
    }
  } else if (msg && msg.type === 'scan-text') {
    pageText = String(msg.pageText || '').slice(0, 20000);
  } else {
    return;
  }
  if (!pageText.trim()) {
    post(Object.assign({ type: 'error', message: 'There is no text on this page to scan.' }, meta));
    return;
  }
  const toTab = (m) => {
    if (tabId !== null) chrome.tabs.sendMessage(tabId, m, { frameId: 0 }).catch(() => {});
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_SCAN_MS);
  try {
    await AIS.runScan({
      provider,
      model: cfg.model,
      pageText,
      key: cfg.key,
      price: cfg.price,
      transport: AP.streamText,
      system,
      kinds,
      signal: ctrl.signal,
      onEvent(e) {
        if (e.type === 'item') toTab({ type: 'ai-items', items: [e.item] });
        if (e.type === 'done') toTab({ type: 'ai-items', items: e.items });
        if (e.type === 'start') e = Object.assign({ truncated }, meta, e);
        if (e.type === 'done' || e.type === 'error') e = Object.assign({}, meta, e);
        post(e);
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- the share-prep agent: its tools and its run ---------- */
// The model (from Options) asks for these; they run here. They only ever add blur.

const AGENT_TEXT_MAX = 30000;
const AGENT_RUN_MS = 5 * 60 * 1000;

function checkableTab(t) {
  return /^(https?|file):/i.test(t.url || '') && !/^https:\/\/chromewebstore\.google\.com/i.test(t.url || '');
}

async function agentTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !checkableTab(tab)) throw new Error(`No tab with id ${tabId} can be checked. Call list_open_tabs to get valid ids.`);
  return tab;
}

async function agentPageText(tab) {
  try {
    const page = await chrome.tabs.sendMessage(tab.id, { type: 'get-page-text', whole: true }, { frameId: 0 });
    return (page && page.text) || '';
  } catch (_) {
    throw new Error(`Tab ${tab.id} was open before the extension started, so it can't be read. Tell the user to reload it.`);
  }
}

const AGENT_TOOLS = {
  async list_open_tabs() {
    const st = await load();
    const world = worldFrom(st);
    const tabs = (await chrome.tabs.query({})).filter(checkableTab);
    if (!tabs.length) throw new Error('No tabs can be checked: only web pages and local files can be read.');
    return {
      tabs: tabs.map((t) => ({
        tabId: t.id,
        title: (t.title || '').slice(0, 120),
        site: S.siteKeyFor(t.url),
        blurred: S.tabState(world, { id: t.id, url: t.url }).blurPage,
      })),
    };
  },
  async read_tab_text({ tabId }) {
    const tab = await agentTab(tabId);
    const text = await agentPageText(tab);
    if (!text.trim()) return { tabId, text: '', note: 'This tab shows no text.' };
    return { tabId, text: text.slice(0, AGENT_TEXT_MAX), truncated: text.length > AGENT_TEXT_MAX };
  },
  async blur_on_tab({ tabId, texts }) {
    const tab = await agentTab(tabId);
    const page = (await agentPageText(tab)).toLowerCase();
    const wanted = [...new Set(texts.map((t) => t.trim()))];
    const found = wanted.filter((t) => page.includes(t.toLowerCase()));
    const missing = wanted.filter((t) => !found.includes(t));
    if (!found.length) {
      throw new Error(`None of these texts are on tab ${tabId}: ${missing.slice(0, 5).map((t) => JSON.stringify(t)).join(', ')}. Copy text exactly as read_tab_text returned it.`);
    }
    const items = found.map((text) => ({ text, category: 'other', reason: 'blurred by the share-prep agent' }));
    await chrome.tabs.sendMessage(tabId, { type: 'ai-items', items }).catch(() => {});
    return { tabId, blurred: found.length, notOnPage: missing };
  },
  async turn_on_blur() {
    await queue(async () => {
      await chrome.storage.session.set({ manualOn: true });
      await broadcast();
    });
    return { blurOn: true, tabs: 'all' };
  },
  async always_blur_site({ site }) {
    const clean = String(site).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$|^local-file$/.test(clean)) {
      throw new Error(`"${site}" is not a site name. Use the "site" value from list_open_tabs, such as "mail.example.com".`);
    }
    const { settings } = await chrome.storage.local.get('settings');
    const next = P.normalizeSettings(settings);
    const already = next.alwaysSites.some((x) => S.hostMatches(clean, x));
    if (!already) {
      next.alwaysSites.push(clean);
      await chrome.storage.local.set({ settings: P.normalizeSettings(next) });
    }
    return { site: clean, alwaysBlurred: true, wasAlready: already };
  },
};

/** One agent run with the model picked in Options. Stops when the agent page closes. */
async function runShareAgent(msg, post, signal) {
  const prompt = String((msg && msg.prompt) || '').slice(0, 2000);
  const { settings } = await chrome.storage.local.get('settings');
  const provider = P.normalizeSettings(settings).ai.provider;
  const cfg = await aiConfig(provider);
  if (!cfg.ready) {
    post({ type: 'error', message: `No ${AP.PROVIDERS[provider].label} key in extension/.env, so the agent can't run. Add ${AP.PROVIDERS[provider].envKey} and reload the extension.` });
    return;
  }
  post({ type: 'start', model: cfg.model, provider });
  const ctrl = new AbortController();
  signal.addEventListener('abort', () => ctrl.abort());
  const timer = setTimeout(() => ctrl.abort(), AGENT_RUN_MS);
  const usage = { input: 0, output: 0 };
  try {
    await AG.runAgent({
      prompt,
      model: (history, { system, tools }) => AGM.callModel(provider, { system, tools, history, model: cfg.model, key: cfg.key }, { signal: ctrl.signal }),
      run: (name, input) => {
        if (ctrl.signal.aborted) throw new Error('The run was cancelled.');
        return AGENT_TOOLS[name](input);
      },
      onEvent(e) {
        if (e.type === 'usage') {
          usage.input += e.input;
          usage.output += e.output;
          return;
        }
        if (e.type === 'final') e = Object.assign({}, e, { usage, cost: AP.cost(usage, cfg.price) });
        post(e);
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'agent') {
    if (!fromExtensionPage(port.sender)) {
      port.disconnect();
      return;
    }
    let open = true;
    const stop = new AbortController();
    port.onDisconnect.addListener(() => {
      open = false;
      stop.abort(); // the agent page closed: stop calling the model
    });
    const post = (m) => {
      if (!open) return;
      try {
        port.postMessage(m);
      } catch (_) {
        open = false;
      }
    };
    port.onMessage.addListener((msg) => {
      if (msg && msg.type === 'run') runShareAgent(msg, post, stop.signal).catch((e) => post({ type: 'error', message: (e && e.message) || String(e) }));
    });
    return;
  }
  if (port.name !== 'ai-scan') return;
  if (!fromExtensionPage(port.sender)) {
    port.disconnect();
    return;
  }
  let open = true;
  port.onDisconnect.addListener(() => {
    open = false; // the popup closed: keep scanning, the findings still reach the page
  });
  const post = (m) => {
    if (!open) return;
    try {
      port.postMessage(m);
    } catch (_) {
      open = false;
    }
  };
  port.onMessage.addListener((msg) => {
    runAiScan(msg, post).catch((e) => post({ type: 'error', message: (e && e.message) || String(e) }));
  });
});

async function endReveal(site) {
  const { reveals = {} } = await chrome.storage.session.get('reveals');
  delete reveals[site];
  await chrome.storage.session.set({ reveals });
  await chrome.alarms.clear('reveal:' + site);
  await broadcast();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'tick') {
    queue(async () => {
      const st = await load();
      if (S.inSchedule(st.settings.schedule, new Date()) !== st.scheduleOn) await broadcast();
    });
  } else if (alarm.name.startsWith('reveal:')) {
    queue(() => endReveal(alarm.name.slice('reveal:'.length)));
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-blur') return;
  queue(async () => {
    const { manualOn = false } = await chrome.storage.session.get('manualOn');
    await chrome.storage.session.set({ manualOn: !manualOn });
    await broadcast();
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  queue(async () => {
    if (await updateMeetingTab(tabId, changeInfo.url)) {
      await broadcast();
    } else {
      // The tab moved to another page: its own state (always-blurred site, reveal) may differ.
      const st = await load();
      await sendToTab(worldFrom(st), { id: tabId, url: tab.url || changeInfo.url });
    }
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  aiTabStatus.delete(tabId);
  queue(async () => {
    const removed = await removeSessions((s) => s.tabId === tabId);
    const meetingChanged = await updateMeetingTab(tabId, '');
    if (removed || meetingChanged) await broadcast();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  queue(async () => {
    const before = P.normalizeSettings(changes.settings.oldValue).meetingSites.join('\n');
    const after = P.normalizeSettings(changes.settings.newValue).meetingSites.join('\n');
    if (before !== after) await rescanMeetingTabs();
    await broadcast();
  });
});

chrome.runtime.onStartup.addListener(() =>
  queue(async () => {
    await ensureTickAlarm();
    await rescanMeetingTabs();
    await broadcast();
  })
);

chrome.runtime.onInstalled.addListener(() => {
  queue(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: P.migrateSettings(settings) });
    await chrome.action.setBadgeBackgroundColor({ color: SIGNAL });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    await ensureTickAlarm();
    await rescanMeetingTabs();

    // Protect tabs that were already open before the extension was installed or updated.
    const scripts = chrome.runtime.getManifest().content_scripts || [];
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const tab of tabs) {
      for (const cs of scripts) {
        const target = { tabId: tab.id, allFrames: !!cs.all_frames };
        try {
          if (cs.css && cs.css.length) await chrome.scripting.insertCSS({ target, files: cs.css });
          if (cs.js && cs.js.length) {
            await chrome.scripting.executeScript({
              target,
              files: cs.js,
              world: cs.world === 'MAIN' ? 'MAIN' : 'ISOLATED',
              injectImmediately: true,
            });
          }
        } catch (_) {
          // Some tabs (the Web Store, discarded tabs) can't be scripted. They pick it up on reload.
        }
      }
    }
    await broadcast();
  });
});

// The service worker can be restarted at any time; make sure the schedule alarm exists.
ensureTickAlarm();
