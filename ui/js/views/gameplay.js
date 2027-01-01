import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { t } from '../i18n.js';

/**
 * M5.3 — Reading-First Interactive Gameplay & Session Resume View.
 * Strictly renders all narrative/player text via `textContent` (`el()`).
 * Preserves player input and idempotencyKey across recoverable errors for safe retry.
 */

const COMPOSER_MODES = ['say', 'do', 'event', 'freeform'];

function makeIdempotencyKey(prefix = 'turn') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createGameplayController({ showToast }) {
  const localState = {
    loading: false,
    loaded: false,
    error: null,
    sessions: [],
    corruptSessions: [],
    activeSessionId: null,
    sessionData: null, // { session, metadata, state, turns, totalTurns, summaries, warnings }
    confirmDeleteId: null,
    // Opening controls
    customOpeningOpen: false,
    customOpeningText: '',
    // Composer controls
    mode: 'do',
    inputText: '',
    pendingIdempotencyKey: null,
    failedRetryAvailable: false,
    submitting: false,
    summarizing: false,
    activeAbort: null,
    // Drawer & manual state correction
    drawerOpen: false,
    editingState: false,
    editLocation: '',
    editScene: '',
    editTimeline: '',
    editReason: ''
  };

  let containerRef = null;
  let savedRefs = null;

  function renderCurrent() {
    if (containerRef && savedRefs) renderInto(containerRef, savedRefs);
  }

  async function refreshList() {
    localState.loading = true;
    localState.error = null;
    renderCurrent();
    try {
      const res = await api.listSessions();
      localState.sessions = res.sessions || [];
      localState.corruptSessions = res.corruptSessions || [];
      localState.loaded = true;
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  async function openSession(sessionId) {
    localState.activeSessionId = sessionId;
    localState.loading = true;
    localState.error = null;
    localState.failedRetryAvailable = false;
    localState.pendingIdempotencyKey = null;
    localState.editingState = false;
    renderCurrent();
    try {
      const res = await api.getSession(sessionId, { offset: 0, limit: 200 });
      localState.sessionData = res;
      localState.loaded = true;
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
      localState.sessionData = null;
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  function closeSessionToList() {
    localState.activeSessionId = null;
    localState.sessionData = null;
    localState.drawerOpen = false;
    localState.editingState = false;
    localState.error = null;
    refreshList();
  }

  async function handleGenerateOpening(useCustom = false) {
    if (!localState.activeSessionId || localState.submitting) return;
    localState.error = null;
    localState.submitting = true;
    const ac = new AbortController();
    localState.activeAbort = ac;
    renderCurrent();
    try {
      const payload = useCustom ? { customOpening: localState.customOpeningText.trim() } : {};
      await api.generateSessionOpening(localState.activeSessionId, payload, { signal: ac.signal });
      localState.customOpeningOpen = false;
      localState.customOpeningText = '';
      showToast(t('gameplay.openingReadyToast'));
      await openSession(localState.activeSessionId);
    } catch (err) {
      localState.error = err.name === 'AbortError' ? t('gameplay.cancelledNotice') : (err.message || t('gameplay.turnError'));
    } finally {
      localState.submitting = false;
      localState.activeAbort = null;
      renderCurrent();
    }
  }

  async function handleSubmitTurn({ isRetry = false } = {}) {
    if (!localState.activeSessionId || localState.submitting) return;
    const text = localState.inputText.trim();
    if (!text) return;

    const idemKey = (isRetry && localState.pendingIdempotencyKey)
      ? localState.pendingIdempotencyKey
      : (localState.pendingIdempotencyKey || makeIdempotencyKey('turn'));
    localState.pendingIdempotencyKey = idemKey;
    localState.error = null;
    localState.submitting = true;
    const ac = new AbortController();
    localState.activeAbort = ac;
    renderCurrent();

    try {
      await api.submitSessionTurn(
        localState.activeSessionId,
        {
          mode: localState.mode,
          input: text,
          idempotencyKey: idemKey,
          expectedLastSeq: localState.sessionData?.metadata?.lastSeq ?? undefined
        },
        { signal: ac.signal }
      );
      // Clear input ONLY after confirmed persistence!
      localState.inputText = '';
      localState.pendingIdempotencyKey = null;
      localState.failedRetryAvailable = false;
      await openSession(localState.activeSessionId);
    } catch (err) {
      // Preserve player input & idempotency key for safe retry!
      localState.failedRetryAvailable = true;
      localState.error = err.name === 'AbortError' ? t('gameplay.cancelledNotice') : (err.message || t('gameplay.turnError'));
    } finally {
      localState.submitting = false;
      localState.activeAbort = null;
      renderCurrent();
    }
  }

  async function handleRegenerateLast() {
    if (!localState.activeSessionId || localState.submitting) return;
    localState.error = null;
    localState.submitting = true;
    const ac = new AbortController();
    localState.activeAbort = ac;
    renderCurrent();
    try {
      const regenKey = makeIdempotencyKey('regen');
      const res = await api.regenerateLastTurn(
        localState.activeSessionId,
        {
          idempotencyKey: regenKey,
          expectedLastSeq: localState.sessionData?.metadata?.lastSeq ?? undefined
        },
        { signal: ac.signal }
      );
      showToast(
        Array.isArray(res.invalidatedSummaryIds) && res.invalidatedSummaryIds.length > 0
          ? t('gameplay.regeneratedSummaryInvalidatedToast')
          : t('gameplay.regeneratedToast')
      );
      await openSession(localState.activeSessionId);
    } catch (err) {
      localState.error = err.name === 'AbortError' ? t('gameplay.cancelledNotice') : (err.message || t('gameplay.turnError'));
    } finally {
      localState.submitting = false;
      localState.activeAbort = null;
      renderCurrent();
    }
  }

  async function handleSummarize() {
    if (!localState.activeSessionId || localState.summarizing) return;
    localState.error = null;
    localState.summarizing = true;
    renderCurrent();
    try {
      const res = await api.summarizeSession(localState.activeSessionId, { keepRecentTurns: 2 });
      showToast(res.skipped ? t('gameplay.summaryUpToDateToast') : t('gameplay.summaryCreatedToast'));
      await openSession(localState.activeSessionId);
    } catch (err) {
      localState.error = err.message || t('gameplay.summaryError');
    } finally {
      localState.summarizing = false;
      renderCurrent();
    }
  }

  async function handleToggleAutoSummarize(enabled) {
    if (!localState.activeSessionId) return;
    try {
      await api.updateSession(localState.activeSessionId, { autoSummarize: Boolean(enabled) });
      await openSession(localState.activeSessionId);
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
      renderCurrent();
    }
  }

  async function handleStatusChange(sessionId, status) {
    localState.error = null;
    try {
      await api.updateSession(sessionId, { status });
      showToast(t('gameplay.statusUpdatedToast'));
      if (localState.activeSessionId === sessionId) {
        await openSession(sessionId);
      } else {
        await refreshList();
      }
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
      renderCurrent();
    }
  }

  async function handleSaveStateCorrection() {
    if (!localState.activeSessionId) return;
    localState.error = null;
    try {
      await api.updateSession(localState.activeSessionId, {
        stateCorrection: {
          currentLocation: localState.editLocation.trim() || undefined,
          currentScene: localState.editScene.trim() || undefined,
          timelineLabel: localState.editTimeline.trim() || undefined
        },
        correctionReason: localState.editReason.trim() || 'Manual player edit.'
      });
      localState.editingState = false;
      localState.editReason = '';
      showToast(t('gameplay.stateSavedToast'));
      await openSession(localState.activeSessionId);
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
      renderCurrent();
    }
  }

  async function handleDeleteSession(sessionId) {
    localState.error = null;
    try {
      await api.deleteSession(sessionId);
      localState.confirmDeleteId = null;
      showToast(t('gameplay.deletedToast'));
      if (localState.activeSessionId === sessionId) {
        closeSessionToList();
      } else {
        await refreshList();
      }
    } catch (err) {
      localState.error = err.message || t('gameplay.loadError');
      renderCurrent();
    }
  }

  function renderTurnCard(turn) {
    const modeClass = `turn-mode-${turn.mode || 'do'}`;
    const modeLabel = t(`gameplay.mode_${turn.mode || 'do'}`);
    return el('article', { className: `turn-card ${modeClass}`, id: `turn-${turn.turnId}` }, [
      el('div', { className: 'turn-header' }, [
        el('span', { className: 'turn-mode-tag mono', text: `#${turn.seq} · ${modeLabel}` }),
        turn.parseMode === 'prose_fallback'
          ? el('span', { className: 'tag-chip mono', text: t('gameplay.proseFallbackTag') })
          : null
      ]),
      turn.playerInput
        ? el('p', { className: 'turn-player-input', text: turn.playerInput })
        : null,
      el('div', { className: 'turn-narration', text: turn.narration }),
      Array.isArray(turn.dialogue) && turn.dialogue.length > 0
        ? el(
            'ul',
            { className: 'turn-dialogue-list' },
            turn.dialogue.map((d) =>
              el('li', { className: 'turn-dialogue-item' }, [
                el('strong', { text: d.speaker }),
                d.tone ? el('span', { className: 'field-hint', text: ` (${d.tone})` }) : null,
                el('span', { text: `: “${d.line}”` })
              ])
            )
          )
        : null,
      Array.isArray(turn.warnings) && turn.warnings.length > 0
        ? el('div', { className: 'field-hint mono', text: turn.warnings.join(' · ') })
        : null
    ]);
  }

  function renderStateDrawer(sd) {
    const st = sd.state;
    const meta = sd.metadata;
    const base = sd.session;
    const latestSummary = sd.summaries && sd.summaries.length > 0 ? sd.summaries[sd.summaries.length - 1] : null;

    const listBlock = (label, items) => {
      if (!Array.isArray(items) || items.length === 0) return null;
      return el('div', { className: 'inspector-block' }, [
        el('span', { className: 'info-label', text: label }),
        el('ul', { className: 'feature-list' }, items.map((i) => el('li', { text: i })))
      ]);
    };

    return el('aside', { className: 'panel state-drawer', id: 'story-state-drawer' }, [
      el('div', { className: 'panel-header' }, [
        el('h3', { className: 'inspector-heading', text: t('gameplay.stateDrawerTitle') }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: localState.editingState ? t('library.cancelBtn') : t('gameplay.editStateBtn'),
          onClick: () => {
            if (!localState.editingState) {
              localState.editLocation = st.currentLocation || '';
              localState.editScene = st.currentScene || '';
              localState.editTimeline = st.timelineLabel || '';
            }
            localState.editingState = !localState.editingState;
            renderCurrent();
          }
        })
      ]),
      localState.editingState
        ? el('div', { className: 'preview-box' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('gameplay.stateLocation') }),
              el('input', {
                type: 'text',
                className: 'text-input',
                value: localState.editLocation,
                onInput: (e) => { localState.editLocation = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('gameplay.stateTimeline') }),
              el('input', {
                type: 'text',
                className: 'text-input',
                value: localState.editTimeline,
                onInput: (e) => { localState.editTimeline = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('gameplay.stateScene') }),
              el('textarea', {
                className: 'text-area',
                rows: '2',
                value: localState.editScene,
                onInput: (e) => { localState.editScene = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('gameplay.editReasonLabel') }),
              el('input', {
                type: 'text',
                className: 'text-input',
                value: localState.editReason,
                onInput: (e) => { localState.editReason = e.target.value; }
              })
            ]),
            el('div', { className: 'button-row' }, [
              el('button', { type: 'button', className: 'btn btn-primary', text: t('gameplay.saveStateBtn'), onClick: handleSaveStateCorrection })
            ])
          ])
        : el('div', { className: 'info-grid' }, [
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('gameplay.stateLocation') }),
              el('span', { className: 'info-value', text: st.currentLocation || '—' })
            ]),
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('gameplay.stateTimeline') }),
              el('span', { className: 'info-value', text: st.timelineLabel || '—' })
            ]),
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('gameplay.statePresent') }),
              el('span', { className: 'info-value', text: (st.presentCharacters || []).join(', ') || '—' })
            ])
          ]),
      st.currentScene
        ? el('div', { className: 'inspector-block' }, [
            el('span', { className: 'info-label', text: t('gameplay.stateScene') }),
            el('p', { className: 'body-muted', text: st.currentScene })
          ])
        : null,
      listBlock(t('gameplay.stateObjectives'), st.activeObjectives),
      listBlock(t('gameplay.stateEvents'), st.unresolvedEvents),
      listBlock(t('gameplay.stateConditions'), st.temporaryConditions),
      st.characterKnowledgeDelta && st.characterKnowledgeDelta.length > 0
        ? listBlock(
            t('gameplay.stateKnowledge'),
            st.characterKnowledgeDelta.map((k) => `${k.characterName}: ${k.statement}`)
          )
        : null,
      el('div', { className: 'inspector-block' }, [
        el('div', { className: 'panel-header' }, [
          el('span', { className: 'info-label', text: t('gameplay.summaryHeading') }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            disabled: localState.summarizing || sd.totalTurns === 0,
            text: localState.summarizing ? t('gameplay.summarizingLabel') : t('gameplay.summarizeBtn'),
            onClick: handleSummarize
          })
        ]),
        el('label', { className: 'checkbox-row' }, [
          el('input', {
            id: 'auto-summarize-toggle',
            type: 'checkbox',
            checked: Boolean(meta.autoSummarize),
            onChange: (e) => handleToggleAutoSummarize(e.target.checked)
          }),
          el('span', { text: t('gameplay.autoSummarizeLabel') })
        ]),
        latestSummary
          ? el('div', { className: 'notice-box' }, [
              el('span', { className: 'field-hint mono', text: `seq ${latestSummary.coveredSeqRange.startSeq}–${latestSummary.coveredSeqRange.endSeq}` }),
              el('p', { className: 'body-muted', text: latestSummary.rollingSummary })
            ])
          : el('p', {
              className: 'field-hint',
              text: (sd.invalidatedSummariesCount || 0) > 0
                ? t('gameplay.summaryInvalidatedNotice')
                : t('gameplay.noSummaryYet')
            })
      ]),
      el('div', { className: 'inspector-block field-hint mono' }, [
        el('span', {
          text: `${base.source.packTitle} v${base.source.packVersion} · ${base.frozenCharacter.displayName} · excerpts:${base.frozenExcerpts.length} · baseline:${base.baselineHash.slice(0, 10)}`
        })
      ])
    ]);
  }

  function renderSessionView() {
    const sd = localState.sessionData;
    const meta = sd.metadata;
    const archived = meta.status === 'archived';

    return el('div', { className: 'gameplay-shell' }, [
      el('section', { className: 'panel gameplay-topbar' }, [
        el('div', { className: 'panel-header' }, [
          el('div', { className: 'button-row' }, [
            el('button', { type: 'button', className: 'btn btn-secondary', text: t('gameplay.backToListBtn'), onClick: closeSessionToList }),
            el('strong', { text: meta.title }),
            el('span', { className: meta.status === 'active' ? 'active-badge' : 'tag-chip mono', text: meta.status })
          ]),
          el('div', { className: 'button-row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              id: 'toggle-state-drawer-btn',
              text: localState.drawerOpen ? t('gameplay.hideStateBtn') : t('gameplay.showStateBtn'),
              onClick: () => { localState.drawerOpen = !localState.drawerOpen; renderCurrent(); }
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              text: archived ? t('gameplay.reopenBtn') : t('gameplay.archiveBtn'),
              onClick: () => handleStatusChange(meta.sessionId, archived ? 'active' : 'archived')
            })
          ])
        ])
      ]),
      localState.drawerOpen ? renderStateDrawer(sd) : null,
      el('section', { className: 'turn-feed', id: 'turn-feed' }, [
        sd.turns.length === 0
          ? el('div', { className: 'panel' }, [
              el('p', { className: 'prose-lead', text: t('gameplay.openingPromptText') }),
              el('div', { className: 'button-row' }, [
                el('button', {
                  id: 'generate-opening-btn',
                  type: 'button',
                  className: 'btn btn-primary',
                  disabled: localState.submitting || archived,
                  text: localState.submitting ? t('gameplay.generatingLabel') : t('gameplay.generateOpeningBtn'),
                  onClick: () => handleGenerateOpening(false)
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  disabled: localState.submitting || archived,
                  text: t('gameplay.customOpeningToggle'),
                  onClick: () => { localState.customOpeningOpen = !localState.customOpeningOpen; renderCurrent(); }
                }),
                localState.submitting
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      text: t('library.cancelBtn'),
                      onClick: () => localState.activeAbort?.abort()
                    })
                  : null
              ]),
              localState.customOpeningOpen
                ? el('div', { className: 'preview-box' }, [
                    el('textarea', {
                      id: 'custom-opening-input',
                      className: 'text-area',
                      rows: '4',
                      placeholder: t('gameplay.customOpeningPlaceholder'),
                      value: localState.customOpeningText,
                      onInput: (e) => {
                        localState.customOpeningText = e.target.value;
                        const btn = containerRef?.querySelector('#save-custom-opening-btn');
                        if (btn) btn.disabled = localState.submitting || !localState.customOpeningText.trim();
                      }
                    }),
                    el('div', { className: 'button-row' }, [
                      el('button', {
                        id: 'save-custom-opening-btn',
                        type: 'button',
                        className: 'btn btn-primary',
                        disabled: localState.submitting || !localState.customOpeningText.trim(),
                        text: t('gameplay.saveCustomOpeningBtn'),
                        onClick: () => handleGenerateOpening(true)
                      })
                    ])
                  ])
                : null
            ])
          : null,
        ...sd.turns.map(renderTurnCard)
      ]),
      sd.turns.length > 0
        ? el('section', { className: 'panel composer-box', id: 'turn-composer' }, [
            el('div', { className: 'segmented', role: 'group', 'aria-label': t('gameplay.modeGroupAria') },
              COMPOSER_MODES.map((m) =>
                el('button', {
                  id: `mode-btn-${m}`,
                  type: 'button',
                  className: 'segmented-btn',
                  'aria-pressed': localState.mode === m ? 'true' : 'false',
                  text: t(`gameplay.mode_${m}`),
                  onClick: () => { localState.mode = m; renderCurrent(); }
                })
              )
            ),
            el('p', { className: 'field-hint', text: t(`gameplay.modeHint_${localState.mode}`) }),
            el('textarea', {
              id: 'turn-input',
              name: 'playerInput',
              className: 'text-area',
              rows: '3',
              disabled: archived || localState.submitting,
              placeholder: t(`gameplay.placeholder_${localState.mode}`),
              value: localState.inputText,
              onInput: (e) => {
                localState.inputText = e.target.value;
                localState.failedRetryAvailable = false;
                const btn = containerRef?.querySelector('#submit-turn-btn');
                const archivedNow = localState.sessionData?.metadata?.status === 'archived';
                if (btn) btn.disabled = archivedNow || localState.submitting || !localState.inputText.trim();
                const retryBtn = containerRef?.querySelector('#retry-turn-btn');
                if (retryBtn) retryBtn.hidden = true;
              },
              onKeydown: (e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  handleSubmitTurn();
                }
              }
            }),
            el('div', { className: 'button-row' }, [
              el('button', {
                id: 'submit-turn-btn',
                type: 'button',
                className: 'btn btn-primary',
                disabled: archived || localState.submitting || !localState.inputText.trim(),
                text: localState.submitting ? t('gameplay.generatingLabel') : t('gameplay.sendTurnBtn'),
                onClick: () => handleSubmitTurn()
              }),
              localState.failedRetryAvailable
                ? el('button', {
                    id: 'retry-turn-btn',
                    type: 'button',
                    className: 'btn btn-secondary',
                    disabled: localState.submitting,
                    text: t('gameplay.retryBtn'),
                    onClick: () => handleSubmitTurn({ isRetry: true })
                  })
                : null,
              localState.submitting
                ? el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    text: t('library.cancelBtn'),
                    onClick: () => localState.activeAbort?.abort()
                  })
                : null,
              el('button', {
                id: 'regenerate-turn-btn',
                type: 'button',
                className: 'btn btn-secondary',
                disabled: archived || localState.submitting,
                text: t('gameplay.regenerateBtn'),
                onClick: handleRegenerateLast
              })
            ])
          ])
        : null
    ]);
  }

  function renderSessionList() {
    return el('section', { className: 'panel', id: 'sessions-list-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('div', {}, [
          el('h2', { className: 'section-heading', text: t('gameplay.sessionsHeading') }),
          el('p', { className: 'body-muted', text: t('gameplay.desc') })
        ]),
        el('div', { className: 'button-row' }, [
          el('a', { href: '#new-session', className: 'btn btn-primary btn-link', text: t('gameplay.newStoryLink') }),
          el('button', { type: 'button', className: 'btn btn-secondary', text: t('library.refreshBtn'), onClick: refreshList })
        ])
      ]),
      localState.sessions.length === 0
        ? el('p', { className: 'body-muted', text: t('gameplay.emptySessions') })
        : el(
            'ul',
            { className: 'pack-list' },
            localState.sessions.map((s) => {
              const confirming = localState.confirmDeleteId === s.sessionId;
              return el('li', { className: 'pack-card', id: `session-card-${s.sessionId}` }, [
                el('div', { className: 'pack-card-header' }, [
                  el('strong', { className: 'pack-title', text: s.title }),
                  el('span', { className: s.status === 'active' ? 'active-badge' : 'tag-chip mono', text: `${s.status} · ${s.turnCount} turns` })
                ]),
                el('p', { className: 'pack-meta mono', text: `${s.packTitle} · ${s.characterDisplayName} · ${s.language.toUpperCase()}` }),
                el('div', { className: 'button-row' }, [
                  el('button', {
                    type: 'button',
                    className: 'btn btn-primary',
                    text: s.turnCount > 0 ? t('gameplay.resumeBtn') : t('gameplay.openBtn'),
                    onClick: () => openSession(s.sessionId)
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    text: s.status === 'archived' ? t('gameplay.reopenBtn') : t('gameplay.archiveBtn'),
                    onClick: () => handleStatusChange(s.sessionId, s.status === 'archived' ? 'active' : 'archived')
                  }),
                  !confirming
                    ? el('button', {
                        type: 'button',
                        className: 'btn btn-danger-outline',
                        text: t('library.deleteBtn'),
                        onClick: () => { localState.confirmDeleteId = s.sessionId; renderCurrent(); }
                      })
                    : el('button', {
                        type: 'button',
                        className: 'btn btn-danger-outline',
                        text: t('library.confirmDeleteBtn'),
                        onClick: () => handleDeleteSession(s.sessionId)
                      }),
                  confirming
                    ? el('button', {
                        type: 'button',
                        className: 'btn btn-secondary',
                        text: t('library.cancelBtn'),
                        onClick: () => { localState.confirmDeleteId = null; renderCurrent(); }
                      })
                    : null
                ])
              ]);
            })
          )
    ]);
  }

  function renderInto(container, refs) {
    containerRef = container;
    savedRefs = refs;
    refs.pageEyebrow.textContent = t('gameplay.eyebrow');
    refs.pageTitle.textContent = t('gameplay.title');

    if (!localState.loaded && !localState.loading) {
      if (localState.activeSessionId) openSession(localState.activeSessionId);
      else refreshList();
      return;
    }

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', text: localState.error }) : null,
      localState.activeSessionId && localState.sessionData
        ? renderSessionView()
        : renderSessionList()
    );
  }

  return {
    openSessionById(sessionId) {
      localState.activeSessionId = sessionId;
      localState.loaded = false;
    },
    render(container, refs) {
      renderInto(container, refs);
    }
  };
}
