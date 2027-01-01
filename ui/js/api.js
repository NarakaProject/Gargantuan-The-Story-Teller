/**
 * Thin API client for the local loopback server.
 * Never handles, caches, or transmits raw provider API keys in M1.
 */

async function request(method, url, body, { signal } = {}) {
  const options = {
    method,
    headers: {
      Accept: 'application/json'
    },
    signal
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.code = data?.error?.code || 'REQUEST_FAILED';
    if (Array.isArray(data?.error?.requiredWarnings)) err.requiredWarnings = data.error.requiredWarnings;
    throw err;
  }
  return data;
}

async function rawDocumentRequest(method, url, { content, format, expectedSha256, meta }) {
  const contentType = format === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8';
  const headers = {
    Accept: 'application/json',
    'Content-Type': contentType
  };
  if (expectedSha256) {
    headers['X-Expected-SHA256'] = expectedSha256;
  }
  if (meta) {
    const bytes = new TextEncoder().encode(JSON.stringify(meta));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    const b64url = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    headers['X-Gargantuan-Doc-Meta'] = b64url;
  }

  const response = await fetch(url, { method, headers, body: content });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.code = data?.error?.code || 'REQUEST_FAILED';
    throw err;
  }
  return data;
}

function buildDocQuery(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      q.set(k, String(v).trim());
    }
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

async function consumeSsePost(url, body, { signal, onEvent } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body ?? {}),
    signal
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.code = data?.error?.code || 'REQUEST_FAILED';
    throw err;
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const err = new Error('Streaming response body is unavailable.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];
  let sawTerminal = false;
  let completedPayload = null;

  const dispatch = async () => {
    if (dataLines.length === 0) {
      eventName = 'message';
      return;
    }
    const name = eventName;
    const raw = dataLines.join('\n');
    eventName = 'message';
    dataLines = [];
    let data = {};
    try {
      data = JSON.parse(raw);
    } catch {
      data = {};
    }
    if (name === 'generation_completed') {
      sawTerminal = true;
      completedPayload = data;
    } else if (name === 'generation_failed' || name === 'generation_cancelled') {
      sawTerminal = true;
    }
    onEvent?.(name, data);
  };

  const processLine = async (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      await dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value || 'message';
    else if (field === 'data') dataLines.push(value);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        await processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) await processLine(buffer);
    await dispatch();
  } finally {
    reader.releaseLock?.();
  }

  if (!sawTerminal) {
    const err = new Error('Stream ended unexpectedly before completion.');
    err.code = 'STREAM_INTERRUPTED';
    throw err;
  }

  return completedPayload;
}

export const api = {
  getHealth: () => request('GET', '/api/health'),
  getSystemInfo: () => request('GET', '/api/system/info'),
  getSettings: () => request('GET', '/api/settings'),
  updateSettings: (patch) => request('PATCH', '/api/settings', patch),
  listNarratives: () => request('GET', '/api/narratives'),
  getNarrative: (packId) => request('GET', `/api/narratives/${encodeURIComponent(packId)}`),
  selectNarrative: (packId) => request('POST', `/api/narratives/${encodeURIComponent(packId)}/select`, {}),
  deleteNarrative: (packId) => request('DELETE', `/api/narratives/${encodeURIComponent(packId)}?confirm=true`),
  previewNarrativeImport: (payload) => request('POST', '/api/narratives/import/preview', payload),
  confirmNarrativeImport: (payload) => request('POST', '/api/narratives/import/confirm', payload),
  previewDocumentImport: (packId, { content, format, filename, title, role, order, docId }) =>
    rawDocumentRequest(
      'POST',
      `/api/narratives/${encodeURIComponent(packId)}/documents/import/preview${buildDocQuery({ format, filename, title, role, order, docId })}`,
      { content, format }
    ),
  confirmDocumentImport: (packId, { content, format, expectedSha256, filename, title, role, order, docId, replaceExisting, promotedBlockIds }) =>
    rawDocumentRequest(
      'POST',
      `/api/narratives/${encodeURIComponent(packId)}/documents/import/confirm${buildDocQuery({ format, filename, title, role, order, docId, confirmed: 'true', replaceExisting: replaceExisting ? 'true' : '' })}`,
      {
        content,
        format,
        expectedSha256,
        meta: promotedBlockIds && promotedBlockIds.length > 0 ? { promotedBlockIds } : null
      }
    ),
  getDocument: (packId, docId, { offset = 0, limit = 100 } = {}) =>
    request('GET', `/api/narratives/${encodeURIComponent(packId)}/documents/${encodeURIComponent(docId)}${buildDocQuery({ offset, limit })}`),
  updateDocument: (packId, docId, patch) =>
    request('PATCH', `/api/narratives/${encodeURIComponent(packId)}/documents/${encodeURIComponent(docId)}`, patch),
  deleteDocument: (packId, docId) =>
    request('DELETE', `/api/narratives/${encodeURIComponent(packId)}/documents/${encodeURIComponent(docId)}?confirm=true`),
  documentRawUrl: (packId, docId) =>
    `/api/narratives/${encodeURIComponent(packId)}/documents/${encodeURIComponent(docId)}/raw`,
  discoverCharacters: (packId) => request('GET', `/api/characters/${encodeURIComponent(packId)}/discover`),
  createCharacter: (packId, payload) => request('POST', `/api/characters/${encodeURIComponent(packId)}`, payload),
  resolveCharacterIdentity: (packId, payload) => request('POST', `/api/characters/${encodeURIComponent(packId)}/resolve`, payload),
  listIntegrations: (packId) => request('GET', `/api/characters/${encodeURIComponent(packId)}/integrations`),
  prepareIntegration: (packId, payload) => request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/prepare`, payload),
  createManualIntegration: (packId, payload) => request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/manual`, payload),
  reviseIntegration: (packId, integrationId, payload) =>
    request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/${encodeURIComponent(integrationId)}/revise`, payload),
  decideIntegration: (packId, integrationId, payload) =>
    request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/${encodeURIComponent(integrationId)}/decision`, payload),
  generateIntegration: (packId, payload, options = {}) =>
    request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/generate`, payload, options),
  reviseIntegrationWithOptions: (packId, integrationId, payload, options = {}) =>
    request('POST', `/api/characters/${encodeURIComponent(packId)}/integrations/${encodeURIComponent(integrationId)}/revise`, payload, options),
  createSessionDraft: (packId, payload) => request('POST', `/api/characters/${encodeURIComponent(packId)}/session-draft`, payload),
  // M4 — Credential Vault & Providers
  getVaultStatus: () => request('GET', '/api/vault/status'),
  createVault: (payload) => request('POST', '/api/vault/create', payload),
  unlockVault: (payload) => request('POST', '/api/vault/unlock', payload),
  lockVault: () => request('POST', '/api/vault/lock', {}),
  updateVaultSettings: (payload) => request('PATCH', '/api/vault/settings', payload),
  addVaultCredential: (payload) => request('POST', '/api/vault/credentials', payload),
  previewBatchCredentials: (text) => request('POST', '/api/vault/credentials/batch/preview', { text }),
  importBatchCredentials: (text) => request('POST', '/api/vault/credentials/batch/import', { text }),
  updateVaultCredential: (credId, payload) => request('PUT', `/api/vault/credentials/${encodeURIComponent(credId)}`, payload),
  deleteVaultCredential: (credId) => request('DELETE', `/api/vault/credentials/${encodeURIComponent(credId)}?confirm=true`),
  changeMasterSecret: (payload) => request('POST', '/api/vault/change-master-secret', payload),
  restoreVaultBackup: (payload) => request('POST', '/api/vault/restore', payload),
  getProviders: () => request('GET', '/api/providers'),
  setActiveProvider: (providerId) => request('PUT', '/api/providers/active', { providerId }),
  updateProviderConfig: (providerId, payload) => request('PUT', `/api/providers/${encodeURIComponent(providerId)}/config`, payload),
  setActiveCredential: (providerId, credentialId) =>
    request('PUT', `/api/providers/${encodeURIComponent(providerId)}/active-credential`, { credentialId }),
  setProviderSelectionMode: (providerId, selectionMode) =>
    request('PUT', `/api/providers/${encodeURIComponent(providerId)}/selection-mode`, { selectionMode }),
  setCredentialEnabled: (providerId, credId, enabled) =>
    request('PUT', `/api/providers/${encodeURIComponent(providerId)}/credential-state/${encodeURIComponent(credId)}`, { enabled }),
  testProviderCredential: (providerId, credId, payload = {}) =>
    request('POST', `/api/providers/${encodeURIComponent(providerId)}/credentials/${encodeURIComponent(credId)}/test`, payload),
  listProviderModels: (providerId, { refresh = false } = {}) =>
    request('GET', `/api/providers/${encodeURIComponent(providerId)}/models${refresh ? '?refresh=true' : ''}`),
  testProvider: (providerId, payload = {}) => request('POST', `/api/providers/${encodeURIComponent(providerId)}/test`, payload),
  // M5 — Story Sessions, Turns & Continuity Summaries
  listSessions: () => request('GET', '/api/sessions'),
  createSession: (payload) => request('POST', '/api/sessions', payload),
  getSession: (sessionId, { offset = 0, limit = 200 } = {}) =>
    request('GET', `/api/sessions/${encodeURIComponent(sessionId)}${buildDocQuery({ offset, limit })}`),
  updateSession: (sessionId, patch) =>
    request('PATCH', `/api/sessions/${encodeURIComponent(sessionId)}`, patch),
  deleteSession: (sessionId) =>
    request('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}?confirm=true`),
  generateSessionOpening: (sessionId, payload = {}, options = {}) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/opening`, payload, options),
  streamSessionOpening: (sessionId, payload = {}, options = {}) =>
    consumeSsePost(`/api/sessions/${encodeURIComponent(sessionId)}/opening/stream`, payload, options),
  submitSessionTurn: (sessionId, payload, options = {}) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/turns`, payload, options),
  streamSessionTurn: (sessionId, payload, options = {}) =>
    consumeSsePost(`/api/sessions/${encodeURIComponent(sessionId)}/turns/stream`, payload, options),
  regenerateLastTurn: (sessionId, payload = {}, options = {}) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/turns/regenerate`, payload, options),
  summarizeSession: (sessionId, payload = {}, options = {}) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/summarize`, payload, options),
  // M7 — Export/Import, Backup/Restore & Isolated Response Previewer
  previewSessionTurn: (sessionId, payload, options = {}) =>
    request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/preview`, payload, options),
  createExport: (payload) => request('POST', '/api/exports/create', payload),
  previewExportImport: (bundle) => request('POST', '/api/exports/preview', { bundle }),
  confirmExportImport: (payload) => request('POST', '/api/exports/import', payload),
  listBackups: () => request('GET', '/api/backups'),
  createBackup: (payload = {}) => request('POST', '/api/backups', payload),
  previewBackupRestore: (backupId) => request('GET', `/api/backups/${encodeURIComponent(backupId)}/preview`),
  restoreBackup: (backupId, payload) => request('POST', `/api/backups/${encodeURIComponent(backupId)}/restore`, payload),
  deleteBackup: (backupId) => request('DELETE', `/api/backups/${encodeURIComponent(backupId)}?confirm=true`)
};
