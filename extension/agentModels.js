// Share-Safe Blur: one model call for the share-prep agent, with tools, on Claude or Gemini.
// Plain fetch, no SDK. Pure apart from callModel (fetch, timers). Shared through globalThis as
// ShareSafeAgentModels. Needs ShareSafeAIProviders (PROVIDERS, errorMessage).
//
// The agent's history (see agent.js) is [{role: 'user', text}, {role: 'assistant', text, toolCalls, raw},
// {role: 'tool', results: [{id, name, output, isError}]}]. `raw` is the provider's own reply content,
// sent back unchanged: Claude needs its thinking blocks and Gemini its thought signatures returned
// with the tool results.
(function (root) {
  'use strict';

  const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
  const geminiUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  /** Claude Messages API: history -> messages. */
  function claudeMessages(history) {
    return history.map((h) => {
      if (h.role === 'user') return { role: 'user', content: h.text };
      if (h.role === 'assistant') {
        if (Array.isArray(h.raw)) return { role: 'assistant', content: h.raw };
        const content = [];
        if (h.text) content.push({ type: 'text', text: h.text });
        for (const c of h.toolCalls || []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} });
        return { role: 'assistant', content };
      }
      return {
        role: 'user',
        content: h.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: JSON.stringify(r.output), is_error: !!r.isError })),
      };
    });
  }

  /** Gemini generateContent: history -> contents. */
  function geminiContents(history) {
    return history.map((h) => {
      if (h.role === 'user') return { role: 'user', parts: [{ text: h.text }] };
      if (h.role === 'assistant') {
        if (Array.isArray(h.raw)) return { role: 'model', parts: h.raw };
        const parts = [];
        if (h.text) parts.push({ text: h.text });
        for (const c of h.toolCalls || []) parts.push({ functionCall: { id: c.id, name: c.name, args: c.input || {} } });
        return { role: 'model', parts };
      }
      return {
        role: 'user',
        parts: h.results.map((r) => ({ functionResponse: { id: r.id, name: r.name, response: r.isError ? { error: r.output.error } : { result: r.output } } })),
      };
    });
  }

  /** {url, init} for one agent step. */
  function buildAgentRequest(provider, { system, tools, history, model, key }) {
    if (provider === 'claude') {
      return {
        url: CLAUDE_URL,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': key || '',
            'anthropic-version': '2026-10-21',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            model,
            max_tokens: 4096,
            system,
            tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })),
            messages: claudeMessages(history),
            output_config: { effort: 'low' },
          }),
        },
      };
    }
    if (provider === 'gemini') {
      return {
        url: geminiUrl(model),
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key || '' },
          // UNCONFIRMED against a real key: written from Google's function-calling docs.
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: geminiContents(history),
            tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }],
            generationConfig: { thinkingConfig: { thinkingLevel: 'low' } },
          }),
        },
      };
    }
    throw new Error(`Unknown AI provider "${provider}".`);
  }

  /** A provider's JSON reply -> {text, toolCalls, raw, usage, stop}. */
  function parseAgentReply(provider, body) {
    if (provider === 'claude') {
      const content = Array.isArray(body && body.content) ? body.content : [];
      if (body && body.stop_reason === 'refusal') throw new Error('The model declined this request.');
      return {
        text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
        toolCalls: content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input })),
        raw: content,
        usage: { input: (body.usage && body.usage.input_tokens) || 0, output: (body.usage && body.usage.output_tokens) || 0 },
        stop: body.stop_reason,
      };
    }
    if (provider === 'gemini') {
      const cand = body && Array.isArray(body.candidates) ? body.candidates[0] : null;
      const parts = (cand && cand.content && Array.isArray(cand.content.parts) && cand.content.parts) || [];
      let n = 0;
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p) => {
          n++;
          if (!p.functionCall.id) p.functionCall.id = `call_${Date.now().toString(36)}_${n}`;
          return { id: p.functionCall.id, name: p.functionCall.name, input: p.functionCall.args || {} };
        });
      const u = (body && body.usageMetadata) || {};
      return {
        text: parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n').trim(),
        toolCalls,
        raw: parts,
        usage: { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
        stop: cand && cand.finishReason,
      };
    }
    throw new Error(`Unknown AI provider "${provider}".`);
  }

  /** One model call. Resolves with parseAgentReply's result; rejects with a message ready to show. */
  async function callModel(provider, req, { fetchImpl = fetch, timeoutMs = 60000, signal } = {}) {
    const { url, init } = buildAgentRequest(provider, req);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(url, Object.assign({}, init, { signal: ctrl.signal }));
      } catch (e) {
        if (signal && signal.aborted) throw new Error('The run was cancelled.');
        if (ctrl.signal.aborted) throw new Error(`The AI service sent no answer within ${Math.round(timeoutMs / 1000)} s.`);
        throw new Error(`Could not reach the AI service: ${(e && e.message) || e}`);
      }
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(root.ShareSafeAIProviders.errorMessage(res.status, text));
      let body;
      try {
        body = JSON.parse(text);
      } catch (_) {
        throw new Error('The AI service sent a reply that is not JSON.');
      }
      return parseAgentReply(provider, body);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  root.ShareSafeAgentModels = { buildAgentRequest, parseAgentReply, callModel, claudeMessages, geminiContents };
})(typeof globalThis !== 'undefined' ? globalThis : self);
