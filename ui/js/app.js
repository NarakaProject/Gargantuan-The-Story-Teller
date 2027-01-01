import { api } from './api.js';
import { el, replaceChildren, svgIcon } from './dom.js';
import { getLanguage, loadLanguage, t } from './i18n.js';
import { createAiSettingsController } from './views/ai-settings.js';
import { createGameplayController } from './views/gameplay.js';
import { createHistoryController } from './views/history.js';
import { createLibraryController } from './views/library.js';
import { createNewSessionController } from './views/new-session.js';

const NAV_ITEMS = [
  { id: 'overview', icon: 'compass', labelKey: 'nav.overview', tag: 'M1', active: true },
  { id: 'library', icon: 'book', labelKey: 'nav.library', tag: 'M2', active: true },
  { id: 'new-session', icon: 'plus-circle', labelKey: 'nav.newSession', tag: 'M3', active: true },
  { id: 'gameplay', icon: 'feather', labelKey: 'nav.gameplay', tag: 'M5', active: true },
  { id: 'history', icon: 'history', labelKey: 'nav.history', tag: 'M7', active: true },
  { id: 'ai-settings', icon: 'cpu', labelKey: 'nav.aiSettings', tag: 'M4', active: true },
  { id: 'app-settings', icon: 'sliders', labelKey: 'nav.appSettings', tag: 'M1', active: true }
];

const PLANNED_SECTIONS = {};

const ROADMAP = [
  { code: 'M1', key: 'milestone.m1', done: true },
  { code: 'M2', key: 'milestone.m2', done: true },
  { code: 'M3', key: 'milestone.m3', done: true },
  { code: 'M4', key: 'milestone.m4', done: true },
  { code: 'M5', key: 'milestone.m5', done: true },
  { code: 'M6', key: 'milestone.m6', done: true },
  { code: 'M7', key: 'milestone.m7', done: true },
  { code: 'M8', key: 'milestone.m8', done: false },
  { code: 'M9', key: 'milestone.m9', done: false }
];

const state = {
  route: 'overview',
  settings: { uiLanguage: 'en', theme: 'system' },
  health: null,
  systemInfo: null,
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
          el('span', { className: 'nav-label', text: t(item.labelKey) }),
          el('span', { className: 'nav-tag', text: item.tag })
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

function renderOverview() {
  refs.pageEyebrow.textContent = t('overview.eyebrow');
  refs.pageTitle.textContent = t('overview.title');

  const nodes = [];
  if (state.loadError) {
    nodes.push(el('div', { className: 'error-banner', text: t('error.loadFailed') }));
  }

  nodes.push(
    el('section', { className: 'panel' }, [
      el('p', { className: 'prose-lead', text: t('overview.lead') })
    ])
  );

  if (state.systemInfo && state.health) {
    const infoItems = [
      { label: t('overview.fieldVersion'), value: state.systemInfo.version },
      { label: t('overview.fieldMilestone'), value: state.systemInfo.milestone },
      { label: t('overview.fieldNode'), value: state.systemInfo.runtime.nodeVersion },
      { label: t('overview.fieldNetwork'), value: `${state.systemInfo.network.host} (${t('overview.fieldLoopback')})` },
      { label: t('overview.fieldStorage'), value: `${state.systemInfo.storage.dataDirLabel}/ (${t('overview.fieldStorageReady')})` }
    ];

    nodes.push(
      el('section', { className: 'panel' }, [
        el('div', {}, [
          el('h2', { className: 'section-heading', text: t('overview.runtimeTitle') }),
          el('p', { className: 'body-muted', text: t('overview.runtimeDesc') })
        ]),
        el(
          'div',
          { className: 'info-grid' },
          infoItems.map((item) =>
            el('div', { className: 'info-item' }, [
              el('span', { className: 'info-label', text: item.label }),
              el('span', { className: 'info-value mono', text: item.value })
            ])
          )
        )
      ])
    );
  }

  nodes.push(
    el('section', { className: 'panel' }, [
      el('div', {}, [
        el('h2', { className: 'section-heading', text: t('overview.roadmapTitle') }),
        el('p', { className: 'body-muted', text: t('overview.roadmapDesc') })
      ]),
      el(
        'ul',
        { className: 'roadmap-list' },
        ROADMAP.map((item) =>
          el('li', { className: 'roadmap-row' }, [
            el('span', { className: 'roadmap-code', text: item.code }),
            el('span', { text: t(item.key) }),
            el('span', {
              className: item.done ? 'roadmap-status is-done' : 'roadmap-status',
              text: item.done ? t('status.active') : t('status.planned')
            })
          ])
        )
      )
    ])
  );

  replaceChildren(refs.viewRoot, ...nodes);
}

function renderPlannedSection(sectionId) {
  const cfg = PLANNED_SECTIONS[sectionId];
  refs.pageEyebrow.textContent = `${t('planned.eyebrow')} · ${cfg.milestone}`;
  refs.pageTitle.textContent = t(cfg.titleKey);

  replaceChildren(
    refs.viewRoot,
    el('section', { className: 'panel' }, [
      el('div', { className: 'panel-header' }, [
        el('p', { className: 'body-muted', text: t(cfg.descKey) }),
        el('span', { className: 'planned-badge', text: `${cfg.milestone} · ${t('status.planned')}` })
      ]),
      el('p', { className: 'prose-lead', text: t('planned.notice') }),
      el('div', {}, [
        el('h2', { className: 'section-heading', text: t('planned.expectedTitle') }),
        el(
          'ul',
          { className: 'feature-list' },
          cfg.items.map((key) => el('li', { text: t(key) }))
        )
      ])
    ])
  );
}

function renderAppSettings() {
  refs.pageEyebrow.textContent = t('settings.eyebrow');
  refs.pageTitle.textContent = t('settings.title');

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
    state.loadError ? el('div', { className: 'error-banner', text: t('error.loadFailed') }) : null,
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
  } else if (state.route === 'ai-settings') {
    aiSettingsView.render(refs.viewRoot, refs);
  } else if (state.route === 'app-settings') {
    renderAppSettings();
  } else if (PLANNED_SECTIONS[state.route]) {
    renderPlannedSection(state.route);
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

  window.addEventListener('hashchange', () => {
    state.route = getRouteFromHash();
    render();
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
