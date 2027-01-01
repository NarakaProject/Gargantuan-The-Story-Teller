import { I18N } from './i18n.js';

const PROVIDERS = [
  { id: 'gemini', label: 'Gemini', needsUrl: false, defaultUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'groq', label: 'Groq', needsUrl: false, defaultUrl: 'https://api.groq.com/openai/v1' },
  { id: 'openai', label: 'OpenAI-Compatible', needsUrl: true, defaultUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', needsUrl: false, defaultUrl: 'https://api.anthropic.com/v1' },
  { id: 'local', label: 'Local', needsUrl: true, defaultUrl: 'http://localhost:11434/v1' }
];

const state = {
  settings: null,
  worlds: [],
  sessions: [],
  activeSession: null,
  editingWorldId: null,
  newStoryWorldId: null,
  editingMsgId: null,
  aiTab: 'groq',
  aiDraft: null,
  streaming: false,
  abortController: null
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

function isAiReady() {
  if (!state.settings) return false;
  const p = state.settings.providers?.[state.settings.activeProvider];
  if (!p?.model?.trim()) return false;
  if (state.settings.activeProvider === 'local') return true;
  return p.keysText.split(/\r?\n/).some((line) => {
    const s = line.trim();
    return s && !s.startsWith('#') && !/[|:=,]$/.test(s);
  });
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
  $('theme-toggle-btn').textContent = theme === 'dark' ? t('themeLight') : t('themeDark');
  $('lang-toggle-btn').textContent = lang === 'en' ? 'ID' : 'EN';
  $('ai-status-dot').className = isAiReady() ? 'dot ready' : 'dot';
}

function closeSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.remove('open');
}

function renderSidebar() {
  const container = $('worlds-list');
  container.replaceChildren();

  for (const world of state.worlds) {
    const group = document.createElement('div');
    group.className = 'world-group';

    const header = document.createElement('div');
    header.className = 'world-header';

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'world-title';
    titleBtn.textContent = world.title;
    titleBtn.title = world.title;
    titleBtn.addEventListener('click', () => openWorldModal(world));

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'world-mini-btn';
    newBtn.textContent = '+';
    newBtn.title = t('newStoryBtn');
    newBtn.addEventListener('click', () => openNewStoryModal(world.id));

    header.append(titleBtn, newBtn);
    group.appendChild(header);

    const worldSessions = state.sessions.filter((s) => s.worldId === world.id);
    if (worldSessions.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'empty-hint';
      hint.textContent = t('noStories');
      group.appendChild(hint);
    } else {
      for (const s of worldSessions) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = state.activeSession?.id === s.id ? 'story-item active' : 'story-item';
        item.textContent = s.title;
        item.addEventListener('click', () => loadSession(s.id));
        group.appendChild(item);
      }
    }

    container.appendChild(group);
  }
}

function renderMain() {
  const chat = $('chat-area');
  const composer = $('composer');
  const session = state.activeSession;

  const hasSession = Boolean(session);
  $('open-summary-btn').classList.toggle('hidden', !hasSession);
  $('undo-turn-btn').classList.toggle('hidden', !hasSession || session.messages.length === 0);
  $('regen-btn').classList.toggle('hidden', !hasSession || !session.messages.some((m) => m.role === 'assistant'));
  composer.classList.toggle('hidden', !hasSession);

  if (!session) {
    $('topbar-world').textContent = '';
    $('topbar-title').textContent = 'Gargantuan';
    const welcome = document.createElement('div');
    welcome.className = 'welcome';

    const h2 = document.createElement('h2');
    h2.textContent = t('welcomeTitle');
    const p = document.createElement('p');
    p.textContent = t('welcomeDesc');
    welcome.append(h2, p);

    if (!isAiReady()) {
      const warn = document.createElement('p');
      warn.textContent = t('welcomeNoAi');
      welcome.appendChild(warn);
    }

    const actions = document.createElement('div');
    actions.className = 'welcome-actions';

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

    if (!isAiReady()) {
      const aiBtn = document.createElement('button');
      aiBtn.type = 'button';
      aiBtn.className = 'btn btn-ghost';
      aiBtn.textContent = t('aiSettings');
      aiBtn.addEventListener('click', openAiModal);
      actions.appendChild(aiBtn);
    }

    welcome.appendChild(actions);
    chat.replaceChildren(welcome);
    return;
  }

  const world = state.worlds.find((w) => w.id === session.worldId);
  $('topbar-world').textContent = world?.title || '';
  $('topbar-title').textContent = session.title;

  if (session.messages.length === 0 && !state.streaming) {
    const empty = document.createElement('div');
    empty.className = 'welcome';
    const h2 = document.createElement('h2');
    h2.textContent = t('emptyStoryTitle');
    const p = document.createElement('p');
    p.textContent = t('emptyStoryDesc');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = t('beginOpening');
    btn.addEventListener('click', () => sendChat({ opening: true }));
    empty.append(h2, p, btn);
    chat.replaceChildren(empty);
    return;
  }

  const stream = document.createElement('div');
  stream.className = 'chat-stream';
  stream.id = 'chat-stream';

  for (const msg of session.messages) {
    stream.appendChild(buildMessageEl(msg));
  }

  chat.replaceChildren(stream);
  chat.scrollTop = chat.scrollHeight;
}

function buildMessageEl(msg) {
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
    saveBtn.textContent = t('save');
    saveBtn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/sessions/${state.activeSession.id}/messages/${msg.id}`, 'PUT', { content: ta.value });
        state.activeSession = res.session;
        state.editingMsgId = null;
        renderMain();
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
    bubble.textContent = msg.content;
    wrap.appendChild(bubble);
  } else {
    const prose = document.createElement('div');
    prose.className = 'message-prose';
    prose.textContent = msg.content;
    wrap.appendChild(prose);
  }

  const meta = document.createElement('div');
  meta.className = 'message-meta';
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'msg-action';
  editBtn.textContent = t('edit');
  editBtn.addEventListener('click', () => { state.editingMsgId = msg.id; renderMain(); });

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'msg-action';
  copyBtn.textContent = t('copy');
  copyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(msg.content).then(() => toast(t('copied')));
  });

  meta.append(editBtn, copyBtn);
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
    const res = await api(`/api/sessions/${id}`);
    state.activeSession = res.session;
    state.editingMsgId = null;
    closeSidebar();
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
  $('regen-btn').disabled = active;
  $('undo-turn-btn').disabled = active;
}

async function sendChat({ message = '', opening = false, regenerate = false } = {}) {
  if (!state.activeSession || state.streaming) return;
  const session = state.activeSession;

  if (!opening && !regenerate) {
    if (!message.trim()) return;
    $('composer-input').value = '';
    autoResizeComposer();
  }

  // Optimistically render user bubble
  if (!opening && !regenerate) {
    session.messages.push({ id: 'tmp_user', role: 'user', content: message.trim() });
  } else if (regenerate && session.messages[session.messages.length - 1]?.role === 'assistant') {
    session.messages.pop();
  }

  setStreamingUi(true);
  renderMain();

  const streamEl = $('chat-stream');
  const tempArticle = document.createElement('article');
  tempArticle.className = 'message message-assistant';
  const tempProse = document.createElement('div');
  tempProse.className = 'message-prose streaming';
  tempArticle.appendChild(tempProse);
  streamEl.appendChild(tempArticle);

  const chatArea = $('chat-area');
  chatArea.scrollTop = chatArea.scrollHeight;

  const ac = new AbortController();
  state.abortController = ac;
  let fullText = '';

  try {
    const res = await fetch(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({ message, opening, regenerate })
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

      if (name === 'text_delta' && data.text) {
        fullText += data.text;
        tempProse.textContent = fullText;
        if (chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 140) {
          chatArea.scrollTop = chatArea.scrollHeight;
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
    if (err.name !== 'AbortError') {
      toast(err.message, true);
      if (!opening && !regenerate && message) {
        $('composer-input').value = message;
        autoResizeComposer();
      }
    }
    // Reload authoritative session from disk
    const fresh = await api(`/api/sessions/${session.id}`).catch(() => null);
    if (fresh?.session) state.activeSession = fresh.session;
  } finally {
    state.abortController = null;
    setStreamingUi(false);
    renderSidebar();
    renderMain();
  }
}

// World Modal
function openWorldModal(world) {
  state.editingWorldId = world?.id || null;
  $('world-modal-title').textContent = world ? t('editWorldTitle') : t('newWorldTitle');
  $('world-title-input').value = world?.title || '';
  $('world-lore-input').value = world?.lore || '';
  $('world-style-input').value = world?.style || '';
  $('delete-world-btn').classList.toggle('hidden', !world);
  $('world-modal').showModal();
}

// New Story Modal
function openNewStoryModal(worldId) {
  state.newStoryWorldId = worldId;
  $('story-char-input').value = '';
  $('story-premise-input').value = '';
  $('story-modal').showModal();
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
  const p = state.aiDraft.providers[state.aiTab];
  if (!p) return;
  p.model = $('ai-model-input').value.trim();
  p.baseUrl = $('ai-baseurl-input').value.trim();
  p.keysText = $('ai-keys-input').value;
  if ($('ai-set-active').checked) {
    state.aiDraft.activeProvider = state.aiTab;
  }
  state.aiDraft.fallbackEnabled = $('ai-fallback-check').checked;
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
    btn.textContent = state.aiDraft.activeProvider === prov.id ? `● ${prov.label}` : prov.label;
    btn.addEventListener('click', () => {
      syncCurrentAiTabDraft();
      state.aiTab = prov.id;
      renderAiTab();
    });
    tabs.appendChild(btn);
  }

  const meta = PROVIDERS.find((x) => x.id === state.aiTab);
  const p = state.aiDraft.providers[state.aiTab];
  $('ai-model-input').value = p.model || '';
  $('ai-baseurl-input').value = p.baseUrl || meta.defaultUrl;
  $('ai-baseurl-field').classList.toggle('hidden', !meta.needsUrl && state.aiTab !== 'anthropic');
  $('ai-keys-input').value = p.keysText || '';
  $('ai-set-active').checked = state.aiDraft.activeProvider === state.aiTab;
  $('ai-fallback-check').checked = state.aiDraft.fallbackEnabled !== false;
  $('ai-models-select').classList.add('hidden');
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

$('open-sidebar-btn').addEventListener('click', () => {
  $('sidebar').classList.add('open');
  $('sidebar-backdrop').classList.add('open');
});
$('close-sidebar-btn').addEventListener('click', closeSidebar);
$('sidebar-backdrop').addEventListener('click', closeSidebar);

$('new-world-btn').addEventListener('click', () => openWorldModal(null));
$('open-ai-btn').addEventListener('click', openAiModal);
$('open-summary-btn').addEventListener('click', openSummaryModal);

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
  try {
    const payload = {
      title: $('world-title-input').value.trim(),
      lore: $('world-lore-input').value,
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
  if (!state.editingWorldId || !window.confirm(t('confirmDeleteWorld'))) return;
  try {
    await api(`/api/worlds/${state.editingWorldId}`, 'DELETE');
    if (state.activeSession?.worldId === state.editingWorldId) state.activeSession = null;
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
    closeSidebar();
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
  if (!state.activeSession || !window.confirm(t('confirmDeleteStory'))) return;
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
    status.textContent = `${res.models.length} models`;
  } catch (err) {
    status.className = 'test-status err';
    status.textContent = cleanErrorText(err.message);
  }
});

$('ai-models-select').addEventListener('change', (e) => {
  $('ai-model-input').value = e.target.value;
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
$('regen-btn').addEventListener('click', () => sendChat({ regenerate: true }));
$('undo-turn-btn').addEventListener('click', async () => {
  if (!state.activeSession || state.streaming) return;
  try {
    const res = await api(`/api/sessions/${state.activeSession.id}/last`, 'DELETE');
    state.activeSession = res.session;
    renderSidebar();
    renderMain();
  } catch (err) {
    toast(err.message, true);
  }
});

refreshAll().catch((err) => toast(err.message, true));
