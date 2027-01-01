import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { friendlyError } from '../errors.js';
import { getLanguage, t } from '../i18n.js';

/**
 * M3 — New Session Initialization & Character Integration View.
 * Stops honestly at SessionInitDraft (gameplay turns belong to M5).
 * All imported/user narrative content is rendered strictly via textContent.
 */

export function createNewSessionController({ showToast, onOpenSession }) {
  const localState = {
    loading: false,
    loaded: false,
    error: null,
    activePack: null,
    candidates: [],
    identityResolution: { matches: [], conflicts: [], hasUnresolved: false },
    timelineReferences: [],
    integrations: [],
    drafts: [],
    providerConfigured: false,
    selectedCharId: null,
    prepared: null,
    openingAnchor: '',
    // Custom character form
    newCharName: '',
    newCharRole: '',
    newCharAliases: '',
    newCharPersonality: '',
    newCharBackground: '',
    // Manual integration form
    manualStartingPosition: '',
    manualRelationship: '',
    manualSituation: '',
    manualImmediateContext: '',
    // Warning ack checkboxes by integrationId -> Set(codes)
    ackedWarnings: new Map(),
    // Inline manual revision form
    revisingId: null,
    reviseReason: '',
    reviseStartingPosition: '',
    reviseRelationship: '',
    reviseSituation: '',
    reviseImmediateContext: '',
    // M4 AI Generation state
    generating: false,
    activeAbort: null,
    aiFeedback: '',
    confirmLegacyBaseline: false,
    submitting: false
  };

  let containerRef = null;
  let savedRefs = null;

  function renderCurrent() {
    if (containerRef && savedRefs) renderInto(containerRef, savedRefs);
  }

  async function refresh() {
    localState.loading = true;
    localState.error = null;
    renderCurrent();
    try {
      const list = await api.listNarratives();
      const active = (list.packs || []).find((p) => p.id === list.activePackId) || null;
      localState.activePack = active;
      if (active) {
        const [discRes, intgsRes] = await Promise.allSettled([
          api.discoverCharacters(active.id),
          api.listIntegrations(active.id)
        ]);
        if (discRes.status === 'fulfilled') {
          const disc = discRes.value;
          localState.candidates = disc.candidates || [];
          localState.identityResolution = disc.identityResolution || { matches: [], conflicts: [], hasUnresolved: false };
          localState.timelineReferences = disc.timelineReferences || [];
          localState.providerConfigured = Boolean(disc.providerConfigured);
        } else {
          localState.candidates = [];
          localState.identityResolution = { matches: [], conflicts: [], hasUnresolved: false };
          localState.timelineReferences = [];
          localState.error = t('newSession.discoveryUnavailableWarning');
        }
        if (intgsRes.status === 'fulfilled') {
          const intgs = intgsRes.value;
          localState.integrations = intgs.integrations || [];
          localState.drafts = intgs.drafts || [];
        } else {
          localState.integrations = [];
          localState.drafts = [];
        }
        if (localState.selectedCharId && !localState.candidates.some((c) => c.character.id === localState.selectedCharId)) {
          localState.selectedCharId = null;
          localState.prepared = null;
        }
      } else {
        localState.candidates = [];
        localState.integrations = [];
        localState.drafts = [];
      }
      localState.loaded = true;
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.loadError');
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  async function quickStartCharacter(cand) {
    if (!localState.activePack || !cand || localState.submitting) return;
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      const packId = localState.activePack.id;
      const charId = cand.character.id;
      const existingApproved = localState.integrations.find((i) => i.characterId === charId && i.state === 'approved');
      let sessionRes;
      if (existingApproved) {
        sessionRes = await api.createSession({ packId, characterId: charId, approvedIntegrationId: existingApproved.id, language: getLanguage() });
      } else if (cand.candidateType === 'legacy_character') {
        sessionRes = await api.createSession({ packId, characterId: charId, confirmLegacyBaseline: true, language: getLanguage() });
      } else {
        const worldTitle = localState.activePack.title || packId;
        const createdIntg = await api.createManualIntegration(packId, {
          characterId: charId,
          language: getLanguage(),
          openingAnchor: localState.openingAnchor.trim() || null,
          output: {
            startingPosition: worldTitle,
            narrativeRelationship: `${cand.character.identity.displayName} enters the story in ${worldTitle}.`,
            initialSituation: cand.character.profile?.background || `${cand.character.identity.displayName} begins a new journey in ${worldTitle}.`,
            immediateContext: 'Opening scene.'
          }
        });
        await api.decideIntegration(packId, createdIntg.integration.id, {
          decision: 'approved',
          acknowledgedWarnings: (createdIntg.integration.validation?.findings || [])
            .filter((f) => f.severity === 'warning')
            .map((f) => f.code)
        });
        sessionRes = await api.createSession({ packId, characterId: charId, approvedIntegrationId: createdIntg.integration.id, language: getLanguage() });
      }
      showToast(t('newSession.storyCreatedToast'));
      if (typeof onOpenSession === 'function') {
        onOpenSession(sessionRes.session.sessionId);
      }
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.draftError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleCreateCharacter({ startImmediately = false } = {}) {
    if (!localState.activePack) return;
    if (!localState.newCharName.trim()) {
      localState.error = t('newSession.charNameRequired');
      renderCurrent();
      return;
    }
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      const res = await api.createCharacter(localState.activePack.id, {
        displayName: localState.newCharName.trim(),
        role: localState.newCharRole.trim(),
        aliases: localState.newCharAliases.trim() ? localState.newCharAliases.split(',').map((s) => s.trim()).filter(Boolean) : [],
        personality: localState.newCharPersonality.trim(),
        background: localState.newCharBackground.trim()
      });
      localState.selectedCharId = res.character.id;
      localState.newCharName = '';
      localState.newCharRole = '';
      localState.newCharAliases = '';
      localState.newCharPersonality = '';
      localState.newCharBackground = '';
      if (startImmediately) {
        const cand = { candidateType: 'user_character', character: res.character };
        localState.submitting = false;
        await quickStartCharacter(cand);
        return;
      }
      showToast(t('newSession.charCreatedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.charCreateError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleResolve(match, action) {
    if (!localState.activePack) return;
    localState.error = null;
    try {
      await api.resolveCharacterIdentity(localState.activePack.id, {
        action,
        candidateIds: match.candidateIds,
        confirmed: true
      });
      showToast(t('newSession.resolvedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.resolveError');
      renderCurrent();
    }
  }

  async function handlePrepare() {
    if (!localState.activePack || !localState.selectedCharId) return;
    localState.error = null;
    try {
      localState.prepared = await api.prepareIntegration(localState.activePack.id, {
        characterId: localState.selectedCharId,
        language: getLanguage(),
        openingAnchor: localState.openingAnchor.trim() || null
      });
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.prepareError');
      renderCurrent();
    }
  }

  async function handleAiGenerate() {
    if (!localState.activePack || !localState.selectedCharId) return;
    localState.error = null;
    localState.generating = true;
    const ac = new AbortController();
    localState.activeAbort = ac;
    renderCurrent();
    try {
      await api.generateIntegration(
        localState.activePack.id,
        {
          characterId: localState.selectedCharId,
          language: getLanguage(),
          openingAnchor: localState.openingAnchor.trim() || null,
          revisionFeedback: localState.aiFeedback.trim()
        },
        { signal: ac.signal }
      );
      localState.aiFeedback = '';
      showToast(t('newSession.aiGeneratedToast'));
      await refresh();
    } catch (err) {
      localState.error = err.name === 'AbortError' ? t('newSession.aiCancelledNotice') : friendlyError(err, 'newSession.aiGenerateError');
    } finally {
      localState.generating = false;
      localState.activeAbort = null;
      renderCurrent();
    }
  }

  function handleCancelAiGenerate() {
    if (localState.activeAbort) {
      localState.activeAbort.abort();
    }
  }

  async function handleAiRevise(integration) {
    if (!localState.activePack) return;
    localState.error = null;
    localState.generating = true;
    const ac = new AbortController();
    localState.activeAbort = ac;
    renderCurrent();
    try {
      await api.reviseIntegrationWithOptions(
        localState.activePack.id,
        integration.id,
        { revisionReason: localState.reviseReason.trim() },
        { signal: ac.signal }
      );
      localState.revisingId = null;
      localState.reviseReason = '';
      showToast(t('newSession.revisionSavedToast'));
      await refresh();
    } catch (err) {
      localState.error = err.name === 'AbortError' ? t('newSession.aiCancelledNotice') : friendlyError(err, 'newSession.revisionError');
    } finally {
      localState.generating = false;
      localState.activeAbort = null;
      renderCurrent();
    }
  }

  async function handleManualSubmit() {
    if (!localState.activePack || !localState.selectedCharId) return;
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.createManualIntegration(localState.activePack.id, {
        characterId: localState.selectedCharId,
        language: getLanguage(),
        openingAnchor: localState.openingAnchor.trim() || null,
        output: {
          startingPosition: localState.manualStartingPosition,
          narrativeRelationship: localState.manualRelationship,
          initialSituation: localState.manualSituation,
          immediateContext: localState.manualImmediateContext
        }
      });
      localState.manualStartingPosition = '';
      localState.manualRelationship = '';
      localState.manualSituation = '';
      localState.manualImmediateContext = '';
      showToast(t('newSession.manualSavedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.manualSaveError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleReviseSubmit(integration) {
    if (!localState.activePack) return;
    localState.error = null;
    localState.submitting = true;
    renderCurrent();
    try {
      await api.reviseIntegration(localState.activePack.id, integration.id, {
        revisionReason: localState.reviseReason.trim(),
        output: {
          startingPosition: localState.reviseStartingPosition,
          narrativeRelationship: localState.reviseRelationship,
          initialSituation: localState.reviseSituation,
          immediateContext: localState.reviseImmediateContext
        }
      });
      localState.revisingId = null;
      localState.reviseReason = '';
      localState.reviseStartingPosition = '';
      localState.reviseRelationship = '';
      localState.reviseSituation = '';
      localState.reviseImmediateContext = '';
      showToast(t('newSession.revisionSavedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.revisionError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function handleDecision(integration, decision) {
    if (!localState.activePack) return;
    localState.error = null;
    const acked = [...(localState.ackedWarnings.get(integration.id) || [])];
    try {
      await api.decideIntegration(localState.activePack.id, integration.id, {
        decision,
        acknowledgedWarnings: acked
      });
      showToast(t('newSession.decisionSavedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.decisionError');
      renderCurrent();
    }
  }

  async function handleCreateDraft(approvedIntegrationId = null) {
    if (!localState.activePack || !localState.selectedCharId) return;
    localState.error = null;
    try {
      await api.createSessionDraft(localState.activePack.id, {
        characterId: localState.selectedCharId,
        approvedIntegrationId,
        confirmLegacyBaseline: !approvedIntegrationId && localState.confirmLegacyBaseline,
        language: getLanguage(),
        openingAnchor: localState.openingAnchor.trim() || null
      });
      showToast(t('newSession.draftCreatedToast'));
      await refresh();
    } catch (err) {
      localState.error = friendlyError(err, 'newSession.draftError');
      renderCurrent();
    }
  }

  function renderInto(container, refs) {
    containerRef = container;
    savedRefs = refs;
    refs.pageEyebrow.textContent = t('newSession.eyebrow');
    refs.pageTitle.textContent = t('newSession.title');

    if (!localState.loaded && !localState.loading) {
      refresh();
      return;
    }

    if (!localState.activePack) {
      replaceChildren(
        container,
        localState.error ? el('div', { className: 'error-banner', role: 'alert', text: localState.error }) : null,
        el('section', { className: 'panel' }, [
          el('p', { className: 'body-muted', text: t('newSession.noActivePack') }),
          el('a', { href: '#library', className: 'btn btn-primary btn-link', text: t('newSession.goLibraryBtn') })
        ])
      );
      return;
    }

    const selectedCand = localState.candidates.find((c) => c.character.id === localState.selectedCharId) || null;
    const charIntegrations = localState.selectedCharId
      ? localState.integrations.filter((i) => i.characterId === localState.selectedCharId)
      : localState.integrations;
    const latestApproved = charIntegrations.find((i) => i.state === 'approved') || null;

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', role: 'alert', text: localState.error }) : null,
      // Step 1: Active world
      el('section', { className: 'panel' }, [
        el('div', { className: 'panel-header' }, [
          el('div', {}, [
            el('h2', { className: 'section-heading', text: localState.activePack.title }),
            el('p', { className: 'body-muted', text: `v${localState.activePack.version}` })
          ]),
          el('div', { className: 'button-row' }, [
            el('a', { href: '#library', className: 'btn btn-secondary btn-link', text: t('newSession.switchPackBtn') }),
            el('button', { type: 'button', className: 'btn btn-secondary', text: t('library.refreshBtn'), onClick: refresh })
          ])
        ]),
        !localState.providerConfigured
          ? el('div', { className: 'notice-box warning-box' }, [
              el('span', { text: `${t('newSession.providerUnavailableNotice')} ` }),
              el('a', { href: '#ai-settings', className: 'btn-link', text: t('newSession.openAiSettingsLink') })
            ])
          : el('div', { className: 'notice-box', text: t('newSession.providerReadyNotice') })
      ]),
      // Step 2: Character discovery & selection
      el('section', { className: 'panel' }, [
        el('h2', { className: 'section-heading', text: t('newSession.stepCharacter') }),
        localState.candidates.length === 0
          ? el('p', { className: 'body-muted', text: t('newSession.noCandidates') })
          : el(
              'ul',
              { className: 'character-grid' },
              localState.candidates.map((cand) => {
                const ch = cand.character;
                const isSelected = localState.selectedCharId === ch.id;
                return el('li', { className: isSelected ? 'pack-card is-active' : 'pack-card' }, [
                  el('div', { className: 'pack-card-header' }, [
                    el('strong', { text: ch.identity.displayName }),
                    ch.origin === 'user_created'
                      ? el('span', { className: 'tag-chip', text: t('newSession.originManual') })
                      : null
                  ]),
                  ch.profile.role ? el('p', { className: 'body-muted', text: ch.profile.role }) : null,
                  ch.profile.background ? el('p', { className: 'body-muted', text: ch.profile.background }) : null,
                  el('div', { className: 'button-row' }, [
                    el('button', {
                      type: 'button',
                      className: 'btn btn-primary',
                      disabled: localState.submitting,
                      text: t('newSession.quickStartBtn'),
                      onClick: () => quickStartCharacter(cand)
                    }),
                    el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      disabled: isSelected,
                      text: isSelected ? t('newSession.selectedBtn') : t('newSession.selectCharBtn'),
                      onClick: () => {
                        localState.selectedCharId = ch.id;
                        localState.prepared = null;
                        localState.confirmLegacyBaseline = false;
                        renderCurrent();
                      }
                    })
                  ])
                ]);
              })
            ),
        // Custom character creation
        el('div', { className: 'preview-box', id: 'custom-char-panel' }, [
          el('strong', { text: t('newSession.createCharTitle') }),
          el('div', { className: 'form-grid' }, [
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('newSession.charNameLabel') }),
              el('input', {
                id: 'new-char-name',
                name: 'displayName',
                type: 'text',
                className: 'text-input',
                value: localState.newCharName,
                onInput: (e) => { localState.newCharName = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('newSession.charRoleLabel') }),
              el('input', {
                id: 'new-char-role',
                name: 'role',
                type: 'text',
                className: 'text-input',
                value: localState.newCharRole,
                onInput: (e) => { localState.newCharRole = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('newSession.charAliasesLabel') }),
              el('input', {
                id: 'new-char-aliases',
                name: 'aliases',
                type: 'text',
                className: 'text-input',
                value: localState.newCharAliases,
                onInput: (e) => { localState.newCharAliases = e.target.value; }
              })
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('newSession.charPersonalityLabel') }),
              el('input', {
                id: 'new-char-personality',
                name: 'personality',
                type: 'text',
                className: 'text-input',
                value: localState.newCharPersonality,
                onInput: (e) => { localState.newCharPersonality = e.target.value; }
              })
            ])
          ]),
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('newSession.charBackgroundLabel') }),
            el('textarea', {
              id: 'new-char-background',
              name: 'background',
              className: 'text-area',
              rows: '3',
              value: localState.newCharBackground,
              onInput: (e) => { localState.newCharBackground = e.target.value; }
            })
          ]),
          el('div', { className: 'button-row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary',
              disabled: localState.submitting,
              text: t('newSession.quickStartCreateBtn'),
              onClick: () => handleCreateCharacter({ startImmediately: true })
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              disabled: localState.submitting,
              text: t('newSession.createCharBtn'),
              onClick: () => handleCreateCharacter({ startImmediately: false })
            })
          ]),
          el('p', { className: 'field-hint', text: t('newSession.quickStartHint') })
        ])
      ]),
      // Step 3: Identity ambiguities (shown when present)
      localState.identityResolution.matches.length > 0 || localState.identityResolution.conflicts.length > 0
        ? el('section', { className: 'panel' }, [
            el('h2', { className: 'section-heading', text: t('newSession.stepIdentity') }),
            ...localState.identityResolution.matches.map((m) =>
              el('div', { className: 'sub-card' }, [
                el('strong', { text: `${m.displayNames.join(' ↔ ')} (${m.matchType})` }),
                el('span', { className: 'body-muted mono', text: m.status }),
                m.status === 'ambiguous_pending_review'
                  ? el('div', { className: 'button-row' }, [
                      el('button', { type: 'button', className: 'btn btn-secondary', text: t('newSession.keepSeparateBtn'), onClick: () => handleResolve(m, 'keep_separate') }),
                      el('button', { type: 'button', className: 'btn btn-primary', text: t('newSession.mergeBtn'), onClick: () => handleResolve(m, 'merge') })
                    ])
                  : null
              ])
            )
          ])
        : null,
      // Step 4: Integration preparation & manual draft
      selectedCand
        ? el('section', { className: 'panel', id: 'integration-panel' }, [
            el('h2', { className: 'section-heading', text: `${t('newSession.stepIntegration')}: ${selectedCand.character.identity.displayName}` }),
            el('div', { className: 'form-grid' }, [
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('newSession.openingAnchorLabel') }),
                el('input', {
                  id: 'opening-anchor',
                  name: 'openingAnchor',
                  type: 'text',
                  className: 'text-input',
                  value: localState.openingAnchor,
                  onInput: (e) => { localState.openingAnchor = e.target.value; }
                })
              ])
            ]),
            el('label', { className: 'form-field' }, [
              el('span', { className: 'info-label', text: t('newSession.aiFeedbackLabel') }),
              el('input', {
                id: 'ai-generation-feedback',
                name: 'aiFeedback',
                type: 'text',
                className: 'text-input',
                value: localState.aiFeedback,
                onInput: (e) => { localState.aiFeedback = e.target.value; }
              })
            ]),
            el('div', { className: 'button-row' }, [
              el('button', { type: 'button', className: 'btn btn-secondary', text: t('newSession.prepareBtn'), onClick: handlePrepare }),
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                disabled: !localState.providerConfigured || localState.generating,
                text: localState.generating ? t('newSession.generatingBtn') : t('newSession.generateAiBtn'),
                onClick: handleAiGenerate
              }),
              localState.generating
                ? el('button', {
                    type: 'button',
                    className: 'btn btn-danger-outline',
                    text: t('newSession.cancelBtn'),
                    onClick: handleCancelAiGenerate
                  })
                : null
            ]),
            localState.prepared
              ? el('div', { className: 'notice-box', text: `${localState.prepared.preparedRequest.provenanceReferences.length} ${t('library.documentsHeading').toLowerCase()}` })
              : null,
            el('div', { className: 'preview-box' }, [
              el('strong', { text: t('newSession.manualTitle') }),
              el('p', { className: 'body-muted', text: t('newSession.manualDesc') }),
              el('div', { className: 'form-grid' }, [
                el('label', { className: 'form-field' }, [
                  el('span', { className: 'info-label', text: t('newSession.startingPositionLabel') }),
                  el('input', {
                    id: 'manual-starting-position',
                    name: 'startingPosition',
                    type: 'text',
                    className: 'text-input',
                    value: localState.manualStartingPosition,
                    onInput: (e) => { localState.manualStartingPosition = e.target.value; }
                  })
                ]),
                el('label', { className: 'form-field' }, [
                  el('span', { className: 'info-label', text: t('newSession.narrativeRelationshipLabel') }),
                  el('input', {
                    id: 'manual-relationship',
                    name: 'narrativeRelationship',
                    type: 'text',
                    className: 'text-input',
                    value: localState.manualRelationship,
                    onInput: (e) => { localState.manualRelationship = e.target.value; }
                  })
                ])
              ]),
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('newSession.initialSituationLabel') }),
                el('textarea', {
                  id: 'manual-situation',
                  name: 'initialSituation',
                  className: 'text-area',
                  rows: '2',
                  value: localState.manualSituation,
                  onInput: (e) => { localState.manualSituation = e.target.value; }
                })
              ]),
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('newSession.immediateContextLabel') }),
                el('textarea', {
                  id: 'manual-context',
                  name: 'immediateContext',
                  className: 'text-area',
                  rows: '2',
                  value: localState.manualImmediateContext,
                  onInput: (e) => { localState.manualImmediateContext = e.target.value; }
                })
              ]),
              el('div', { className: 'button-row' }, [
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  disabled: localState.submitting,
                  text: t('newSession.saveManualBtn'),
                  onClick: handleManualSubmit
                })
              ])
            ])
          ])
        : null,
      // Step 5: Integrations, Validation & Approval
      charIntegrations.length > 0
        ? el('section', { className: 'panel', id: 'integrations-list-panel' }, [
            el('h2', { className: 'section-heading', text: t('newSession.stepApproval') }),
            ...charIntegrations.map((intg) => {
              const warnings = (intg.validation?.findings || []).filter((f) => f.severity === 'warning');
              const ackSet = localState.ackedWarnings.get(intg.id) || new Set();
              const stateLabelKey = {
                pending_review: 'newSession.statePending',
                approved: 'newSession.stateApproved',
                rejected: 'newSession.stateRejected',
                needs_revision: 'newSession.stateNeedsRevision',
                superseded: 'newSession.stateSuperseded'
              }[intg.state] || 'newSession.statePending';
              const originLabel = intg.origin === 'ai_generated' ? t('newSession.originAi') : t('newSession.originManual');
              return el('div', { className: 'sub-card' }, [
                el('div', { className: 'pack-card-header' }, [
                  el('strong', { text: `${originLabel} · v${intg.revision}` }),
                  el('span', { className: intg.state === 'approved' ? 'active-badge' : 'tag-chip', text: t(stateLabelKey) })
                ]),
                el('p', { className: 'body-muted', text: `${intg.output.startingPosition} — ${intg.output.initialSituation}` }),
                (intg.validation?.findings || []).length > 0
                  ? el(
                      'ul',
                      { className: 'feature-list' },
                      intg.validation.findings.map((f) => el('li', { text: f.message }))
                    )
                  : null,
                intg.state === 'pending_review' && warnings.length > 0
                  ? el('div', { className: 'notice-box' }, [
                      ...warnings.map((w) =>
                        el('label', { className: 'checkbox-row' }, [
                          el('input', {
                            id: `ack-${intg.id}-${w.code}`,
                            name: `ack_${w.code}`,
                            type: 'checkbox',
                            checked: ackSet.has(w.code),
                            onChange: (e) => {
                              const next = new Set(ackSet);
                              if (e.target.checked) next.add(w.code);
                              else next.delete(w.code);
                              localState.ackedWarnings.set(intg.id, next);
                              renderCurrent();
                            }
                          }),
                          el('span', { text: `${t('newSession.ackWarningPrefix')}: ${w.message}` })
                        ])
                      )
                    ])
                  : null,
                intg.state === 'pending_review'
                  ? el('div', { className: 'button-row' }, [
                      el('button', {
                        type: 'button',
                        className: 'btn btn-primary',
                        disabled: !intg.validation?.canApprove,
                        text: t('newSession.approveBtn'),
                        onClick: () => handleDecision(intg, 'approved')
                      }),
                      el('button', {
                        type: 'button',
                        className: 'btn btn-secondary',
                        text: t('newSession.reviseBtn'),
                        onClick: () => {
                          localState.revisingId = intg.id;
                          localState.reviseReason = '';
                          localState.reviseStartingPosition = intg.output?.startingPosition || '';
                          localState.reviseRelationship = intg.output?.narrativeRelationship || '';
                          localState.reviseSituation = intg.output?.initialSituation || '';
                          localState.reviseImmediateContext = intg.output?.immediateContext || '';
                          renderCurrent();
                        }
                      }),
                      el('button', {
                        type: 'button',
                        className: 'btn btn-danger-outline',
                        text: t('newSession.rejectBtn'),
                        onClick: () => handleDecision(intg, 'rejected')
                      })
                    ])
                  : (intg.state === 'approved' || intg.state === 'needs_revision')
                    ? el('div', { className: 'button-row' }, [
                        el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('newSession.reviseBtn'),
                          onClick: () => {
                            localState.revisingId = intg.id;
                            localState.reviseReason = '';
                            localState.reviseStartingPosition = intg.output?.startingPosition || '';
                            localState.reviseRelationship = intg.output?.narrativeRelationship || '';
                            localState.reviseSituation = intg.output?.initialSituation || '';
                            localState.reviseImmediateContext = intg.output?.immediateContext || '';
                            renderCurrent();
                          }
                        })
                      ])
                    : null,
                localState.revisingId === intg.id
                  ? el('div', { className: 'preview-box', id: `revise-form-${intg.id}` }, [
                      el('strong', { text: `${t('newSession.reviseTitle')} (${intg.id} → r${intg.revision + 1})` }),
                      el('label', { className: 'form-field' }, [
                        el('span', { className: 'info-label', text: t('newSession.revisionReasonLabel') }),
                        el('input', {
                          id: `revise-reason-${intg.id}`,
                          name: 'revisionReason',
                          type: 'text',
                          className: 'text-input',
                          value: localState.reviseReason,
                          onInput: (e) => { localState.reviseReason = e.target.value; }
                        })
                      ]),
                      el('div', { className: 'form-grid' }, [
                        el('label', { className: 'form-field' }, [
                          el('span', { className: 'info-label', text: t('newSession.startingPositionLabel') }),
                          el('input', {
                            id: `revise-pos-${intg.id}`,
                            name: 'startingPosition',
                            type: 'text',
                            className: 'text-input',
                            value: localState.reviseStartingPosition,
                            onInput: (e) => { localState.reviseStartingPosition = e.target.value; }
                          })
                        ]),
                        el('label', { className: 'form-field' }, [
                          el('span', { className: 'info-label', text: t('newSession.narrativeRelationshipLabel') }),
                          el('input', {
                            id: `revise-rel-${intg.id}`,
                            name: 'narrativeRelationship',
                            type: 'text',
                            className: 'text-input',
                            value: localState.reviseRelationship,
                            onInput: (e) => { localState.reviseRelationship = e.target.value; }
                          })
                        ])
                      ]),
                      el('label', { className: 'form-field' }, [
                        el('span', { className: 'info-label', text: t('newSession.initialSituationLabel') }),
                        el('textarea', {
                          id: `revise-sit-${intg.id}`,
                          name: 'initialSituation',
                          className: 'text-area',
                          rows: '2',
                          value: localState.reviseSituation,
                          onInput: (e) => { localState.reviseSituation = e.target.value; }
                        })
                      ]),
                      el('label', { className: 'form-field' }, [
                        el('span', { className: 'info-label', text: t('newSession.immediateContextLabel') }),
                        el('textarea', {
                          id: `revise-ctx-${intg.id}`,
                          name: 'immediateContext',
                          className: 'text-area',
                          rows: '2',
                          value: localState.reviseImmediateContext,
                          onInput: (e) => { localState.reviseImmediateContext = e.target.value; }
                        })
                      ]),
                      el('div', { className: 'button-row' }, [
                        el('button', {
                          type: 'button',
                          className: 'btn btn-primary',
                          disabled: localState.submitting || localState.generating,
                          text: t('newSession.submitRevisionBtn'),
                          onClick: () => handleReviseSubmit(intg)
                        }),
                        localState.providerConfigured
                          ? el('button', {
                              type: 'button',
                              className: 'btn btn-secondary',
                              disabled: localState.generating,
                              text: t('newSession.aiReviseBtn'),
                              onClick: () => handleAiRevise(intg)
                            })
                          : null,
                        el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('newSession.cancelBtn'),
                          onClick: () => {
                            localState.revisingId = null;
                            renderCurrent();
                          }
                        })
                      ])
                    ])
                  : null
              ]);
            })
          ])
        : null,
      // Step 6: SessionInitDraft handoff
      selectedCand
        ? el('section', { className: 'panel', id: 'session-draft-panel' }, [
            el('h2', { className: 'section-heading', text: t('newSession.stepDraft') }),
            el('p', { className: 'body-muted', text: t('newSession.handoffNotice') }),
            !latestApproved && selectedCand.candidateType === 'legacy_character'
              ? el('label', { className: 'checkbox-row' }, [
                  el('input', {
                    id: 'confirm-legacy-baseline',
                    name: 'confirmLegacyBaseline',
                    type: 'checkbox',
                    checked: localState.confirmLegacyBaseline,
                    onChange: (e) => {
                      localState.confirmLegacyBaseline = e.target.checked;
                      renderCurrent();
                    }
                  }),
                  el('span', { text: t('newSession.confirmLegacyBaselineLabel') })
                ])
              : null,
            el('div', { className: 'button-row' }, [
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                disabled: !latestApproved && !(selectedCand.candidateType === 'legacy_character' && localState.confirmLegacyBaseline),
                text: t('newSession.createDraftBtn'),
                onClick: () => handleCreateDraft(latestApproved ? latestApproved.id : null)
              })
            ]),
            localState.drafts.length > 0
              ? el(
                  'ul',
                  { className: 'pack-list' },
                  localState.drafts.map((d) =>
                    el('li', { className: 'sub-card' }, [
                      el('span', {
                        text: `${d.characterDisplayName} · ${t('newSession.stepDraft').replace(/^4\.\s*/, '')}`
                      }),
                      el('div', { className: 'button-row' }, [
                        el('button', {
                          type: 'button',
                          className: 'btn btn-primary',
                          text: t('newSession.startStoryBtn'),
                          onClick: async () => {
                            try {
                              const res = await api.createSession({
                                packId: localState.activePack.id,
                                draftId: d.draftId
                              });
                              showToast(t('newSession.storyCreatedToast'));
                              if (typeof onOpenSession === 'function') {
                                onOpenSession(res.session.sessionId);
                              }
                            } catch (err) {
                              localState.error = friendlyError(err, 'newSession.loadError');
                              renderCurrent();
                            }
                          }
                        })
                      ])
                    ])
                  )
                )
              : null
          ])
        : null
    );
  }

  return {
    render(container, refs) {
      renderInto(container, refs);
    }
  };
}
