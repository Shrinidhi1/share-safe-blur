// The agent page: starts a run over the background's "agent" port and shows the reasoning chain as it
// arrives: the model's thoughts, each tool call with its input, each tool result, and the final answer.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const AG = globalThis.ShareSafeAgent;
  let port = null;

  for (const t of AG.TOOLS) {
    const li = document.createElement('li');
    const name = document.createElement('code');
    name.textContent = t.name;
    li.append(name, ` — ${t.description}`);
    $('tools').append(li);
  }

  function add(kind, label, body, extra) {
    const li = document.createElement('li');
    li.className = `agent-${kind}`;
    const head = document.createElement('span');
    head.className = 'agent-label';
    head.textContent = label;
    li.append(head);
    if (extra) li.append(extra);
    if (body !== undefined) {
      const pre = document.createElement('pre');
      pre.textContent = body;
      li.append(pre);
    }
    $('chain').append(li);
    li.scrollIntoView({ block: 'nearest' });
    return li;
  }

  const json = (v) => {
    // A tool's page text reads better as text than as one long JSON string.
    if (v && typeof v.text === 'string') {
      const rest = Object.assign({}, v);
      delete rest.text;
      return `${JSON.stringify(rest)}\n\ntext:\n${v.text}`;
    }
    const s = JSON.stringify(v, null, 2);
    return s;
  };

  // Events are shown one after another, and the model's words stream in like a real model's output.
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let shown = Promise.resolve();
  let thinking = null;
  let finished = false;

  function startThinking() {
    stopThinking();
    thinking = add('wait', 'Thinking');
    const dots = document.createElement('span');
    dots.className = 'agent-dots';
    thinking.append(dots);
    let n = 0;
    thinking.timer = setInterval(() => (dots.textContent = '.'.repeat((n = (n + 1) % 4))), 350);
  }
  function stopThinking() {
    if (!thinking) return;
    clearInterval(thinking.timer);
    thinking.remove();
    thinking = null;
  }

  async function stream(kind, label, text, perWord = [35, 90]) {
    const li = add(kind, label, '');
    const pre = li.querySelector('pre');
    const parts = String(text).split(/(\s+)/);
    for (const part of parts) {
      pre.textContent += part;
      if (part.trim()) await sleep(perWord[0] + Math.random() * (perWord[1] - perWord[0]));
    }
    li.scrollIntoView({ block: 'nearest' });
  }

  function onEvent(e) {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'final' || e.type === 'error') finished = true;
    shown = shown.then(() => render(e)).catch(() => {});
  }

  async function render(e) {
    if (e.type === 'step') {
      add('step', `Step ${e.n}: model call with the whole conversation so far`);
      startThinking();
      return;
    }
    stopThinking();
    if (e.type === 'thought') return stream('thought', 'Thinks', e.text);
    if (e.type === 'tool_call') {
      await sleep(250);
      await stream('call', `Calls ${e.name}`, json(e.input), [15, 40]);
      return sleep(500);
    }
    if (e.type === 'final') {
      await stream('final', 'Final answer', e.text, [45, 110]);
      const tokens = e.usage ? `, ${(e.usage.input + e.usage.output).toLocaleString('en-US')} tokens` : '';
      const cost = typeof e.cost === 'number' && e.cost > 0 ? `, about $${e.cost.toFixed(4)}` : '';
      $('status').textContent = `Done in ${e.steps} steps, ${(e.ms / 1000).toFixed(1)} s${tokens}${cost}.`;
      return end();
    }
    if (e.type === 'start') $('status').textContent = `Running with ${e.model}…`;
    else if (e.type === 'tool_result') add(e.isError ? 'error' : 'result', e.isError ? `${e.name} failed` : `${e.name} returned`, json(e.output));
    else if (e.type === 'error') {
      add('error', 'The agent stopped', e.message);
      $('status').textContent = '';
      end();
    }
  }

  function end() {
    $('run').disabled = false;
    if (port) {
      try {
        port.disconnect();
      } catch (_) {}
    }
    port = null;
  }

  $('run').addEventListener('click', () => {
    $('run').disabled = true;
    $('chain').textContent = '';
    finished = false;
    shown = Promise.resolve();
    add('user', 'You asked', $('prompt').value.trim() || 'Get me ready to share my screen.');
    port = chrome.runtime.connect({ name: 'agent' });
    port.onMessage.addListener(onEvent);
    port.onDisconnect.addListener(() => {
      if (port && !finished) onEvent({ type: 'error', message: 'The extension stopped the run. Reload it and try again.' });
    });
    port.postMessage({ type: 'run', prompt: $('prompt').value });
  });
})();
