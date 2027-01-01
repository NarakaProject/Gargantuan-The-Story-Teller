import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { friendlyError } from '../errors.js';
import { t } from '../i18n.js';

/**
 * M4.2 — AI Settings View (Encrypted Vault, Batch BYOK Import, Credential Pool,
 * 9 Providers across Official / Custom / Local, and Searchable Model Discovery).
 * Security rules:
 * - Never persists master secrets or API keys in localStorage/sessionStorage/DOM attributes.
 * - Clears plaintext secret inputs and batch paste buffers immediately on submit.
 * - Uses strictly `textContent` via el().
 */

const PROVIDER_ORDER = [
  'groq',
  'gemini',
  'openai',
  'openrouter',
  'anthropic',
  'openai_compatible',
  'anthropic_compatible',
  'ollama',
  'local_openai_compatible'
];

const SHORT_LABELS = {
  groq: 'Groq',
  gemini: 'Gemini',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
  openai_compatible: 'Custom OpenAI',
  anthropic_compatible: 'Custom Anthropic',
  ollama: 'Ollama',
  local_openai_compatible: 'Local OpenAI'
};

export function createAiSettingsController({ showToast }) {
  const localState = {
    loading: false,
    loaded: false,
    error: null,
    submitting: false,
    vault: null,
    providersData: null,
    // Ephemeral secret form inputs (cleared immediately after submit)
    masterSecretInput: '',
    autoLockInput: '15',
    credProviderId: 'groq',
    credLabel: '',
    credApiKey: '',
    confirmDeleteCredId: null,
    // M4.1 batch import
    batchText: '',
    batchPreview: null,
    batchReport: null,
    // Change master secret
    currentSecretInput: '',
    newSecretInput: '',
    // M4.2 model discovery & searchable selector state
    selectedEditorProviderId: null,
    discovery: {}, // providerId -> { status, source, cached, fetchedAt, errorCode, message, models[] }
    autoAttemptedKeys: new Set(),
    openSelectorId: null,
    selectorSearch: {},
    selectorActiveIdx: {},
    manualModelOpen: {},
    testResults: {},
    credTestResults: {},
    configDrafts: {}
  };

  let containerRef = null;
  let savedRefs = null;
  let embeddedMode = false;

  function renderCurrent() {
    if (containerRef && savedRefs) renderInto(containerRef, savedRefs, { embedded: embeddedMode });
  }

  function syncDrafts(providersData) {
    for (const p of providersData?.providers || []) {
      if (!localState.configDrafts[p.providerId]) {
        localState.configDrafts[p.providerId] = {
          modelId: p.config.modelId || '',
          temperature: String(p.config.temperature),
          maxOutputTokens: String(p.config.maxOutputTokens),
          displayName: p.config.displayName || p.displayName || '',
          baseUrl: p.config.baseUrl || '',
          allowLan: Boolean(p.config.allowLan),
          httpReferer: p.config.httpReferer || '',
          xTitle: p.config.xTitle || ''
        };
      }
    }
  }

  function autoDiscoverKey(p) {
    const credPart = p.activeCredential?.id || (p.apiKeyOptional ? 'nokey' : 'none');
    return `${p.providerId}|${p.config.baseUrl || ''}|${p.config.allowLan ? '1' : '0'}|${credPart}|${localState.vault?.state || 'locked'}`;
  }

  function isProviderAutoDiscoverable(p) {
    if (p.requiresBaseUrl && !p.config.baseUrl) return false;
    if (p.apiKeyOptional) return Boolean(p.enabled || p.isActive);
    return localState.vault?.state === 'unlocked' && p.eligibleCount > 0;
  }

  function triggerAutoDiscover(providersData) {
    for (const p of providersData?.providers || []) {
      if (!isProviderAutoDiscoverable(p)) continue;
      const key = autoDiscoverKey(p);
      if (localState.autoAttemptedKeys.has(key)) continue;
      localState.autoAttemptedKeys.add(key);
      handleDiscoverModels(p.providerId, { refresh: false, silent: true });
    }
  }

  async function refresh() {
    localState.loading = true;
    localState.error = null;
    renderCurrent();
    try {
      const [vaultRes, provRes] = await Promise.all([api.getVaultStatus(), api.getProviders()]);
      localState.vault = vaultRes.vault;
      localState.providersData = provRes;
      localState.autoLockInput = String(vaultRes.vault?.autoLockMinutes ?? 15);
      if (!localState.selectedEditorProviderId || !(provRes.providers || []).some((p) => p.providerId === localState.selectedEditorProviderId)) {
        const active = (provRes.providers || []).find((p) => p.isActive) || (provRes.providers || [])[0];
        localState.selectedEditorProviderId = active ? active.providerId : null;
      }
      syncDrafts(provRes);
      localState.loaded = true;
      triggerAutoDiscover(provRes);
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.loadError');
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  async function handleVaultCreate() {
    const secret = localState.masterSecretInput;
    localState.masterSecretInput = '';
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.createVault({
        masterSecret: secret,
        autoLockMinutes: Number.parseInt(localState.autoLockInput, 10) || 15
      });
      showToast(t('aiSettings.vaultCreatedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleVaultUnlock() {
    const secret = localState.masterSecretInput;
    localState.masterSecretInput = '';
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.unlockVault({ masterSecret: secret });
      showToast(t('aiSettings.vaultUnlockedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleVaultLock() {
    localState.error = null;
    try {
      await api.lockVault();
      localState.batchText = '';
      localState.batchPreview = null;
      localState.discovery = {};
      localState.autoAttemptedKeys.clear();
      localState.openSelectorId = null;
      showToast(t('aiSettings.vaultLockedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
      renderCurrent();
    }
  }

  async function handleAutoLockSave() {
    localState.error = null;
    try {
      await api.updateVaultSettings({ autoLockMinutes: Number.parseInt(localState.autoLockInput, 10) });
      showToast(t('settings.saved'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
      renderCurrent();
    }
  }

  async function handleAddCredential() {
    const apiKey = localState.credApiKey;
    const label = localState.credLabel.trim();
    const providerId = localState.credProviderId;
    localState.credApiKey = '';
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.addVaultCredential({ providerId, label, apiKey });
      localState.credLabel = '';
      showToast(t('aiSettings.credAddedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.credError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleBatchPreview() {
    if (!localState.batchText.trim()) return;
    localState.error = null;
    localState.batchReport = null;
    try {
      const res = await api.previewBatchCredentials(localState.batchText);
      localState.batchPreview = res.preview;
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.batchError');
      renderCurrent();
    }
  }

  async function handleBatchImport() {
    const text = localState.batchText;
    if (!text.trim()) return;
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      const res = await api.importBatchCredentials(text);
      // Clear plaintext batch buffer immediately after import!
      localState.batchText = '';
      localState.batchPreview = null;
      localState.batchReport = {
        importedCount: res.imported?.length || 0,
        skippedCount: res.skippedDuplicates?.length || 0,
        invalidCount: res.preview?.counts?.invalid || 0,
        unsupportedCount: res.preview?.counts?.unsupported || 0
      };
      showToast(t('aiSettings.batchImportedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.batchError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleDeleteCredential(credId) {
    localState.error = null;
    try {
      await api.deleteVaultCredential(credId);
      localState.confirmDeleteCredId = null;
      showToast(t('aiSettings.credDeletedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.credError');
      renderCurrent();
    }
  }

  async function handleSetActiveCredential(providerId, credId) {
    localState.error = null;
    try {
      await api.setActiveCredential(providerId, credId);
      showToast(t('aiSettings.credSelectedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleToggleCredentialEnabled(providerId, credId, enabled) {
    localState.error = null;
    try {
      await api.setCredentialEnabled(providerId, credId, enabled);
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.credError');
      renderCurrent();
    }
  }

  async function handleTestSingleCredential(providerId, credId) {
    localState.error = null;
    try {
      const res = await api.testProviderCredential(providerId, credId);
      localState.credTestResults[credId] = res.result;
      await refresh();
    } catch (err) {
      localState.credTestResults[credId] = { ok: false, status: err.code || 'error', errorCode: err.code, latencyMs: 0 };
      renderCurrent();
    }
  }

  async function handleChangeMasterSecret() {
    const cur = localState.currentSecretInput;
    const next = localState.newSecretInput;
    localState.currentSecretInput = '';
    localState.newSecretInput = '';
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.changeMasterSecret({ currentSecret: cur, newSecret: next });
      showToast(t('aiSettings.secretChangedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleRestoreBackup() {
    const secret = localState.masterSecretInput;
    localState.masterSecretInput = '';
    localState.error = null;
    try {
      await api.restoreVaultBackup({ masterSecret: secret });
      showToast(t('aiSettings.vaultUnlockedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.vaultError');
      renderCurrent();
    }
  }

  async function handleSetActiveProvider(providerId) {
    localState.error = null;
    try {
      const updated = await api.setActiveProvider(providerId);
      localState.providersData = updated;
      triggerAutoDiscover(updated);
      showToast(t('aiSettings.providerSavedToast'));
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleToggleProviderEnabled(providerId, enabled) {
    localState.error = null;
    try {
      const updated = await api.updateProviderConfig(providerId, { enabled });
      localState.providersData = updated;
      if (enabled) triggerAutoDiscover(updated);
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleSetSelectionMode(providerId, mode) {
    localState.error = null;
    try {
      const updated = await api.setProviderSelectionMode(providerId, mode);
      localState.providersData = updated;
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleSaveProviderConfig(providerId) {
    const draft = localState.configDrafts[providerId];
    const provider = (localState.providersData?.providers || []).find((p) => p.providerId === providerId);
    if (!draft || !provider) return;
    localState.error = null;
    const prevBaseUrl = provider.config.baseUrl || '';
    const prevAllowLan = Boolean(provider.config.allowLan);

    const payload = {
      modelId: draft.modelId.trim(),
      temperature: Number.parseFloat(draft.temperature),
      maxOutputTokens: Number.parseInt(draft.maxOutputTokens, 10)
    };
    if (provider.requiresBaseUrl) {
      payload.displayName = draft.displayName.trim();
      payload.baseUrl = draft.baseUrl.trim();
    }
    if (provider.endpointScope === 'local') {
      payload.allowLan = Boolean(draft.allowLan);
    }
    if (provider.supportsAttributionHeaders) {
      payload.httpReferer = draft.httpReferer.trim();
      payload.xTitle = draft.xTitle.trim();
    }
    try {
      const updated = await api.updateProviderConfig(providerId, payload);
      localState.providersData = updated;
      const savedProv = (updated.providers || []).find((p) => p.providerId === providerId);
      if (savedProv && provider.requiresBaseUrl) {
        draft.baseUrl = savedProv.config.baseUrl || '';
        draft.displayName = savedProv.config.displayName || draft.displayName;
      }
      if (savedProv && provider.endpointScope === 'local') {
        draft.allowLan = Boolean(savedProv.config.allowLan);
      }
      showToast(t('aiSettings.providerSavedToast'));
      const endpointChanged = savedProv && (
        (savedProv.config.baseUrl || '') !== prevBaseUrl ||
        Boolean(savedProv.config.allowLan) !== prevAllowLan
      );
      if (endpointChanged) {
        delete localState.testResults[providerId];
        if (savedProv.config.baseUrl) {
          localState.autoAttemptedKeys.add(autoDiscoverKey(savedProv));
          handleDiscoverModels(providerId, { refresh: true, silent: true });
        }
      }
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleDiscoverModels(providerId, { refresh: forceRefresh = false, silent = false } = {}) {
    if (!silent) localState.error = null;
    const prev = localState.discovery[providerId];
    localState.discovery[providerId] = {
      status: 'loading',
      source: prev?.source || 'none',
      cached: false,
      fetchedAt: prev?.fetchedAt || null,
      errorCode: null,
      message: null,
      models: prev?.models || []
    };
    renderCurrent();
    try {
      const res = await api.listProviderModels(providerId, { refresh: forceRefresh });
      localState.discovery[providerId] = {
        status: res.status || (res.models?.length > 0 ? 'ready' : 'empty'),
        source: res.source || 'none',
        cached: Boolean(res.cached),
        fetchedAt: res.fetchedAt || null,
        errorCode: res.errorCode || null,
        message: res.message || null,
        models: Array.isArray(res.models) ? res.models : []
      };
      // Never auto-select or overwrite config.modelId on discovery!
    } catch (err) {
      localState.discovery[providerId] = {
        status: 'error',
        source: prev?.source || 'none',
        cached: false,
        fetchedAt: prev?.fetchedAt || null,
        errorCode: err.code || 'PROVIDER_ERROR',
        message: friendlyError(err, 'aiSettings.modelStatus_error'),
        models: prev?.models || []
      };
      if (!silent) localState.error = friendlyError(err, 'aiSettings.providerError');
    } finally {
      renderCurrent();
    }
  }

  async function handleTestProvider(providerId) {
    localState.error = null;
    const draft = localState.configDrafts[providerId];
    try {
      const res = await api.testProvider(providerId, { modelId: draft?.modelId?.trim() || undefined });
      localState.testResults[providerId] = res.result;
      await refresh();
    } catch (err) {
      localState.testResults[providerId] = { ok: false, status: err.code || 'error', errorCode: err.code, latencyMs: 0 };
      renderCurrent();
    }
  }

  function renderBatchPreview(preview) {
    const bucket = (titleKey, items, isError = false) => {
      if (!items || items.length === 0) return null;
      return el('div', { className: 'sub-card' }, [
        el('strong', { text: `${t(titleKey)} (${items.length})` }),
        el(
          'ul',
          { className: 'feature-list' },
          items.map((it) =>
            el('li', {
              className: isError ? 'mono' : 'mono',
              text: `L${it.line}: ${it.label ? `${it.label} ` : ''}${it.keyMask ? `[${it.keyMask}] ` : ''}${it.providerId ? `→ ${it.providerId} ` : ''}${it.reason ? `— ${it.reason}` : ''}`
            })
          )
        )
      ]);
    };

    return el('div', { className: 'preview-box', id: 'batch-preview-box' }, [
      el('strong', { text: t('aiSettings.batchPreviewTitle') }),
      bucket('aiSettings.batchValid', preview.valid),
      bucket('aiSettings.batchDuplicateBatch', preview.duplicateInBatch, true),
      bucket('aiSettings.batchDuplicateExisting', preview.duplicateExisting, true),
      bucket('aiSettings.batchUnsupported', preview.unsupported, true),
      bucket('aiSettings.batchInvalid', preview.invalid, true),
      el('div', { className: 'button-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          disabled: localState.submitting || preview.counts.valid === 0,
          text: `${t('aiSettings.batchImportBtn')} (${preview.counts.valid})`,
          onClick: handleBatchImport
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: t('library.cancelBtn'),
          onClick: () => { localState.batchPreview = null; renderCurrent(); }
        })
      ])
    ]);
  }

  function renderVaultSection() {
    const v = localState.vault;
    const stateLabel = t(`aiSettings.vaultState_${v.state}`);
    const badgeClass = v.state === 'unlocked' ? 'active-badge' : 'tag-chip';

    const bodyNodes = [];
    if (v.state === 'uninitialized') {
      bodyNodes.push(
        el('p', { className: 'body-muted', text: t('aiSettings.vaultCreateDesc') }),
        el('div', { className: 'inline-field-row' }, [
          el('label', { className: 'form-field flex-grow-field' }, [
            el('span', { className: 'info-label', text: t('aiSettings.masterSecretLabel') }),
            el('input', {
              id: 'vault-master-secret',
              name: 'masterSecret',
              type: 'password',
              autocomplete: 'new-password',
              className: 'text-input',
              value: localState.masterSecretInput,
              onInput: (e) => { localState.masterSecretInput = e.target.value; }
            })
          ]),
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('aiSettings.autoLockShort') }),
            el('input', {
              id: 'vault-auto-lock',
              name: 'autoLockMinutes',
              type: 'number',
              min: '5',
              max: '60',
              className: 'text-input compact-number',
              value: localState.autoLockInput,
              onInput: (e) => { localState.autoLockInput = e.target.value; }
            })
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            disabled: localState.submitting,
            text: t('aiSettings.createVaultBtn'),
            onClick: handleVaultCreate
          })
        ])
      );
    } else if (v.state === 'locked') {
      bodyNodes.push(
        el('p', { className: 'body-muted', text: `${t('aiSettings.vaultLockedDesc')} (${v.credentialCount})` }),
        el('div', { className: 'inline-field-row' }, [
          el('label', { className: 'form-field flex-grow-field' }, [
            el('span', { className: 'info-label', text: t('aiSettings.masterSecretLabel') }),
            el('input', {
              id: 'vault-unlock-secret',
              name: 'masterSecret',
              type: 'password',
              autocomplete: 'current-password',
              className: 'text-input',
              value: localState.masterSecretInput,
              onInput: (e) => { localState.masterSecretInput = e.target.value; }
            })
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            disabled: localState.submitting,
            text: t('aiSettings.unlockVaultBtn'),
            onClick: handleVaultUnlock
          })
        ])
      );
    } else if (v.state === 'corrupted') {
      bodyNodes.push(
        el('div', { className: 'error-banner', role: 'alert', text: t('aiSettings.vaultCorruptedDesc') }),
        v.hasBackup
          ? el('div', { className: 'inline-field-row' }, [
              el('label', { className: 'form-field flex-grow-field' }, [
                el('span', { className: 'info-label', text: t('aiSettings.masterSecretLabel') }),
                el('input', {
                  id: 'vault-restore-secret',
                  name: 'masterSecret',
                  type: 'password',
                  className: 'text-input',
                  value: localState.masterSecretInput,
                  onInput: (e) => { localState.masterSecretInput = e.target.value; }
                })
              ]),
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                text: t('aiSettings.restoreBackupBtn'),
                onClick: handleRestoreBackup
              })
            ])
          : null
      );
    } else if (v.state === 'unlocked') {
      const makeProviderOptgroup = (labelKey, ids) =>
        el('optgroup', { label: t(labelKey) }, ids.map((pid) =>
          el('option', {
            value: pid,
            text: SHORT_LABELS[pid] || pid,
            selected: localState.credProviderId === pid ? 'selected' : null
          })
        ));

      bodyNodes.push(
        // Clean single-row Auto-lock control
        el('div', { className: 'inline-field-row' }, [
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('aiSettings.autoLockShort') }),
            el('input', {
              id: 'vault-auto-lock-edit',
              name: 'autoLockMinutes',
              type: 'number',
              min: '5',
              max: '60',
              className: 'text-input compact-number',
              value: localState.autoLockInput,
              onInput: (e) => { localState.autoLockInput = e.target.value; }
            })
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: t('aiSettings.saveAutoLockBtn'),
            onClick: handleAutoLockSave
          })
        ]),
        // Clean single-key form (dropdown instead of 9-button wrapped bar!)
        el('div', { className: 'preview-box' }, [
          el('strong', { text: t('aiSettings.addCredTitle') }),
          el('div', { className: 'form-grid-3' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.providerLabel') }),
              el('select', {
                id: 'cred-provider-select',
                className: 'text-input',
                value: localState.credProviderId,
                onChange: (e) => { localState.credProviderId = e.target.value; }
              }, [
                makeProviderOptgroup('aiSettings.groupOfficial', ['groq', 'gemini', 'openai', 'openrouter', 'anthropic']),
                makeProviderOptgroup('aiSettings.groupCustom', ['openai_compatible', 'anthropic_compatible']),
                makeProviderOptgroup('aiSettings.groupLocal', ['ollama', 'local_openai_compatible'])
              ])
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.credLabelLabel') }),
              el('input', {
                id: 'cred-label',
                name: 'label',
                type: 'text',
                className: 'text-input',
                value: localState.credLabel,
                onInput: (e) => { localState.credLabel = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.apiKeyLabel') }),
              el('input', {
                id: 'cred-api-key',
                name: 'apiKey',
                type: 'password',
                autocomplete: 'off',
                className: 'text-input',
                value: localState.credApiKey,
                onInput: (e) => { localState.credApiKey = e.target.value; }
              })
            ])
          ]),
          el('div', { className: 'button-row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary',
              disabled: localState.submitting,
              text: t('aiSettings.addCredBtn'),
              onClick: handleAddCredential
            })
          ])
        ]),
        // Collapsible Batch API-Key Import
        el('details', { className: 'disclosure', id: 'batch-import-panel' }, [
          el('summary', { className: 'disclosure-summary', text: t('aiSettings.batchTitle') }),
          el('div', { className: 'disclosure-body' }, [
            el('p', { className: 'body-muted', text: t('aiSettings.batchDesc') }),
            el('textarea', {
              id: 'batch-keys-input',
              name: 'batchKeys',
              className: 'text-area mono',
              rows: '4',
              placeholder: 'Groq #1 | gsk_...\nGemini #1 | AIza...\nOpenAI | sk-...\nAnthropic #1 | sk-ant-...',
              value: localState.batchText,
              onInput: (e) => { localState.batchText = e.target.value; }
            }),
            el('div', { className: 'button-row' }, [
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                disabled: localState.submitting,
                text: t('aiSettings.batchPreviewBtn'),
                onClick: handleBatchPreview
              })
            ]),
            localState.batchReport
              ? el('div', {
                  className: 'notice-box',
                  text: `${t('aiSettings.batchReportPrefix')}: +${localState.batchReport.importedCount} · ${localState.batchReport.skippedCount} duplicate · ${localState.batchReport.invalidCount} invalid`
                })
              : null,
            localState.batchPreview ? renderBatchPreview(localState.batchPreview) : null
          ])
        ]),
        // Collapsible Change Password (button aligned properly!)
        el('details', { className: 'disclosure' }, [
          el('summary', { className: 'disclosure-summary', text: t('aiSettings.changeSecretTitle') }),
          el('div', { className: 'disclosure-body' }, [
            el('div', { className: 'inline-field-row' }, [
              el('label', { className: 'form-field flex-grow-field' }, [
                el('span', { className: 'info-label', text: t('aiSettings.currentSecretLabel') }),
                el('input', {
                  id: 'vault-current-secret',
                  name: 'currentSecret',
                  type: 'password',
                  className: 'text-input',
                  value: localState.currentSecretInput,
                  onInput: (e) => { localState.currentSecretInput = e.target.value; }
                })
              ]),
              el('label', { className: 'form-field flex-grow-field' }, [
                el('span', { className: 'info-label', text: t('aiSettings.newSecretLabel') }),
                el('input', {
                  id: 'vault-new-secret',
                  name: 'newSecret',
                  type: 'password',
                  className: 'text-input',
                  value: localState.newSecretInput,
                  onInput: (e) => { localState.newSecretInput = e.target.value; }
                })
              ]),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                disabled: localState.submitting,
                text: t('aiSettings.changeSecretBtn'),
                onClick: handleChangeMasterSecret
              })
            ])
          ])
        ])
      );
    }

    return el('section', { className: 'panel', id: 'vault-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('div', {}, [
          el('h2', { className: 'section-heading', text: t('aiSettings.vaultHeading') }),
          el('p', { className: 'body-muted', text: t('aiSettings.securityBoundaryNote') })
        ]),
        el('div', { className: 'button-row' }, [
          el('span', { className: badgeClass, text: stateLabel }),
          v.state === 'unlocked'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('aiSettings.lockVaultBtn'),
                onClick: handleVaultLock
              })
            : null
        ])
      ]),
      ...bodyNodes
    ]);
  }

  function getDiscoveryState(p) {
    const d = localState.discovery[p.providerId];
    if (d) return d;
    const seeds = (p.seedModels || []).map((m) => ({
      id: m.id,
      name: m.displayName || m.id,
      source: 'seed'
    }));
    if (p.requiresBaseUrl && !p.config.baseUrl) {
      return { status: 'not_configured', source: 'none', cached: false, models: seeds };
    }
    if (!p.apiKeyOptional && localState.vault?.state !== 'unlocked') {
      return { status: 'waiting_vault', source: seeds.length > 0 ? 'seed' : 'none', cached: false, models: seeds };
    }
    if (!p.apiKeyOptional && p.eligibleCount === 0) {
      return { status: 'not_configured', source: seeds.length > 0 ? 'seed' : 'none', cached: false, models: seeds };
    }
    return { status: 'idle', source: seeds.length > 0 ? 'seed' : 'none', cached: false, models: seeds };
  }

  function renderModelSelector(p, draft) {
    const pid = p.providerId;
    const disc = getDiscoveryState(p);
    const models = Array.isArray(disc.models) ? disc.models : [];
    const isOpen = localState.openSelectorId === pid;
    const query = (localState.selectorSearch[pid] || '').trim().toLowerCase();
    const filtered = query
      ? models.filter((m) => m.id.toLowerCase().includes(query) || (m.name && m.name.toLowerCase().includes(query)))
      : models;
    const rawActiveIdx = localState.selectorActiveIdx[pid] ?? 0;
    const activeIdx = filtered.length > 0 ? Math.min(rawActiveIdx, filtered.length - 1) : -1;
    const manualVisible = Boolean(localState.manualModelOpen[pid]) || disc.status === 'unsupported' || disc.status === 'empty';
    const currentInList = !draft.modelId || models.length === 0 || models.some((m) => m.id === draft.modelId);

    const statusKey = disc.status === 'idle' ? null : `aiSettings.modelStatus_${disc.status}`;
    const statusText = disc.status === 'ready'
      ? `${models.length} ${t('aiSettings.modelStatus_ready')}${disc.cached ? ` (${t('aiSettings.modelCachedLabel')})` : ''}`
      : (statusKey ? t(statusKey) : '');
    const statusIsError = ['auth_failed', 'unreachable', 'rate_limited', 'error'].includes(disc.status);
    const statusIsOk = disc.status === 'ready';

    const selectModel = (modelId) => {
      draft.modelId = modelId;
      localState.openSelectorId = null;
      localState.selectorSearch[pid] = '';
      localState.selectorActiveIdx[pid] = 0;
      renderCurrent();
    };

    const handleSearchKeydown = (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (filtered.length > 0) {
          localState.selectorActiveIdx[pid] = (activeIdx + 1) % filtered.length;
          renderCurrent();
          const input = containerRef?.querySelector(`#model-search-${pid}`);
          input?.focus();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (filtered.length > 0) {
          localState.selectorActiveIdx[pid] = (activeIdx - 1 + filtered.length) % filtered.length;
          renderCurrent();
          const input = containerRef?.querySelector(`#model-search-${pid}`);
          input?.focus();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (activeIdx >= 0 && filtered[activeIdx]) {
          selectModel(filtered[activeIdx].id);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        localState.openSelectorId = null;
        renderCurrent();
        containerRef?.querySelector(`#model-trigger-${pid}`)?.focus();
      }
    };

    return el('div', { className: 'model-selector', id: `model-selector-${pid}` }, [
      el('span', { className: 'info-label', text: t('aiSettings.modelIdLabel') }),
      el('div', { className: 'model-selector-bar' }, [
        el('button', {
          id: `model-trigger-${pid}`,
          type: 'button',
          className: 'model-selector-trigger',
          'aria-haspopup': 'listbox',
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-controls': `model-listbox-${pid}`,
          onClick: () => {
            localState.openSelectorId = isOpen ? null : pid;
            localState.selectorActiveIdx[pid] = 0;
            renderCurrent();
            if (!isOpen) {
              requestAnimationFrame(() => {
                containerRef?.querySelector(`#model-search-${pid}`)?.focus();
              });
            }
          }
        }, [
          el('span', {
            className: 'model-selector-value',
            text: draft.modelId || t('aiSettings.modelSelectPlaceholder')
          }),
          el('span', { className: 'custom-select-caret', text: isOpen ? '▲' : '▼' })
        ]),
        el('button', {
          id: `model-refresh-${pid}`,
          type: 'button',
          className: 'btn btn-secondary',
          disabled: disc.status === 'loading',
          text: t('aiSettings.modelRefreshBtn'),
          onClick: () => handleDiscoverModels(pid, { refresh: true })
        }),
        el('button', {
          id: `model-manual-toggle-${pid}`,
          type: 'button',
          className: 'btn btn-secondary',
          text: manualVisible ? t('aiSettings.modelManualHide') : t('aiSettings.modelManualToggle'),
          onClick: () => {
            localState.manualModelOpen[pid] = !manualVisible;
            renderCurrent();
          }
        })
      ]),
      isOpen
        ? el('div', { className: 'model-selector-panel', id: `model-panel-${pid}` }, [
            el('input', {
              id: `model-search-${pid}`,
              type: 'search',
              role: 'combobox',
              'aria-autocomplete': 'list',
              'aria-expanded': 'true',
              'aria-controls': `model-listbox-${pid}`,
              className: 'text-input mono',
              placeholder: t('aiSettings.modelSearchPlaceholder'),
              value: localState.selectorSearch[pid] || '',
              onInput: (e) => {
                localState.selectorSearch[pid] = e.target.value;
                localState.selectorActiveIdx[pid] = 0;
                const pos = e.target.selectionStart;
                renderCurrent();
                const refocused = containerRef?.querySelector(`#model-search-${pid}`);
                if (refocused) {
                  refocused.focus();
                  if (typeof pos === 'number') {
                    try { refocused.setSelectionRange(pos, pos); } catch { /* ignore */ }
                  }
                }
              },
              onKeydown: handleSearchKeydown
            }),
            filtered.length > 0
              ? el(
                  'ul',
                  {
                    id: `model-listbox-${pid}`,
                    role: 'listbox',
                    className: 'model-selector-list',
                    'aria-label': `${p.displayName} models`
                  },
                  filtered.map((m, idx) => {
                    const selected = draft.modelId === m.id;
                    const active = idx === activeIdx;
                    const showName = m.name && m.name !== m.id;
                    return el('li', { role: 'presentation' }, [
                      el('button', {
                        type: 'button',
                        role: 'option',
                        'aria-selected': selected ? 'true' : 'false',
                        className: `model-selector-option${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`,
                        onClick: () => selectModel(m.id)
                      }, [
                        el('span', { className: 'model-selector-option-main' }, [
                          el('span', { className: 'model-selector-option-id', text: m.id }),
                          showName ? el('span', { className: 'model-selector-option-name', text: m.name }) : null
                        ]),
                        el('span', {
                          className: 'tag-chip mono',
                          text: m.source === 'seed' ? t('aiSettings.modelSourceSeed') : t('aiSettings.modelSourceLive')
                        })
                      ])
                    ]);
                  })
                )
              : el('p', { className: 'field-hint', text: t('aiSettings.modelNoMatches') })
          ])
        : null,
      manualVisible
        ? el('input', {
            id: `model-${pid}`,
            name: 'modelId',
            type: 'text',
            className: 'text-input mono',
            placeholder: t('aiSettings.modelIdLabel'),
            value: draft.modelId,
            onInput: (e) => { draft.modelId = e.target.value; }
          })
        : null,
      statusText
        ? el('div', {
            className: `model-selector-status${statusIsError ? ' is-error' : ''}${statusIsOk ? ' is-ok' : ''}`,
            id: `model-status-${pid}`
          }, [
            el('span', { text: statusText }),
            disc.errorCode && statusIsError ? el('span', { className: 'mono', text: `(${disc.errorCode})` }) : null
          ])
        : null,
      !currentInList && draft.modelId
        ? el('span', { className: 'field-hint', text: `${t('aiSettings.modelNotInList')} (${draft.modelId})` })
        : null
    ]);
  }

  function renderTestResultBox(res, { compact = false, id = undefined } = {}) {
    if (!res) return null;
    const status = res.status || (res.ok ? 'ready' : 'unavailable');
    const knownStatuses = new Set([
      'ready',
      'discovery_unsupported',
      'auth_failed',
      'invalid_credential',
      'unreachable',
      'rate_limited',
      'model_unavailable',
      'invalid_endpoint',
      'unavailable'
    ]);
    const labelKey = knownStatuses.has(status) ? `aiSettings.testStatus_${status}` : 'aiSettings.testStatus_unavailable';
    const isWarning = status === 'discovery_unsupported' || status === 'model_unavailable';
    const isOk = Boolean(res.ok && status === 'ready');
    const className = compact
      ? 'field-hint'
      : (isOk ? 'notice-box' : isWarning ? 'notice-box warning-box' : 'error-banner');
    if (compact) {
      return el('span', { className, text: t(labelKey) });
    }
    return el('div', { id, className, role: isOk || isWarning ? 'status' : 'alert' }, [
      el('span', { text: t(labelKey) })
    ]);
  }

  function renderProviderCard(p) {
    const draft = localState.configDrafts[p.providerId] || {
      modelId: p.config.modelId || '',
      temperature: String(p.config.temperature),
      maxOutputTokens: String(p.config.maxOutputTokens),
      displayName: p.config.displayName || p.displayName || '',
      baseUrl: p.config.baseUrl || '',
      allowLan: Boolean(p.config.allowLan),
      httpReferer: p.config.httpReferer || '',
      xTitle: p.config.xTitle || ''
    };
    const testRes = localState.testResults[p.providerId];
    const isLocal = p.endpointScope === 'local';
    const basePlaceholder = p.protocol === 'ollama_native'
      ? t('aiSettings.baseUrlLocalPlaceholder')
      : p.protocol === 'anthropic_messages'
        ? t('aiSettings.baseUrlAnthropicPlaceholder')
        : isLocal
          ? 'http://localhost:1234/v1'
          : 'https://api.example.com/v1';
    const canTest = p.apiKeyOptional
      ? Boolean(p.config.baseUrl)
      : (localState.vault.state === 'unlocked' && p.credentialCount > 0);

    return el('div', { className: 'provider-editor', id: `provider-card-${p.providerId}` }, [
      el('div', { className: 'panel-header' }, [
        el('div', { className: 'button-row' }, [
          el('strong', { className: 'section-heading', text: p.displayName }),
          p.isActive ? el('span', { className: 'active-badge', text: t('aiSettings.defaultBadge') }) : null,
          p.apiKeyOptional ? el('span', { className: 'tag-chip', text: t('aiSettings.apiKeyOptionalBadge') }) : null
        ]),
        el('div', { className: 'button-row' }, [
          !p.isActive
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('aiSettings.setDefaultBtn'),
                onClick: () => handleSetActiveProvider(p.providerId)
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: p.enabled ? t('aiSettings.disableProviderBtn') : t('aiSettings.enableProviderBtn'),
            onClick: () => handleToggleProviderEnabled(p.providerId, !p.enabled)
          })
        ])
      ]),
      p.requiresBaseUrl
        ? el('div', { className: 'form-grid' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.displayNameLabel') }),
              el('input', {
                id: `name-${p.providerId}`,
                name: 'displayName',
                type: 'text',
                className: 'text-input',
                value: draft.displayName,
                onInput: (e) => { draft.displayName = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: isLocal ? t('aiSettings.baseUrlLabelAny') : t('aiSettings.baseUrlLabel') }),
              el('input', {
                id: `baseurl-${p.providerId}`,
                name: 'baseUrl',
                type: 'url',
                className: 'text-input mono',
                placeholder: basePlaceholder,
                value: draft.baseUrl,
                onInput: (e) => { draft.baseUrl = e.target.value; }
              })
            ])
          ])
        : null,
      isLocal
        ? el('div', { className: 'form-field' }, [
            el('label', { className: 'checkbox-row' }, [
              el('input', {
                id: `allow-lan-${p.providerId}`,
                name: 'allowLan',
                type: 'checkbox',
                checked: Boolean(draft.allowLan),
                onChange: (e) => { draft.allowLan = Boolean(e.target.checked); }
              }),
              el('span', { text: t('aiSettings.allowLanLabel') })
            ]),
            el('span', { className: 'field-hint', text: t('aiSettings.allowLanHint') })
          ])
        : null,
      renderModelSelector(p, draft),
      el('div', { className: 'button-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: t('aiSettings.saveConfigBtn'),
          onClick: () => handleSaveProviderConfig(p.providerId)
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          disabled: !canTest,
          text: t('aiSettings.testBtn'),
          onClick: () => handleTestProvider(p.providerId)
        })
      ]),
      testRes ? renderTestResultBox(testRes, { id: `test-result-${p.providerId}` }) : null,
      // Advanced options collapsed cleanly for non-technical users
      el('details', { className: 'disclosure' }, [
        el('summary', { className: 'disclosure-summary', text: t('aiSettings.advancedOptions') }),
        el('div', { className: 'disclosure-body' }, [
          el('div', { className: 'form-grid' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.temperatureLabel') }),
              el('input', {
                id: `temp-${p.providerId}`,
                name: 'temperature',
                type: 'number',
                step: '0.1',
                min: '0',
                max: '1.5',
                className: 'text-input',
                value: draft.temperature,
                onInput: (e) => { draft.temperature = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.maxTokensLabel') }),
              el('input', {
                id: `maxtok-${p.providerId}`,
                name: 'maxOutputTokens',
                type: 'number',
                min: '128',
                max: '4096',
                className: 'text-input',
                value: draft.maxOutputTokens,
                onInput: (e) => { draft.maxOutputTokens = e.target.value; }
              })
            ])
          ]),
          el('div', { className: 'control-row' }, [
            el('span', { className: 'info-label', text: t('aiSettings.selectionModeLabel') }),
            el('div', { className: 'segmented', role: 'group', 'aria-label': t('aiSettings.selectionModeLabel') }, [
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': p.config.selectionMode === 'manual' ? 'true' : 'false',
                text: t('aiSettings.modeManual'),
                onClick: () => handleSetSelectionMode(p.providerId, 'manual')
              }),
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': p.config.selectionMode === 'auto' ? 'true' : 'false',
                text: t('aiSettings.modeAuto'),
                onClick: () => handleSetSelectionMode(p.providerId, 'auto')
              })
            ])
          ]),
          p.supportsAttributionHeaders
            ? el('div', { className: 'form-grid' }, [
                el('label', { className: 'form-field' }, [
                  el('span', { className: 'info-label', text: 'HTTP-Referer (optional)' }),
                  el('input', {
                    id: `referer-${p.providerId}`,
                    name: 'httpReferer',
                    type: 'url',
                    className: 'text-input',
                    value: draft.httpReferer,
                    onInput: (e) => { draft.httpReferer = e.target.value; }
                  })
                ]),
                el('label', { className: 'form-field' }, [
                  el('span', { className: 'info-label', text: 'X-Title (optional)' }),
                  el('input', {
                    id: `xtitle-${p.providerId}`,
                    name: 'xTitle',
                    type: 'text',
                    className: 'text-input',
                    value: draft.xTitle,
                    onInput: (e) => { draft.xTitle = e.target.value; }
                  })
                ])
              ])
            : null
        ])
      ]),
      // Per-provider Credential Pool list (visible when vault unlocked & keys exist)
      localState.vault.state === 'unlocked' && p.credentials.length > 0
        ? el('div', { className: 'inspector-block' }, [
            el('span', { className: 'info-label', text: t('aiSettings.keysForService') }),
            el(
              'ul',
              { className: 'pack-list' },
              p.credentials.map((cred) => {
                const confirming = localState.confirmDeleteCredId === cred.id;
                const credRes = localState.credTestResults[cred.id];
                return el('li', { className: cred.isActive ? 'sub-card is-active' : 'sub-card' }, [
                  el('div', { className: 'pack-card-header' }, [
                    el('strong', { text: `${cred.label} (${cred.keyMask})` }),
                    el('span', {
                      className: cred.healthState === 'healthy' ? 'active-badge' : 'tag-chip',
                      text: t(`aiSettings.health_${cred.healthState}`)
                    })
                  ]),
                  el('div', { className: 'button-row' }, [
                    el('button', {
                      type: 'button',
                      className: cred.isActive ? 'btn btn-secondary' : 'btn btn-primary',
                      disabled: cred.isActive,
                      text: cred.isActive ? t('aiSettings.activeCredBtn') : t('aiSettings.useCredBtn'),
                      onClick: () => handleSetActiveCredential(p.providerId, cred.id)
                    }),
                    el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      text: cred.enabled ? t('aiSettings.disableCredBtn') : t('aiSettings.enableCredBtn'),
                      onClick: () => handleToggleCredentialEnabled(p.providerId, cred.id, !cred.enabled)
                    }),
                    el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      text: t('aiSettings.checkHealthBtn'),
                      onClick: () => handleTestSingleCredential(p.providerId, cred.id)
                    }),
                    !confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.deleteBtn'),
                          onClick: () => { localState.confirmDeleteCredId = cred.id; renderCurrent(); }
                        })
                      : el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.confirmDeleteBtn'),
                          onClick: () => handleDeleteCredential(cred.id)
                        }),
                    confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('library.cancelBtn'),
                          onClick: () => { localState.confirmDeleteCredId = null; renderCurrent(); }
                        })
                      : null
                  ]),
                  credRes ? renderTestResultBox(credRes, { compact: true }) : null
                ]);
              })
            )
          ])
        : null
    ]);
  }

  function renderProvidersSection() {
    const pd = localState.providersData;
    const selected = pd.providers.find((p) => p.providerId === localState.selectedEditorProviderId)
      || pd.providers.find((p) => p.isActive)
      || pd.providers[0];

    const renderTile = (p) => {
      const isSelected = selected && selected.providerId === p.providerId;
      const isReady = p.enabled && (p.credentialStatus === 'ready' || p.credentialStatus === 'optional');
      const statusText = p.enabled
        ? (t(`aiSettings.credStatus_${p.credentialStatus}`) || p.credentialStatus)
        : t('aiSettings.credStatus_disabled');
      return el('button', {
        type: 'button',
        className: isSelected ? 'provider-tile is-selected' : 'provider-tile',
        'aria-pressed': isSelected ? 'true' : 'false',
        onClick: () => {
          localState.selectedEditorProviderId = p.providerId;
          localState.openSelectorId = null;
          renderCurrent();
        }
      }, [
        el('span', { className: 'provider-tile-name', text: SHORT_LABELS[p.providerId] || p.displayName }),
        el('span', { className: 'provider-tile-meta' }, [
          el('span', { className: isReady ? 'provider-tile-dot is-ready' : 'provider-tile-dot', 'aria-hidden': 'true' }),
          el('span', { text: p.isActive ? `${t('aiSettings.defaultBadge')} · ${statusText}` : statusText })
        ])
      ]);
    };

    return el('section', { className: 'panel', id: 'providers-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('h2', { className: 'section-heading', text: t('aiSettings.providersHeading') }),
        el('div', { className: 'button-row' }, [
          el('span', { className: pd.ready ? 'active-badge' : 'tag-chip', text: pd.ready ? t('aiSettings.readyBadge') : t('aiSettings.notReadyBadge') }),
          el('button', { type: 'button', className: 'btn btn-secondary', text: t('library.refreshBtn'), onClick: refresh })
        ])
      ]),
      el('div', { className: 'provider-picker-grid', role: 'group', 'aria-label': t('aiSettings.activeProviderLabel') }, pd.providers.map(renderTile)),
      selected ? renderProviderCard(selected) : null
    ]);
  }

  function renderInto(container, refs, { embedded = false } = {}) {
    containerRef = container;
    savedRefs = refs;
    embeddedMode = Boolean(embedded);
    if (!embeddedMode) {
      refs.pageEyebrow.textContent = t('aiSettings.eyebrow');
      refs.pageTitle.textContent = t('aiSettings.title');
    }

    if (!localState.loaded && !localState.loading) {
      refresh();
      return;
    }

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', role: 'alert', text: localState.error }) : null,
      localState.providersData ? renderProvidersSection() : null,
      localState.vault ? renderVaultSection() : null
    );
  }

  return {
    render(container, refs, options) {
      renderInto(container, refs, options);
    }
  };
}
