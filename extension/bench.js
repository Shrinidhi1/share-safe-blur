// The AI benchmark page: runs every task on each provider that has an API key through the background's ai-scan port
// (type scan-text), scores each result and builds the Markdown table.
(function () {
  'use strict';
  const T = globalThis.ShareSafeBenchTasks;
  const B = globalThis.ShareSafeBenchScore;
  const $ = (id) => document.getElementById(id);
  const PROVIDERS = ['claude', 'gemini'];
  let report = null;

  for (const t of T) {
    const li = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = t.title;
    const page = document.createElement('span');
    page.className = 'example';
    page.textContent = t.page;
    li.append(title, document.createElement('br'), page);
    $('tasks').append(li);
  }

  let ready = [];
  chrome.runtime.sendMessage({ type: 'ai-status' }).then((s) => {
    if (!s) return;
    ready = PROVIDERS.filter((p) => s[p] && s[p].ready);
    const say = (p) => `${p === 'claude' ? 'Claude' : 'Gemini'} (${s[p].model}): ${s[p].ready ? 'API key found' : 'no API key, skipped'}`;
    $('mode').textContent = PROVIDERS.map(say).join(' · ');
    if (!ready.length) {
      $('run').disabled = true;
      $('progress').textContent = 'No API key in extension/.env — add one and reload the extension to run the benchmark.';
    }
  }).catch(() => {});

  // One scan over a fresh port. Resolves with {ok, items, error?, metrics, model}.
  function scan(provider, pageText) {
    return new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'ai-scan' });
      let settled = false;
      const finish = (r) => {
        if (settled) return;
        settled = true;
        try { port.disconnect(); } catch (_) {}
        resolve(r);
      };
      port.onMessage.addListener((e) => {
        if (e.type === 'done') finish({ ok: true, items: e.items, metrics: e.metrics, model: e.model });
        if (e.type === 'error') {
          finish({ ok: false, items: [], error: e.message, metrics: e.metrics || {}, model: e.model });
        }
      });
      port.onDisconnect.addListener(() => finish({ ok: false, items: [], error: 'The background stopped the scan.', metrics: {} }));
      port.postMessage({ type: 'scan-text', provider, pageText });
    });
  }

  async function run() {
    if (!ready.length) return;
    $('run').disabled = true;
    $('copy').disabled = true;
    $('download').disabled = true;
    $('markdown').hidden = true;
    const rows = [];
    const details = [];
    const raw = [];
    for (const provider of ready) {
      const results = [];
      let model = provider;
      for (let i = 0; i < T.length; i++) {
        $('progress').textContent = `${provider}: task ${i + 1} of ${T.length} (${T[i].id})…`;
        const result = await scan(provider, T[i].page);
        if (result.model) model = result.model;
        const s = B.scoreTask(T[i], result);
        results.push({ task: T[i], result });
        const notes = [];
        if (result.error) notes.push(result.error);
        if (s.missing.length) notes.push('missed: ' + s.missing.join(', '));
        if (s.wrongly.length) notes.push('wrongly flagged: ' + s.wrongly.join(', '));
        details.push({ model, id: T[i].id, pass: s.pass, attempts: (result.metrics && result.metrics.attempts) || 0, error: notes.join('; ') });
        raw.push({ provider, model, task: T[i].id, score: s, result });
      }
      rows.push(B.summarize(model, results));
    }
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const markdown = B.toMarkdown(rows, details, { date });
    report = { date, rows, results: raw };
    $('markdown').textContent = markdown;
    $('markdown').hidden = false;
    $('progress').textContent = 'Done.';
    $('run').disabled = false;
    $('copy').disabled = false;
    $('download').disabled = false;
  }

  $('run').addEventListener('click', () => {
    run().catch((e) => {
      $('progress').textContent = 'The run stopped: ' + ((e && e.message) || e);
      $('run').disabled = false;
    });
  });
  $('copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('markdown').textContent);
    $('progress').textContent = 'Copied.';
  });
  $('download').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ai-benchmark-${report.date}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
})();
