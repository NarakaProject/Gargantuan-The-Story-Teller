/**
 * Unified AI Pool, Key Rotator & Streaming Adapters (zero dependencies).
 * Supports: gemini, groq, openai (OpenAI-compatible), anthropic, local (Ollama / LM Studio).
 */

export const PROVIDER_LABELS = {
  gemini: 'Gemini',
  groq: 'Groq',
  openai: 'OpenAI-Compatible',
  anthropic: 'Anthropic',
  local: 'Local (Ollama / LM Studio)',
  default: 'Default Provider'
};

const poolCursors = new Map(); // providerId -> next index
const keyCooldowns = new Map(); // `${providerId}:${apiKey}` -> timestamp ms

function stripQuotes(str) {
  let s = String(str || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function stripBullet(str) {
  return String(str || '').replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, '').trim();
}

/**
 * Parse raw or labeled multi-key lists into `{ label, key }[]`.
 * Supports:
 *   - raw keys (`gsk_...`)
 *   - `Label | key`
 *   - `Label: key` or `Label = key`
 *   - `Label, key`
 *   - multi-line wrapped entries (`Label |\ngsk_...`)
 */
export function parseKeyEntries(keysText) {
  const lines = String(keysText || '').split(/\r?\n/);
  const entries = [];
  const seen = new Set();
  let pendingLabel = '';

  const pushEntry = (label, rawKey) => {
    const key = stripQuotes(rawKey);
    if (!key || key.startsWith('#')) return;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ label: stripQuotes(label || ''), key });
  };

  for (const rawLine of lines) {
    const cleaned = stripBullet(rawLine.trim());
    if (!cleaned || cleaned.startsWith('#')) continue;

    const isWrappedLabel = (line) => {
      const m = /^(.+?)\s*([|:=,])$/.exec(line);
      if (!m) return null;
      const lbl = m[1].trim();
      const sep = m[2];
      if (!lbl) return null;
      if (sep === '|' || sep === ':') return lbl;
      return /\s/.test(lbl) || lbl.length < 16 ? lbl : null;
    };

    if (pendingLabel) {
      const dangling = isWrappedLabel(cleaned);
      if (dangling) {
        pendingLabel = dangling;
        continue;
      }
      pushEntry(pendingLabel, cleaned);
      pendingLabel = '';
      continue;
    }

    // Check for multi-line wrapped header ending with separator (`Groq #3 |`, `Key 1:`, etc.)
    const wrapped = isWrappedLabel(cleaned);
    if (wrapped) {
      pendingLabel = wrapped;
      continue;
    }

    // Single-line `Label | key`
    const pipeIdx = cleaned.indexOf('|');
    if (pipeIdx > 0) {
      pushEntry(cleaned.slice(0, pipeIdx), cleaned.slice(pipeIdx + 1));
      continue;
    }

    // Single-line `Label: key` (avoid splitting URLs)
    const colonMatch = /^([^:]+?):\s*(.+)$/.exec(cleaned);
    if (colonMatch && !/^https?$/i.test(colonMatch[1].trim())) {
      pushEntry(colonMatch[1], colonMatch[2]);
      continue;
    }

    // Single-line `Label = key` (ensure key side isn't empty and label isn't a raw token ending in `==`)
    const eqMatch = /^([^=\s][^=]*?)\s*=\s*(\S.*)$/.exec(cleaned);
    if (eqMatch) {
      pushEntry(eqMatch[1], eqMatch[2]);
      continue;
    }

    // Single-line `Label, key`
    const commaIdx = cleaned.indexOf(',');
    if (commaIdx > 0) {
      pushEntry(cleaned.slice(0, commaIdx), cleaned.slice(commaIdx + 1));
      continue;
    }

    // Raw key
    pushEntry('', cleaned);
  }

  return entries;
}

export function parseKeys(keysText) {
  return parseKeyEntries(keysText).map((e) => e.key);
}

/**
 * Extract a clean human-readable error message from a provider response body.
 */
export function extractErrorMessage(rawText, status) {
  const fallback = `HTTP ${status}`;
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed);
    const msg =
      (typeof parsed?.error?.message === 'string' && parsed.error.message) ||
      (typeof parsed?.error === 'string' && parsed.error) ||
      (typeof parsed?.message === 'string' && parsed.message) ||
      (Array.isArray(parsed?.errors) && typeof parsed.errors[0]?.message === 'string' && parsed.errors[0].message) ||
      '';
    if (msg.trim()) return msg.trim().slice(0, 240);
  } catch {
    // Plain text response (not JSON)
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 240);
}

function getOrderedKeys(providerId, keysText) {
  const all = parseKeyEntries(keysText);
  if (all.length === 0) return [];
  const now = Date.now();
  const ready = all.filter((e) => (keyCooldowns.get(`${providerId}:${e.key}`) || 0) <= now);
  const pool = ready.length > 0 ? ready : all;
  const start = (poolCursors.get(providerId) || 0) % pool.length;
  poolCursors.set(providerId, (start + 1) % pool.length);
  return [...pool.slice(start), ...pool.slice(0, start)];
}

function markKeyCooldown(providerId, apiKey, status) {
  if (!apiKey) return;
  let ms = 15_000;
  if (status === 429 || status === 402) ms = 60_000;
  else if (status === 401 || status === 403) ms = 5 * 60_000;
  keyCooldowns.set(`${providerId}:${apiKey}`, Date.now() + ms);
}

function shouldRotate(status, err) {
  if (status === 401 || status === 402 || status === 403 || status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  if (err && (err.name === 'TypeError' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT')) return true;
  return false;
}

function normalizeBase(url, fallback) {
  return (String(url || '').trim() || fallback).replace(/\/+$/, '');
}

async function readSse(response, onData, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        onData(payload);
      }
    }
    if (buffer.startsWith('data:')) {
      const payload = buffer.slice(5).trim();
      if (payload && payload !== '[DONE]') onData(payload);
    }
  } finally {
    reader.releaseLock?.();
  }
}

async function readNdjson(response, onObj, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { onObj(JSON.parse(trimmed)); } catch { /* skip partial */ }
      }
    }
  } finally {
    reader.releaseLock?.();
  }
}

async function streamOpenAiCompatible({ baseUrl, apiKey, model, messages, signal, onDelta, onThinking }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({ model, messages, stream: true, temperature: 0.8 })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(extractErrorMessage(errText, res.status));
    err.status = res.status;
    throw err;
  }

  // Fallback if a custom gateway returns plain JSON instead of SSE
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (ctype.includes('application/json')) {
    const json = await res.json().catch(() => ({}));
    const text = json?.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text) {
      onDelta(text);
      return text;
    }
    return '';
  }

  let full = '';
  await readSse(res, (raw) => {
    try {
      const json = JSON.parse(raw);
      const d = json?.choices?.[0]?.delta;
      if (!d) return;
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
        onThinking(d.reasoning_content);
      } else if (typeof d.reasoning === 'string' && d.reasoning) {
        onThinking(d.reasoning);
      }
      const delta = d.content;
      if (typeof delta === 'string' && delta) {
        full += delta;
        onDelta(delta);
      }
    } catch { /* ignore non-JSON keepalive */ }
  }, signal);
  return full;
}

async function streamOllamaNative({ baseUrl, model, messages, signal, onDelta, onThinking }) {
  const root = baseUrl.replace(/\/v1$/, '').replace(/\/api\/chat$/, '');
  const res = await fetch(`${root}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ model, messages, stream: true })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(extractErrorMessage(errText, res.status));
    err.status = res.status;
    throw err;
  }
  let full = '';
  await readNdjson(res, (obj) => {
    if (typeof obj?.message?.thinking === 'string' && obj.message.thinking) {
      onThinking(obj.message.thinking);
    }
    const delta = obj?.message?.content;
    if (typeof delta === 'string' && delta) {
      full += delta;
      onDelta(delta);
    }
  }, signal);
  return full;
}

async function streamGemini({ baseUrl, apiKey, model, messages, signal, onDelta, onThinking }) {
  const root = normalizeBase(baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  const systemParts = messages.filter((m) => m.role === 'system').map((m) => ({ text: m.content }));
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

  const body = {
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: 'Begin.' }] }],
    generationConfig: { temperature: 0.8 }
  };
  if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };

  const res = await fetch(`${root}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    signal,
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(extractErrorMessage(errText, res.status));
    err.status = res.status;
    throw err;
  }

  let full = '';
  await readSse(res, (raw) => {
    try {
      const json = JSON.parse(raw);
      const parts = json?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (p.thought === true && typeof p.text === 'string' && p.text) {
            onThinking(p.text);
          } else if (typeof p.text === 'string' && p.text) {
            full += p.text;
            onDelta(p.text);
          }
        }
      }
    } catch { /* ignore */ }
  }, signal);
  return full;
}

async function streamAnthropic({ baseUrl, apiKey, model, messages, signal, onDelta, onThinking }) {
  const root = normalizeBase(baseUrl, 'https://api.anthropic.com/v1');
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const chatMessages = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));

  const url = root.endsWith('/messages') ? root : `${root}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    signal,
    body: JSON.stringify({
      model,
      max_tokens: 1500,
      stream: true,
      ...(system ? { system } : {}),
      messages: chatMessages.length > 0 ? chatMessages : [{ role: 'user', content: 'Begin.' }]
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(extractErrorMessage(errText, res.status));
    err.status = res.status;
    throw err;
  }

  let full = '';
  await readSse(res, (raw) => {
    try {
      const json = JSON.parse(raw);
      if (json?.type === 'content_block_delta' && json?.delta?.type === 'thinking_delta') {
        onThinking(json.delta.thinking || '');
      } else if (json?.type === 'content_block_delta' && typeof json?.delta?.text === 'string' && json.delta.text) {
        full += json.delta.text;
        onDelta(json.delta.text);
      }
    } catch { /* ignore */ }
  }, signal);
  return full;
}

async function runSingleAttempt(providerId, config, apiKey, messages, signal, onDelta, onThinking) {
  const model = config.model?.trim();
  if (!model) throw new Error(`No model configured for ${PROVIDER_LABELS[providerId] || providerId}.`);

  if (providerId === 'gemini') {
    return streamGemini({ baseUrl: config.baseUrl, apiKey, model, messages, signal, onDelta, onThinking });
  }
  if (providerId === 'anthropic') {
    return streamAnthropic({ baseUrl: config.baseUrl, apiKey, model, messages, signal, onDelta, onThinking });
  }
  if (providerId === 'groq') {
    return streamOpenAiCompatible({
      baseUrl: normalizeBase(config.baseUrl, 'https://api.groq.com/openai/v1'),
      apiKey,
      model,
      messages,
      signal,
      onDelta,
      onThinking
    });
  }
  if (providerId === 'local') {
    const base = normalizeBase(config.baseUrl, 'http://localhost:11434/v1');
    if (base.includes('/api/chat') || (base.includes(':11434') && !base.endsWith('/v1'))) {
      return streamOllamaNative({ baseUrl: base, model, messages, signal, onDelta, onThinking });
    }
    return streamOpenAiCompatible({ baseUrl: base, apiKey, model, messages, signal, onDelta, onThinking });
  }
  if (providerId === 'default') {
    return streamOpenAiCompatible({
      baseUrl: normalizeBase(config.baseUrl, 'http://127.0.0.1:8080/v1'),
      apiKey,
      model,
      messages,
      signal,
      onDelta,
      onThinking
    });
  }
  // OpenAI-compatible
  return streamOpenAiCompatible({
    baseUrl: normalizeBase(config.baseUrl, 'https://api.openai.com/v1'),
    apiKey,
    model,
    messages,
    signal,
    onDelta,
    onThinking
  });
}

function providerOrder(settings) {
  const primary = settings.activeProvider;
  const order = [primary];
  if (settings.fallbackEnabled) {
    for (const pid of ['groq', 'gemini', 'openai', 'anthropic', 'local']) {
      if (pid === primary) continue;
      const cfg = settings.providers[pid];
      if (!cfg || !cfg.model?.trim()) continue;
      const keys = parseKeys(cfg.keysText);
      if (keys.length > 0 || pid === 'local') order.push(pid);
    }
  }
  return order;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientDefaultError(err) {
  const status = Number(err?.status || 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (err && (err.name === 'TypeError' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT')) return true;
  return /empty|timeout|reset|socket|econnrefused|fetch failed/i.test(String(err?.message || ''));
}

/**
 * Stream a chat response with automatic API key rotation & optional provider fallback.
 */
export async function streamChat({ settings, messages, signal, onDelta = () => {}, onThinking = () => {}, onWarning = () => {} }) {
  const order = providerOrder(settings);
  let lastError = null;
  let totalTried = 0;

  for (let pIdx = 0; pIdx < order.length; pIdx += 1) {
    const pid = order[pIdx];
    const cfg = settings.providers[pid];
    if (!cfg) continue;

    // Default Provider: local router service with optional key & automatic retry for empty/unstable responses
    if (pid === 'default') {
      const apiKey = parseKeys(cfg.keysText)[0] || '';
      const maxAttempts = 3;
      totalTried += 1;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let emitted = false;
        try {
          const text = await runSingleAttempt(
            pid,
            cfg,
            apiKey,
            messages,
            signal,
            (chunk) => {
              emitted = true;
              onDelta(chunk);
            },
            () => {
              if (!emitted) onThinking();
            }
          );
          if (String(text || '').trim()) {
            return { text, provider: pid, model: cfg.model };
          }
          // Empty response from reverse-engineered web2api provider
          lastError = new Error('Default Provider returned an empty response.');
          if (attempt < maxAttempts && !signal?.aborted) {
            onWarning({
              code: 'EMPTY_RETRY',
              message: `Default Provider returned an empty reply — retrying (${attempt + 1}/${maxAttempts})...`
            });
            onThinking();
            await sleep(attempt === 1 ? 1200 : 2200);
            continue;
          }
          break;
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError') throw err;
          lastError = err;
          if (!emitted && attempt < maxAttempts && isTransientDefaultError(err)) {
            onWarning({
              code: 'EMPTY_RETRY',
              message: `Default Provider hiccup (${err.message || 'error'}) — retrying (${attempt + 1}/${maxAttempts})...`
            });
            onThinking();
            await sleep(attempt === 1 ? 1200 : 2200);
            continue;
          }
          break;
        }
      }

      if (pIdx + 1 < order.length) continue;
      throw new Error(
        `Default Provider: ${lastError?.message || 'Empty response'} (after ${maxAttempts} attempts). Click Retry / Regenerate or switch service.`
      );
    }

    const keys = pid === 'local' && parseKeyEntries(cfg.keysText).length === 0
      ? [{ label: '', key: '' }]
      : getOrderedKeys(pid, cfg.keysText);

    if (keys.length === 0) {
      if (pIdx === 0) {
        lastError = new Error(`No API key added for ${PROVIDER_LABELS[pid] || pid}. Open AI Settings to add one.`);
      }
      continue;
    }

    if (pIdx > 0) {
      onWarning({
        code: 'PROVIDER_FALLBACK',
        message: `Switching to ${PROVIDER_LABELS[pid] || pid}...`
      });
    }

    for (let kIdx = 0; kIdx < keys.length; kIdx += 1) {
      const entry = keys[kIdx];
      const apiKey = entry.key;
      let emitted = false;
      totalTried += 1;

      try {
        const text = await runSingleAttempt(
          pid,
          cfg,
          apiKey,
          messages,
          signal,
          (chunk) => {
            emitted = true;
            onDelta(chunk);
          },
          () => {
            if (!emitted) onThinking();
          }
        );
        return { text, provider: pid, model: cfg.model };
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        lastError = err;
        const status = Number(err?.status || 0);
        markKeyCooldown(pid, apiKey, status);

        if (emitted || !shouldRotate(status, err)) {
          throw new Error(`${PROVIDER_LABELS[pid] || pid}: ${err.message || 'Request failed.'}`);
        }

        const hasNextKey = kIdx + 1 < keys.length;
        if (hasNextKey) {
          const nextEntry = keys[kIdx + 1];
          const nextName = nextEntry.label ? `"${nextEntry.label}" ` : '';
          onWarning({
            code: 'KEY_ROTATED',
            message: `Switched to backup key ${nextName}(${kIdx + 2}/${keys.length})`
          });
        }
      }
    }
  }

  if (totalTried === 0) {
    throw lastError || new Error('No AI provider is configured. Open AI Settings to add your API key.');
  }
  throw new Error(
    `All configured API keys failed (${lastError?.message || 'rate limited or invalid'}). Check AI Settings or try again shortly.`
  );
}

/**
 * Convenience non-streaming generation (for auto-summarize & connection test).
 */
export async function generateText({ settings, messages, signal }) {
  let out = '';
  const res = await streamChat({
    settings,
    messages,
    signal,
    onDelta: (chunk) => { out += chunk; }
  });
  return { ...res, text: out || res.text };
}

/**
 * Fetch available model IDs for a provider (best-effort helper for AI Settings UI).
 */
export async function listModels(providerId, config) {
  const keys = parseKeys(config?.keysText);
  const apiKey = keys[0] || '';

  if (providerId === 'gemini') {
    const root = normalizeBase(config?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
    const res = await fetch(`${root}/models`, { headers: { 'x-goog-api-key': apiKey } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
  }

  if (providerId === 'anthropic') {
    const root = normalizeBase(config?.baseUrl, 'https://api.anthropic.com/v1');
    const res = await fetch(`${root}/models`, {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return (data.data || []).map((m) => m.id).filter(Boolean).sort();
  }

  if (providerId === 'local') {
    const base = normalizeBase(config?.baseUrl, 'http://localhost:11434/v1');
    if (base.includes(':11434') && !base.endsWith('/v1')) {
      const res = await fetch(`${base.replace(/\/api\/chat$/, '')}/api/tags`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return (data.models || []).map((m) => m.name).filter(Boolean).sort();
    }
  }

  const fallback = providerId === 'groq'
    ? 'https://api.groq.com/openai/v1'
    : (providerId === 'local'
      ? 'http://localhost:11434/v1'
      : (providerId === 'default' ? 'http://127.0.0.1:8080/v1' : 'https://api.openai.com/v1'));
  const root = normalizeBase(config?.baseUrl, fallback);
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const res = await fetch(`${root}/models`, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(extractErrorMessage(errText, res.status));
  }
  const data = await res.json();
  return (data.data || []).map((m) => m.id).filter(Boolean).sort();
}
