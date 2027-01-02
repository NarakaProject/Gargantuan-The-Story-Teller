import { I18N } from './i18n.js';

const PROVIDERS = [
  { id: 'gemini', label: 'Gemini', needsUrl: false, defaultUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'groq', label: 'Groq', needsUrl: false, defaultUrl: 'https://api.groq.com/openai/v1' },
  { id: 'openai', label: 'OpenAI-Compatible', needsUrl: true, defaultUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', needsUrl: false, defaultUrl: 'https://api.anthropic.com/v1' },
  { id: 'local', label: 'Local', needsUrl: true, defaultUrl: 'http://localhost:11434/v1' },
  { id: 'default', label: 'Default Provider', needsUrl: true, defaultUrl: 'http://127.0.0.1:8080/v1' }
];

const DEFAULT_CF_MODELS = [
  '@cf/black-forest-labs/flux-1-schnell',
  '@cf/stabilityai/stable-diffusion-xl-base-1.0'
];

function bannerUrlFor(world) {
  if (!world?.bannerFile) return '';
  return `/api/assets/worlds/${encodeURIComponent(world.bannerFile)}?v=${encodeURIComponent(world.updatedAt || '1')}`;
}

function makeWorldCover(world) {
  const cover = document.createElement('div');
  const url = bannerUrlFor(world);
  if (url) {
    cover.className = 'world-card-cover';
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      cover.className = 'world-card-cover placeholder';
      const span = document.createElement('span');
      span.className = 'world-card-cover-icon';
      span.textContent = (world.title || 'G').trim().charAt(0).toUpperCase();
      cover.replaceChildren(span);
    }, { once: true });
    cover.appendChild(img);
  } else {
    cover.className = 'world-card-cover placeholder';
    const span = document.createElement('span');
    span.className = 'world-card-cover-icon';
    span.textContent = (world.title || 'G').trim().charAt(0).toUpperCase();
    cover.appendChild(span);
  }
  return cover;
}

function providerLabel(prov) {
  return prov.id === 'default' ? t('defaultProviderLabel') : prov.label;
}

const state = {
  settings: null,
  worlds: [],
  sessions: [],
  activeSession: null,
  selectedWorldId: null,
  editingWorldId: null,
  worldDocsDraft: [],
  worldDocIdx: 0,
  worldLoreMode: 'full',
  worldPresetsDraft: [],
  worldEditorTab: 'overview',
  newStoryWorldId: null,
  editingMsgId: null,
  aiTab: 'groq',
  aiDraft: null,
  streaming: false,
  abortController: null,
  lastFailedChat: null,
  importTarget: null,
  dpStatus: null,
  dpSelectedId: 'py'
};

const $ = (id) => document.getElementById(id);

function t(key) {
  const lang = state.settings?.lang === 'id' ? 'id' : 'en';
  return I18N[lang][key] || I18N.en[key] || key;
}

function cleanErrorText(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Request failed.';
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (typeof j?.error?.message === 'string') return j.error.message;
      if (typeof j?.error === 'string') return j.error;
      if (typeof j?.message === 'string') return j.message;
    } catch { /* fall through */ }
  }
  return s;
}

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = isError ? 'toast error' : 'toast';
  el.textContent = isError ? cleanErrorText(msg) : msg;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(url, method = 'GET', body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeIcon(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

const ICONS = {
  regen: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  copy: ['M9 9h11v11H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
  undo: ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'],
  plus: ['M12 5v14', 'M5 12h14'],
  book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z'],
  story: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
  sun: ['M12 3v2', 'M12 19v2', 'M4.93 4.93l1.41 1.41', 'M17.66 17.66l1.41 1.41', 'M3 12h2', 'M19 12h2', 'M4.93 19.07l1.41-1.41', 'M17.66 6.34l1.41-1.41', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z'],
  moon: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z'],
  globe: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z']
};

/**
 * Lightweight, XSS-safe Markdown renderer using DOM nodes exclusively (no innerHTML).
 * Supports: ***bold italic***, **bold**, *italic*, `code`, > blockquotes,
 * bullet lists (- / *), numbered lists (1.), and horizontal rules (---).
 */
function appendInlineMarkdown(target, text) {
  const re = /(`[^`\n]+`|\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      target.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith('`')) {
      const code = document.createElement('code');
      code.textContent = tok.slice(1, -1);
      target.appendChild(code);
    } else if (tok.startsWith('***')) {
      const strong = document.createElement('strong');
      const em = document.createElement('em');
      em.textContent = tok.slice(3, -3);
      strong.appendChild(em);
      target.appendChild(strong);
    } else if (tok.startsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      target.appendChild(strong);
    } else if (tok.startsWith('*')) {
      const em = document.createElement('em');
      em.textContent = tok.slice(1, -1);
      target.appendChild(em);
    }
    last = re.lastIndex;
  }
  if (last < text.length) {
    target.appendChild(document.createTextNode(text.slice(last)));
  }
}

function renderMarkdown(container, rawText) {
  const frag = document.createDocumentFragment();
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  const flushParagraph = (paraLines) => {
    if (paraLines.length === 0) return;
    const p = document.createElement('p');
    paraLines.forEach((line, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, line);
    });
    frag.appendChild(p);
  };

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      frag.appendChild(document.createElement('hr'));
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const bq = document.createElement('blockquote');
      quoteLines.forEach((ql, idx) => {
        if (idx > 0) bq.appendChild(document.createElement('br'));
        appendInlineMarkdown(bq, ql);
      });
      frag.appendChild(bq);
      continue;
    }

    // Bullet list
    if (/^[-*+]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].trim().replace(/^[-*+]\s+/, ''));
        ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(ul);
      continue;
    }

    // Numbered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].trim().replace(/^\d+[.)]\s+/, ''));
        ol.appendChild(li);
        i += 1;
      }
      frag.appendChild(ol);
      continue;
    }

    // Regular paragraph
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur || /^(?:---+|\*\*\*+|___+)$/.test(cur) || /^>\s?/.test(cur) || /^[-*+]\s+/.test(cur) || /^\d+[.)]\s+/.test(cur)) {
        break;
      }
      paraLines.push(lines[i]);
      i += 1;
    }
    flushParagraph(paraLines);
  }

  container.replaceChildren(frag);
}

function hasUsableKeys(providerId, pCfg) {
  if (!pCfg?.model?.trim()) return false;
  if (providerId === 'local' || providerId === 'default') return true;
  return Boolean(pCfg.hasKey);
}

function showChatErrorBanner(msg, retryOpts = null) {
  state.lastFailedChat = retryOpts;
  const banner = $('chat-error-banner');
  if (!banner) return;
  $('chat-error-text').textContent = cleanErrorText(msg);
  $('chat-retry-btn').classList.toggle('hidden', !retryOpts);
  banner.classList.remove('hidden');
}

function hideChatErrorBanner() {
  state.lastFailedChat = null;
  $('chat-error-banner')?.classList.add('hidden');
}

function isWorldCompressed(world) {
  return Boolean(world && world.loreMode === 'compressed' && world.compressedLore?.trim());
}

function makeLoreBadge(world) {
  const compressed = isWorldCompressed(world);
  const badge = document.createElement('span');
  badge.className = compressed ? 'lore-badge compressed' : 'lore-badge';
  badge.textContent = compressed ? t('loreBadgeCompressed') : t('loreBadgeFull');
  return badge;
}

function triggerJsonImport(mode, worldId = null) {
  state.importTarget = { mode, worldId };
  const input = $('import-file-input');
  input.value = '';
  input.click();
}

function closeModelPopover() {
  $('model-popover')?.classList.add('hidden');
  $('model-pill-btn')?.setAttribute('aria-expanded', 'false');
}

function updateModelPill() {
  const pillLabel = $('model-pill-label');
  const pillDot = $('model-pill-dot');
  if (!pillLabel || !pillDot || !state.settings) return;
  const activeId = state.settings.activeProvider;
  const p = state.settings.providers?.[activeId];
  const ready = hasUsableKeys(activeId, p);
  pillLabel.textContent = p?.model?.trim() || activeId;
  pillDot.className = ready ? 'dot ready' : 'dot';
}

function renderModelPopover() {
  const pop = $('model-popover');
  if (!pop || !state.settings) return;
  pop.replaceChildren();

  let count = 0;
  for (const prov of PROVIDERS) {
    const pCfg = state.settings.providers?.[prov.id];
    const ready = hasUsableKeys(prov.id, pCfg);
    if (!ready && state.settings.activeProvider !== prov.id) continue;
    count += 1;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'menuitem';
    btn.className = state.settings.activeProvider === prov.id ? 'model-pop-item active' : 'model-pop-item';

    const meta = document.createElement('div');
    meta.className = 'model-pop-meta';
    const provSpan = document.createElement('span');
    provSpan.className = 'model-pop-prov';
    provSpan.textContent = providerLabel(prov);
    const modelSpan = document.createElement('span');
    modelSpan.className = 'model-pop-model';
    modelSpan.textContent = pCfg?.model?.trim() || '—';
    meta.append(provSpan, modelSpan);

    const dot = document.createElement('span');
    dot.className = ready ? 'dot ready' : 'dot';
    btn.append(meta, dot);

    btn.addEventListener('click', async () => {
      closeModelPopover();
      try {
        state.settings = await api('/api/settings', 'PUT', { activeProvider: prov.id });
        applyThemeAndLang();
        toast(`${providerLabel(prov)}: ${pCfg?.model || ''}`);
      } catch (err) {
        toast(err.message, true);
      }
    });
    pop.appendChild(btn);
  }

  if (count === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = t('noOtherProviders');
    pop.appendChild(empty);
  }

  const div = document.createElement('div');
  div.className = 'model-pop-divider';
  pop.appendChild(div);

  const manage = document.createElement('button');
  manage.type = 'button';
  manage.role = 'menuitem';
  manage.className = 'model-pop-item';
  manage.textContent = t('openAiSettingsShort');
  manage.addEventListener('click', () => {
    closeModelPopover();
    openAiModal();
  });
  pop.appendChild(manage);
}

function isAiReady() {
  if (!state.settings) return false;
  const p = state.settings.providers?.[state.settings.activeProvider];
  return hasUsableKeys(state.settings.activeProvider, p);
}

function applyThemeAndLang() {
  const theme = state.settings?.theme === 'dark' ? 'dark' : 'light';
  const lang = state.settings?.lang === 'id' ? 'id' : 'en';
  document.documentElement.dataset.theme = theme;
  document.documentElement.lang = lang;

  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  $('composer-input').placeholder = t('composerPlaceholder');
  $('world-desc-input').placeholder = t('worldDescPlaceholder');
  $('world-banner-prompt-input').placeholder = t('worldBannerPromptPlaceholder');
  $('cf-token-input').placeholder = t('cfTokenPlaceholder');
  $('dp-cookies-input').placeholder = t('dpCookiesPlaceholder');
  $('ai-keys-input').placeholder = t('keysPlaceholderKeep');
  const newWorldLbl = $('new-world-label');
  if (newWorldLbl) newWorldLbl.textContent = t('newWorld').replace(/^\+\s*/, '');
  const versionEl = $('app-version');
  if (versionEl && state.settings?.appVersion) {
    versionEl.textContent = `v${state.settings.appVersion}`;
  }

  const themeBtn = $('theme-toggle-btn');
  const themeLbl = document.createElement('span');
  themeLbl.textContent = theme === 'dark' ? t('themeLight') : t('themeDark');
  themeBtn.replaceChildren(makeIcon(theme === 'dark' ? ICONS.sun : ICONS.moon), themeLbl);

  const langBtn = $('lang-toggle-btn');
  const langLbl = document.createElement('span');
  langLbl.textContent = lang === 'en' ? 'ID' : 'EN';
  langBtn.replaceChildren(makeIcon(ICONS.globe), langLbl);
  $('ai-status-dot').className = isAiReady() ? 'dot ready' : 'dot';
  $('model-pill-btn')?.setAttribute('title', t('switchModel'));
  $('brand-home-btn')?.setAttribute('title', t('home'));
  updateWorldPresetTabLabel();
  updateModelPill();
}

function isMobileViewport() {
  return window.matchMedia('(max-width: 800px)').matches;
}

function closeMobileSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.remove('open');
}

function closeSidebar() {
  if (isMobileViewport()) {
    closeMobileSidebar();
  } else {
    $('app-shell').classList.add('sidebar-collapsed');
  }
}

function openSidebar() {
  if (isMobileViewport()) {
    $('sidebar').classList.add('open');
    $('sidebar-backdrop').classList.add('open');
  } else {
    $('app-shell').classList.remove('sidebar-collapsed');
  }
}

function goHome() {
  hideChatErrorBanner();
  state.activeSession = null;
  state.selectedWorldId = null;
  state.editingMsgId = null;
  closeMobileSidebar();
  renderSidebar();
  renderMain();
}

function selectWorld(worldId) {
  hideChatErrorBanner();
  state.activeSession = null;
  state.selectedWorldId = worldId;
  state.editingMsgId = null;
  closeMobileSidebar();
  renderSidebar();
  renderMain();
}

function openConfirmDialog({ title, target = '', message, confirmLabel, danger = true }) {
  return new Promise((resolve) => {
    const dlg = $('confirm-modal');
    const titleEl = $('confirm-modal-title');
    const targetEl = $('confirm-modal-target');
    const msgEl = $('confirm-modal-message');
    const cancelBtn = $('confirm-cancel-btn');
    const closeBtn = $('confirm-close-btn');
    const acceptBtn = $('confirm-accept-btn');

    titleEl.textContent = title;
    if (target) {
      targetEl.textContent = target;
      targetEl.classList.remove('hidden');
    } else {
      targetEl.textContent = '';
      targetEl.classList.add('hidden');
    }
    msgEl.textContent = message;
    acceptBtn.textContent = confirmLabel || t('confirmDeleteBtn');
    acceptBtn.className = danger ? 'btn btn-danger-solid' : 'btn btn-primary';

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('click', onBackdrop);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      acceptBtn.removeEventListener('click', onAccept);
      if (dlg.open) dlg.close();
      resolve(result);
    };
    const onCancel = (e) => { e?.preventDefault?.(); finish(false); };
    const onAccept = () => finish(true);
    const onBackdrop = (e) => { if (e.target === dlg) finish(false); };

    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('click', onBackdrop);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    acceptBtn.addEventListener('click', onAccept);

    dlg.showModal();
    cancelBtn.focus();
  });
}

function openRenameDialog({ title, label, value, confirmLabel }) {
  return new Promise((resolve) => {
    const dlg = $('rename-modal');
    const form = $('rename-form');
    const titleEl = $('rename-modal-title');
    const labelEl = $('rename-modal-label');
    const input = $('rename-modal-input');
    const cancelBtn = $('rename-cancel-btn');
    const closeBtn = $('rename-close-btn');
    const saveBtn = $('rename-save-btn');

    titleEl.textContent = title || t('renameTitle');
    labelEl.textContent = label || t('renameStoryLabel');
    input.value = value || '';
    saveBtn.textContent = confirmLabel || t('save');

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('click', onBackdrop);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      form.removeEventListener('submit', onSubmit);
      if (dlg.open) dlg.close();
      resolve(result);
    };
    const onCancel = (e) => { e?.preventDefault?.(); finish(null); };
    const onBackdrop = (e) => { if (e.target === dlg) finish(null); };
    const onSubmit = (e) => {
      e.preventDefault();
      finish(input.value);
    };

    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('click', onBackdrop);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    form.addEventListener('submit', onSubmit);

    dlg.showModal();
    input.focus();
    input.select();
  });
}

async function handleRenameStory(session) {
  const nextTitle = await openRenameDialog({
    title: t('renameTitle'),
    label: t('renameStoryLabel'),
    value: session.title,
    confirmLabel: t('save')
  });
  if (nextTitle === null) return;
  const trimmed = nextTitle.trim();
  if (!trimmed || trimmed === session.title) return;
  try {
    const res = await api(`/api/sessions/${session.id}`, 'PUT', { title: trimmed });
    const idx = state.sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      state.sessions[idx] = { ...state.sessions[idx], title: res.session.title, updatedAt: res.session.updatedAt };
    }
    if (state.activeSession?.id === session.id) {
      state.activeSession = res.session;
    }
    toast(t('storyRenamed'));
    renderSidebar();
    renderMain();
  } catch (err) {
    toast(err.message, true);
  }
}

async function handleDeleteStoryFromSidebar(session) {
  const ok = await openConfirmDialog({
    title: t('confirmDeleteStoryTitle'),
    target: session.title,
    message: t('confirmDeleteStory'),
    confirmLabel: t('confirmDeleteBtn'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/sessions/${session.id}`, 'DELETE');
    state.sessions = state.sessions.filter((s) => s.id !== session.id);
    if (state.activeSession?.id === session.id) {
      state.activeSession = null;
      state.selectedWorldId = session.worldId || null;
    }
    toast(t('storyDeleted'));
    renderSidebar();
    renderMain();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderSidebar() {
  const container = $('worlds-list');
  container.replaceChildren();

  for (const world of state.worlds) {
    const group = document.createElement('div');
    group.className = 'world-group';

    const isWorldSelected = !state.activeSession && state.selectedWorldId === world.id;
    const header = document.createElement('div');
    header.className = isWorldSelected ? 'world-header active' : 'world-header';

    const thumb = document.createElement('span');
    thumb.className = 'world-thumb';
    const thumbUrl = bannerUrlFor(world);
    if (thumbUrl) {
      const img = document.createElement('img');
      img.src = thumbUrl;
      img.alt = '';
      img.addEventListener('error', () => thumb.replaceChildren(makeIcon(ICONS.book)), { once: true });
      thumb.appendChild(img);
    } else {
      thumb.appendChild(makeIcon(ICONS.book));
    }

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = isWorldSelected ? 'world-title active' : 'world-title';
    titleBtn.textContent = world.title;
    titleBtn.title = world.title;
    titleBtn.addEventListener('click', () => selectWorld(world.id));

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'world-mini-btn';
    newBtn.title = t('newStoryBtn');
    newBtn.setAttribute('aria-label', `${t('newStoryBtn')} (${world.title})`);
    newBtn.appendChild(makeIcon(ICONS.plus));
    newBtn.addEventListener('click', () => openNewStoryModal(world.id));

    header.append(thumb, titleBtn, newBtn);
    group.appendChild(header);

    const worldSessions = state.sessions.filter((s) => s.worldId === world.id);
    if (worldSessions.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'empty-hint';
      hint.textContent = t('noStories');
      group.appendChild(hint);
    } else {
      const storiesWrap = document.createElement('div');
      storiesWrap.className = 'world-stories';
      for (const s of worldSessions) {
        const row = document.createElement('div');
        row.className = state.activeSession?.id === s.id ? 'story-row active' : 'story-row';

        const itemBtn = document.createElement('button');
        itemBtn.type = 'button';
        itemBtn.className = 'story-item-btn';
        const storyIcon = makeIcon(ICONS.story);
        storyIcon.classList.add('story-item-icon');
        const storyText = document.createElement('span');
        storyText.className = 'story-item-text';
        storyText.textContent = s.title;
        itemBtn.append(storyIcon, storyText);
        itemBtn.title = s.title;
        itemBtn.addEventListener('click', () => loadSession(s.id));

        const actions = document.createElement('div');
        actions.className = 'story-row-actions';

        const renBtn = document.createElement('button');
        renBtn.type = 'button';
        renBtn.className = 'story-row-action';
        renBtn.title = t('rename');
        renBtn.setAttribute('aria-label', `${t('rename')}: ${s.title}`);
        renBtn.appendChild(makeIcon(ICONS.edit));
        renBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          handleRenameStory(s);
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'story-row-action danger';
        delBtn.title = t('delete');
        delBtn.setAttribute('aria-label', `${t('delete')}: ${s.title}`);
        delBtn.appendChild(makeIcon(ICONS.undo));
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          handleDeleteStoryFromSidebar(s);
        });

        actions.append(renBtn, delBtn);
        row.append(itemBtn, actions);
        storiesWrap.appendChild(row);
      }
      group.appendChild(storiesWrap);
    }

    container.appendChild(group);
  }
}

function looksLikeAiErrorText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (s.startsWith('{') && /"error"\s*:/.test(s)) return true;
  return /^(i encountered an error|i seem to be encountering an error|i'm sorry,? i (can't|cannot|couldn't)|sorry,? something went wrong|something went wrong\.?\s*please try again|an error occurred|error:|unable to generate|could not complete your request|i can try to find an image|i can't create (it|an image|images) right now|i cannot (generate|create) (an )?image)|can i try something else for you\?|image creation isn't available|you're signed out.*image/i.test(s);
}

function renderHomeView(chat) {
  $('topbar-world').textContent = '';
  $('topbar-title').textContent = 'Gargantuan';

  const wrap = document.createElement('div');
  wrap.className = 'overview-container';

  const header = document.createElement('div');
  header.className = 'overview-header';
  const h2 = document.createElement('h2');
  h2.textContent = t('welcomeTitle');
  const p = document.createElement('p');
  p.textContent = t('welcomeDesc');
  header.append(h2, p);

  if (!isAiReady()) {
    const warn = document.createElement('p');
    warn.textContent = t('welcomeNoAi');
    header.appendChild(warn);
  }

  const actions = document.createElement('div');
  actions.className = 'overview-actions';
  if (state.worlds.length > 0) {
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'btn btn-primary';
    startBtn.textContent = t('newStoryBtn');
    startBtn.addEventListener('click', () => openNewStoryModal(state.worlds[0].id));
    actions.appendChild(startBtn);
  }
  const worldBtn = document.createElement('button');
  worldBtn.type = 'button';
  worldBtn.className = state.worlds.length > 0 ? 'btn' : 'btn btn-primary';
  worldBtn.textContent = t('newWorld');
  worldBtn.addEventListener('click', () => openWorldModal(null));
  actions.appendChild(worldBtn);

  const importWorldBtn = document.createElement('button');
  importWorldBtn.type = 'button';
  importWorldBtn.className = 'btn';
  importWorldBtn.textContent = t('importWorld');
  importWorldBtn.addEventListener('click', () => triggerJsonImport('world'));
  actions.appendChild(importWorldBtn);

  if (!isAiReady()) {
    const aiBtn = document.createElement('button');
    aiBtn.type = 'button';
    aiBtn.className = 'btn btn-ghost';
    aiBtn.textContent = t('aiSettings');
    aiBtn.addEventListener('click', openAiModal);
    actions.appendChild(aiBtn);
  }
  header.appendChild(actions);
  wrap.appendChild(header);

  if (state.worlds.length > 0) {
    const wSec = document.createElement('div');
    wSec.className = 'overview-section';
    const wTitle = document.createElement('h3');
    wTitle.className = 'overview-section-title';
    wTitle.textContent = t('yourWorlds');
    const wGrid = document.createElement('div');
    wGrid.className = 'overview-grid';
    for (const w of state.worlds) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'overview-card has-cover';
      const cover = makeWorldCover(w);
      const body = document.createElement('div');
      body.className = 'world-card-body';
      const ct = document.createElement('span');
      ct.className = 'overview-card-title';
      ct.textContent = w.title;
      const count = state.sessions.filter((s) => s.worldId === w.id).length;
      const cm = document.createElement('span');
      cm.className = 'overview-meta';
      cm.textContent = `${count} ${count === 1 ? t('storySingular') : t('storyPlural')}`;
      const cs = document.createElement('span');
      const briefDesc = String(w.description || '').trim();
      const showBrief = briefDesc && !looksLikeAiErrorText(briefDesc);
      cs.className = showBrief ? 'overview-card-sub' : 'overview-card-sub muted';
      cs.textContent = showBrief ? briefDesc : t('noDescYet');
      body.append(ct, cs, cm);
      card.append(cover, body);
      card.addEventListener('click', () => selectWorld(w.id));
      wGrid.appendChild(card);
    }
    wSec.append(wTitle, wGrid);
    wrap.appendChild(wSec);
  }

  if (state.sessions.length > 0) {
    const sSec = document.createElement('div');
    sSec.className = 'overview-section';
    const sTitle = document.createElement('h3');
    sTitle.className = 'overview-section-title';
    sTitle.textContent = t('recentStories');
    const sGrid = document.createElement('div');
    sGrid.className = 'overview-grid';
    const recent = [...state.sessions]
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, 6);
    for (const s of recent) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'overview-card';
      const w = state.worlds.find((x) => x.id === s.worldId);
      const ct = document.createElement('span');
      ct.className = 'overview-card-title';
      ct.textContent = s.title;
      const cm = document.createElement('span');
      cm.className = 'overview-meta';
      cm.textContent = w?.title || '';
      card.append(ct, cm);
      card.addEventListener('click', () => loadSession(s.id));
      sGrid.appendChild(card);
    }
    sSec.append(sTitle, sGrid);
    wrap.appendChild(sSec);
  }

  chat.replaceChildren(wrap);
}

function renderWorldOverview(chat, world) {
  $('topbar-world').textContent = t('yourWorlds');
  $('topbar-title').textContent = world.title;
  chat.classList.add('is-world-overview');

  const stage = document.createElement('div');
  stage.className = 'world-stage';

  // Full-bleed atmospheric banner backdrop (adapts dynamically with/without sidebar)
  const backdrop = document.createElement('div');
  backdrop.className = 'world-backdrop';
  const heroUrl = bannerUrlFor(world);
  if (heroUrl) {
    const img = document.createElement('img');
    img.src = heroUrl;
    img.alt = world.title;
    img.addEventListener('error', () => img.remove(), { once: true });
    backdrop.appendChild(img);
  }
  const scrim = document.createElement('div');
  scrim.className = 'world-backdrop-scrim';
  backdrop.appendChild(scrim);
  stage.appendChild(backdrop);

  // Floating translucent editorial sheet
  const sheet = document.createElement('div');
  sheet.className = 'world-sheet';

  const head = document.createElement('div');
  head.className = 'world-sheet-head';

  const titleRow = document.createElement('div');
  titleRow.className = 'world-sheet-title-row';
  const h2 = document.createElement('h2');
  h2.textContent = world.title;
  titleRow.append(h2, makeLoreBadge(world));

  const actions = document.createElement('div');
  actions.className = 'world-sheet-actions';
  const newStoryBtn = document.createElement('button');
  newStoryBtn.type = 'button';
  newStoryBtn.className = 'btn btn-primary';
  newStoryBtn.textContent = t('newStoryBtn');
  newStoryBtn.addEventListener('click', () => openNewStoryModal(world.id));
  const editWorldBtn = document.createElement('button');
  editWorldBtn.type = 'button';
  editWorldBtn.className = 'btn';
  editWorldBtn.textContent = t('editWorldFull');
  editWorldBtn.addEventListener('click', () => openWorldModal(world));
  const exportWorldBtn = document.createElement('button');
  exportWorldBtn.type = 'button';
  exportWorldBtn.className = 'btn';
  exportWorldBtn.textContent = t('exportJson');
  exportWorldBtn.addEventListener('click', () => {
    window.location.href = `/api/worlds/${encodeURIComponent(world.id)}/export`;
  });
  actions.append(newStoryBtn, editWorldBtn, exportWorldBtn);
  head.append(titleRow, actions);

  // Brief player-facing description (never leak raw lore rules here)
  const brief = String(world.description || '').trim();
  const isSavedError = looksLikeAiErrorText(brief);

  const makeOverviewGenBtn = (labelKey = 'regenDescBtn') => {
    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'btn btn-sm';
    genBtn.textContent = t(labelKey);
    genBtn.addEventListener('click', async () => {
      genBtn.disabled = true;
      genBtn.textContent = t('generatingDesc');
      try {
        const res = await api(`/api/worlds/${encodeURIComponent(world.id)}/describe`, 'POST', {
          lang: state.settings?.lang || 'en',
          persist: true
        });
        const idx = state.worlds.findIndex((x) => x.id === world.id);
        if (idx >= 0 && res.world) state.worlds[idx] = res.world;
        toast(t('descGeneratedToast'));
        renderMain();
      } catch (err) {
        toast(err.message, true);
        genBtn.disabled = false;
        genBtn.textContent = t(labelKey);
      }
    });
    return genBtn;
  };

  const makeWriteDescBtn = () => {
    const writeBtn = document.createElement('button');
    writeBtn.type = 'button';
    writeBtn.className = 'btn btn-sm';
    writeBtn.textContent = t('addDescBtn');
    writeBtn.addEventListener('click', () => {
      openWorldModal(world);
      setTimeout(() => $('world-desc-input')?.focus(), 40);
    });
    return writeBtn;
  };

  if (brief && !isSavedError) {
    const descRow = document.createElement('div');
    descRow.className = 'overview-desc-row';
    const descEl = document.createElement('p');
    descEl.className = 'overview-desc';
    descEl.textContent = brief;
    const descActions = document.createElement('div');
    descActions.className = 'overview-desc-actions';
    descActions.append(makeOverviewGenBtn('regenDescBtn'));
    descRow.append(descEl, descActions);
    head.appendChild(descRow);
  } else {
    const emptyBar = document.createElement('div');
    emptyBar.className = isSavedError ? 'overview-desc-empty warn' : 'overview-desc-empty';
    const msgSpan = document.createElement('span');
    msgSpan.textContent = isSavedError ? t('descSavedErrorWarning') : t('noDescYet');
    emptyBar.append(msgSpan, makeOverviewGenBtn(isSavedError ? 'retryBtn' : 'generateDescBtn'), makeWriteDescBtn());
    head.appendChild(emptyBar);
  }
  sheet.appendChild(head);

  // Quick Start presets (top priority right below world header)
  const presets = Array.isArray(world.presets) ? world.presets : [];
  if (presets.length > 0) {
    const pSec = document.createElement('div');
    pSec.className = 'overview-section';
    const pTitle = document.createElement('h3');
    pTitle.className = 'overview-section-title';
    pTitle.textContent = t('quickStarts');
    const grid = document.createElement('div');
    grid.className = 'showcase-grid';
    for (const preset of presets) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'showcase-card';
      const cBody = document.createElement('div');
      cBody.className = 'showcase-card-body';
      const ct = document.createElement('span');
      ct.className = 'showcase-card-title';
      ct.textContent = preset.title;
      const cs = document.createElement('span');
      cs.className = 'showcase-card-sub';
      cs.textContent = preset.premise || preset.characterName || '';
      cBody.append(ct, cs);
      const chev = document.createElement('span');
      chev.className = 'showcase-card-chevron';
      chev.setAttribute('aria-hidden', 'true');
      chev.textContent = '›';
      card.append(cBody, chev);
      card.addEventListener('click', () => startSessionFromPreset(world.id, preset));
      grid.appendChild(card);
    }
    pSec.append(pTitle, grid);
    sheet.appendChild(pSec);
  }

  // Existing stories in this world
  const worldSessions = state.sessions.filter((s) => s.worldId === world.id);
  const sSec = document.createElement('div');
  sSec.className = 'overview-section';
  const sSecHeader = document.createElement('div');
  sSecHeader.className = 'overview-section-header';
  const sTitle = document.createElement('h3');
  sTitle.className = 'overview-section-title';
  sTitle.textContent = t('storiesLabel');
  const importStoryBtn = document.createElement('button');
  importStoryBtn.type = 'button';
  importStoryBtn.className = 'btn btn-sm';
  importStoryBtn.textContent = t('importStory');
  importStoryBtn.addEventListener('click', () => triggerJsonImport('story', world.id));
  sSecHeader.append(sTitle, importStoryBtn);
  sSec.appendChild(sSecHeader);
  if (worldSessions.length === 0) {
    const emptyP = document.createElement('div');
    emptyP.className = 'overview-meta';
    emptyP.textContent = t('noStories');
    sSec.appendChild(emptyP);
  } else {
    const sGrid = document.createElement('div');
    sGrid.className = 'showcase-grid';
    for (const s of worldSessions) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'showcase-card';
      const cBody = document.createElement('div');
      cBody.className = 'showcase-card-body';
      const ct = document.createElement('span');
      ct.className = 'showcase-card-title';
      ct.textContent = s.title;
      cBody.appendChild(ct);
      if (s.characterName) {
        const cm = document.createElement('span');
        cm.className = 'overview-meta';
        cm.textContent = s.characterName;
        cBody.appendChild(cm);
      }
      const chev = document.createElement('span');
      chev.className = 'showcase-card-chevron';
      chev.setAttribute('aria-hidden', 'true');
      chev.textContent = '›';
      card.append(cBody, chev);
      card.addEventListener('click', () => loadSession(s.id));
      sGrid.appendChild(card);
    }
    sSec.appendChild(sGrid);
  }
  sheet.appendChild(sSec);

  // Rich Lore Notes card moved to the bottom so Quick Starts & Stories stay easy to reach
  const docs = Array.isArray(world.docs) && world.docs.length > 0
    ? world.docs
    : (world.lore ? [{ id: 'doc_main', title: 'World-Building Bible', content: world.lore }] : []);
  const usingCompressed = world.loreMode === 'compressed' && world.compressedLore?.trim();
  const previewEntries = [];
  if (usingCompressed) {
    previewEntries.push({ label: t('loreBadgeCompressed'), content: world.compressedLore });
  }
  for (const d of docs) {
    if (d && String(d.content || '').trim()) {
      previewEntries.push({ label: d.title?.trim() || 'Notes', content: d.content });
    }
  }
  if (previewEntries.length === 0) {
    previewEntries.push({ label: t('loreSummaryHeading'), content: '' });
  }

  const loreSec = document.createElement('div');
  loreSec.className = 'overview-section';
  const loreTitle = document.createElement('h3');
  loreTitle.className = 'overview-section-title';
  loreTitle.textContent = t('loreSummaryHeading');

  const loreCard = document.createElement('div');
  loreCard.className = 'lore-card';
  const loreHead = document.createElement('div');
  loreHead.className = 'lore-card-head';
  const loreTabs = document.createElement('div');
  loreTabs.className = 'lore-card-tabs';

  const loreBody = document.createElement('div');
  loreBody.className = 'lore-card-body';

  let activeLoreIdx = 0;
  const renderActiveLorePreview = () => {
    const entry = previewEntries[activeLoreIdx] || previewEntries[0];
    if (entry.content?.trim()) {
      renderMarkdown(loreBody, entry.content.slice(0, 2200));
    } else {
      loreBody.textContent = t('noLoreYet');
    }
    [...loreTabs.children].forEach((b, i) => b.classList.toggle('active', i === activeLoreIdx));
  };

  previewEntries.forEach((entry, idx) => {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.className = idx === 0 ? 'lore-card-tab active' : 'lore-card-tab';
    tabBtn.textContent = entry.label;
    tabBtn.title = entry.label;
    tabBtn.addEventListener('click', () => {
      activeLoreIdx = idx;
      renderActiveLorePreview();
    });
    loreTabs.appendChild(tabBtn);
  });

  const loreActions = document.createElement('div');
  loreActions.className = 'lore-card-actions';
  const viewAllBtn = document.createElement('button');
  viewAllBtn.type = 'button';
  viewAllBtn.className = 'btn btn-sm';
  viewAllBtn.textContent = t('viewAll');
  viewAllBtn.addEventListener('click', () => {
    openWorldModal(world);
    setWorldEditorTab('lore');
  });
  const copyLoreBtn = document.createElement('button');
  copyLoreBtn.type = 'button';
  copyLoreBtn.className = 'btn btn-sm';
  copyLoreBtn.textContent = t('copy');
  copyLoreBtn.addEventListener('click', () => {
    const entry = previewEntries[activeLoreIdx];
    if (entry?.content) {
      navigator.clipboard?.writeText(entry.content).then(() => toast(t('copied')));
    }
  });
  loreActions.append(viewAllBtn, copyLoreBtn);
  loreHead.append(loreTabs, loreActions);
  loreCard.append(loreHead, loreBody);
  renderActiveLorePreview();

  loreSec.append(loreTitle, loreCard);
  sheet.appendChild(loreSec);

  stage.appendChild(sheet);
  chat.replaceChildren(stage);
}

function renderMain() {
  const chat = $('chat-area');
  const composer = $('composer');
  const session = state.activeSession;
  chat.classList.remove('is-world-overview');

  const hasSession = Boolean(session);
  $('open-summary-btn').classList.toggle('hidden', !hasSession);
  $('open-scene-btn').classList.toggle('hidden', !hasSession);
  $('export-story-btn').classList.toggle('hidden', !hasSession);
  if (!hasSession) {
    $('topbar-lore-badge').classList.add('hidden');
  }
  if (hasSession) {
    const sc = session.sceneState;
    const pinned = Boolean(sc && (sc.time?.trim() || sc.location?.trim() || sc.characters?.trim()));
    $('open-scene-btn').classList.toggle('scene-pill-active', pinned);
  }
  composer.classList.toggle('hidden', !hasSession);
  updateModelPill();

  if (!session) {
    if (state.selectedWorldId) {
      const selectedWorld = state.worlds.find((w) => w.id === state.selectedWorldId);
      if (selectedWorld) {
        renderWorldOverview(chat, selectedWorld);
        return;
      }
      state.selectedWorldId = null;
    }
    renderHomeView(chat);
    return;
  }

  const world = state.worlds.find((w) => w.id === session.worldId);
  $('topbar-world').textContent = world?.title || '';
  const loreBadge = $('topbar-lore-badge');
  if (world) {
    const compressed = isWorldCompressed(world);
    loreBadge.className = compressed ? 'lore-badge compressed' : 'lore-badge';
    loreBadge.textContent = compressed ? t('loreBadgeCompressed') : t('loreBadgeFull');
  } else {
    loreBadge.className = 'lore-badge hidden';
  }
  $('topbar-title').textContent = session.title;

  if (session.messages.length === 0 && !state.streaming) {
    const empty = document.createElement('div');
    empty.className = 'welcome';
    const h2 = document.createElement('h2');
    h2.textContent = t('emptyStoryTitle');
    const p = document.createElement('p');
    p.textContent = t('emptyStoryDesc');
    empty.append(h2, p);

    const premiseText = String(session.premise || '').trim();
    if (premiseText) {
      const premiseCard = document.createElement('div');
      premiseCard.className = 'opening-premise-card';
      const pHead = document.createElement('div');
      pHead.className = 'opening-premise-head';
      const pLabel = document.createElement('span');
      pLabel.className = 'opening-premise-label';
      pLabel.textContent = t('openingScenarioLabel');
      pHead.appendChild(pLabel);
      if (session.characterName?.trim()) {
        const pChar = document.createElement('span');
        pChar.className = 'opening-premise-char';
        pChar.textContent = `${t('playingAsLabel')}: ${session.characterName.trim()}`;
        pHead.appendChild(pChar);
      }
      const pBody = document.createElement('p');
      pBody.className = 'opening-premise-text';
      pBody.textContent = premiseText;
      premiseCard.append(pHead, pBody);
      empty.appendChild(premiseCard);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = t('beginOpening');
    btn.addEventListener('click', () => sendChat({ opening: true }));
    empty.appendChild(btn);

    if (world && Array.isArray(world.presets) && world.presets.length > 0) {
      const label = document.createElement('div');
      label.className = 'field-label-small';
      label.style.marginTop = '12px';
      label.textContent = t('quickStarts');
      const grid = document.createElement('div');
      grid.className = 'preset-cards';
      grid.style.width = '100%';
      for (const preset of world.presets) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'preset-card';
        const ct = document.createElement('span');
        ct.className = 'preset-card-title';
        ct.textContent = preset.title;
        const cs = document.createElement('span');
        cs.className = 'preset-card-sub';
        cs.textContent = preset.premise || preset.characterName || '';
        card.append(ct, cs);
        card.addEventListener('click', () => startSessionFromPreset(world.id, preset));
        grid.appendChild(card);
      }
      empty.append(label, grid);
    }

    chat.replaceChildren(empty);
    return;
  }

  const stream = document.createElement('div');
  stream.className = 'chat-stream';
  stream.id = 'chat-stream';

  const lastAssistantIdx = session.messages.reduce((acc, m, idx) => (m.role === 'assistant' ? idx : acc), -1);
  session.messages.forEach((msg, idx) => {
    stream.appendChild(buildMessageEl(msg, idx === lastAssistantIdx));
  });

  chat.replaceChildren(stream);
  chat.scrollTop = chat.scrollHeight;
}

function makeActionBtn(iconPaths, label, onClick, { extraClass = '', disabled = false } = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = extraClass ? `msg-action ${extraClass}` : 'msg-action';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.disabled = disabled;
  btn.appendChild(makeIcon(iconPaths));
  btn.addEventListener('click', onClick);
  return btn;
}

async function handleUndoLastTurn() {
  if (!state.activeSession || state.streaming) return;
  try {
    const res = await api(`/api/sessions/${state.activeSession.id}/last`, 'DELETE');
    state.activeSession = res.session;
    renderSidebar();
    renderMain();
  } catch (err) {
    toast(err.message, true);
  }
}

function buildMessageEl(msg, isLastAssistant = false) {
  const wrap = document.createElement('article');
  wrap.className = msg.role === 'user' ? 'message message-user' : 'message message-assistant';
  wrap.dataset.id = msg.id;

  if (state.editingMsgId === msg.id) {
    const box = document.createElement('div');
    box.className = 'edit-box';
    const ta = document.createElement('textarea');
    ta.value = msg.content;
    const actions = document.createElement('div');
    actions.className = 'edit-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.textContent = t('cancel');
    cancelBtn.addEventListener('click', () => { state.editingMsgId = null; renderMain(); });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = msg.role === 'user' ? t('editAndRegen') : t('save');
    saveBtn.addEventListener('click', async () => {
      const nextText = ta.value.trim();
      if (!nextText) return;
      try {
        const res = await api(`/api/sessions/${state.activeSession.id}/messages/${msg.id}`, 'PUT', {
          content: nextText,
          truncateAfter: msg.role === 'user'
        });
        state.activeSession = res.session;
        state.editingMsgId = null;
        renderMain();
        if (msg.role === 'user') {
          await sendChat({ continueFromLast: true });
        }
      } catch (err) {
        toast(err.message, true);
      }
    });
    actions.append(cancelBtn, saveBtn);
    box.append(ta, actions);
    wrap.appendChild(box);
    return wrap;
  }

  if (msg.role === 'user') {
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    renderMarkdown(bubble, msg.content);
    wrap.appendChild(bubble);
  } else {
    const prose = document.createElement('div');
    prose.className = 'message-prose';
    renderMarkdown(prose, msg.content);
    wrap.appendChild(prose);
  }

  const meta = document.createElement('div');
  meta.className = isLastAssistant ? 'message-meta always-visible' : 'message-meta';

  if (isLastAssistant) {
    meta.append(
      makeActionBtn(ICONS.regen, t('regenBtn'), () => sendChat({ regenerate: true }), { disabled: state.streaming }),
      makeActionBtn(ICONS.copy, t('copy'), () => {
        navigator.clipboard?.writeText(msg.content).then(() => toast(t('copied')));
      }),
      makeActionBtn(ICONS.edit, t('edit'), () => { state.editingMsgId = msg.id; renderMain(); }),
      makeActionBtn(ICONS.undo, t('undoBtn'), handleUndoLastTurn, { extraClass: 'danger', disabled: state.streaming })
    );
  } else {
    meta.append(
      makeActionBtn(ICONS.edit, t('edit'), () => { state.editingMsgId = msg.id; renderMain(); }),
      makeActionBtn(ICONS.copy, t('copy'), () => {
        navigator.clipboard?.writeText(msg.content).then(() => toast(t('copied')));
      })
    );
  }

  wrap.appendChild(meta);
  return wrap;
}

async function refreshAll() {
  const [settings, worldsRes, sessionsRes] = await Promise.all([
    api('/api/settings'),
    api('/api/worlds'),
    api('/api/sessions')
  ]);
  state.settings = settings;
  state.worlds = worldsRes.worlds || [];
  state.sessions = sessionsRes.sessions || [];
  applyThemeAndLang();
  renderSidebar();
  renderMain();
}

async function loadSession(id) {
  try {
    hideChatErrorBanner();
    const res = await api(`/api/sessions/${id}`);
    state.activeSession = res.session;
    state.selectedWorldId = res.session.worldId;
    state.editingMsgId = null;
    closeMobileSidebar();
    renderSidebar();
    renderMain();
    $('composer-input').focus();
  } catch (err) {
    toast(err.message, true);
  }
}

function setStreamingUi(active) {
  state.streaming = active;
  $('send-btn').classList.toggle('hidden', active);
  $('stop-btn').classList.toggle('hidden', !active);
}

async function sendChat({ message = '', opening = false, regenerate = false, continueFromLast = false } = {}) {
  if (!state.activeSession || state.streaming) return;
  const session = state.activeSession;

  if (!opening && !regenerate && !continueFromLast) {
    if (!message.trim()) return;
    $('composer-input').value = '';
    autoResizeComposer();
  }

  // Optimistically render user bubble
  if (!opening && !regenerate && !continueFromLast) {
    session.messages.push({ id: 'tmp_user', role: 'user', content: message.trim() });
  } else if (regenerate && session.messages[session.messages.length - 1]?.role === 'assistant') {
    session.messages.pop();
  }

  setStreamingUi(true);
  renderMain();

  let streamEl = $('chat-stream');
  if (!streamEl) {
    streamEl = document.createElement('div');
    streamEl.className = 'chat-stream';
    streamEl.id = 'chat-stream';
    $('chat-area').replaceChildren(streamEl);
  }

  const tempArticle = document.createElement('article');
  tempArticle.className = 'message message-assistant';
  tempArticle.id = 'streaming-placeholder';
  const tempProse = document.createElement('div');
  tempProse.className = 'message-prose streaming';

  const makeThinkingNode = () => {
    const row = document.createElement('span');
    row.className = 'thinking-indicator';
    const dot = document.createElement('span');
    dot.className = 'thinking-dot';
    dot.setAttribute('aria-hidden', 'true');
    const lbl = document.createElement('span');
    lbl.textContent = t('thinking');
    row.append(dot, lbl);
    return row;
  };
  tempProse.appendChild(makeThinkingNode());
  tempArticle.appendChild(tempProse);
  streamEl.appendChild(tempArticle);

  const chatArea = $('chat-area');
  chatArea.scrollTop = chatArea.scrollHeight;

  const ac = new AbortController();
  state.abortController = ac;
  hideChatErrorBanner();
  let fullText = '';
  let timedOut = false;
  let idleTimer = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, 90_000);
  };
  resetIdleTimer();

  try {
    const res = await fetch(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({ message, opening, regenerate, continueFromLast })
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let eventName = 'message';
    let dataLines = [];

    const flushEvent = () => {
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\n');
      const name = eventName;
      eventName = 'message';
      dataLines = [];
      let data = {};
      try { data = JSON.parse(raw); } catch { return; }

      if (name === 'thinking' && !fullText) {
        resetIdleTimer();
        if (!tempProse.querySelector('.thinking-indicator')) {
          tempProse.replaceChildren(makeThinkingNode());
        }
      } else if (name === 'text_delta' && data.text) {
        resetIdleTimer();
        fullText += data.text;
        if (!tempArticle.dataset.raf) {
          tempArticle.dataset.raf = '1';
          requestAnimationFrame(() => {
            delete tempArticle.dataset.raf;
            const nearBottom = chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 160;
            renderMarkdown(tempProse, fullText);
            if (nearBottom) chatArea.scrollTop = chatArea.scrollHeight;
          });
        }
      } else if (name === 'warning' && data.message) {
        toast(data.message);
      } else if (name === 'done' && data.session) {
        state.activeSession = data.session;
        const idx = state.sessions.findIndex((s) => s.id === data.session.id);
        if (idx >= 0) {
          state.sessions[idx] = {
            ...state.sessions[idx],
            messageCount: data.session.messages.length,
            updatedAt: data.session.updatedAt
          };
        }
      } else if (name === 'summary_updated' && state.activeSession) {
        state.activeSession.summary = data.summary;
        state.activeSession.summarizedCount = data.summarizedCount;
        toast(t('summaryUpdated'));
      } else if (name === 'error') {
        throw new Error(data.message || 'AI request failed.');
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line === '') flushEvent();
        else if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
    }
    flushEvent();
  } catch (err) {
    if (!fullText) tempArticle.remove();
    const retryOpts = { message, opening, regenerate, continueFromLast };
    if (timedOut) {
      const msg = t('requestTimedOut');
      toast(msg, true);
      showChatErrorBanner(msg, retryOpts);
      if (!opening && !regenerate && !continueFromLast && message) {
        $('composer-input').value = message;
        autoResizeComposer();
      }
    } else if (err.name !== 'AbortError') {
      toast(err.message, true);
      showChatErrorBanner(err.message, retryOpts);
      if (!opening && !regenerate && !continueFromLast && message) {
        $('composer-input').value = message;
        autoResizeComposer();
      }
    }
    // Reload authoritative session from disk
    const fresh = await api(`/api/sessions/${session.id}`).catch(() => null);
    if (fresh?.session) state.activeSession = fresh.session;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (!fullText) $('streaming-placeholder')?.remove();
    state.abortController = null;
    state.streaming = false;
    setStreamingUi(false);
    renderSidebar();
    renderMain();
  }
}

// World Modal (Multi-Doc Lore + Compress Lore + Presets)
function syncActiveLoreDoc() {
  const doc = state.worldDocsDraft[state.worldDocIdx];
  if (!doc) return;
  doc.title = $('world-doc-title-input').value;
  doc.content = $('world-doc-content-input').value;
}

function renderWorldDocTabs() {
  const tabs = $('world-doc-tabs');
  tabs.replaceChildren();
  state.worldDocsDraft.forEach((doc, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = idx === state.worldDocIdx ? 'doc-tab active' : 'doc-tab';
    btn.textContent = doc.title?.trim() || `Note ${idx + 1}`;
    btn.addEventListener('click', () => {
      syncActiveLoreDoc();
      state.worldDocIdx = idx;
      renderWorldDocTabs();
    });
    tabs.appendChild(btn);
  });

  const active = state.worldDocsDraft[state.worldDocIdx];
  $('world-doc-title-input').value = active?.title || '';
  $('world-doc-content-input').value = active?.content || '';
  $('delete-lore-doc-btn').disabled = state.worldDocsDraft.length <= 1;
}

function renderLoreMode() {
  const isCompressed = state.worldLoreMode === 'compressed';
  $('lore-mode-full-btn').classList.toggle('active', !isCompressed);
  $('lore-mode-compressed-btn').classList.toggle('active', isCompressed);
}

function setWorldEditorTab(tab) {
  const next = ['overview', 'lore', 'presets'].includes(tab) ? tab : 'overview';
  state.worldEditorTab = next;
  document.querySelectorAll('[data-world-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', btn.dataset.worldTab === next ? 'true' : 'false');
  });
  document.querySelectorAll('[data-world-pane]').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.worldPane !== next);
  });
}

function updateWorldPresetTabLabel() {
  const btn = $('world-tab-presets-btn');
  if (!btn) return;
  const n = state.worldPresetsDraft.length;
  btn.textContent = n > 0 ? `${t('presetsLabel')} (${n})` : t('presetsLabel');
}

function renderWorldPresetsEditor() {
  const wrap = $('world-presets-editor');
  wrap.replaceChildren();
  updateWorldPresetTabLabel();

  if (state.worldPresetsDraft.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'presets-empty-box';
    empty.textContent = t('presetsEmpty');
    wrap.appendChild(empty);
    return;
  }

  state.worldPresetsDraft.forEach((preset, idx) => {
    const card = document.createElement('div');
    card.className = 'preset-edit-card-v2';

    const head = document.createElement('div');
    head.className = 'preset-edit-head';
    const num = document.createElement('span');
    num.className = 'overview-meta';
    num.textContent = `#${idx + 1}`;
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm';
    delBtn.textContent = t('delete');
    delBtn.addEventListener('click', () => {
      state.worldPresetsDraft.splice(idx, 1);
      renderWorldPresetsEditor();
    });
    head.append(num, delBtn);

    const fields = document.createElement('div');
    fields.className = 'preset-edit-fields';

    const titleField = document.createElement('label');
    titleField.className = 'field';
    const titleLbl = document.createElement('span');
    titleLbl.textContent = t('presetTitleLabel');
    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.placeholder = t('presetTitlePlaceholder');
    titleIn.value = preset.title || '';
    titleIn.addEventListener('input', () => { preset.title = titleIn.value; });
    titleField.append(titleLbl, titleIn);

    const charField = document.createElement('label');
    charField.className = 'field';
    const charLbl = document.createElement('span');
    charLbl.textContent = t('presetCharLabel');
    const charIn = document.createElement('input');
    charIn.type = 'text';
    charIn.placeholder = t('presetCharPlaceholder');
    charIn.value = preset.characterName || '';
    charIn.addEventListener('input', () => { preset.characterName = charIn.value; });
    charField.append(charLbl, charIn);

    fields.append(titleField, charField);

    const premField = document.createElement('label');
    premField.className = 'field';
    const premLbl = document.createElement('span');
    premLbl.textContent = t('presetPremiseLabel');
    const premIn = document.createElement('textarea');
    premIn.rows = 4;
    premIn.placeholder = t('presetPremisePlaceholder');
    premIn.value = preset.premise || '';
    premIn.addEventListener('input', () => { preset.premise = premIn.value; });
    premField.append(premLbl, premIn);

    card.append(head, fields, premField);
    wrap.appendChild(card);
  });
}

function renderWorldBannerPreview(world, { loading = false } = {}) {
  const frame = $('world-banner-preview');
  frame.replaceChildren();
  const url = bannerUrlFor(world);
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = world?.title || 'World banner';
    img.addEventListener('error', () => {
      if (frame.contains(img)) renderWorldBannerPreview({ ...world, bannerFile: '' }, { loading: false });
    }, { once: true });
    frame.appendChild(img);
  } else {
    const ph = document.createElement('div');
    ph.className = 'banner-preview-placeholder';
    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.textContent = (world?.title || $('world-title-input').value || 'G').trim().charAt(0).toUpperCase();
    const lbl = document.createElement('span');
    lbl.textContent = t('bannerEmptyFallback');
    ph.append(glyph, lbl);
    frame.appendChild(ph);
  }
  if (loading) {
    const ov = document.createElement('div');
    ov.className = 'banner-loading-overlay';
    const dot = document.createElement('span');
    dot.className = 'thinking-dot';
    dot.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = t('generatingBanner');
    ov.append(dot, txt);
    frame.appendChild(ov);
  }
  $('remove-banner-btn').classList.toggle('hidden', !url);
}

function openWorldModal(world) {
  state.editingWorldId = world?.id || null;
  state.worldDocsDraft = Array.isArray(world?.docs) && world.docs.length > 0
    ? world.docs.map((d) => ({ ...d }))
    : [{ id: 'doc_main', title: 'World-Building Bible', content: world?.lore || '' }];
  state.worldDocIdx = 0;
  state.worldLoreMode = world?.loreMode === 'compressed' ? 'compressed' : 'full';
  state.worldPresetsDraft = Array.isArray(world?.presets)
    ? world.presets.map((p) => ({ ...p }))
    : [];

  $('world-modal-title').textContent = world ? t('editWorldTitle') : t('newWorldTitle');
  $('world-title-input').value = world?.title || '';
  $('world-desc-input').value = world?.description || '';
  $('world-desc-status').textContent = '';
  $('world-desc-status').className = 'field-hint hidden';
  $('world-banner-prompt-input').value = world?.bannerPrompt || '';
  const bStatus = $('world-banner-status');
  if (!world) {
    bStatus.className = 'field-hint';
    bStatus.textContent = t('bannerSaveFirst');
    $('gen-banner-btn').disabled = true;
    $('gen-banner-prompt-btn').disabled = true;
  } else {
    bStatus.className = 'field-hint hidden';
    bStatus.textContent = '';
    $('gen-banner-btn').disabled = false;
    $('gen-banner-prompt-btn').disabled = false;
  }
  renderWorldBannerPreview(world);
  $('world-style-input').value = world?.style || '';
  $('world-compressed-input').value = world?.compressedLore || '';
  $('delete-world-btn').classList.toggle('hidden', !world);
  renderWorldDocTabs();
  renderLoreMode();
  renderWorldPresetsEditor();
  setWorldEditorTab('overview');
  $('world-modal').showModal();
}

async function startSessionFromPreset(worldId, preset) {
  try {
    const active = state.activeSession;
    const isReusableEmpty = active
      && active.messages.length === 0
      && active.worldId === worldId
      && active.title === preset.title;

    if (isReusableEmpty) {
      const updated = await api(`/api/sessions/${active.id}`, 'PUT', {
        characterName: preset.characterName || '',
        premise: preset.premise || ''
      });
      $('story-modal')?.close();
      state.activeSession = updated.session;
      state.selectedWorldId = worldId;
      closeMobileSidebar();
      renderSidebar();
      renderMain();
      $('composer-input').focus();
      return;
    }

    const res = await api('/api/sessions', 'POST', {
      worldId,
      title: preset.title,
      characterName: preset.characterName || '',
      premise: preset.premise || ''
    });
    $('story-modal')?.close();
    state.activeSession = res.session;
    state.selectedWorldId = worldId;
    closeMobileSidebar();
    await refreshAll();
    $('composer-input').focus();
  } catch (err) {
    toast(err.message, true);
  }
}

// New Story Modal
function openNewStoryModal(worldId) {
  state.newStoryWorldId = worldId;
  $('story-char-input').value = '';
  $('story-premise-input').value = '';

  const world = state.worlds.find((w) => w.id === worldId);
  const presets = Array.isArray(world?.presets) ? world.presets : [];
  const section = $('story-presets-section');
  const grid = $('story-preset-cards');
  grid.replaceChildren();
  if (presets.length > 0) {
    section.classList.remove('hidden');
    for (const preset of presets) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'preset-card';
      const ct = document.createElement('span');
      ct.className = 'preset-card-title';
      ct.textContent = preset.title;
      const cs = document.createElement('span');
      cs.className = 'preset-card-sub';
      cs.textContent = preset.premise || preset.characterName || '';
      card.append(ct, cs);
      card.addEventListener('click', () => startSessionFromPreset(worldId, preset));
      grid.appendChild(card);
    }
  } else {
    section.classList.add('hidden');
  }

  $('story-modal').showModal();
}

// Scene State Modal
function openSceneModal() {
  if (!state.activeSession) return;
  const sc = state.activeSession.sceneState || {};
  $('scene-time-input').value = sc.time || '';
  $('scene-location-input').value = sc.location || '';
  $('scene-characters-input').value = sc.characters || '';
  $('scene-modal').showModal();
}

// Summary Modal
function openSummaryModal() {
  if (!state.activeSession) return;
  $('summary-input').value = state.activeSession.summary || '';
  $('summary-modal').showModal();
}

// AI Settings Modal
function syncCurrentAiTabDraft() {
  if (!state.aiDraft) return;
  if (state.aiTab === 'imageGen') {
    const ig = state.aiDraft.imageGen || (state.aiDraft.imageGen = { provider: 'cloudflare', accountId: '', apiToken: '', model: DEFAULT_CF_MODELS[0] });
    ig.accountId = $('cf-account-input').value.trim();
    ig.model = $('cf-model-select').value || DEFAULT_CF_MODELS[0];
    const nextTok = $('cf-token-input').value.trim();
    if (nextTok) {
      ig.apiToken = nextTok;
      ig.clearToken = false;
    }
    return;
  }
  const p = state.aiDraft.providers[state.aiTab];
  if (!p) return;
  p.model = state.aiTab === 'default'
    ? ($('ai-models-select').value || $('ai-model-input').value.trim())
    : $('ai-model-input').value.trim();
  p.baseUrl = $('ai-baseurl-input').value.trim();
  const nextKeys = $('ai-keys-input').value;
  if (nextKeys.trim()) {
    p.keysText = nextKeys;
    p.clearKeys = false;
  } else if (p.keysText === undefined) {
    p.keysText = '';
  }
  if ($('ai-set-active').checked) {
    state.aiDraft.activeProvider = state.aiTab;
  }
  state.aiDraft.fallbackEnabled = $('ai-fallback-check').checked;
}

async function handleDpStartService(serviceId, btn) {
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('dpStarting');
  }
  try {
    state.dpSelectedId = serviceId;
    state.dpStatus = await api('/api/default-providers/start', 'POST', { serviceId });
    if (state.aiDraft?.providers?.default) {
      state.aiDraft.providers.default.baseUrl = state.dpStatus.activeBaseUrl;
      $('ai-baseurl-input').value = state.dpStatus.activeBaseUrl;
    }
    renderDefaultProviderPanel();
    toast(t('dpStartedToast'));
  } catch (err) {
    toast(err.message, true);
    await loadDefaultProviderStatus();
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

function renderDefaultProviderPanel() {
  const panel = $('default-provider-panel');
  if (!panel) return;
  const st = state.dpStatus;
  if (!st) {
    $('dp-status-text').textContent = t('dpChecking');
    $('dp-status-dot').className = 'dot';
    $('dp-stop-btn').classList.add('hidden');
    $('dp-update-all-btn').classList.add('hidden');
    return;
  }

  const activeSvcObj = st.services.find((s) => s.id === st.activeService);
  $('dp-status-dot').className = st.active ? 'dot ready' : 'dot';
  $('dp-status-text').textContent = st.active
    ? `${t('dpRunning')} · ${activeSvcObj?.label || st.activeService || 'Router'}`
    : t('dpStopped');
  $('dp-stop-btn').classList.toggle('hidden', !st.active && st.listeners.length === 0);

  const activeUrl = st.active ? st.activeBaseUrl : st.localUrl;
  $('dp-active-url').textContent = activeUrl;
  const showLan = Boolean(st.lanUrl && st.lanUrl !== st.localUrl);
  $('dp-lan-row').classList.toggle('hidden', !showLan);
  if (showLan) $('dp-lan-url').textContent = st.lanUrl;

  const portsWrap = $('dp-ports');
  portsWrap.replaceChildren();
  if (st.listeners.length === 0) {
    const emptyChip = document.createElement('span');
    emptyChip.className = 'dp-port-chip empty';
    emptyChip.textContent = t('dpNoListeners');
    portsWrap.appendChild(emptyChip);
  } else {
    for (const l of st.listeners) {
      const chip = document.createElement('span');
      chip.className = 'dp-port-chip';
      chip.textContent = l.command ? `${l.port} · ${l.command}` : String(l.port);
      chip.title = `PID ${l.pid}`;
      portsWrap.appendChild(chip);
    }
  }

  $('dp-autocheck-check').checked = st.config.autoCheck !== false;
  $('dp-autoupdate-check').checked = Boolean(st.config.autoUpdate);

  // Separate runnable HTTP services from CLI-only tool
  const ordered = [
    ...st.services.filter((s) => s.httpCapable),
    ...st.services.filter((s) => !s.httpCapable)
  ];

  let updatesCount = 0;
  let hasUnsynced = false;
  const list = $('dp-services-list');
  list.replaceChildren();

  for (const svc of ordered) {
    const isActive = st.activeService === svc.id;
    const rs = svc.repoState || {};
    const hasUpdate = Boolean(rs.updateAvailable);
    if (hasUpdate) updatesCount += 1;
    if (!rs.installedSha) hasUnsynced = true;

    const row = document.createElement('div');
    const cls = ['dp-svc-row'];
    if (isActive) cls.push('active');
    if (!svc.httpCapable) cls.push('cli-row');
    row.className = cls.join(' ');

    const info = document.createElement('div');
    info.className = 'dp-svc-info';

    const top = document.createElement('div');
    top.className = 'dp-svc-top';
    const name = document.createElement('span');
    name.className = 'dp-svc-name';
    name.textContent = svc.label;
    top.appendChild(name);

    if (isActive) {
      const b = document.createElement('span');
      b.className = 'dp-svc-badge ok';
      b.textContent = t('dpActiveTag');
      top.appendChild(b);
    }
    if (!svc.httpCapable) {
      const b = document.createElement('span');
      b.className = 'dp-svc-badge warn';
      b.textContent = t('dpCliOnly');
      top.appendChild(b);
    } else if (hasUpdate) {
      const b = document.createElement('span');
      b.className = 'dp-svc-badge warn';
      b.textContent = rs.installedSha ? t('dpUpdateAvail') : t('dpNotSynced');
      top.appendChild(b);
    } else if (rs.installedSha && !isActive) {
      const b = document.createElement('span');
      b.className = 'dp-svc-badge ok';
      b.textContent = t('dpUpToDate');
      top.appendChild(b);
    }

    const sub = document.createElement('div');
    sub.className = 'dp-svc-sub';
    const localVer = rs.installedTag || (rs.installedSha ? rs.installedSha.slice(0, 7) : '—');
    const latestVer = rs.latestTag || (rs.latestSha ? rs.latestSha.slice(0, 7) : '');
    const verText = hasUpdate && latestVer && latestVer !== localVer
      ? `${localVer} → ${latestVer}`
      : localVer;
    const parts = [verText];
    if (!hasUpdate && rs.installedSha && isActive) parts.push(t('dpUpToDate'));
    if (rs.lastError) parts.push(rs.lastError);
    sub.textContent = parts.join(' · ');

    info.append(top, sub);

    const actions = document.createElement('div');
    actions.className = 'dp-svc-actions';

    // Only show Update button when an update is actually available (or currently updating)
    if (svc.updating || hasUpdate) {
      const updBtn = document.createElement('button');
      updBtn.type = 'button';
      updBtn.className = hasUpdate && !svc.updating ? 'btn btn-sm' : 'btn btn-ghost btn-sm';
      updBtn.textContent = svc.updating ? t('dpUpdating') : t('dpUpdate');
      updBtn.disabled = Boolean(svc.updating);
      updBtn.addEventListener('click', async () => {
        updBtn.disabled = true;
        updBtn.textContent = t('dpUpdating');
        try {
          state.dpStatus = await api('/api/default-providers/update', 'POST', { serviceId: svc.id });
          renderDefaultProviderPanel();
          toast(`${svc.label}: ${t('dpUpdatedToast')}`);
        } catch (err) {
          toast(err.message, true);
          await loadDefaultProviderStatus();
        }
      });
      actions.appendChild(updBtn);
    }

    // One-click Start / Switch directly on runnable HTTP rows that aren't already active
    if (svc.httpCapable && !isActive) {
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = st.active ? 'btn btn-sm' : 'btn btn-primary btn-sm';
      goBtn.textContent = st.active ? t('dpSwitch') : t('dpStart');
      goBtn.disabled = !svc.ready;
      goBtn.addEventListener('click', () => handleDpStartService(svc.id, goBtn));
      actions.appendChild(goBtn);
    }

    row.append(info, actions);
    list.appendChild(row);
  }

  // Updates summary bar & conditional Update All button (hidden when 0 updates available)
  const summaryEl = $('dp-updates-summary');
  const updAllBtn = $('dp-update-all-btn');
  if (updatesCount > 0) {
    summaryEl.className = 'dp-updates-summary warn';
    summaryEl.textContent = hasUnsynced && updatesCount === st.services.filter((s) => !s.repoState?.installedSha).length
      ? t('dpNotSyncedYet')
      : `${updatesCount} ${t('dpUpdatesAvailable')}`;
    updAllBtn.classList.remove('hidden');
    updAllBtn.textContent = `${t('dpUpdateAll')} (${updatesCount})`;
  } else {
    summaryEl.className = 'dp-updates-summary ok';
    summaryEl.textContent = `✓ ${t('dpAllUpToDate')}`;
    updAllBtn.classList.add('hidden');
  }
  $('dp-check-btn').disabled = Boolean(st.checking);

  // Unified Gemini Cookies status bar (masked metadata only; never exposes cookie values)
  const cs = st.cookiesStatus || {};
  const cStatusEl = $('dp-cookies-status');
  const cClearBtn = $('dp-clear-cookies-btn');
  if (cs.hasCookies) {
    const flags = [
      `1PSID ${cs.hasPsid ? '✓' : '✗'}`,
      `1PSIDTS ${cs.hasPsidTs ? '✓' : '✗'}`,
      `SAPISID ${cs.hasSapisid ? '✓' : '✗'}`
    ].join(' · ');
    cStatusEl.textContent = `✓ ${t('dpCookiesSaved')}: ${cs.cookieCount} (${flags})`;
    cClearBtn.classList.remove('hidden');
  } else {
    cStatusEl.textContent = t('dpCookiesAnon');
    cClearBtn.classList.add('hidden');
  }

  $('dp-note').textContent = st.autoKeyAvailable
    ? `${t('dpAutoKeyNote')} ${t('dpRetryNote')}`
    : t('dpRetryNote');
}

async function loadDefaultProviderStatus() {
  try {
    state.dpStatus = await api('/api/default-providers/status');
    if (state.dpStatus.config?.selectedService) {
      state.dpSelectedId = state.dpStatus.config.selectedService;
    }
    if (state.aiTab === 'default' && state.dpStatus.active && state.aiDraft?.providers?.default) {
      state.aiDraft.providers.default.baseUrl = state.dpStatus.activeBaseUrl;
      $('ai-baseurl-input').value = state.dpStatus.activeBaseUrl;
    }
    renderDefaultProviderPanel();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderImageGenPanel() {
  const ig = state.aiDraft.imageGen || (state.aiDraft.imageGen = {
    provider: 'cloudflare',
    accountId: '',
    hasToken: false,
    maskedToken: '',
    model: DEFAULT_CF_MODELS[0]
  });
  $('cf-account-input').value = ig.accountId || '';
  $('cf-token-input').value = ig.apiToken || '';

  const bar = $('cf-saved-token-bar');
  if (ig.clearToken) {
    bar.classList.remove('hidden');
    $('cf-saved-token-text').textContent = t('cfTokenCleared');
    $('cf-clear-token-btn').classList.add('hidden');
  } else if (ig.hasToken) {
    bar.classList.remove('hidden');
    $('cf-saved-token-text').textContent = `✓ ${t('cfTokenSaved')} ${ig.maskedToken || '••••'}`;
    $('cf-clear-token-btn').classList.remove('hidden');
  } else {
    bar.classList.add('hidden');
  }

  const sel = $('cf-model-select');
  const curModel = ig.model || DEFAULT_CF_MODELS[0];
  if (sel.options.length === 0) {
    for (const m of DEFAULT_CF_MODELS) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      sel.appendChild(opt);
    }
  }
  if (![...sel.options].some((o) => o.value === curModel)) {
    const opt = document.createElement('option');
    opt.value = curModel;
    opt.textContent = curModel;
    sel.appendChild(opt);
  }
  sel.value = curModel;
  $('cf-test-status').textContent = '';
  $('cf-test-status').className = 'test-status';
}

function renderAiTab() {
  const tabs = $('provider-tabs');
  tabs.replaceChildren();
  for (const prov of PROVIDERS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'provider-tab';
    btn.role = 'tab';
    btn.setAttribute('aria-selected', prov.id === state.aiTab ? 'true' : 'false');
    const lbl = providerLabel(prov);
    btn.textContent = state.aiDraft.activeProvider === prov.id ? `● ${lbl}` : lbl;
    btn.addEventListener('click', () => {
      syncCurrentAiTabDraft();
      state.aiTab = prov.id;
      renderAiTab();
    });
    tabs.appendChild(btn);
  }

  // Dedicated Image Generation tab (Cloudflare Workers AI)
  const imgBtn = document.createElement('button');
  imgBtn.type = 'button';
  imgBtn.className = 'provider-tab';
  imgBtn.role = 'tab';
  imgBtn.setAttribute('aria-selected', state.aiTab === 'imageGen' ? 'true' : 'false');
  imgBtn.textContent = state.aiDraft.imageGen?.hasToken ? `● ${t('imgGenTab')}` : t('imgGenTab');
  imgBtn.addEventListener('click', () => {
    syncCurrentAiTabDraft();
    state.aiTab = 'imageGen';
    renderAiTab();
  });
  tabs.appendChild(imgBtn);

  const isImg = state.aiTab === 'imageGen';
  $('ai-text-panel').classList.toggle('hidden', isImg);
  $('image-gen-panel').classList.toggle('hidden', !isImg);
  if (isImg) {
    renderImageGenPanel();
    return;
  }

  const isDefault = state.aiTab === 'default';
  $('default-provider-panel').classList.toggle('hidden', !isDefault);
  $('dp-cookies-field').classList.toggle('hidden', !isDefault);
  $('ai-keys-field').classList.toggle('hidden', isDefault);
  $('ai-model-input').classList.toggle('hidden', isDefault);

  const meta = PROVIDERS.find((x) => x.id === state.aiTab);
  const p = state.aiDraft.providers[state.aiTab];
  $('ai-model-input').value = p.model || '';
  $('ai-baseurl-input').value = p.baseUrl || meta.defaultUrl;
  $('ai-baseurl-field').classList.toggle('hidden', isDefault || (!meta.needsUrl && state.aiTab !== 'anthropic'));
  $('ai-keys-input').value = p.keysText || '';
  $('ai-keys-input').placeholder = t('keysPlaceholderKeep');

  const sel = $('ai-models-select');
  if (isDefault) {
    // Always show dropdown beside List Models on Default Provider tab
    sel.classList.remove('hidden');
    if (sel.options.length === 0 || (p.model && ![...sel.options].some((o) => o.value === p.model))) {
      sel.replaceChildren();
      const opt = document.createElement('option');
      opt.value = p.model || 'gemini-3.6-flash';
      opt.textContent = p.model || 'gemini-3.6-flash';
      opt.selected = true;
      sel.appendChild(opt);
    } else if (p.model) {
      sel.value = p.model;
    }
    loadDefaultProviderStatus();
  } else {
    sel.classList.add('hidden');
  }

  const savedBar = $('ai-saved-keys-bar');
  const maskedList = Array.isArray(p.maskedKeys) ? p.maskedKeys : [];
  if (p.clearKeys) {
    savedBar.classList.remove('hidden');
    $('ai-saved-keys-text').textContent = t('keysCleared');
    $('ai-clear-keys-btn').classList.add('hidden');
  } else if (maskedList.length > 0) {
    savedBar.classList.remove('hidden');
    const preview = maskedList
      .slice(0, 3)
      .map((m) => (m.label ? `${m.label} ${m.masked}` : m.masked))
      .join(', ');
    const more = maskedList.length > 3 ? ` +${maskedList.length - 3}` : '';
    $('ai-saved-keys-text').textContent = `${t('savedKeysPrefix')} ${maskedList.length} (${preview}${more})`;
    $('ai-clear-keys-btn').classList.remove('hidden');
  } else {
    savedBar.classList.add('hidden');
  }

  $('ai-set-active').checked = state.aiDraft.activeProvider === state.aiTab;
  $('ai-fallback-check').checked = state.aiDraft.fallbackEnabled !== false;
  if (!isDefault) $('ai-models-select').classList.add('hidden');
  $('ai-test-status').textContent = '';
  $('ai-test-status').className = 'test-status';
}

function openAiModal() {
  state.aiDraft = JSON.parse(JSON.stringify(state.settings));
  state.aiTab = state.settings.activeProvider || 'groq';
  renderAiTab();
  $('ai-modal').showModal();
}

function autoResizeComposer() {
  const ta = $('composer-input');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
}

// Event bindings
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.dataset.close)?.close());
});

$('brand-home-btn').addEventListener('click', goHome);
$('open-sidebar-btn').addEventListener('click', openSidebar);
$('close-sidebar-btn').addEventListener('click', closeSidebar);
$('sidebar-backdrop').addEventListener('click', closeMobileSidebar);

$('new-world-btn').addEventListener('click', () => openWorldModal(null));
$('open-ai-btn').addEventListener('click', openAiModal);
$('open-summary-btn').addEventListener('click', openSummaryModal);
$('open-scene-btn').addEventListener('click', openSceneModal);
$('export-story-btn').addEventListener('click', () => {
  if (!state.activeSession) return;
  window.location.href = `/api/sessions/${encodeURIComponent(state.activeSession.id)}/export`;
});

$('chat-error-close-btn').addEventListener('click', hideChatErrorBanner);
$('chat-retry-btn').addEventListener('click', () => {
  const retry = state.lastFailedChat;
  if (!retry) return;
  const draft = $('composer-input').value.trim();
  const payload = !retry.opening && !retry.regenerate && !retry.continueFromLast && draft
    ? { ...retry, message: draft }
    : retry;
  sendChat(payload);
});

$('ai-clear-keys-btn').addEventListener('click', () => {
  if (!state.aiDraft) return;
  const p = state.aiDraft.providers[state.aiTab];
  if (!p) return;
  p.clearKeys = true;
  p.keysText = '';
  $('ai-keys-input').value = '';
  renderAiTab();
});

$('import-file-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const target = state.importTarget;
  state.importTarget = null;
  if (!file || !target) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (target.mode === 'world') {
      const res = await api('/api/worlds/import', 'POST', parsed);
      state.activeSession = null;
      state.selectedWorldId = res.world.id;
      toast(res.world.description?.trim() ? t('worldImported') : t('descImportHint'));
      await refreshAll();
    } else if (target.mode === 'story') {
      const res = await api('/api/sessions/import', 'POST', { worldId: target.worldId, data: parsed });
      state.activeSession = res.session;
      state.selectedWorldId = res.session.worldId;
      toast(t('storyImported'));
      await refreshAll();
    }
  } catch (err) {
    toast(err.message || 'Invalid JSON file.', true);
  }
});

$('add-lore-doc-btn').addEventListener('click', () => {
  syncActiveLoreDoc();
  state.worldDocsDraft.push({ id: '', title: `Note ${state.worldDocsDraft.length + 1}`, content: '' });
  state.worldDocIdx = state.worldDocsDraft.length - 1;
  renderWorldDocTabs();
  $('world-doc-title-input').focus();
});

$('delete-lore-doc-btn').addEventListener('click', () => {
  if (state.worldDocsDraft.length <= 1) return;
  state.worldDocsDraft.splice(state.worldDocIdx, 1);
  state.worldDocIdx = Math.max(0, state.worldDocIdx - 1);
  renderWorldDocTabs();
});

$('world-doc-title-input').addEventListener('input', () => {
  syncActiveLoreDoc();
  const activeTab = $('world-doc-tabs').children[state.worldDocIdx];
  if (activeTab) activeTab.textContent = $('world-doc-title-input').value.trim() || `Note ${state.worldDocIdx + 1}`;
});

$('lore-mode-full-btn').addEventListener('click', () => {
  state.worldLoreMode = 'full';
  renderLoreMode();
});

$('lore-mode-compressed-btn').addEventListener('click', () => {
  state.worldLoreMode = 'compressed';
  renderLoreMode();
});

$('gen-banner-prompt-btn').addEventListener('click', async () => {
  if (!state.editingWorldId) return;
  syncActiveLoreDoc();
  const btn = $('gen-banner-prompt-btn');
  const statusEl = $('world-banner-status');
  btn.disabled = true;
  btn.textContent = t('generatingPrompt');
  statusEl.className = 'field-hint hidden';
  try {
    const res = await api(`/api/worlds/${encodeURIComponent(state.editingWorldId)}/banner/prompt`, 'POST', {
      title: $('world-title-input').value.trim(),
      description: $('world-desc-input').value.trim(),
      docs: state.worldDocsDraft
    });
    $('world-banner-prompt-input').value = res.prompt;
    statusEl.className = 'field-hint ok';
    statusEl.textContent = t('bannerPromptReady');
  } catch (err) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = cleanErrorText(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = t('genBannerPromptBtn');
  }
});

$('gen-banner-btn').addEventListener('click', async () => {
  if (!state.editingWorldId) return;
  const prompt = $('world-banner-prompt-input').value.trim();
  const statusEl = $('world-banner-status');
  if (!prompt) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = t('worldBannerPromptPlaceholder');
    return;
  }
  const hasCf = Boolean(state.settings?.imageGen?.accountId && state.settings?.imageGen?.hasToken);
  if (!hasCf) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = t('bannerNoCfConfig');
    return;
  }

  const btn = $('gen-banner-btn');
  const curWorld = state.worlds.find((w) => w.id === state.editingWorldId);
  btn.disabled = true;
  btn.textContent = t('generatingBanner');
  statusEl.className = 'field-hint hidden';
  renderWorldBannerPreview(curWorld, { loading: true });

  try {
    const res = await api(`/api/worlds/${encodeURIComponent(state.editingWorldId)}/banner`, 'POST', { prompt });
    const idx = state.worlds.findIndex((w) => w.id === state.editingWorldId);
    if (idx >= 0 && res.world) state.worlds[idx] = res.world;
    renderWorldBannerPreview(res.world);
    statusEl.className = 'field-hint ok';
    statusEl.textContent = t('bannerGeneratedToast');
    toast(t('bannerGeneratedToast'));
    renderSidebar();
    renderMain();
  } catch (err) {
    renderWorldBannerPreview(curWorld, { loading: false });
    statusEl.className = 'field-hint err';
    statusEl.textContent = cleanErrorText(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = t('genBannerBtn');
  }
});

$('remove-banner-btn').addEventListener('click', async () => {
  if (!state.editingWorldId) return;
  const curWorld = state.worlds.find((w) => w.id === state.editingWorldId);
  const ok = await openConfirmDialog({
    title: t('confirmRemoveBannerTitle'),
    target: curWorld?.title || '',
    message: t('confirmRemoveBanner'),
    confirmLabel: t('confirmRemoveBtn'),
    danger: true
  });
  if (!ok) return;
  const statusEl = $('world-banner-status');
  try {
    const res = await api(`/api/worlds/${encodeURIComponent(state.editingWorldId)}/banner`, 'DELETE');
    const idx = state.worlds.findIndex((w) => w.id === state.editingWorldId);
    if (idx >= 0 && res.world) state.worlds[idx] = res.world;
    renderWorldBannerPreview(res.world);
    statusEl.className = 'field-hint ok';
    statusEl.textContent = t('bannerRemovedToast');
    toast(t('bannerRemovedToast'));
    renderSidebar();
    renderMain();
  } catch (err) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = cleanErrorText(err.message);
  }
});

$('cf-clear-token-btn').addEventListener('click', () => {
  if (!state.aiDraft?.imageGen) return;
  state.aiDraft.imageGen.clearToken = true;
  state.aiDraft.imageGen.apiToken = '';
  $('cf-token-input').value = '';
  renderImageGenPanel();
});

$('cf-fetch-models-btn').addEventListener('click', async () => {
  syncCurrentAiTabDraft();
  const status = $('cf-test-status');
  status.className = 'test-status';
  status.textContent = t('fetchingModels');
  try {
    const res = await api('/api/images/models', 'POST', {
      accountId: state.aiDraft.imageGen.accountId,
      apiToken: state.aiDraft.imageGen.apiToken,
      clearToken: state.aiDraft.imageGen.clearToken
    });
    const sel = $('cf-model-select');
    const prev = sel.value;
    sel.replaceChildren();
    for (const m of res.models || []) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id;
      if (m.id === prev) opt.selected = true;
      sel.appendChild(opt);
    }
    state.aiDraft.imageGen.model = sel.value;
    status.textContent = `${(res.models || []).length} models`;
  } catch (err) {
    status.className = 'test-status err';
    status.textContent = cleanErrorText(err.message);
  }
});

$('cf-test-btn').addEventListener('click', async () => {
  syncCurrentAiTabDraft();
  const status = $('cf-test-status');
  status.className = 'test-status';
  status.textContent = t('testing');
  try {
    const res = await api('/api/images/test', 'POST', {
      accountId: state.aiDraft.imageGen.accountId,
      apiToken: state.aiDraft.imageGen.apiToken,
      clearToken: state.aiDraft.imageGen.clearToken,
      model: state.aiDraft.imageGen.model
    });
    status.className = 'test-status ok';
    status.textContent = `${t('testOk')} (${res.modelCount} models)`;
  } catch (err) {
    status.className = 'test-status err';
    status.textContent = cleanErrorText(err.message);
  }
});

$('generate-desc-btn').addEventListener('click', async () => {
  syncActiveLoreDoc();
  const statusEl = $('world-desc-status');
  const hasLore = state.worldDocsDraft.some((d) => String(d.content || '').trim());
  if (!hasLore) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = t('descNeedLore');
    return;
  }
  const btn = $('generate-desc-btn');
  btn.disabled = true;
  btn.textContent = t('generatingDesc');
  statusEl.className = 'field-hint hidden';
  try {
    const endpoint = state.editingWorldId ? `/api/worlds/${encodeURIComponent(state.editingWorldId)}/describe` : '/api/worlds/describe';
    const res = await api(endpoint, 'POST', {
      title: $('world-title-input').value.trim(),
      docs: state.worldDocsDraft,
      lang: state.settings?.lang || 'en'
    });
    $('world-desc-input').value = res.description;
    statusEl.className = 'field-hint ok';
    statusEl.textContent = t('descGeneratedToast');
  } catch (err) {
    statusEl.className = 'field-hint err';
    statusEl.textContent = cleanErrorText(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = t('generateDescBtn');
  }
});

$('compress-lore-btn').addEventListener('click', async () => {
  syncActiveLoreDoc();
  const btn = $('compress-lore-btn');
  btn.disabled = true;
  btn.textContent = t('compressing');
  try {
    const endpoint = state.editingWorldId ? `/api/worlds/${state.editingWorldId}/compress` : '/api/worlds/compress';
    const res = await api(endpoint, 'POST', {
      title: $('world-title-input').value.trim(),
      docs: state.worldDocsDraft
    });
    $('world-compressed-input').value = res.compressedLore;
    state.worldLoreMode = 'compressed';
    renderLoreMode();
    toast(t('loreCompressedToast'));
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = t('compressLore');
  }
});

$('add-preset-btn').addEventListener('click', () => {
  state.worldPresetsDraft.push({ id: '', title: '', characterName: '', premise: '' });
  renderWorldPresetsEditor();
  setWorldEditorTab('presets');
});

document.querySelectorAll('[data-world-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setWorldEditorTab(btn.dataset.worldTab));
});

$('scene-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeSession) return;
  try {
    const res = await api(`/api/sessions/${state.activeSession.id}`, 'PUT', {
      sceneState: {
        time: $('scene-time-input').value.trim(),
        location: $('scene-location-input').value.trim(),
        characters: $('scene-characters-input').value.trim()
      }
    });
    state.activeSession = res.session;
    $('scene-modal').close();
    renderMain();
    toast(t('sceneSavedToast'));
  } catch (err) {
    toast(err.message, true);
  }
});

$('theme-toggle-btn').addEventListener('click', async () => {
  const next = state.settings.theme === 'dark' ? 'light' : 'dark';
  state.settings = await api('/api/settings', 'PUT', { theme: next });
  applyThemeAndLang();
});

$('lang-toggle-btn').addEventListener('click', async () => {
  const next = state.settings.lang === 'en' ? 'id' : 'en';
  state.settings = await api('/api/settings', 'PUT', { lang: next });
  applyThemeAndLang();
  renderSidebar();
  renderMain();
});

$('world-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  syncActiveLoreDoc();
  try {
    const payload = {
      title: $('world-title-input').value.trim(),
      description: $('world-desc-input').value.trim(),
      bannerPrompt: $('world-banner-prompt-input').value.trim(),
      docs: state.worldDocsDraft,
      compressedLore: $('world-compressed-input').value,
      loreMode: state.worldLoreMode,
      presets: state.worldPresetsDraft,
      style: $('world-style-input').value
    };
    if (state.editingWorldId) {
      await api(`/api/worlds/${state.editingWorldId}`, 'PUT', payload);
    } else {
      await api('/api/worlds', 'POST', payload);
    }
    $('world-modal').close();
    toast(t('saved'));
    await refreshAll();
  } catch (err) {
    toast(err.message, true);
  }
});

$('delete-world-btn').addEventListener('click', async () => {
  if (!state.editingWorldId) return;
  const curWorld = state.worlds.find((w) => w.id === state.editingWorldId);
  const ok = await openConfirmDialog({
    title: t('confirmDeleteWorldTitle'),
    target: curWorld?.title || '',
    message: t('confirmDeleteWorld'),
    confirmLabel: t('confirmDeleteBtn'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/worlds/${state.editingWorldId}`, 'DELETE');
    if (state.activeSession?.worldId === state.editingWorldId) state.activeSession = null;
    if (state.selectedWorldId === state.editingWorldId) state.selectedWorldId = null;
    $('world-modal').close();
    toast(t('worldDeleted'));
    await refreshAll();
  } catch (err) {
    toast(err.message, true);
  }
});

$('story-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/sessions', 'POST', {
      worldId: state.newStoryWorldId,
      characterName: $('story-char-input').value.trim(),
      premise: $('story-premise-input').value.trim()
    });
    $('story-modal').close();
    state.activeSession = res.session;
    state.selectedWorldId = state.newStoryWorldId;
    closeMobileSidebar();
    await refreshAll();
    $('composer-input').focus();
  } catch (err) {
    toast(err.message, true);
  }
});

$('summary-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeSession) return;
  try {
    const res = await api(`/api/sessions/${state.activeSession.id}`, 'PUT', {
      summary: $('summary-input').value
    });
    state.activeSession = res.session;
    $('summary-modal').close();
    toast(t('saved'));
  } catch (err) {
    toast(err.message, true);
  }
});

$('delete-story-btn').addEventListener('click', async () => {
  if (!state.activeSession) return;
  const ok = await openConfirmDialog({
    title: t('confirmDeleteStoryTitle'),
    target: state.activeSession.title || '',
    message: t('confirmDeleteStory'),
    confirmLabel: t('confirmDeleteBtn'),
    danger: true
  });
  if (!ok) return;
  try {
    await api(`/api/sessions/${state.activeSession.id}`, 'DELETE');
    state.activeSession = null;
    $('summary-modal').close();
    toast(t('storyDeleted'));
    await refreshAll();
  } catch (err) {
    toast(err.message, true);
  }
});

$('dp-refresh-btn').addEventListener('click', () => loadDefaultProviderStatus());

$('dp-copy-local-btn').addEventListener('click', () => {
  const url = $('dp-active-url').textContent;
  if (url && url !== '—') navigator.clipboard?.writeText(url).then(() => toast(t('copied')));
});

$('dp-copy-lan-btn').addEventListener('click', () => {
  const url = $('dp-lan-url').textContent;
  if (url && url !== '—') navigator.clipboard?.writeText(url).then(() => toast(t('copied')));
});

$('dp-stop-btn').addEventListener('click', async () => {
  const btn = $('dp-stop-btn');
  btn.disabled = true;
  btn.textContent = t('dpStopping');
  try {
    state.dpStatus = await api('/api/default-providers/stop', 'POST');
    renderDefaultProviderPanel();
    toast(t('dpStoppedToast'));
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = t('dpStop');
  }
});

$('dp-check-btn').addEventListener('click', async () => {
  const btn = $('dp-check-btn');
  btn.disabled = true;
  btn.textContent = t('dpChecking');
  try {
    state.dpStatus = await api('/api/default-providers/check', 'POST');
    renderDefaultProviderPanel();
    toast(t('dpCheckedToast'));
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = t('dpCheckUpdates');
  }
});

$('dp-update-all-btn').addEventListener('click', async () => {
  const btn = $('dp-update-all-btn');
  btn.disabled = true;
  btn.textContent = t('dpUpdating');
  try {
    state.dpStatus = await api('/api/default-providers/update', 'POST', { serviceId: 'all' });
    renderDefaultProviderPanel();
    toast(t('dpUpdatedToast'));
  } catch (err) {
    toast(err.message, true);
    await loadDefaultProviderStatus();
  } finally {
    btn.disabled = false;
    btn.textContent = t('dpUpdateAll');
  }
});

$('dp-autocheck-check').addEventListener('change', async (e) => {
  try {
    state.dpStatus = await api('/api/default-providers/config', 'PUT', { autoCheck: e.target.checked });
    renderDefaultProviderPanel();
  } catch (err) {
    toast(err.message, true);
  }
});

$('dp-autoupdate-check').addEventListener('change', async (e) => {
  try {
    state.dpStatus = await api('/api/default-providers/config', 'PUT', { autoUpdate: e.target.checked });
    renderDefaultProviderPanel();
  } catch (err) {
    toast(err.message, true);
  }
});

$('dp-save-cookies-btn').addEventListener('click', async () => {
  const input = $('dp-cookies-input');
  const msgEl = $('dp-cookies-msg');
  const raw = input.value.trim();
  if (!raw) {
    msgEl.className = 'field-hint err';
    msgEl.textContent = t('dpCookiesPlaceholder');
    return;
  }
  const btn = $('dp-save-cookies-btn');
  btn.disabled = true;
  btn.textContent = t('dpSavingCookies');
  msgEl.className = 'field-hint hidden';
  try {
    state.dpStatus = await api('/api/default-providers/cookies', 'POST', { cookiesText: raw });
    input.value = '';
    renderDefaultProviderPanel();
    msgEl.className = 'field-hint ok';
    msgEl.textContent = t('dpCookiesSynced');
    toast(t('dpCookiesSynced'));
  } catch (err) {
    msgEl.className = 'field-hint err';
    msgEl.textContent = cleanErrorText(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = t('dpSaveCookies');
  }
});

$('dp-clear-cookies-btn').addEventListener('click', async () => {
  const msgEl = $('dp-cookies-msg');
  try {
    state.dpStatus = await api('/api/default-providers/cookies', 'DELETE');
    renderDefaultProviderPanel();
    msgEl.className = 'field-hint ok';
    msgEl.textContent = t('dpCookiesCleared');
    toast(t('dpCookiesCleared'));
  } catch (err) {
    toast(err.message, true);
  }
});

$('ai-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  syncCurrentAiTabDraft();
  try {
    state.settings = await api('/api/settings', 'PUT', state.aiDraft);
    $('ai-modal').close();
    applyThemeAndLang();
    renderMain();
    toast(t('saved'));
  } catch (err) {
    toast(err.message, true);
  }
});

$('fetch-models-btn').addEventListener('click', async () => {
  syncCurrentAiTabDraft();
  const status = $('ai-test-status');
  status.className = 'test-status';
  status.textContent = t('fetchingModels');
  try {
    const res = await api('/api/ai/models', 'POST', {
      providerId: state.aiTab,
      config: state.aiDraft.providers[state.aiTab]
    });
    const sel = $('ai-models-select');
    if (res.baseUrl && state.aiTab === 'default') {
      $('ai-baseurl-input').value = res.baseUrl;
      if (state.aiDraft?.providers?.default) state.aiDraft.providers.default.baseUrl = res.baseUrl;
    }
    sel.replaceChildren();
    if (!res.models || res.models.length === 0) {
      sel.classList.add('hidden');
      status.textContent = t('noModelsFound');
      return;
    }
    for (const m of res.models) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === $('ai-model-input').value) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.classList.remove('hidden');
    if (sel.value) {
      $('ai-model-input').value = sel.value;
      if (state.aiDraft?.providers?.[state.aiTab]) {
        state.aiDraft.providers[state.aiTab].model = sel.value;
      }
    }
    status.textContent = `${res.models.length} models`;
  } catch (err) {
    status.className = 'test-status err';
    status.textContent = cleanErrorText(err.message);
  }
});

$('ai-models-select').addEventListener('change', (e) => {
  $('ai-model-input').value = e.target.value;
  if (state.aiDraft?.providers?.[state.aiTab]) {
    state.aiDraft.providers[state.aiTab].model = e.target.value;
  }
});

$('test-ai-btn').addEventListener('click', async () => {
  syncCurrentAiTabDraft();
  const status = $('ai-test-status');
  status.className = 'test-status';
  status.textContent = t('testing');
  try {
    const res = await api('/api/ai/test', 'POST', {
      providerId: state.aiTab,
      config: state.aiDraft.providers[state.aiTab]
    });
    status.className = 'test-status ok';
    status.textContent = `${t('testOk')} (${res.model})`;
  } catch (err) {
    status.className = 'test-status err';
    status.textContent = cleanErrorText(err.message);
  }
});

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  sendChat({ message: $('composer-input').value });
});

$('composer-input').addEventListener('input', autoResizeComposer);
$('composer-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendChat({ message: $('composer-input').value });
  }
});

$('stop-btn').addEventListener('click', () => state.abortController?.abort());

$('model-pill-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('model-popover');
  const open = pop.classList.contains('hidden');
  if (open) {
    renderModelPopover();
    pop.classList.remove('hidden');
    $('model-pill-btn').setAttribute('aria-expanded', 'true');
  } else {
    closeModelPopover();
  }
});

document.addEventListener('click', (e) => {
  const switcher = $('model-popover')?.parentElement;
  if (switcher && !switcher.contains(e.target)) {
    closeModelPopover();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModelPopover();
    document.querySelectorAll('dialog[open]').forEach((dlg) => dlg.close());
  }
});

refreshAll().catch((err) => toast(err.message, true));
