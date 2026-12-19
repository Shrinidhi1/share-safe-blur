// Share-Safe Blur: talking to the AI providers (Claude and Gemini) with plain fetch and SSE.
// No SDK: the extension has no build step to bundle one. Pure apart from streamText (fetch, timers).
// Shared through globalThis as ShareSafeAIProviders.
(function (root) {
  'use strict';

  const PROVIDERS = {
    claude: { label: 'Claude Haiku 5.5', defaultModel: 'claude-haiku-5-5', envKey: 'ANTHROPIC_API_KEY' },
    gemini: { label: 'Gemini 3.8 Flash', defaultModel: 'gemini-3.8-flash', envKey: 'GEMINI_API_KEY' },
  };

  // Dollars per million tokens. Gemini's output price includes thinking tokens.
  const DEFAULT_PRICES = {
    'claude-haiku-5-5': { input: 0.1, output: 0.5, asOf: '2026-12-19' },
    'gemini-3.8-flash': { input: 0.75, output: 3.75, asOf: '2026-12-19', until: '2026-12-31' },
  };

  const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
  const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

  /** messages: [{role: 'user'|'assistant', text}]. Returns {url, init} for fetch. */
  function buildRequest(provider, { system, messages, model, key }) {
    if (provider === 'claude') {
      return {
        url: CLAUDE_URL,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': key || '',
            'anthropic-version': '2026-10-21',
            // Required by Anthropic for requests made from a browser (here, the extension's service worker).
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            model,
            max_tokens: 4096,
            stream: true,
            system,
            messages: messages.map((m) => ({ role: m.role, content: m.text })),
            output_config: { effort: 'low' }, // fastest, cheapest thinking setting
          }),
        },
      };
    }
    if (provider === 'gemini') {
      return {
        url: GEMINI_URL,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key || '' },
          // UNCONFIRMED field names for the system prompt and turns: written from Google's
          // Interactions API docs, which only show single-turn examples. Confirm with one real call.
          body: JSON.stringify({
            model,
            stream: true,
            system_instruction: system,
            input: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', content: m.text })),
            generation_config: { thinking_level: 'low' },
          }),
        },
      };
    }
    throw new Error(`Unknown AI provider "${provider}".`);
  }

  /** Splits Server-Sent Events across chunk boundaries; calls onData(eventName, dataText). */
  function sseSplitter(onData) {
    let buf = '';
    return (chunk) => {
      buf += String(chunk).replace(/\r\n?/g, '\n');
      let at;
      while ((at = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        let name = '';
        const data = [];
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue; // comment
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') name = value;
          else if (field === 'data') data.push(value);
        }
        if (data.length) onData(name, data.join('\n'));
      }
    };
  }

  const parseJson = (text) => {
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  };

  /** Returns {push(chunk) -> events}: {type:'text', text} | {type:'usage', input, output} | {type:'error', message}. */
  function createSSEParser(provider) {
    let events = [];
    let input = 0;
    const handlers = {
      claude(name, d) {
        const type = d.type || name;
        if (type === 'message_start') {
          const u = (d.message && d.message.usage) || {};
          input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        } else if (type === 'content_block_delta' && d.delta && d.delta.type === 'text_delta') {
          events.push({ type: 'text', text: d.delta.text || '' });
        } else if (type === 'message_delta' && d.usage) {
          events.push({ type: 'usage', input, output: d.usage.output_tokens || 0 });
        } else if (type === 'error') {
          events.push({ type: 'error', message: (d.error && d.error.message) || 'Unknown error from Claude.' });
        }
      },
      gemini(name, d) {
        const type = d.event_type || name;
        if (d.error) {
          events.push({ type: 'error', message: d.error.message || 'Unknown error from Gemini.' });
        } else if (type === 'step.delta' && d.delta && d.delta.type === 'text') {
          events.push({ type: 'text', text: d.delta.text || '' });
        } else if (type === 'interaction.completed') {
          const u = d.usage || (d.interaction && d.interaction.usage) || {};
          events.push({
            type: 'usage',
            input: u.total_input_tokens || 0,
            // Thinking tokens are billed as output.
            output: (u.total_output_tokens || 0) + (u.total_thought_tokens || 0),
          });
        }
      },
    };
    const handle = handlers[provider];
    if (!handle) throw new Error(`Unknown AI provider "${provider}".`);
    const split = sseSplitter((name, text) => {
      if (text === '[DONE]') return;
      const d = parseJson(text);
      if (d && typeof d === 'object') handle(name, d);
    });
    return {
      push(chunk) {
        split(chunk);
        const out = events;
        events = [];
        return out;
      },
    };
  }

  /** A plain sentence for an HTTP error. */
  function errorMessage(status, body) {
    if (status === 401 || status === 403) {
      return `The API key was rejected (HTTP ${status}). Check the key in extension/.env.`;
    }
    if (status === 429) return 'The AI service rate limited this request (HTTP 429). Try again in a minute.';
    const d = parseJson(body);
    const detail = d && d.error && (d.error.message || d.error.type);
    return `The AI service returned HTTP ${status}${detail ? `: ${detail}` : '.'}`;
  }

  /** Dollars for a call: tokens times the per-million prices. */
  function cost(usage, price) {
    if (!usage || !price) return 0;
    return ((usage.input || 0) * (price.input || 0) + (usage.output || 0) * (price.output || 0)) / 1e6;
  }

  /** Reads KEY=value lines (blank lines, # comments and "export " prefixes allowed). */
  function parseEnv(text) {
    const out = {};
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let value = m[2].trim();
      if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
        value = value.slice(1, -1);
      }
      out[m[1]] = value;
    }
    return out;
  }

  /**
   * Streams one request. Calls onEvent({type:'text', text}) as text arrives and resolves with
   * {input, output} token usage. Rejects with an Error whose message is ready to show.
   */
  async function streamText(provider, req, opts = {}) {
    const { fetchImpl = fetch, signal, onEvent = () => {}, firstByteMs = 30000 } = opts;
    const cancelled = () => new Error('Scan cancelled.');
    if (signal && signal.aborted) throw cancelled();
    const { url, init } = buildRequest(provider, req);
    const ctrl = new AbortController();
    let timedOut = false;
    let stop;
    const stopped = new Promise((_, reject) => {
      stop = reject;
    });
    stopped.catch(() => {});
    const onAbort = () => {
      ctrl.abort();
      stop(cancelled());
    };
    if (signal) signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
      stop(new Error(`The AI service sent no response within ${Math.round(firstByteMs / 1000)} s.`));
    }, firstByteMs);
    try {
      let res;
      try {
        res = await Promise.race([fetchImpl(url, Object.assign({}, init, { signal: ctrl.signal })), stopped]);
      } catch (e) {
        // A timeout or cancel already rejected `stopped` with the message to show.
        if (timedOut || (signal && signal.aborted)) throw await stopped.catch((x) => x);
        throw new Error(`Could not reach the AI service: ${(e && e.message) || e}`);
      }
      clearTimeout(timer);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(errorMessage(res.status, body));
      }
      const parser = createSSEParser(provider);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const usage = { input: 0, output: 0 };
      const take = (events) => {
        for (const e of events) {
          if (e.type === 'text') {
            if (e.text) onEvent(e);
          } else if (e.type === 'usage') {
            usage.input = e.input || usage.input;
            usage.output = e.output || usage.output;
          } else if (e.type === 'error') {
            throw new Error(`The AI service reported an error: ${e.message}`);
          }
        }
      };
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), stopped]);
        if (done) break;
        take(parser.push(decoder.decode(value, { stream: true })));
      }
      take(parser.push(decoder.decode() + '\n\n'));
      return usage;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  root.ShareSafeAIProviders = {
    PROVIDERS,
    DEFAULT_PRICES,
    buildRequest,
    createSSEParser,
    errorMessage,
    cost,
    parseEnv,
    streamText,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
