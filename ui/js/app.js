import { api } from './api.js';
import { el, replaceChildren, svgIcon } from './dom.js';
import { friendlyError } from './errors.js';
import { getLanguage, loadLanguage, t } from './i18n.js';
import { createAiSettingsController } from './views/ai-settings.js';
import { createGameplayController } from './views/gameplay.js';
import { createHistoryController } from './views/history.js';
import { createLibraryController } from './views/library.js';
import { createNewSessionController } from './views/new-session.js';

const NAV_ITEMS = [
  { id: 'overview', icon: 'compass', labelKey: 'nav.overview' },
  { id: 'library', icon: 'book', labelKey: 'nav.library' },
  { id: 'new-session', icon: 'plus-circle', labelKey: 'nav.newSession' },
  { id: 'gameplay', icon: 'feather', labelKey: 'nav.gameplay' },
  { id: 'history', icon: 'history', labelKey: 'nav.history' },
  { id: 'app-settings', icon: 'sliders', labelKey: 'nav.appSettings' }
];

const state = {
  route: 'overview',
  settingsTab: 'general', // 'general' | 'ai'
  settings: { uiLanguage: 'en', theme: 'system' },
  health: null,
  systemInfo: null,
  overviewStats: { worlds: 0, stories: 0, aiReady: false, loaded: false },
  loadError: null
};

const refs = {
  skipLink: document.getElementById('skip-link'),
  sidebar: document.getElementById('sidebar'),
  brandSubtitle: document.getElementById('brand-subtitle'),
  navPanel: document.getElementById('nav-panel'),
  navList: document.getElementById('nav-list'),
  mobileToggle: document.getElementById('mobile-nav-toggle'),
  langQuickSwitch: document.getElementById('lang-quick-switch'),
  milestoneBadge: document.getElementById('milestone-badge'),
  pageEyebrow: document.getElementById('page-eyebrow'),
  pageTitle: document.getElementById('page-title'),
  topbarStatus: document.getElementById('topbar-status'),
  viewRoot: document.getElementById('view-root'),
  toastRegion: document.getElementById('toast-region')
};

function showToast(message) {
  const toast = el('div', { className: 'toast', text: message });
  refs.toastRegion.appendChild(toast);
  window.setTimeout(() => {
    toast.remove();
  }, 2600);
}

const aiSettingsView = createAiSettingsController({ showToast });
const gameplayView = createGameplayController({ showToast });
const historyView = createHistoryController({ showToast });
const libraryView = createLibraryController({ showToast });
const newSessionView = createNewSessionController({
  showToast,
  onOpenSession: (sessionId) => {
    gameplayView.openSessionById(sessionId);
    window.location.hash = '#gameplay';
  }
});

function applyTheme(theme) {
  const valid = ['system', 'light', 'dark'].includes(theme) ? theme : 'system';
  document.documentElement.setAttribute('data-theme', valid);
}

function getRouteFromHash() {
  const hash = window.location.hash.replace(/^#\/?/, '').trim();
  if (hash === 'ai-settings') {
    state.settingsTab = 'ai';
    return 'app-settings';
  }
  if (NAV_ITEMS.some((item) => item.id === hash)) return hash;
  return 'overview';
}

function renderChrome() {
  refs.skipLink.textContent = t('app.skipToContent');
  refs.sidebar.setAttribute('aria-label', t('nav.primaryAria'));
  refs.navPanel.setAttribute('aria-label', t('nav.areasAria'));
  refs.brandSubtitle.textContent = t('app.subtitle');
  refs.mobileToggle.setAttribute('aria-label', t('app.toggleNav'));
  refs.langQuickSwitch.setAttribute('aria-label', t('language.label'));
  refs.milestoneBadge.textContent = t('app.milestoneBadge');

  const navNodes = NAV_ITEMS.map((item) => {
    const isCurrent = state.route === item.id;
    return el('li', {}, [
      el(
        'a',
        {
          href: `#${item.id}`,
          className: 'nav-link',
          'aria-current': isCurrent ? 'page' : null,
          onClick: () => {
            refs.navPanel.classList.remove('is-open');
            refs.mobileToggle.setAttribute('aria-expanded', 'false');
          }
        },
        [
          svgIcon(item.icon),
          el('span', { className: 'nav-label', text: t(item.labelKey) })
        ]
      )
    ]);
  });
  replaceChildren(refs.navList, ...navNodes);

  const currentLang = getLanguage();
  for (const btn of refs.langQuickSwitch.querySelectorAll('[data-lang]')) {
    btn.setAttribute('aria-pressed', btn.dataset.lang === currentLang ? 'true' : 'false');
  }

  const online = Boolean(state.health && state.health.status === 'ok');
  replaceChildren(
    refs.topbarStatus,
    el('span', { className: 'status-pill' }, [
      el('span', { className: online ? 'status-dot' : 'status-dot is-error', 'aria-hidden': 'true' }),
      el('span', { text: online ? t('app.statusOnline') : t('app.statusOffline') })
    ])
  );
}

async function refreshOverviewStats() {
  try {
    const [narRes, sessRes, provRes] = await Promise.all([
      api.listNarratives().catch(() => ({ packs: [] })),
      api.listSessions().catch(() => ({ sessions: [] })),
      api.getProviders().catch(() => ({ ready: false }))
    ]);
    state.overviewStats = {
      worlds: Array.isArray(narRes.packs) ? narRes.packs.length : 0,
      stories: Array.isArray(sessRes.sessions) ? sessRes.sessions.length : 0,
      aiReady: Boolean(provRes.ready),
      loaded: true
    };
    if (state.route === 'overview') renderOverview();
  } catch {
    // Keep overview calm even if background summary stats fail
  }
}

function renderOverview() {
  refs.pageEyebrow.textContent = t('overview.eyebrow');
  refs.pageTitle.textContent = t('overview.title');

  const nodes = [];
  if (state.loadError) {
    nodes.push(el('div', { className: 'error-banner', role: 'alert', text: friendlyError(state.loadError, 'error.loadFailed') }));
  }

  const worldsLabel = state.overviewStats.worlds === 1 ? t('overview.worldSingular') : t('overview.worldsCount');
  const storiesLabel = state.overviewStats.stories === 1 ? t('overview.storySingular') : t('overview.storiesCount');
  const statsLine = state.overviewStats.loaded
    ? `${state.overviewStats.worlds} ${worldsLabel} · ${state.overviewStats.stories} ${storiesLabel} · ${state.overviewStats.aiReady ? t('overview.statusAiReady') : t('overview.statusAiSetup')}`
    : null;

  nodes.push(
    el('section', { className: 'panel overview-hero' }, [
      el('p', { className: 'prose-lead', text: t('overview.lead') }),
      el('div', { className: 'button-row' }, [
        el('a', { href: '#new-session', className: 'btn btn-primary btn-link', text: t('overview.ctaNewStory') }),
        el('a', { href: '#gameplay', className: 'btn btn-secondary btn-link', text: t('overview.ctaContinue') }),
        el('a', { href: '#library', className: 'btn btn-secondary btn-link', text: t('overview.ctaLibrary') })
      ]),
      statsLine ? el('p', { className: 'overview-footer-note', text: statsLine }) : null
    ])
  );

  nodes.push(
    el('section', { className: 'panel' }, [
      el('h2', { className: 'section-heading', text: t('overview.gettingStartedTitle') }),
      el('ol', { className: 'steps-list' }, [
        el('li', { className: 'step-card' }, [
          el('span', { className: 'step-num', text: '01' }),
          el('strong', { className: 'step-title', text: t('overview.step1Title') }),
          el('p', { className: 'step-desc', text: t('overview.step1Desc') })
        ]),
        el('li', { className: 'step-card' }, [
          el('span', { className: 'step-num', text: '02' }),
          el('strong', { className: 'step-title', text: t('overview.step2Title') }),
          el('p', { className: 'step-desc', text: t('overview.step2Desc') })
        ]),
        el('li', { className: 'step-card' }, [
          el('span', { className: 'step-num', text: '03' }),
          el('strong', { className: 'step-title', text: t('overview.step3Title') }),
          el('p', { className: 'step-desc', text: t('overview.step3Desc') })
        ])
      ])
    ])
  );

  const versionText = state.systemInfo?.version ? `v${state.systemInfo.version}` : '';
  nodes.push(
    el('p', {
      className: 'field-hint',
      text: versionText ? `${t('overview.footerPrivacy')} (${versionText})` : t('overview.footerPrivacy')
    })
  );

  replaceChildren(refs.viewRoot, ...nodes);
}

function renderAppSettings() {
  refs.pageEyebrow.textContent = t('settings.eyebrow');
  refs.pageTitle.textContent = t('settings.title');

  const tabs = el('div', { className: 'editorial-tabs', role: 'tablist', 'aria-label': t('settings.title') }, [
    el('button', {
      id: 'settings-tab-general',
      type: 'button',
      role: 'tab',
      className: 'editorial-tab',
      'aria-selected': state.settingsTab === 'general' ? 'true' : 'false',
      text: t('settings.tabGeneral'),
      onClick: () => {
        state.settingsTab = 'general';
        if (window.location.hash === '#ai-settings') {
          window.history.replaceState(null, '', '#app-settings');
        }
        renderAppSettings();
      }
    }),
    el('button', {
      id: 'settings-tab-ai',
      type: 'button',
      role: 'tab',
      className: 'editorial-tab',
      'aria-selected': state.settingsTab === 'ai' ? 'true' : 'false',
      text: t('settings.tabAi'),
      onClick: () => {
        state.settingsTab = 'ai';
        renderAppSettings();
      }
    })
  ]);

  if (state.settingsTab === 'ai') {
    const aiPanel = el('div', { role: 'tabpanel', className: 'view-root' });
    replaceChildren(refs.viewRoot, tabs, aiPanel);
    aiSettingsView.render(aiPanel, refs, { embedded: true });
    return;
  }

  const currentLang = state.settings.uiLanguage;
  const currentTheme = state.settings.theme;

  const langGroup = el('div', { className: 'segmented', role: 'group', 'aria-label': t('settings.languageTitle') }, [
    el('button', {
      type: 'button',
      className: 'segmented-btn',
      'aria-pressed': currentLang === 'en' ? 'true' : 'false',
      text: t('settings.langEn'),
      onClick: () => updateSetting({ uiLanguage: 'en' })
    }),
    el('button', {
      type: 'button',
      className: 'segmented-btn',
      'aria-pressed': currentLang === 'id' ? 'true' : 'false',
      text: t('settings.langId'),
      onClick: () => updateSetting({ uiLanguage: 'id' })
    })
  ]);

  const themeGroup = el('div', { className: 'segmented', role: 'group', 'aria-label': t('settings.themeTitle') }, [
    el('button', {
      type: 'button',
      className: 'segmented-btn',
      'aria-pressed': currentTheme === 'system' ? 'true' : 'false',
      text: t('settings.themeSystem'),
      onClick: () => updateSetting({ theme: 'system' })
    }),
    el('button', {
      type: 'button',
      className: 'segmented-btn',
      'aria-pressed': currentTheme === 'light' ? 'true' : 'false',
      text: t('settings.themeLight'),
      onClick: () => updateSetting({ theme: 'light' })
    }),
    el('button', {
      type: 'button',
      className: 'segmented-btn',
      'aria-pressed': currentTheme === 'dark' ? 'true' : 'false',
      text: t('settings.themeDark'),
      onClick: () => updateSetting({ theme: 'dark' })
    })
  ]);

  replaceChildren(
    refs.viewRoot,
    tabs,
    el('div', { role: 'tabpanel', className: 'view-root' }, [
      state.loadError ? el('div', { className: 'error-banner', role: 'alert', text: friendlyError(state.loadError, 'error.loadFailed') }) : null,
      el('section', { className: 'panel' }, [
        el('p', { className: 'body-muted', text: t('settings.desc') }),
        el('div', { className: 'control-row' }, [
          el('div', { className: 'control-label-group' }, [
            el('span', { className: 'control-title', text: t('settings.languageTitle') }),
            el('span', { className: 'control-desc', text: t('settings.languageDesc') })
          ]),
          langGroup
        ]),
        el('div', { className: 'control-row' }, [
          el('div', { className: 'control-label-group' }, [
            el('span', { className: 'control-title', text: t('settings.themeTitle') }),
            el('span', { className: 'control-desc', text: t('settings.themeDesc') })
          ]),
          themeGroup
        ])
      ]),
      el('section', { className: 'panel' }, [
        el('div', { className: 'panel-header' }, [
          el('div', {}, [
            el('h2', { className: 'section-heading', text: t('settings.securityTitle') }),
            el('p', { className: 'body-muted', text: t('settings.securityDesc') })
          ]),
          svgIcon('shield')
        ]),
        el('ul', { className: 'feature-list' }, [
          el('li', { text: t('settings.secLoopback') }),
          el('li', { text: t('settings.secHostOrigin') }),
          el('li', { text: t('settings.secRedaction') }),
          el('li', { text: t('settings.secStorage') })
        ])
      ])
    ])
  );
}

function render() {
  renderChrome();
  if (state.route === 'overview') {
    renderOverview();
  } else if (state.route === 'library') {
    libraryView.render(refs.viewRoot, refs);
  } else if (state.route === 'new-session') {
    newSessionView.render(refs.viewRoot, refs);
  } else if (state.route === 'gameplay') {
    gameplayView.render(refs.viewRoot, refs);
  } else if (state.route === 'history') {
    historyView.render(refs.viewRoot, refs);
  } else if (state.route === 'app-settings') {
    renderAppSettings();
  } else {
    renderOverview();
  }
}

async function updateSetting(patch) {
  try {
    const res = await api.updateSettings(patch);
    state.settings = res.settings;
    if (patch.uiLanguage) {
      await loadLanguage(state.settings.uiLanguage);
    }
    if (patch.theme) {
      applyTheme(state.settings.theme);
    }
    render();
    showToast(t('settings.saved'));
  } catch {
    showToast(t('settings.saveError'));
  }
}

async function bootstrap() {
  state.route = getRouteFromHash();

  try {
    const [settingsRes, healthRes, infoRes] = await Promise.all([
      api.getSettings(),
      api.getHealth(),
      api.getSystemInfo()
    ]);
    state.settings = settingsRes.settings;
    state.health = healthRes;
    state.systemInfo = infoRes;
    state.loadError = null;
  } catch (error) {
    state.loadError = error;
  }

  await loadLanguage(state.settings.uiLanguage || 'en');
  applyTheme(state.settings.theme || 'system');
  render();
  refreshOverviewStats();

  window.addEventListener('hashchange', () => {
    state.route = getRouteFromHash();
    render();
    if (state.route === 'overview') refreshOverviewStats();
    const main = document.getElementById('main-content');
    if (main) main.focus({ preventScroll: true });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && refs.navPanel.classList.contains('is-open')) {
      refs.navPanel.classList.remove('is-open');
      refs.mobileToggle.setAttribute('aria-expanded', 'false');
      refs.mobileToggle.focus();
    }
  });

  refs.mobileToggle.addEventListener('click', () => {
    const open = refs.navPanel.classList.toggle('is-open');
    refs.mobileToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  refs.langQuickSwitch.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-lang]');
    if (!btn) return;
    const targetLang = btn.dataset.lang;
    if (targetLang && targetLang !== state.settings.uiLanguage) {
      updateSetting({ uiLanguage: targetLang });
    }
  });
}

bootstrap();
