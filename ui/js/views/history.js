import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { formatBytes, formatTimestamp, friendlyError } from '../errors.js';
import { getLanguage, t } from '../i18n.js';

/**
 * M7 — History, Secret-Free Export/Re-Import, Local Backup/Restore & Response Previewer View.
 * Strictly renders all imported/generated content via `textContent` (`el()`).
 * Previewer is strictly isolated and never mutates active session history.
 */

export function createHistoryController({ showToast }) {
  const localState = {
    tab: 'export', // 'export' | 'backups' | 'preview'
    loaded: false,
    loading: false,
    error: null,
    sessions: [],
    packs: [],
    backups: [],
    // Export / Import state
    exportScope: 'project',
    exportTargetId: '',
    includePreferences: true,
    importJsonText: '',
    importPreview: null,
    replaceExisting: false,
    // Backup state
    backupLabel: '',
    restorePreview: null,
    restoreReplaceExisting: false,
    confirmDeleteBackupId: null,
    // Response Previewer state
    previewSessionId: '',
    previewMode: 'do',
    previewInput: '',
    previewResult: null,
    previewRunning: false,
    previewAbort: null
  };

  let containerRef = null;
  let savedRefs = null;

  function renderCurrent() {
    if (containerRef && savedRefs) renderInto(containerRef, savedRefs);
  }

  async function loadAll() {
    localState.loading = true;
    localState.error = null;
    try {
      const [sessRes, packRes, bkpRes] = await Promise.all([
        api.listSessions(),
        api.listNarratives(),
        api.listBackups()
      ]);
      localState.sessions = sessRes.sessions || [];
      localState.packs = packRes.packs || [];
      localState.backups = bkpRes.backups || [];
      if (!localState.previewSessionId && localState.sessions.length > 0) {
        localState.previewSessionId = localState.sessions[0].sessionId;
      }
      if (localState.exportScope === 'pack' && !localState.exportTargetId && localState.packs.length > 0) {
        localState.exportTargetId = localState.packs[0].id;
      }
      if (localState.exportScope === 'session' && !localState.exportTargetId && localState.sessions.length > 0) {
        localState.exportTargetId = localState.sessions[0].sessionId;
      }
      localState.loaded = true;
    } catch (err) {
      localState.error = friendlyError(err, 'history.loadError');
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  function downloadJsonFile(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function handleCreateExport() {
    localState.error = null;
    try {
      const payload = {
        scope: localState.exportScope,
        targetId: localState.exportScope === 'project' ? null : (localState.exportTargetId || null),
        includePreferences: localState.includePreferences
      };
      const res = await api.createExport(payload);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      downloadJsonFile(`gargantuan-${localState.exportScope}-${stamp}.json`, res.bundle);
      showToast(t('history.exportCreatedToast'));
    } catch (err) {
      localState.error = friendlyError(err, 'history.exportError');
      renderCurrent();
    }
  }

  async function handlePreviewImport() {
    localState.error = null;
    localState.importPreview = null;
    localState.replaceExisting = false;
    let parsed;
    try {
      parsed = JSON.parse(localState.importJsonText.trim());
    } catch {
      localState.error = t('history.invalidJsonError');
      renderCurrent();
      return;
    }
    try {
      const res = await api.previewExportImport(parsed);
      localState.importPreview = { bundle: parsed, preview: res.preview };
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'history.importPreviewError');
      renderCurrent();
    }
  }

  async function handleConfirmImport() {
    if (!localState.importPreview) return;
    localState.error = null;
    try {
      await api.confirmExportImport({
        bundle: localState.importPreview.bundle,
        confirm: true,
        replaceExisting: localState.replaceExisting
      });
      localState.importPreview = null;
      localState.importJsonText = '';
      localState.replaceExisting = false;
      showToast(t('history.importDoneToast'));
      await loadAll();
    } catch (err) {
      localState.error = friendlyError(err, 'history.importError');
      renderCurrent();
    }
  }

  async function handleCreateBackup() {
    localState.error = null;
    try {
      await api.createBackup({ label: localState.backupLabel.trim() });
      localState.backupLabel = '';
      showToast(t('history.backupCreatedToast'));
      await loadAll();
    } catch (err) {
      localState.error = friendlyError(err, 'history.backupError');
      renderCurrent();
    }
  }

  async function handlePreviewRestore(backupId) {
    localState.error = null;
    localState.restoreReplaceExisting = false;
    try {
      const res = await api.previewBackupRestore(backupId);
      localState.restorePreview = res.preview;
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'history.backupError');
      renderCurrent();
    }
  }

  async function handleConfirmRestore() {
    if (!localState.restorePreview) return;
    localState.error = null;
    try {
      await api.restoreBackup(localState.restorePreview.backupId, {
        confirm: true,
        replaceExisting: localState.restoreReplaceExisting
      });
      localState.restorePreview = null;
      localState.restoreReplaceExisting = false;
      showToast(t('history.restoreDoneToast'));
      await loadAll();
    } catch (err) {
      localState.error = friendlyError(err, 'history.restoreError');
      renderCurrent();
    }
  }

  async function handleDeleteBackup(backupId) {
    localState.error = null;
    try {
      await api.deleteBackup(backupId);
      localState.confirmDeleteBackupId = null;
      if (localState.restorePreview?.backupId === backupId) localState.restorePreview = null;
      showToast(t('history.backupDeletedToast'));
      await loadAll();
    } catch (err) {
      localState.error = friendlyError(err, 'history.backupError');
      renderCurrent();
    }
  }

  async function handleRunPreview() {
    if (!localState.previewSessionId || localState.previewRunning) return;
    if (localState.previewMode !== 'opening' && !localState.previewInput.trim()) {
      localState.error = t('history.previewInputRequired');
      renderCurrent();
      return;
    }
    localState.error = null;
    localState.previewResult = null;
    localState.previewRunning = true;
    const ac = new AbortController();
    localState.previewAbort = ac;
    renderCurrent();
    try {
      const res = await api.previewSessionTurn(
        localState.previewSessionId,
        { mode: localState.previewMode, input: localState.previewInput.trim() },
        { signal: ac.signal }
      );
      localState.previewResult = res.preview;
    } catch (err) {
      localState.error = err.name === 'AbortError' ? t('gameplay.cancelledNotice') : friendlyError(err, 'history.previewError');
    } finally {
      localState.previewRunning = false;
      localState.previewAbort = null;
      renderCurrent();
    }
  }

  function renderExportTab() {
    const scopeOptions = localState.exportScope === 'pack'
      ? localState.packs.map((p) => el('option', { value: p.id, text: `${p.metadata?.title || p.id} (${p.id})`, selected: localState.exportTargetId === p.id ? 'selected' : null }))
      : localState.sessions.map((s) => el('option', { value: s.sessionId, text: `${s.title} (${s.sessionId})`, selected: localState.exportTargetId === s.sessionId ? 'selected' : null }));

    const prev = localState.importPreview?.preview;

    return el('div', { className: 'gameplay-shell' }, [
      el('section', { className: 'panel', id: 'export-panel' }, [
        el('h2', { className: 'section-heading', text: t('history.exportHeading') }),
        el('p', { className: 'body-muted', text: t('history.secretFreeNote') }),
        el('div', { className: 'form-grid' }, [
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('history.scopeLabel') }),
            el('select', {
              id: 'export-scope-select',
              className: 'text-input',
              value: localState.exportScope,
              onChange: (e) => {
                localState.exportScope = e.target.value;
                localState.exportTargetId = localState.exportScope === 'pack'
                  ? (localState.packs[0]?.id || '')
                  : localState.exportScope === 'session'
                    ? (localState.sessions[0]?.sessionId || '')
                    : '';
                renderCurrent();
              }
            }, [
              el('option', { value: 'project', text: t('history.scopeProject'), selected: localState.exportScope === 'project' ? 'selected' : null }),
              el('option', { value: 'pack', text: t('history.scopePack'), selected: localState.exportScope === 'pack' ? 'selected' : null }),
              el('option', { value: 'session', text: t('history.scopeSession'), selected: localState.exportScope === 'session' ? 'selected' : null })
            ])
          ]),
          localState.exportScope !== 'project'
            ? el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('history.targetLabel') }),
                el('select', {
                  id: 'export-target-select',
                  className: 'text-input',
                  value: localState.exportTargetId,
                  onChange: (e) => { localState.exportTargetId = e.target.value; }
                }, scopeOptions)
              ])
            : null
        ]),
        el('label', { className: 'checkbox-row' }, [
          el('input', {
            type: 'checkbox',
            checked: localState.includePreferences,
            onChange: (e) => { localState.includePreferences = e.target.checked; }
          }),
          el('span', { text: t('history.includePrefsLabel') })
        ]),
        el('div', { className: 'button-row' }, [
          el('button', {
            id: 'create-export-btn',
            type: 'button',
            className: 'btn btn-primary',
            text: t('history.downloadExportBtn'),
            onClick: handleCreateExport
          })
        ])
      ]),
      el('section', { className: 'panel', id: 'import-panel' }, [
        el('h2', { className: 'section-heading', text: t('history.importHeading') }),
        el('p', { className: 'body-muted', text: t('history.importDesc') }),
        el('input', {
          type: 'file',
          accept: 'application/json,.json',
          className: 'file-input',
          onChange: async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            localState.importJsonText = await file.text();
            renderCurrent();
          }
        }),
        el('textarea', {
          id: 'import-json-input',
          className: 'text-area mono',
          rows: '5',
          placeholder: t('history.importPlaceholder'),
          value: localState.importJsonText,
          onInput: (e) => { localState.importJsonText = e.target.value; }
        }),
        el('div', { className: 'button-row' }, [
          el('button', {
            id: 'preview-import-btn',
            type: 'button',
            className: 'btn btn-secondary',
            text: t('history.previewImportBtn'),
            onClick: handlePreviewImport
          })
        ]),
        prev
          ? el('div', { className: 'preview-box', id: 'import-preview-box' }, [
              el('strong', { text: prev.valid ? t('history.previewValid') : t('history.previewInvalid') }),
              el('p', {
                className: 'pack-meta',
                text: `${prev.willCreate.length} ${t('history.previewSummaryNew')} · ${prev.conflicts.length} ${t('history.previewSummaryReplace')}`
              }),
              prev.errors.length > 0
                ? el('ul', { className: 'feature-list' }, prev.errors.map((m) => el('li', { text: m })))
                : null,
              prev.warnings.length > 0
                ? el('ul', { className: 'feature-list' }, prev.warnings.map((m) => el('li', { text: m })))
                : null,
              prev.conflicts.length > 0
                ? el('label', { className: 'checkbox-row' }, [
                    el('input', {
                      type: 'checkbox',
                      checked: localState.replaceExisting,
                      onChange: (e) => { localState.replaceExisting = e.target.checked; renderCurrent(); }
                    }),
                    el('span', { text: t('history.replaceConflictsLabel') })
                  ])
                : null,
              el('div', { className: 'button-row' }, [
                el('button', {
                  id: 'confirm-import-btn',
                  type: 'button',
                  className: 'btn btn-primary',
                  disabled: !prev.valid || (prev.conflicts.length > 0 && !localState.replaceExisting),
                  text: t('history.confirmImportBtn'),
                  onClick: handleConfirmImport
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  text: t('library.cancelBtn'),
                  onClick: () => { localState.importPreview = null; renderCurrent(); }
                })
              ])
            ])
          : null
      ])
    ]);
  }

  function renderBackupsTab() {
    const prev = localState.restorePreview;
    return el('div', { className: 'gameplay-shell' }, [
      el('section', { className: 'panel', id: 'backup-create-panel' }, [
        el('h2', { className: 'section-heading', text: t('history.backupsHeading') }),
        el('p', { className: 'body-muted', text: t('history.secretFreeNote') }),
        el('div', { className: 'form-grid' }, [
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('history.backupLabelField') }),
            el('input', {
              id: 'backup-label-input',
              type: 'text',
              className: 'text-input',
              value: localState.backupLabel,
              onInput: (e) => { localState.backupLabel = e.target.value; }
            })
          ])
        ]),
        el('div', { className: 'button-row' }, [
          el('button', {
            id: 'create-backup-btn',
            type: 'button',
            className: 'btn btn-primary',
            text: t('history.createBackupBtn'),
            onClick: handleCreateBackup
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: t('library.refreshBtn'),
            onClick: loadAll
          })
        ])
      ]),
      prev
        ? el('section', { className: 'panel warning-box', id: 'restore-preview-box' }, [
            el('strong', { text: t('history.restorePreviewTitle') }),
            el('p', {
              className: 'pack-meta',
              text: `${prev.willCreate?.length || 0} ${t('history.previewSummaryNew')} · ${prev.conflicts?.length || 0} ${t('history.previewSummaryReplace')}`
            }),
            prev.errors?.length > 0
              ? el('ul', { className: 'feature-list' }, prev.errors.map((m) => el('li', { text: m })))
              : null,
            prev.conflicts?.length > 0
              ? el('label', { className: 'checkbox-row' }, [
                  el('input', {
                    id: 'restore-replace-checkbox',
                    type: 'checkbox',
                    checked: localState.restoreReplaceExisting,
                    onChange: (e) => { localState.restoreReplaceExisting = e.target.checked; renderCurrent(); }
                  }),
                  el('span', { text: t('history.replaceConflictsLabel') })
                ])
              : null,
            el('div', { className: 'button-row' }, [
              el('button', {
                id: 'confirm-restore-btn',
                type: 'button',
                className: 'btn btn-primary',
                disabled: !prev.valid || ((prev.conflicts?.length || 0) > 0 && !localState.restoreReplaceExisting),
                text: t('history.confirmRestoreBtn'),
                onClick: handleConfirmRestore
              }),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('library.cancelBtn'),
                onClick: () => { localState.restorePreview = null; renderCurrent(); }
              })
            ])
          ])
        : null,
      el('section', { className: 'panel', id: 'backups-list-panel' }, [
        localState.backups.length === 0
          ? el('p', { className: 'body-muted', text: t('history.noBackupsYet') })
          : el(
              'ul',
              { className: 'pack-list' },
              localState.backups.map((b) => {
                const confirming = localState.confirmDeleteBackupId === b.backupId;
                return el('li', { className: 'pack-card', id: `backup-card-${b.backupId}` }, [
                  el('div', { className: 'pack-card-header' }, [
                    el('strong', { text: b.label || formatTimestamp(b.createdAt, getLanguage()) }),
                    el('span', { className: 'tag-chip', text: b.corrupt ? t('history.backupCorruptLabel') : `${b.manifest?.entryCount || 0} ${t('history.backupFilesLabel')} · ${formatBytes(b.sizeBytes)}` })
                  ]),
                  el('p', { className: 'pack-meta', text: formatTimestamp(b.createdAt, getLanguage()) }),
                  el('div', { className: 'button-row' }, [
                    el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      text: t('history.previewRestoreBtn'),
                      onClick: () => handlePreviewRestore(b.backupId)
                    }),
                    !confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.deleteBtn'),
                          onClick: () => { localState.confirmDeleteBackupId = b.backupId; renderCurrent(); }
                        })
                      : el('button', {
                          type: 'button',
                          className: 'btn btn-danger-outline',
                          text: t('library.confirmDeleteBtn'),
                          onClick: () => handleDeleteBackup(b.backupId)
                        }),
                    confirming
                      ? el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('library.cancelBtn'),
                          onClick: () => { localState.confirmDeleteBackupId = null; renderCurrent(); }
                        })
                      : null
                  ])
                ]);
              })
            )
      ])
    ]);
  }

  function renderPreviewerTab() {
    const res = localState.previewResult;
    return el('div', { className: 'gameplay-shell' }, [
      el('section', { className: 'panel', id: 'response-previewer-panel' }, [
        el('h2', { className: 'section-heading', text: t('history.previewerHeading') }),
        el('p', { className: 'notice-box', text: t('history.previewIsolationNote') }),
        localState.sessions.length === 0
          ? el('p', { className: 'body-muted', text: t('gameplay.emptySessions') })
          : el('div', { className: 'form-grid' }, [
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('history.previewSessionLabel') }),
                el('select', {
                  id: 'preview-session-select',
                  className: 'text-input',
                  value: localState.previewSessionId,
                  onChange: (e) => { localState.previewSessionId = e.target.value; }
                }, localState.sessions.map((s) =>
                  el('option', { value: s.sessionId, text: s.title, selected: localState.previewSessionId === s.sessionId ? 'selected' : null })
                ))
              ]),
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('history.previewModeLabel') }),
                el('select', {
                  id: 'preview-mode-select',
                  className: 'text-input',
                  value: localState.previewMode,
                  onChange: (e) => { localState.previewMode = e.target.value; }
                }, ['opening', 'say', 'do', 'event', 'freeform'].map((m) =>
                  el('option', { value: m, text: t(`gameplay.mode_${m}`), selected: localState.previewMode === m ? 'selected' : null })
                ))
              ])
            ]),
        el('textarea', {
          id: 'preview-input',
          className: 'text-area',
          rows: '3',
          placeholder: t('history.previewInputPlaceholder'),
          value: localState.previewInput,
          onInput: (e) => { localState.previewInput = e.target.value; }
        }),
        el('div', { className: 'button-row' }, [
          el('button', {
            id: 'run-preview-btn',
            type: 'button',
            className: 'btn btn-primary',
            disabled: localState.previewRunning || localState.sessions.length === 0,
            text: localState.previewRunning ? t('gameplay.generatingLabel') : t('history.runPreviewBtn'),
            onClick: handleRunPreview
          }),
          localState.previewRunning
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('gameplay.cancelBtn'),
                onClick: () => localState.previewAbort?.abort()
              })
            : null
        ])
      ]),
      res
        ? el('section', { className: 'panel turn-card-provisional', id: 'preview-result-panel' }, [
            el('div', { className: 'panel-header' }, [
              el('strong', { text: `${t('history.previewResultTitle')} · ${t(`gameplay.mode_${res.mode}`)}` }),
              el('span', { className: 'tag-chip', text: t('history.previewReadOnlyBadge') })
            ]),
            el('div', { className: 'turn-narration', text: res.narration }),
            Array.isArray(res.dialogue) && res.dialogue.length > 0
              ? el('ul', { className: 'turn-dialogue-list' }, res.dialogue.map((d) =>
                  el('li', { className: 'turn-dialogue-item' }, [
                    el('strong', { text: d.speaker }),
                    d.tone ? el('span', { className: 'field-hint', text: ` (${d.tone})` }) : null,
                    el('span', { text: `: “${d.line}”` })
                  ])
                ))
              : null,
            el('div', { className: 'inspector-block' }, [
              el('span', { className: 'info-label', text: t('history.proposedDeltaLabel') }),
              el('pre', { className: 'code-preview mono', text: JSON.stringify(res.proposedStateDelta || {}, null, 2) })
            ]),
            res.significantEvents?.length > 0
              ? el('div', { className: 'inspector-block' }, [
                  el('span', { className: 'info-label', text: t('history.significantEventsLabel') }),
                  el('ul', { className: 'feature-list' }, res.significantEvents.map((ev) => el('li', { text: ev })))
                ])
              : null,
            res.warnings?.length > 0
              ? el('div', { className: 'notice-box warning-box' }, res.warnings.map((w) => el('span', { text: w })))
              : null,
            el('p', {
              className: 'field-hint',
              text: `${res.providerMeta?.providerId || '—'} · ${res.providerMeta?.modelId || '—'}`
            })
          ])
        : null
    ]);
  }

  function renderInto(container, refs) {
    containerRef = container;
    savedRefs = refs;
    refs.pageEyebrow.textContent = t('history.eyebrow');
    refs.pageTitle.textContent = t('history.title');

    if (!localState.loaded && !localState.loading) {
      loadAll();
      return;
    }

    const tabs = el('div', { className: 'editorial-tabs', role: 'tablist', 'aria-label': t('history.title') }, [
      el('button', {
        id: 'history-tab-export',
        type: 'button',
        role: 'tab',
        className: 'editorial-tab',
        'aria-selected': localState.tab === 'export' ? 'true' : 'false',
        text: t('history.tabExport'),
        onClick: () => { localState.tab = 'export'; renderCurrent(); }
      }),
      el('button', {
        id: 'history-tab-backups',
        type: 'button',
        role: 'tab',
        className: 'editorial-tab',
        'aria-selected': localState.tab === 'backups' ? 'true' : 'false',
        text: t('history.tabBackups'),
        onClick: () => { localState.tab = 'backups'; renderCurrent(); }
      }),
      el('button', {
        id: 'history-tab-preview',
        type: 'button',
        role: 'tab',
        className: 'editorial-tab',
        'aria-selected': localState.tab === 'preview' ? 'true' : 'false',
        text: t('history.tabPreview'),
        onClick: () => { localState.tab = 'preview'; renderCurrent(); }
      })
    ]);

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', role: 'alert', text: localState.error }) : null,
      tabs,
      el('div', { role: 'tabpanel' }, [
        localState.tab === 'export'
          ? renderExportTab()
          : localState.tab === 'backups'
            ? renderBackupsTab()
            : renderPreviewerTab()
      ])
    );
  }

  return {
    render(container, refs) {
      renderInto(container, refs);
    }
  };
}
