import { api } from '../api.js';
import { el, replaceChildren } from '../dom.js';
import { formatBytes, friendlyError } from '../errors.js';
import { t } from '../i18n.js';

/**
 * M2 — Narrative Library & Import Preview/Confirmation View.
 * All imported narrative text is rendered strictly via textContent (never innerHTML).
 */

export function createLibraryController({ showToast }) {
  const localState = {
    loading: false,
    loaded: false,
    error: null,
    activePackId: null,
    activePackWarning: null,
    packs: [],
    corruptPacks: [],
    inspectedPack: null,
    inspectedActive: false,
    confirmDeleteId: null,
    // Import pack state
    importFormat: 'markdown',
    importFilename: '',
    importContent: '',
    importError: null,
    preview: null,
    overrideId: '',
    replaceExisting: false,
    submitting: false,
    // M2 v3.1 flexible multi-document state
    docFormat: 'plaintext',
    docFilename: '',
    docContent: '',
    docTitle: '',
    docRole: 'notes',
    docRoleOpen: false,
    docOrder: '',
    docId: '',
    docPreview: null,
    docError: null,
    docSubmitting: false,
    docReplaceExisting: false,
    docPromotedIds: new Set(),
    inspectedDoc: null,
    confirmDeleteDocId: null
  };

  let containerRef = null;

  async function refreshList() {
    localState.loading = true;
    localState.error = null;
    renderCurrent();
    try {
      const res = await api.listNarratives();
      localState.packs = res.packs || [];
      localState.corruptPacks = res.corruptPacks || [];
      localState.activePackId = res.activePackId || null;
      localState.activePackWarning = res.activePackWarning || null;
      localState.loaded = true;
      if (localState.inspectedPack) {
        const stillExists = localState.packs.some((p) => p.id === localState.inspectedPack.id);
        if (!stillExists) {
          localState.inspectedPack = null;
          localState.inspectedActive = false;
        } else {
          localState.inspectedActive = localState.inspectedPack.id === localState.activePackId;
        }
      }
    } catch (err) {
      localState.error = friendlyError(err, 'library.loadError');
    } finally {
      localState.loading = false;
      renderCurrent();
    }
  }

  async function inspectPack(packId) {
    localState.error = null;
    localState.inspectedDoc = null;
    localState.docPreview = null;
    localState.docError = null;
    localState.confirmDeleteDocId = null;
    try {
      const res = await api.getNarrative(packId);
      localState.inspectedPack = res.pack;
      localState.inspectedActive = Boolean(res.active);
      renderCurrent();
    } catch (err) {
      localState.error = friendlyError(err, 'library.inspectError');
      renderCurrent();
    }
  }

  async function refreshInspectedPack(packId) {
    const res = await api.getNarrative(packId);
    localState.inspectedPack = res.pack;
    localState.inspectedActive = Boolean(res.active);
  }

  async function runDocPreview() {
    if (!localState.inspectedPack) return;
    localState.docError = null;
    localState.docPreview = null;
    localState.docReplaceExisting = false;
    localState.docPromotedIds = new Set();
    if (!localState.docContent.trim()) {
      localState.docError = t('library.docEmptyError');
      renderCurrent();
      return;
    }
    localState.docSubmitting = true;
    renderCurrent();
    try {
      const res = await api.previewDocumentImport(localState.inspectedPack.id, {
        content: localState.docContent,
        format: localState.docFormat,
        filename: localState.docFilename || undefined,
        title: localState.docTitle.trim() || undefined,
        role: localState.docRole,
        order: localState.docOrder.trim() || undefined,
        docId: localState.docId.trim() || undefined
      });
      localState.docPreview = res.preview;
    } catch (err) {
      localState.docError = friendlyError(err, 'library.docPreviewError');
    } finally {
      localState.docSubmitting = false;
      renderCurrent();
    }
  }

  async function confirmDocImport() {
    if (!localState.inspectedPack || !localState.docPreview) return;
    localState.docError = null;
    localState.docSubmitting = true;
    renderCurrent();
    try {
      const res = await api.confirmDocumentImport(localState.inspectedPack.id, {
        content: localState.docContent,
        format: localState.docFormat,
        expectedSha256: localState.docPreview.sha256,
        filename: localState.docFilename || undefined,
        title: localState.docTitle.trim() || undefined,
        role: localState.docRole,
        order: localState.docOrder.trim() || undefined,
        docId: localState.docId.trim() || undefined,
        replaceExisting: localState.docReplaceExisting,
        promotedBlockIds: [...localState.docPromotedIds]
      });
      showToast(res.replaced ? t('library.docReplacedToast') : t('library.docSavedToast'));
      localState.docPreview = null;
      localState.docContent = '';
      localState.docFilename = '';
      localState.docTitle = '';
      localState.docOrder = '';
      localState.docId = '';
      localState.docReplaceExisting = false;
      localState.docPromotedIds = new Set();
      await refreshInspectedPack(localState.inspectedPack.id);
      await refreshList();
    } catch (err) {
      localState.docError = friendlyError(err, 'library.docConfirmError');
    } finally {
      localState.docSubmitting = false;
      renderCurrent();
    }
  }

  async function inspectDoc(docId, offset = 0, append = false) {
    if (!localState.inspectedPack) return;
    localState.docError = null;
    try {
      const res = await api.getDocument(localState.inspectedPack.id, docId, { offset, limit: 100 });
      if (append && localState.inspectedDoc && localState.inspectedDoc.id === docId) {
        localState.inspectedDoc = {
          ...res.document,
          blocks: [...localState.inspectedDoc.blocks, ...res.document.blocks]
        };
      } else {
        localState.inspectedDoc = res.document;
      }
      renderCurrent();
    } catch (err) {
      localState.docError = friendlyError(err, 'library.docInspectError');
      renderCurrent();
    }
  }

  async function moveDoc(docId, newOrder) {
    if (!localState.inspectedPack) return;
    localState.docError = null;
    try {
      await api.updateDocument(localState.inspectedPack.id, docId, { order: newOrder });
      showToast(t('library.docReorderedToast'));
      await refreshInspectedPack(localState.inspectedPack.id);
      renderCurrent();
    } catch (err) {
      localState.docError = friendlyError(err, 'library.docUpdateError');
      renderCurrent();
    }
  }

  async function deleteDoc(docId) {
    if (!localState.inspectedPack) return;
    localState.docError = null;
    try {
      await api.deleteDocument(localState.inspectedPack.id, docId);
      localState.confirmDeleteDocId = null;
      if (localState.inspectedDoc && localState.inspectedDoc.id === docId) {
        localState.inspectedDoc = null;
      }
      showToast(t('library.docDeletedToast'));
      await refreshInspectedPack(localState.inspectedPack.id);
      await refreshList();
    } catch (err) {
      localState.docError = friendlyError(err, 'library.docDeleteError');
      renderCurrent();
    }
  }

  function handleDocFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      localState.docFilename = file.name;
      localState.docContent = text;
      const lower = file.name.toLowerCase();
      // Never treat .txt as Markdown — keep explicit format distinction
      localState.docFormat = lower.endsWith('.md') || lower.endsWith('.markdown') ? 'markdown' : 'plaintext';
      localState.docPreview = null;
      localState.docError = null;
      renderCurrent();
    };
    reader.onerror = () => {
      localState.docError = t('library.fileReadError');
      renderCurrent();
    };
    reader.readAsText(file, 'utf-8');
  }

  async function selectPack(packId) {
    localState.error = null;
    try {
      const res = await api.selectNarrative(packId);
      localState.activePackId = res.activePackId;
      showToast(t('library.selectedToast'));
      await refreshList();
    } catch (err) {
      localState.error = friendlyError(err, 'library.selectError');
      renderCurrent();
    }
  }

  async function deletePack(packId) {
    localState.error = null;
    try {
      const res = await api.deleteNarrative(packId);
      localState.confirmDeleteId = null;
      if (localState.inspectedPack && localState.inspectedPack.id === packId) {
        localState.inspectedPack = null;
        localState.inspectedActive = false;
      }
      showToast(res.wasActive ? t('library.deletedActiveToast') : t('library.deletedToast'));
      await refreshList();
    } catch (err) {
      localState.error = friendlyError(err, 'library.deleteError');
      renderCurrent();
    }
  }

  async function runPreview() {
    localState.importError = null;
    localState.preview = null;
    localState.replaceExisting = false;
    if (!localState.importContent.trim()) {
      localState.importError = t('library.importEmptyError');
      renderCurrent();
      return;
    }
    localState.submitting = true;
    renderCurrent();
    try {
      const res = await api.previewNarrativeImport({
        format: localState.importFormat,
        filename: localState.importFilename || undefined,
        content: localState.importContent,
        overrideId: localState.overrideId.trim() || undefined
      });
      localState.preview = res.preview;
    } catch (err) {
      localState.importError = friendlyError(err, 'library.previewError');
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  async function confirmImport() {
    if (!localState.preview || !localState.preview.valid) return;
    localState.importError = null;
    localState.submitting = true;
    renderCurrent();
    try {
      const res = await api.confirmNarrativeImport({
        format: localState.importFormat,
        filename: localState.importFilename || undefined,
        content: localState.importContent,
        overrideId: localState.overrideId.trim() || undefined,
        replaceExisting: localState.replaceExisting,
        confirmed: true
      });
      showToast(res.replaced ? t('library.replacedToast') : t('library.importedToast'));
      localState.preview = null;
      localState.importContent = '';
      localState.importFilename = '';
      localState.overrideId = '';
      localState.replaceExisting = false;
      localState.inspectedPack = res.pack;
      localState.inspectedActive = res.pack.id === res.activePackId;
      await refreshList();
    } catch (err) {
      localState.importError = friendlyError(err, 'library.confirmError');
      renderCurrent();
    } finally {
      localState.submitting = false;
      renderCurrent();
    }
  }

  function handleFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      localState.importFilename = file.name;
      localState.importContent = text;
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.json')) {
        localState.importFormat = 'json';
      } else {
        localState.importFormat = 'markdown';
      }
      localState.preview = null;
      localState.importError = null;
      renderCurrent();
    };
    reader.onerror = () => {
      localState.importError = t('library.fileReadError');
      renderCurrent();
    };
    reader.readAsText(file, 'utf-8');
  }

  function renderPackInspector(pack) {
    const sectionBlock = (titleKey, bodyNodes) =>
      el('div', { className: 'inspector-block' }, [
        el('h3', { className: 'inspector-heading', text: t(titleKey) }),
        ...bodyNodes
      ]);

    const bulletList = (items) =>
      items.length > 0
        ? el('ul', { className: 'feature-list' }, items.map((item) => el('li', { text: item })))
        : el('p', { className: 'body-muted', text: t('library.noneSpecified') });

    const blocks = [
      el('div', { className: 'panel-header' }, [
        el('div', {}, [
          el('h2', { className: 'section-heading', text: pack.metadata.title }),
          el('p', { className: 'body-muted', text: `v${pack.metadata.version} · ${pack.metadata.language.toUpperCase()}` })
        ]),
        el('div', { className: 'button-row' }, [
          localState.inspectedActive
            ? el('span', { className: 'active-badge', text: t('library.activeBadge') })
            : el('button', {
                type: 'button',
                className: 'btn btn-primary',
                text: t('library.setActive'),
                onClick: () => selectPack(pack.id)
              }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: t('library.closeInspector'),
            onClick: () => {
              localState.inspectedPack = null;
              renderCurrent();
            }
          })
        ])
      ]),
      el('div', { className: 'notice-box', text: t('library.untrustedNotice') })
    ];

    if (pack.metadata.description) {
      blocks.push(el('p', { className: 'prose-lead', text: pack.metadata.description }));
    }

    if (pack.metadata.author || pack.metadata.tags.length > 0) {
      blocks.push(
        el('div', { className: 'info-grid' }, [
          pack.metadata.author
            ? el('div', { className: 'info-item' }, [
                el('span', { className: 'info-label', text: t('library.fieldAuthor') }),
                el('span', { className: 'info-value', text: pack.metadata.author })
              ])
            : null,
          el('div', { className: 'info-item' }, [
            el('span', { className: 'info-label', text: t('library.fieldSource') }),
            el('span', { className: 'info-value mono', text: `${pack.source.format}${pack.source.filename ? ` · ${pack.source.filename}` : ''}` })
          ]),
          pack.metadata.tags.length > 0
            ? el('div', { className: 'info-item' }, [
                el('span', { className: 'info-label', text: t('library.fieldTags') }),
                el('span', { className: 'info-value', text: pack.metadata.tags.join(', ') })
              ])
            : null
        ])
      );
    }

    if (pack.world.overview || pack.world.setting) {
      blocks.push(
        sectionBlock('library.sectionWorld', [
          pack.world.overview ? el('p', { className: 'body-muted', text: pack.world.overview }) : null,
          pack.world.setting ? el('p', { className: 'body-muted', text: pack.world.setting }) : null
        ])
      );
    }

    if (pack.world.history.length > 0 || pack.world.timeline.length > 0) {
      blocks.push(
        sectionBlock('library.sectionHistory', [
          ...pack.world.history.map((h) => el('p', { className: 'body-muted', text: h })),
          pack.world.timeline.length > 0
            ? bulletList(pack.world.timeline.map((tItem) => (tItem.period ? `${tItem.period}: ${tItem.event}` : tItem.event)))
            : null
        ])
      );
    }

    if (pack.world.rules.length > 0 || pack.world.facts.length > 0) {
      blocks.push(
        sectionBlock('library.sectionCanon', [
          pack.world.rules.length > 0 ? el('strong', { className: 'sub-label', text: t('library.labelRules') }) : null,
          pack.world.rules.length > 0 ? bulletList(pack.world.rules) : null,
          pack.world.facts.length > 0 ? el('strong', { className: 'sub-label', text: t('library.labelFacts') }) : null,
          pack.world.facts.length > 0 ? bulletList(pack.world.facts) : null
        ])
      );
    }

    if (pack.locations.length > 0) {
      blocks.push(
        sectionBlock('library.sectionLocations', [
          bulletList(pack.locations.map((l) => `${l.name}${l.description ? ` — ${l.description}` : ''}`))
        ])
      );
    }

    if (pack.entities.length > 0) {
      blocks.push(
        sectionBlock('library.sectionEntities', [
          bulletList(pack.entities.map((e) => `${e.name}${e.type ? ` (${e.type})` : ''}${e.description ? ` — ${e.description}` : ''}`))
        ])
      );
    }

    if (pack.characters.length > 0) {
      blocks.push(
        sectionBlock(
          'library.sectionCharacters',
          pack.characters.map((ch) =>
            el('div', { className: 'sub-card' }, [
              el('strong', { text: `${ch.name}${ch.role ? ` — ${ch.role}` : ''}` }),
              ch.personality ? el('p', { className: 'body-muted', text: ch.personality }) : null,
              ch.background ? el('p', { className: 'body-muted', text: ch.background }) : null,
              ch.relationships.length > 0
                ? el('p', {
                    className: 'body-muted',
                    text: `${t('library.labelRelationships')}: ${ch.relationships.map((r) => (r.target ? `${r.target} (${r.summary})` : r.summary)).join('; ')}`
                  })
                : null,
              ch.knowledge.knows.length > 0
                ? el('p', { className: 'body-muted', text: `${t('library.labelKnows')}: ${ch.knowledge.knows.join('; ')}` })
                : null,
              ch.knowledge.doesNotKnow.length > 0
                ? el('p', { className: 'body-muted', text: `${t('library.labelDoesNotKnow')}: ${ch.knowledge.doesNotKnow.join('; ')}` })
                : null
            ])
          )
        )
      );
    }

    if (pack.style.tone || pack.style.genre.length > 0 || pack.style.themes.length > 0 || pack.style.guidance.length > 0) {
      blocks.push(
        sectionBlock('library.sectionStyle', [
          pack.style.tone ? el('p', { className: 'body-muted', text: `${t('library.labelTone')}: ${pack.style.tone}` }) : null,
          pack.style.genre.length > 0 ? el('p', { className: 'body-muted', text: `${t('library.labelGenre')}: ${pack.style.genre.join(', ')}` }) : null,
          pack.style.themes.length > 0 ? el('p', { className: 'body-muted', text: `${t('library.labelThemes')}: ${pack.style.themes.join(', ')}` }) : null,
          pack.style.guidance.length > 0 ? bulletList(pack.style.guidance) : null
        ])
      );
    }

    if (pack.opening.scenario || pack.opening.startingContext) {
      blocks.push(
        sectionBlock('library.sectionOpening', [
          pack.opening.scenario ? el('p', { className: 'body-muted', text: pack.opening.scenario }) : null,
          pack.opening.startingContext ? el('p', { className: 'body-muted', text: pack.opening.startingContext }) : null
        ])
      );
    }

    if (pack.customSections.length > 0) {
      blocks.push(
        sectionBlock(
          'library.sectionCustom',
          pack.customSections.map((sec) =>
            el('div', { className: 'sub-card' }, [
              el('strong', { text: sec.title }),
              el('p', { className: 'body-muted', text: sec.content })
            ])
          )
        )
      );
    }

    if (pack.extensions && Object.keys(pack.extensions).length > 0) {
      blocks.push(
        sectionBlock('library.sectionExtensions', [
          el('pre', { className: 'code-preview mono', text: JSON.stringify(pack.extensions, null, 2) })
        ])
      );
    }

    if (pack.source.warnings.length > 0 || pack.source.ignoredContent.length > 0) {
      blocks.push(
        sectionBlock('library.sectionWarnings', [
          pack.source.warnings.length > 0 ? bulletList(pack.source.warnings) : null,
          pack.source.ignoredContent.length > 0 ? bulletList(pack.source.ignoredContent) : null
        ])
      );
    }

    blocks.push(renderPackDocumentsSection(pack));

    return el('section', { className: 'panel', id: 'pack-inspector' }, blocks);
  }

  function renderPackDocumentsSection(pack) {
    const docs = Array.isArray(pack.documents) ? [...pack.documents].sort((a, b) => a.order - b.order) : [];
    const roleOptions = [
      ['primary_canon', 'library.rolePrimaryCanon'],
      ['continuity_clarification', 'library.roleContinuity'],
      ['supplement', 'library.roleSupplement'],
      ['character_reference', 'library.roleCharacterRef'],
      ['timeline_reference', 'library.roleTimelineRef'],
      ['style_guide', 'library.roleStyleGuide'],
      ['notes', 'library.roleNotes']
    ];

    const docPreview = localState.docPreview;
    const needsDupConfirm = docPreview && docPreview.duplicate && !localState.docReplaceExisting;
    const canConfirmDoc = docPreview && !docPreview.exceedsPackBudget && !needsDupConfirm && !localState.docSubmitting;

    return el('div', { className: 'inspector-block', id: 'pack-documents-section' }, [
      el('h3', { className: 'inspector-heading', text: t('library.documentsHeading') }),
      el('p', { className: 'body-muted', text: t('library.documentsDesc') }),
      docs.length === 0
        ? el('p', { className: 'body-muted', text: t('library.documentsEmpty') })
        : el(
            'ul',
            { className: 'pack-list' },
            docs.map((doc, idx) => {
              const isConfirmingDel = localState.confirmDeleteDocId === doc.id;
              const roleEntry = roleOptions.find(([val]) => val === doc.role);
              const roleLabel = roleEntry ? t(roleEntry[1]) : doc.role;
              return el('li', { className: 'sub-card doc-card' }, [
                el('div', { className: 'pack-card-header' }, [
                  el('strong', { text: `${doc.order + 1}. ${doc.title}` }),
                  el('span', { className: 'tag-chip', text: roleLabel })
                ]),
                el('p', {
                  className: 'pack-meta',
                  text: `${doc.sourceFormat.toUpperCase()} · ${formatBytes(doc.byteLength)} · v${doc.revision}`
                }),
                el('div', { className: 'button-row' }, [
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    text: t('library.inspectBtn'),
                    onClick: () => inspectDoc(doc.id, 0, false)
                  }),
                  el('a', {
                    href: api.documentRawUrl(pack.id, doc.id),
                    className: 'btn btn-secondary btn-link',
                    text: t('library.downloadRawBtn')
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    disabled: idx === 0,
                    text: t('library.moveUpBtn'),
                    onClick: () => moveDoc(doc.id, doc.order - 1)
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    disabled: idx === docs.length - 1,
                    text: t('library.moveDownBtn'),
                    onClick: () => moveDoc(doc.id, doc.order + 1)
                  }),
                  !isConfirmingDel
                    ? el('button', {
                        type: 'button',
                        className: 'btn btn-danger-outline',
                        text: t('library.deleteBtn'),
                        onClick: () => {
                          localState.confirmDeleteDocId = doc.id;
                          renderCurrent();
                        }
                      })
                    : null
                ]),
                isConfirmingDel
                  ? el('div', { className: 'notice-box warning-box confirm-delete-box' }, [
                      el('span', { text: t('library.confirmDeleteDocText') }),
                      el('div', { className: 'button-row' }, [
                        el('button', {
                          type: 'button',
                          className: 'btn btn-danger',
                          text: t('library.confirmDeleteBtn'),
                          onClick: () => deleteDoc(doc.id)
                        }),
                        el('button', {
                          type: 'button',
                          className: 'btn btn-secondary',
                          text: t('library.cancelBtn'),
                          onClick: () => {
                            localState.confirmDeleteDocId = null;
                            renderCurrent();
                          }
                        })
                      ])
                    ])
                  : null
              ]);
            })
          ),
      localState.inspectedDoc
        ? el('div', { className: 'preview-box', id: 'document-inspector' }, [
            el('div', { className: 'panel-header' }, [
              el('strong', { text: `${localState.inspectedDoc.title} (r${localState.inspectedDoc.revision})` }),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('library.closeInspector'),
                onClick: () => {
                  localState.inspectedDoc = null;
                  renderCurrent();
                }
              })
            ]),
            el('p', {
              className: 'body-muted mono',
              text: `sha256:${localState.inspectedDoc.sha256} · ${localState.inspectedDoc.byteLength} bytes · ${localState.inspectedDoc.sourceFormat}`
            }),
            localState.inspectedDoc.sections.length > 0
              ? el(
                  'ul',
                  { className: 'section-tree' },
                  localState.inspectedDoc.sections.map((s) =>
                    el('li', {
                      className: `tree-item tree-depth-${Math.min(6, s.depth)}`,
                      text: `${s.marker && s.marker !== '**' && s.marker !== '__' ? `${s.marker} ` : ''}${s.title} (L${s.lineStart}–L${s.lineEnd})`
                    })
                  )
                )
              : null,
            el(
              'ul',
              { className: 'block-list' },
              localState.inspectedDoc.blocks.map((b) =>
                el('li', { className: 'block-row' }, [
                  el('span', { className: 'block-meta mono', text: `#${b.order} L${b.lineStart} ${b.type}` }),
                  el('span', { className: 'block-text', text: b.plainText || '(blank)' })
                ])
              )
            ),
            localState.inspectedDoc.pagination?.hasMore
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  text: t('library.loadMoreBlocksBtn'),
                  onClick: () =>
                    inspectDoc(
                      localState.inspectedDoc.id,
                      localState.inspectedDoc.pagination.offset + localState.inspectedDoc.pagination.limit,
                      true
                    )
                })
              : null
          ])
        : null,
      el('div', { className: 'preview-box', id: 'add-document-panel' }, [
        el('strong', { text: t('library.addDocTitle') }),
        el('p', { className: 'body-muted', text: t('library.addDocDesc') }),
        el('div', { className: 'form-grid' }, [
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('library.docTitleLabel') }),
            el('input', {
              id: 'doc-title',
              name: 'docTitle',
              type: 'text',
              className: 'text-input',
              placeholder: t('library.docTitlePlaceholder'),
              value: localState.docTitle,
              onInput: (e) => {
                localState.docTitle = e.target.value;
              }
            })
          ]),
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('library.uploadFileLabel') }),
            el('input', {
              id: 'doc-file',
              name: 'docFile',
              type: 'file',
              accept: '.txt,.md,.markdown',
              className: 'file-input',
              onChange: handleDocFileSelected
            })
          ])
        ]),
        el('label', { className: 'form-field' }, [
          el('span', { className: 'info-label', text: t('library.docContentLabel') }),
          el('textarea', {
            id: 'doc-content',
            name: 'docContent',
            className: 'text-area',
            rows: '6',
            placeholder: t('library.docContentPlaceholder'),
            value: localState.docContent,
            onInput: (e) => {
              localState.docContent = e.target.value;
            }
          })
        ]),
        el('details', { className: 'disclosure' }, [
          el('summary', { className: 'disclosure-summary', text: t('library.advancedOptions') }),
          el('div', { className: 'disclosure-body' }, [
            el('div', { className: 'segmented', role: 'group', 'aria-label': t('library.docFormatLabel') }, [
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': localState.docFormat === 'plaintext' ? 'true' : 'false',
                text: t('library.formatPlaintext'),
                onClick: () => {
                  localState.docFormat = 'plaintext';
                  localState.docPreview = null;
                  renderCurrent();
                }
              }),
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': localState.docFormat === 'markdown' ? 'true' : 'false',
                text: 'Markdown (.md)',
                onClick: () => {
                  localState.docFormat = 'markdown';
                  localState.docPreview = null;
                  renderCurrent();
                }
              })
            ]),
            el('div', { className: 'form-grid' }, [
              el('div', { className: 'form-field' }, [
                el('span', { className: 'info-label', id: 'doc-role-label', text: t('library.docRoleLabel') }),
                el('div', { className: 'custom-select' }, [
                  el(
                    'button',
                    {
                      id: 'doc-role',
                      type: 'button',
                      className: 'custom-select-trigger',
                      'aria-haspopup': 'listbox',
                      'aria-expanded': localState.docRoleOpen ? 'true' : 'false',
                      'aria-labelledby': 'doc-role-label doc-role',
                      onClick: () => {
                        localState.docRoleOpen = !localState.docRoleOpen;
                        renderCurrent();
                        if (localState.docRoleOpen) {
                          window.requestAnimationFrame(() => {
                            const activeOpt = document.querySelector('#doc-role-listbox [aria-selected="true"]');
                            activeOpt?.focus();
                          });
                        }
                      },
                      onKeyDown: (e) => {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          localState.docRoleOpen = true;
                          renderCurrent();
                          window.requestAnimationFrame(() => {
                            const activeOpt = document.querySelector('#doc-role-listbox [aria-selected="true"]');
                            activeOpt?.focus();
                          });
                        } else if (e.key === 'Escape' && localState.docRoleOpen) {
                          localState.docRoleOpen = false;
                          renderCurrent();
                        }
                      }
                    },
                    [
                      el('span', {
                        className: 'custom-select-value',
                        text: t((roleOptions.find(([v]) => v === localState.docRole) || roleOptions[roleOptions.length - 1])[1])
                      }),
                      el('span', { className: 'custom-select-caret', 'aria-hidden': 'true', text: localState.docRoleOpen ? '▴' : '▾' })
                    ]
                  ),
                  localState.docRoleOpen
                    ? el(
                        'ul',
                        {
                          id: 'doc-role-listbox',
                          className: 'custom-select-menu',
                          role: 'listbox',
                          'aria-labelledby': 'doc-role-label'
                        },
                        roleOptions.map(([val, labelKey], idx) => {
                          const isSelected = localState.docRole === val;
                          return el('li', { role: 'presentation' }, [
                            el('button', {
                              type: 'button',
                              role: 'option',
                              className: isSelected ? 'custom-select-option is-selected' : 'custom-select-option',
                              'aria-selected': isSelected ? 'true' : 'false',
                              text: t(labelKey),
                              onClick: () => {
                                localState.docRole = val;
                                localState.docRoleOpen = false;
                                renderCurrent();
                                document.getElementById('doc-role')?.focus();
                              },
                              onKeyDown: (e) => {
                                const items = [...document.querySelectorAll('#doc-role-listbox .custom-select-option')];
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  items[(idx + 1) % items.length]?.focus();
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  items[(idx - 1 + items.length) % items.length]?.focus();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  localState.docRoleOpen = false;
                                  renderCurrent();
                                  document.getElementById('doc-role')?.focus();
                                } else if (e.key === 'Tab') {
                                  localState.docRoleOpen = false;
                                  renderCurrent();
                                }
                              }
                            })
                          ]);
                        })
                      )
                    : null
                ])
              ]),
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('library.docOrderLabel') }),
                el('input', {
                  id: 'doc-order',
                  name: 'docOrder',
                  type: 'number',
                  min: '0',
                  className: 'text-input compact-number',
                  placeholder: String(docs.length),
                  value: localState.docOrder,
                  onInput: (e) => {
                    localState.docOrder = e.target.value;
                  }
                })
              ]),
              el('label', { className: 'form-field' }, [
                el('span', { className: 'info-label', text: t('library.docIdLabel') }),
                el('input', {
                  id: 'doc-id',
                  name: 'docId',
                  type: 'text',
                  className: 'text-input mono',
                  placeholder: t('library.docIdPlaceholder'),
                  value: localState.docId,
                  onInput: (e) => {
                    localState.docId = e.target.value;
                  }
                })
              ])
            ])
          ])
        ]),
        localState.docError ? el('div', { className: 'error-banner', role: 'alert', text: localState.docError }) : null,
        el('div', { className: 'button-row' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            disabled: localState.docSubmitting,
            text: t('library.docPreviewBtn'),
            onClick: runDocPreview
          })
        ]),
        docPreview
          ? el('div', { className: 'preview-box', id: 'doc-preview-result' }, [
              el('div', { className: 'panel-header' }, [
                el('strong', { text: `${t('library.previewTitle')}: ${docPreview.title}` }),
                el('span', { className: 'active-badge', text: formatBytes(docPreview.byteLength) })
              ]),
              docPreview.exceedsPackBudget
                ? el('div', { className: 'error-banner', role: 'alert', text: t('library.docExceedsBudgetError') })
                : null,
              docPreview.duplicate
                ? el('div', { className: 'notice-box warning-box' }, [
                    el('strong', { text: `${t('library.docDuplicateTitle')}: ${docPreview.documentId}` }),
                    el('label', { className: 'checkbox-row' }, [
                      el('input', {
                        id: 'doc-replace-confirm',
                        name: 'docReplaceExisting',
                        type: 'checkbox',
                        checked: localState.docReplaceExisting,
                        onChange: (e) => {
                          localState.docReplaceExisting = e.target.checked;
                          renderCurrent();
                        }
                      }),
                      el('span', { text: t('library.docReplaceLabel') })
                    ])
                  ])
                : null,
              docPreview.headingCandidates.length > 0
                ? el('div', { className: 'notice-box' }, [
                    el('strong', { text: t('library.docCandidatesTitle') }),
                    ...docPreview.headingCandidates.map((c) =>
                      el('label', { className: 'checkbox-row' }, [
                        el('input', {
                          id: `promote-${c.blockId}`,
                          name: `promote_${c.blockId}`,
                          type: 'checkbox',
                          checked: localState.docPromotedIds.has(c.blockId),
                          onChange: (e) => {
                            if (e.target.checked) localState.docPromotedIds.add(c.blockId);
                            else localState.docPromotedIds.delete(c.blockId);
                            renderCurrent();
                          }
                        }),
                        el('span', {
                          text: (() => {
                            const candBlk = docPreview.blocks.find((b) => b.id === c.blockId);
                            const label = candBlk?.plainText ? ` "${candBlk.plainText}"` : '';
                            return `L${c.line}${label} [${c.detectedAs}, ${c.confidence}]: ${c.reason}`;
                          })()
                        })
                      ])
                    )
                  ])
                : null,
              docPreview.ambiguities.length > 0
                ? el('div', { className: 'notice-box' }, [
                    el('strong', { text: t('library.docAmbiguitiesTitle') }),
                    el(
                      'ul',
                      { className: 'feature-list' },
                      docPreview.ambiguities.slice(0, 12).map((a) => el('li', { text: `L${a.line} ${a.code}: ${a.message}` }))
                    )
                  ])
                : null,
              el('div', { className: 'button-row' }, [
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  disabled: !canConfirmDoc,
                  text: t('library.docConfirmBtn'),
                  onClick: confirmDocImport
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  text: t('library.discardPreviewBtn'),
                  onClick: () => {
                    localState.docPreview = null;
                    localState.docReplaceExisting = false;
                    localState.docPromotedIds = new Set();
                    renderCurrent();
                  }
                })
              ])
            ])
          : null
      ])
    ]);
  }

  function renderImportPreview() {
    const preview = localState.preview;
    if (!preview) return null;

    const needsDupResolution = preview.duplicate && !localState.replaceExisting;
    const canConfirm = preview.valid && !needsDupResolution && !localState.submitting;

    return el('div', { className: 'preview-box', id: 'import-preview-panel' }, [
      el('div', { className: 'panel-header' }, [
        el('strong', { text: t('library.previewTitle') }),
        el('span', {
          className: preview.valid ? 'active-badge' : 'error-badge',
          text: preview.valid ? t('library.previewValid') : t('library.previewInvalid')
        })
      ]),
      el('p', { className: 'body-muted mono', text: `${preview.format.toUpperCase()} · ${preview.bytes} bytes` }),
      preview.errors.length > 0
        ? el('div', { className: 'error-banner' }, [
            el('strong', { text: t('library.validationErrors') }),
            el('ul', { className: 'feature-list' }, preview.errors.map((e) => el('li', { text: `${e.field}: ${e.message}` })))
          ])
        : null,
      preview.pack
        ? el('div', { className: 'info-grid' }, [
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('library.fieldTitle') }),
              el('span', { className: 'info-value', text: preview.pack.metadata.title })
            ]),
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('library.fieldId') }),
              el('span', { className: 'info-value mono', text: preview.pack.id })
            ]),
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('library.fieldVersion') }),
              el('span', { className: 'info-value mono', text: preview.pack.metadata.version })
            ]),
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: t('library.fieldContents') }),
              el('span', {
                className: 'info-value mono',
                text: `${preview.pack.locations.length} loc · ${preview.pack.entities.length} ent · ${preview.pack.characters.length} chr · ${preview.pack.customSections.length} ext`
              })
            ])
          ])
        : null,
      preview.duplicate
        ? el('div', { className: 'notice-box warning-box' }, [
            el('strong', { text: `${t('library.duplicateTitle')}: ${preview.pack.id}` }),
            el('p', { className: 'body-muted', text: t('library.duplicateHint') }),
            el('label', { className: 'checkbox-row' }, [
              el('input', {
                id: 'replace-existing-confirm',
                name: 'replaceExisting',
                type: 'checkbox',
                checked: localState.replaceExisting,
                onChange: (event) => {
                  localState.replaceExisting = event.target.checked;
                  renderCurrent();
                }
              }),
              el('span', { text: t('library.replaceExistingLabel') })
            ])
          ])
        : null,
      preview.warnings.length > 0
        ? el('div', { className: 'notice-box' }, [
            el('strong', { text: t('library.warningsTitle') }),
            el('ul', { className: 'feature-list' }, preview.warnings.map((w) => el('li', { text: w })))
          ])
        : null,
      preview.ignoredContent.length > 0
        ? el('div', { className: 'notice-box' }, [
            el('strong', { text: t('library.ignoredTitle') }),
            el('ul', { className: 'feature-list' }, preview.ignoredContent.map((w) => el('li', { text: w })))
          ])
        : null,
      el('div', { className: 'button-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          disabled: !canConfirm,
          text: t('library.confirmImportBtn'),
          onClick: confirmImport
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: t('library.discardPreviewBtn'),
          onClick: () => {
            localState.preview = null;
            localState.replaceExisting = false;
            renderCurrent();
          }
        })
      ])
    ]);
  }

  function renderImportSection() {
    return el('section', { className: 'panel', id: 'import-panel' }, [
      el('div', {}, [
        el('h2', { className: 'section-heading', text: t('library.importTitle') }),
        el('p', { className: 'body-muted', text: t('library.importDesc') })
      ]),
      el('label', { className: 'form-field' }, [
        el('span', { className: 'info-label', text: t('library.uploadFileLabel') }),
        el('input', {
          id: 'import-file',
          name: 'importFile',
          type: 'file',
          accept: '.json,.md,.markdown,.txt',
          className: 'file-input',
          onChange: handleFileSelected
        })
      ]),
      el('label', { className: 'form-field' }, [
        el('span', { className: 'info-label', text: t('library.pasteContentLabel') }),
        el('textarea', {
          id: 'import-content',
          name: 'importContent',
          className: 'text-area',
          rows: '8',
          placeholder: t('library.pasteContentPlaceholder'),
          value: localState.importContent,
          onInput: (event) => {
            localState.importContent = event.target.value;
          }
        })
      ]),
      el('details', { className: 'disclosure' }, [
        el('summary', { className: 'disclosure-summary', text: t('library.advancedOptions') }),
        el('div', { className: 'disclosure-body' }, [
          el('div', { className: 'control-row' }, [
            el('span', { className: 'info-label', text: t('library.importFormatLabel') }),
            el('div', { className: 'segmented', role: 'group', 'aria-label': t('library.importFormatLabel') }, [
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': localState.importFormat === 'markdown' ? 'true' : 'false',
                text: 'Text / Markdown',
                onClick: () => {
                  localState.importFormat = 'markdown';
                  localState.preview = null;
                  renderCurrent();
                }
              }),
              el('button', {
                type: 'button',
                className: 'segmented-btn',
                'aria-pressed': localState.importFormat === 'json' ? 'true' : 'false',
                text: 'JSON',
                onClick: () => {
                  localState.importFormat = 'json';
                  localState.preview = null;
                  renderCurrent();
                }
              })
            ])
          ]),
          el('label', { className: 'form-field' }, [
            el('span', { className: 'info-label', text: t('library.overrideIdLabel') }),
            el('input', {
              id: 'import-override-id',
              name: 'overrideId',
              type: 'text',
              className: 'text-input mono',
              placeholder: t('library.overrideIdPlaceholder'),
              value: localState.overrideId,
              onInput: (event) => {
                localState.overrideId = event.target.value;
              }
            })
          ])
        ])
      ]),
      localState.importError ? el('div', { className: 'error-banner', role: 'alert', text: localState.importError }) : null,
      el('div', { className: 'button-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          disabled: localState.submitting,
          text: t('library.previewBtn'),
          onClick: runPreview
        })
      ]),
      renderImportPreview()
    ]);
  }

  function renderPackCard(pack) {
    const isConfirming = localState.confirmDeleteId === pack.id;
    return el('li', { className: pack.active ? 'pack-card is-active' : 'pack-card' }, [
      el('div', { className: 'pack-card-main' }, [
        el('div', { className: 'pack-card-header' }, [
          el('strong', { className: 'pack-title', text: pack.title }),
          pack.active ? el('span', { className: 'active-badge', text: t('library.activeBadge') }) : null
        ]),
        pack.description ? el('p', { className: 'body-muted', text: pack.description }) : null,
        el('p', {
          className: 'pack-meta mono',
          text: `${pack.id} · v${pack.version} · ${pack.language} · ${pack.source.format.toUpperCase()} · ${pack.counts.locations} loc · ${pack.counts.characters} chr · ${pack.counts.rules} rules`
        }),
        pack.tags.length > 0
          ? el('div', { className: 'tag-row' }, pack.tags.map((tag) => el('span', { className: 'tag-chip', text: tag })))
          : null
      ]),
      el('div', { className: 'button-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: t('library.inspectBtn'),
          onClick: () => inspectPack(pack.id)
        }),
        !pack.active
          ? el('button', {
              type: 'button',
              className: 'btn btn-primary',
              text: t('library.setActive'),
              onClick: () => selectPack(pack.id)
            })
          : null,
        !isConfirming
          ? el('button', {
              type: 'button',
              className: 'btn btn-danger-outline',
              text: t('library.deleteBtn'),
              onClick: () => {
                localState.confirmDeleteId = pack.id;
                renderCurrent();
              }
            })
          : null
      ]),
      isConfirming
        ? el('div', { className: 'notice-box warning-box confirm-delete-box' }, [
            el('span', {
              text: pack.active ? t('library.confirmDeleteActiveText') : t('library.confirmDeleteText')
            }),
            el('div', { className: 'button-row' }, [
              el('button', {
                type: 'button',
                className: 'btn btn-danger',
                text: t('library.confirmDeleteBtn'),
                onClick: () => deletePack(pack.id)
              }),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: t('library.cancelBtn'),
                onClick: () => {
                  localState.confirmDeleteId = null;
                  renderCurrent();
                }
              })
            ])
          ])
        : null
    ]);
  }

  function renderInto(container, refs) {
    containerRef = container;
    refs.pageEyebrow.textContent = t('library.eyebrow');
    refs.pageTitle.textContent = t('library.title');

    if (!localState.loaded && !localState.loading) {
      refreshList();
      return;
    }

    const activePack = localState.packs.find((p) => p.id === localState.activePackId);

    replaceChildren(
      container,
      localState.error ? el('div', { className: 'error-banner', role: 'alert', text: localState.error }) : null,
      localState.activePackWarning ? el('div', { className: 'notice-box warning-box', text: localState.activePackWarning }) : null,
      el('section', { className: 'panel' }, [
        el('div', { className: 'panel-header' }, [
          el('div', {}, [
            el('h2', { className: 'section-heading', text: t('library.packsHeading') }),
            el('p', {
              className: 'body-muted',
              text: activePack
                ? `${t('library.currentActivePrefix')}: ${activePack.title}`
                : t('library.noActivePack')
            })
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            text: t('library.refreshBtn'),
            onClick: refreshList
          })
        ]),
        localState.loading && !localState.loaded
          ? el('p', { className: 'body-muted', text: t('library.loading') })
          : localState.packs.length === 0
            ? el('p', { className: 'body-muted', text: t('library.emptyState') })
            : el('ul', { className: 'pack-list' }, localState.packs.map(renderPackCard)),
        localState.corruptPacks.length > 0
          ? el('div', { className: 'notice-box warning-box' }, [
              el('strong', { text: t('library.corruptHeading') }),
              el(
                'ul',
                { className: 'feature-list' },
                localState.corruptPacks.map((c) => el('li', { text: `${c.filename}: ${c.reason}` }))
              )
            ])
          : null
      ]),
      localState.inspectedPack ? renderPackInspector(localState.inspectedPack) : null,
      renderImportSection()
    );
  }

  let savedRefs = null;
  document.addEventListener('click', (event) => {
    if (!localState.docRoleOpen) return;
    if (event.target.closest?.('.custom-select')) return;
    localState.docRoleOpen = false;
    renderCurrent();
  });

  function renderCurrent() {
    if (containerRef && savedRefs) {
      renderInto(containerRef, savedRefs);
    }
  }

  return {
    render(container, refs) {
      savedRefs = refs;
      renderInto(container, refs);
    }
  };
}
