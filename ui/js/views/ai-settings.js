import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { t } from '../i18n.js';

/**
 * M4 — AI Settings View (Credential Vault + Groq/Gemini Providers).
 * Security rules:
 * - Never persists master secrets or API keys in localStorage/sessionStorage/DOM attributes.
 * - Clears password/key input buffers from JS state immediately on submit.
 * - Never renders secrets post-save (suffix-only mask `****...xxxx` from server).
 * - Uses strictly `textContent` via el().
 */

export function createAiSettingsController({ showToast }) {
  const localState = {
    loading: false,
    loaded: false,
    error: null,
    submitting: false,
    vault: null,
    providersData: null,
    // Ephemeral secret form inputs (cleared immediately after request)
    masterSecretInput: '',
    autoLockInput: '15',
    credProviderId: 'groq',
    credLabel: '',
    credApiKey: '',
    confirmDeleteCredId: null,
    // Change master secret
    currentSecretInput: '',
    newSecretInput: '',
    // Model discovery & test status
    discoveredModels: {},
    testResults: {},
    configDrafts: {}
  };

  let containerRef = null;
  let savedRefs = null;

  function renderCurrent() {
    if (containerRef && savedRefs) renderInto(containerRef, savedRefs);
  }

  function syncDrafts(providersData) {
    for (const p of providersData?.providers || []) {
      if (!localState.configDrafts[p.providerId]) {
        localState.configDrafts[p.providerId] = {
          modelId: p.config.modelId,
          temperature: String(p.config.temperature),
          maxOutputTokens: String(p.config.maxOutputTokens)
        };
      }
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
      syncDrafts(provRes);
      localState.loaded = true;
    } catch (err) {
      localState.error = err.message || t('aiSettings.loadError');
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
      localState.error = err.message || t('aiSettings.vaultError');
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
      localState.error = err.message || t('aiSettings.vaultError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleVaultLock() {
    localState.error = null;
    try {
      await api.lockVault();
      showToast(t('aiSettings.vaultLockedToast'));
      await refresh();
    } catch (err) {
      localState.error = err.message || t('aiSettings.vaultError');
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
      localState.error = err.message || t('aiSettings.vaultError');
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
      localState.error = err.message || t('aiSettings.credError');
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
      localState.error = err.message || t('aiSettings.credError');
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
      localState.error = err.message || t('aiSettings.providerError');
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
      localState.error = err.message || t('aiSettings.vaultError');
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
      localState.error = err.message || t('aiSettings.vaultError');
      renderCurrent();
    }
  }

  async function handleSetActiveProvider(providerId) {
    localState.error = null;
    try {
      const updated = await api.setActiveProvider(providerId);
      localState.providersData = updated;
      showToast(t('aiSettings.providerSavedToast'));
      renderCurrent();
    } catch (err) {
      localState.error = err.message || t('aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleSaveProviderConfig(providerId) {
    const draft = localState.configDrafts[providerId];
    if (!draft) return;
    localState.error = null;
    try {
      const updated = await api.updateProviderConfig(providerId, {
        modelId: draft.modelId.trim(),
        temperature: Number.parseFloat(draft.temperature),
        maxOutputTokens: Number.parseInt(draft.maxOutputTokens, 10)
      });
      localState.providersData = updated;
      showToast(t('aiSettings.providerSavedToast'));
      renderCurrent();
    } catch (err) {
      localState.error = err.message || t('aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleDiscoverModels(providerId) {
    localState.error = null;
    try {
      const res = await api.listProviderModels(providerId);
      localState.discoveredModels[providerId] = res.models || [];
      renderCurrent();
    } catch (err) {
      localState.error = err.message || t('aiSettings.providerError');
      renderCurrent();
    }
  }

  async function handleTestProvider(providerId) {
    localState.error = null;
    const draft = localState.configDrafts[providerId];
    try {
      const res = await api.testProvider(providerId, { modelId: draft?.modelId?.trim() || undefined });
      localState.testResults[providerId] = res.result;
      renderCurrent();
    } catch (err) {
      localState.testResults[providerId] = { ok: false, status: err.code || 'error', errorCode: err.code, latencyMs: 0 };
      renderCurrent();
    }
  }

  function renderVaultSection() {
    const v = localState.vault;
    const stateLabel = t(`aiSettings.vaultState_${v.state}`);
    const badgeClass = v.state === 'unlocked' ? 'active-badge' : 'tag-chip mono';

    const bodyNodes = [];
    if (v.state === 'uninitialized') {
      bodyNodes.push(
        el('p', { className: 'body-muted', text: t('aiSettings.vaultCreateDesc') }),
        el('div', { className: 'form-grid' }, [
          el('label', { className: 'form-field' }, [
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
            el('span', { className: 'info-label', text: t('aiSettings.autoLockLabel') }),
            el('input', {
              id: 'vault-auto-lock',
              name: 'autoLockMinutes',
              type: 'number',
              min: '5',
              max: '60',
              className: 'text-input',
              value: localState.autoLockInput,
              onInput: (e) => { localState.autoLockInput = e.target.value; }
            })
          ])
        ]),
        el('div', { className: 'button-row' }, [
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
        el('label', { className: 'form-field' }, [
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
        el('div', { className: 'button-row' }, [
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
        el('div', { className: 'error-banner', text: v.corruptReason || t('aiSettings.vaultCorruptedDesc') }),
        v.hasBackup
          ? el('div', { className: 'preview-box' }, [
              el('label', { className: 'form-field' }, [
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
      bodyNodes.push(
        el('div', { className: 'button-row' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: t('aiSettings.lockVaultBtn'),
            onClick: handleVaultLock
          }),
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('aiSettings.autoLockLabel') }),
            el('input', {
              id: 'vault-auto-lock-edit',
              name: 'autoLockMinutes',
              type: 'number',
              min: '5',
              max: '60',
              className: 'text-input',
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
        // Add credential form
        el('div', { className: 'preview-box' }, [
          el('strong', { text: t('aiSettings.addCredTitle') }),
          el('div', { className: 'segmented', role: 'group', 'aria-label': t('aiSettings.providerLabel') }, [
            el('button', {
              type: 'button',
              className: 'segmented-btn',
              'aria-pressed': localState.credProviderId === 'groq' ? 'true' : 'false',
              text: 'Groq',
              onClick: () => { localState.credProviderId = 'groq'; renderCurrent(); }
            }),
            el('button', {
              type: 'button',
              className: 'segmented-btn',
              'aria-pressed': localState.credProviderId === 'gemini' ? 'true' : 'false',
              text: 'Gemini',
              onClick: () => { localState.credProviderId = 'gemini'; renderCurrent(); }
            })
          ]),
          el('div', { className: 'form-grid' }, [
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
        // Stored credentials list
        v.records.length === 0
          ? el('p', { className: 'body-muted', text: t('aiSettings.noCredentials') })
          : el(
              'ul',
              { className: 'pack-list' },
              v.records.map((rec) => {
                const prov = (localState.providersData?.providers || []).find((p) => p.providerId === rec.providerId);
                const isActive = prov?.config?.activeCredentialId === rec.id;
                const confirming = localState.confirmDeleteCredId === rec.id;
                return el('li', { className: isActive ? 'pack-card is-active' : 'pack-card' }, [
                  el('div', { className: 'pack-card-header' }, [
                    el('strong', { text: rec.label }),
                    el('span', { className: isActive ? 'active-badge' : 'tag-chip mono', text: `${rec.providerId} · ${rec.keyMask}` })
                  ]),
                  el('div', { className: 'button-row' }, [
                    el('button', {
                      type: 'button',
                      className: isActive ? 'btn btn-secondary' : 'btn btn-primary',
                      disabled: isActive,
                      text: isActive ? t('aiSettings.activeCredBtn') : t('aiSettings.useCredBtn'),
                      onClick: () => handleSetActiveCredential(rec.providerId, rec.id)
                    }),
                    !confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.deleteBtn'),
                          onClick: () => { localState.confirmDeleteCredId = rec.id; renderCurrent(); }
                        })
                      : el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.confirmDeleteBtn'),
                          onClick: () => handleDeleteCredential(rec.id)
                        }),
                    confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('library.cancelBtn'),
                          onClick: () => { localState.confirmDeleteCredId = null; renderCurrent(); }
                        })
                      : null
                  ])
                ]);
              })
            ),
        // Change master secret
        el('div', { className: 'sub-card' }, [
          el('strong', { text: t('aiSettings.changeSecretTitle') }),
          el('div', { className: 'form-grid' }, [
            el('label', { className: 'form-field' }, [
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
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.newSecretLabel') }),
              el('input', {
                id: 'vault-new-secret',
                name: 'newSecret',
                type: 'password',
                className: 'text-input',
                value: localState.newSecretInput,
                onInput: (e) => { localState.newSecretInput = e.target.value; }
              })
            ])
          ]),
          el('div', { className: 'button-row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              disabled: localState.submitting,
              text: t('aiSettings.changeSecretBtn'),
              onClick: handleChangeMasterSecret
            })
          ])
        ])
      );
    }

    return el('section', { className: 'panel', id: 'vault-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('h2', { className: 'section-heading', text: t('aiSettings.vaultHeading') }),
        el('span', { className: badgeClass, text: stateLabel })
      ]),
      ...bodyNodes
    ]);
  }

  function renderProvidersSection() {
    const pd = localState.providersData;
    return el('section', { className: 'panel', id: 'providers-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('h2', { className: 'section-heading', text: t('aiSettings.providersHeading') }),
        el('span', { className: pd.ready ? 'active-badge' : 'tag-chip mono', text: pd.ready ? t('aiSettings.readyBadge') : t('aiSettings.notReadyBadge') })
      ]),
      el('div', { className: 'segmented', role: 'group', 'aria-label': t('aiSettings.activeProviderLabel') },
        pd.providers.map((p) =>
          el('button', {
            type: 'button',
            className: 'segmented-btn',
            'aria-pressed': p.isActive ? 'true' : 'false',
            text: p.displayName,
            onClick: () => handleSetActiveProvider(p.providerId)
          })
        )
      ),
      ...pd.providers.map((p) => {
        const draft = localState.configDrafts[p.providerId] || {
          modelId: p.config.modelId,
          temperature: String(p.config.temperature),
          maxOutputTokens: String(p.config.maxOutputTokens)
        };
        const models = localState.discoveredModels[p.providerId] || p.seedModels || [];
        const testRes = localState.testResults[p.providerId];
        return el('div', { className: p.isActive ? 'pack-card is-active' : 'pack-card' }, [
          el('div', { className: 'pack-card-header' }, [
            el('strong', { text: p.displayName }),
            el('span', { className: 'tag-chip mono', text: `${p.credentialStatus}${p.activeCredential ? ` · ${p.activeCredential.keyMask}` : ''}` })
          ]),
          el('div', { className: 'form-grid' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('aiSettings.modelIdLabel') }),
              el('input', {
                id: `model-${p.providerId}`,
                name: 'modelId',
                type: 'text',
                className: 'text-input',
                value: draft.modelId,
                onInput: (e) => { draft.modelId = e.target.value; }
              })
            ]),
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
          models.length > 0
            ? el('div', { className: 'button-row' },
                models.slice(0, 8).map((m) =>
                  el('button', {
                    type: 'button',
                    className: 'tag-chip mono',
                    text: m.id,
                    onClick: () => { draft.modelId = m.id; renderCurrent(); }
                  })
                )
              )
            : null,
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
              text: t('aiSettings.discoverModelsBtn'),
              onClick: () => handleDiscoverModels(p.providerId)
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              disabled: localState.vault.state !== 'unlocked' || !p.config.activeCredentialId,
              text: t('aiSettings.testBtn'),
              onClick: () => handleTestProvider(p.providerId)
            })
          ]),
          testRes
            ? el('div', {
                className: testRes.ok ? 'notice-box mono' : 'error-banner mono',
                text: `${testRes.ok ? 'OK' : 'FAIL'} · ${testRes.status} · ${testRes.latencyMs}ms${testRes.errorCode ? ` · ${testRes.errorCode}` : ''}`
              })
            : null
        ]);
      })
    ]);
  }

  function renderInto(container, refs) {
    containerRef = container;
    savedRefs = refs;
    refs.pageEyebrow.textContent = t('aiSettings.eyebrow');
    refs.pageTitle.textContent = t('aiSettings.title');

    if (!localState.loaded && !localState.loading) {
      refresh();
      return;
    }

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', text: localState.error }) : null,
      el('section', { className: 'panel' }, [
        el('div', { className: 'panel-header' }, [
          el('p', { className: 'body-muted', text: t('aiSettings.desc') }),
          el('button', { type: 'button', className: 'btn btn-secondary', text: t('library.refreshBtn'), onClick: refresh })
        ]),
        el('div', { className: 'notice-box', text: t('aiSettings.securityBoundaryNote') })
      ]),
      localState.vault ? renderVaultSection() : null,
      localState.providersData ? renderProvidersSection() : null
    );
  }

  return {
    render(container, refs) {
      renderInto(container, refs);
    }
  };
}
