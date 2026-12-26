'use strict';

(() => {
  const studio = window.studio;
  const cacheView = window.StudioCacheView;
  const $ = (id) => document.getElementById(id);

  const KEY_PATTERN = /^[A-Za-z0-9._\-]{8,256}$/;
  const DEFAULT_REMEMBER_HINT =
    'Шифруется средствами ОС. Без этой опции ключ хранится только в памяти до закрытия окна.';
  const NEWYEAR_STORAGE_KEY = 'tr-studio-newyear';
  const FINE_PRINT_BYPASS_ON =
    'Профиль включает режим bypassPermissions: Claude Code выполняет команды и правки без запросов подтверждения. В файле профиля будет храниться ваш API-ключ.';
  const FINE_PRINT_BYPASS_OFF =
    'Профиль не запрашивает обход подтверждений (bypassPermissions) — Claude Code сохранит стандартные ограничения. В файле профиля будет храниться ваш API-ключ.';
  const REPO_FALLBACK = 'https://github.com/DaHoH666/tokenrouter-studio';
  const RELEASES_FALLBACK = `${REPO_FALLBACK}/releases`;
  const ISSUES_FALLBACK = `${REPO_FALLBACK}/issues`;
  const MODE_LABELS = { direct: 'Напрямую', proxy: 'LiteLLM-прокси' };
  const PROXY_STATE_META = {
    running: { tone: 'ok', label: 'Прокси работает' },
    mismatch: { tone: 'warn', label: 'Прокси запущен, но мастер-ключ не совпадает' },
    unhealthy: { tone: 'warn', label: 'Прокси запущен, но не отвечает' },
    foreign: { tone: 'warn', label: 'Порт занят другим процессом' },
    stopped: { tone: 'muted', label: 'Прокси остановлен' },
  };
  const COMPONENT_ISSUE_LABELS = {
    venv_missing: 'Окружение LiteLLM не создано',
    pyvenv_missing: 'В окружении отсутствует pyvenv.cfg',
    home_python_missing: 'Не найден базовый Python 3.13',
    python_missing: 'В окружении нет python.exe',
    litellm_missing: 'Пакет litellm не установлен',
    a2a_missing: 'Пакет a2a-sdk не установлен',
  };
  const TEST_MODEL_WARNING =
    'Отправит один короткий запрос (до 16 токенов). Для платных моделей это спишет минимальную сумму.';

  function maintenanceBadgeFor(maintenance) {
    const status = maintenance && maintenance.status;
    if (status === 'current') return { className: 'badge-ok', label: 'Файлы актуальны' };
    if (status === 'outdated') return { className: 'badge-warn', label: 'Доступно обновление файлов' };
    if (status === 'modified') return { className: 'badge-warn', label: 'Файлы изменены вручную' };
    if (status === 'legacy') return { className: '', label: 'Профиль старого формата' };
    if (status === 'invalid' || status === 'unsafe') return { className: 'badge-warn', label: 'Файлы требуют пересборки' };
    return null;
  }

  const state = {
    info: null,
    screen: 'key',
    apiKey: '',
    models: [],
    fetchedAt: null,
    catalogStatus: 'idle',
    catalogSeq: 0,
    search: '',
    filter: 'all',
    selectedModelId: null,
    mode: 'proxy',
    baseDir: '',
    preview: null,
    previewFor: '',
    previewPending: false,
    keyLoading: false,
    goingToInstall: false,
    navSeq: 0,
    installPayload: null,
    installing: false,
    launching: false,
    depsRetrying: false,
    shortcutPath: '',
    result: null,
    keyError: null,
    installError: null,
    uninstallPlan: null,
    uninstallToken: '',
    uninstallError: null,
    uninstalling: false,
    uninstallTrigger: null,
    lastError: null,
    profiles: [],
    profilesCache: null,
    profilesRoot: '',
    cacheDir: '',
    profilesLoaded: false,
    profilesLoading: false,
    profilesFlash: '',
    profileBusy: {},
    profileResults: {},
    profileLogOpen: {},
    profileProxy: {},
    profileTestWarn: {},
    profileLoadingStatus: {},
    profileProbe: {},
    profileLoadSeq: 0,
    proxyProbeSeq: 0,
    auxReturn: 'key',
    keyUpdate: { dir: '', name: '', busy: false, done: false, masterKeyChanged: false },
    keyUpdateTrigger: null,
    rebuild: { dir: '', seq: 0, busy: false, loading: false, models: [] },
    rebuildTrigger: null,
    profileDelete: { dir: '', name: '', busy: false, plan: null, token: '' },
    profileDeleteTrigger: null,
    profileUpdate: { dir: '', busy: false, report: null, planToken: '', trigger: null },
    profileHealth: { open: false, busy: false, exporting: false, report: null, dir: '', name: '', trigger: null },
    components: { open: false, busy: '', diagnosis: null, trigger: null },
    about: null,
    updateCheck: null,
    updateChecking: false,
    updateDownloaded: null,
    updateDownloading: false,
    updateInstalling: false,
    diagnosticsCopying: false,
  };

  const els = {
    stage: $('main'),
    announcer: $('announcer'),
    stepper: $('stepper'),
    navBack: $('nav-back'),
    navHome: $('nav-home'),
    version: $('app-version'),
    newyearToggle: $('newyear-toggle'),
    newyearBadge: $('newyear-badge'),
    snowLayer: $('snow-layer'),
    keyForm: $('key-form'),
    keyInput: $('api-key'),
    toggleKey: $('toggle-key'),
    openTokenrouter: $('open-tokenrouter'),
    keyError: $('key-error'),
    rememberKey: $('remember-key'),
    rememberHint: $('remember-hint'),
    keySubmit: $('key-submit'),
    forgetKey: $('forget-key'),
    keyErrorBanner: $('key-error-banner'),
    keyErrorText: $('key-error-text'),
    copyKeyError: $('copy-key-error'),
    catalogMeta: $('catalog-meta'),
    refreshModels: $('refresh-models'),
    catalogError: $('catalog-error'),
    catalogErrorText: $('catalog-error-text'),
    retryCatalog: $('retry-catalog'),
    modelSearch: $('model-search'),
    clearSearch: $('clear-search'),
    filterButtons: Array.from(document.querySelectorAll('[data-filter]')),
    modelSkeleton: $('model-skeleton'),
    modelList: $('model-list'),
    modelError: $('model-error'),
    modelEmpty: $('model-empty'),
    resetCatalog: $('reset-catalog'),
    backToKey: $('back-to-key'),
    toInstall: $('to-install'),
    summaryModel: $('summary-model'),
    summaryKey: $('summary-key'),
    modeInputs: Array.from(document.querySelectorAll('input[name="mode"]')),
    litellmStatus: $('litellm-status'),
    proxyHelp: $('proxy-help'),
    installPath: $('install-path'),
    changeFolder: $('change-folder'),
    claudeStatus: $('claude-status'),
    shortcutDivider: $('shortcut-divider'),
    shortcutRow: $('shortcut-row'),
    createShortcut: $('create-shortcut'),
    bypassPermissions: $('bypass-permissions'),
    installFinePrint: $('install-fine-print'),
    claudeHelp: $('claude-help'),
    fileList: $('file-list'),
    depProgress: $('dep-progress'),
    installError: $('install-error'),
    installErrorText: $('install-error-text'),
    copyInstallError: $('copy-install-error'),
    backToModel: $('back-to-model'),
    installSubmit: $('install-submit'),
    doneLead: $('done-lead'),
    donePath: $('done-path'),
    doneFiles: $('done-files'),
    doneDepsWarning: $('done-deps-warning'),
    doneDepsText: $('done-deps-text'),
    retryDeps: $('retry-deps'),
    doneError: $('done-error'),
    doneErrorText: $('done-error-text'),
    launchClaude: $('launch-claude'),
    openFolder: $('open-folder'),
    installAnother: $('install-another'),
    doneNote: $('done-note'),
    uninstallOpen: $('uninstall-open'),
    uninstallDialog: $('uninstall-dialog'),
    uninstallList: $('uninstall-list'),
    uninstallError: $('uninstall-error'),
    uninstallErrorText: $('uninstall-error-text'),
    copyUninstallError: $('copy-uninstall-error'),
    uninstallCancel: $('uninstall-cancel'),
    uninstallConfirm: $('uninstall-confirm'),
    navProfiles: $('nav-profiles'),
    navComponents: $('nav-components'),
    navAbout: $('nav-about'),
    footProfiles: $('foot-profiles'),
    footAbout: $('foot-about'),
    profilesRefresh: $('profiles-refresh'),
    profilesError: $('profiles-error'),
    profilesErrorText: $('profiles-error-text'),
    profilesFlash: $('profiles-flash'),
    cacheSummary: $('cache-summary'),
    profileList: $('profile-list'),
    profilesEmpty: $('profiles-empty'),
    profilesNew: $('profiles-new'),
    profilesRoot: $('profiles-root'),
    keyUpdateDialog: $('key-update-dialog'),
    keyUpdateLead: $('key-update-lead'),
    keyUpdateInput: $('key-update-input'),
    keyUpdateError: $('key-update-error'),
    keyUpdateWarning: $('key-update-warning'),
    keyUpdateWarningText: $('key-update-warning-text'),
    keyUpdateRestartProxy: $('key-update-restart-proxy'),
    keyUpdateWarningClose: $('key-update-warning-close'),
    keyUpdateDanger: $('key-update-danger'),
    keyUpdateDangerText: $('key-update-danger-text'),
    keyUpdateCancel: $('key-update-cancel'),
    keyUpdateSubmit: $('key-update-submit'),
    rebuildDialog: $('rebuild-dialog'),
    rebuildLead: $('rebuild-lead'),
    rebuildModel: $('rebuild-model'),
    rebuildCatalogHint: $('rebuild-catalog-hint'),
    rebuildError: $('rebuild-error'),
    rebuildModeInputs: Array.from(document.querySelectorAll('input[name="rebuild-mode"]')),
    rebuildDanger: $('rebuild-danger'),
    rebuildDangerText: $('rebuild-danger-text'),
    rebuildRetry: $('rebuild-retry'),
    rebuildCancel: $('rebuild-cancel'),
    rebuildSubmit: $('rebuild-submit'),
    profileDeleteDialog: $('profile-delete-dialog'),
    profileDeleteLead: $('profile-delete-lead'),
    profileDeleteList: $('profile-delete-list'),
    profileDeleteError: $('profile-delete-error'),
    profileDeleteErrorText: $('profile-delete-error-text'),
    profileDeleteCancel: $('profile-delete-cancel'),
    profileDeleteConfirm: $('profile-delete-confirm'),
    profileUpdateDialog: $('profile-update-dialog'),
    profileUpdateLead: $('profile-update-lead'),
    profileUpdateSummary: $('profile-update-summary'),
    profileUpdateList: $('profile-update-list'),
    profileUpdateModified: $('profile-update-modified'),
    profileUpdateModifiedText: $('profile-update-modified-text'),
    profileUpdateAllow: $('profile-update-allow'),
    profileUpdateHint: $('profile-update-hint'),
    profileUpdateError: $('profile-update-error'),
    profileUpdateErrorText: $('profile-update-error-text'),
    profileUpdateCancel: $('profile-update-cancel'),
    profileUpdateSubmit: $('profile-update-submit'),
    healthDialog: $('health-dialog'),
    healthTitle: $('health-title'),
    healthLead: $('health-lead'),
    healthList: $('health-list'),
    healthMeta: $('health-meta'),
    healthError: $('health-error'),
    healthErrorText: $('health-error-text'),
    healthClose: $('health-close'),
    healthRecheck: $('health-recheck'),
    healthExport: $('health-export'),
    healthResult: $('health-result'),
    componentsDialog: $('components-dialog'),
    componentsList: $('components-list'),
    componentsProgress: $('components-progress'),
    componentsError: $('components-error'),
    componentsErrorText: $('components-error-text'),
    componentsClose: $('components-close'),
    componentsRecheck: $('components-recheck'),
    componentsRepair: $('components-repair'),
    aboutVersion: $('about-version'),
    aboutDeveloper: $('about-developer'),
    aboutRuntime: $('about-runtime'),
    aboutSystem: $('about-system'),
    aboutRepo: $('about-repo'),
    aboutReleases: $('about-releases'),
    aboutIssues: $('about-issues'),
    checkUpdates: $('check-updates'),
    updateOpenRelease: $('update-open-release'),
    updateDownload: $('update-download'),
    updateInstall: $('update-install'),
    updateProgressWrap: $('update-progress-wrap'),
    updateProgress: $('update-progress'),
    updateProgressText: $('update-progress-text'),
    updateResult: $('update-result'),
    copyDiagnostics: $('copy-diagnostics'),
    diagnosticsResult: $('diagnostics-result'),
  };

  /* ---------- Small helpers ---------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function announce(message) {
    els.announcer.textContent = '';
    setTimeout(() => {
      els.announcer.textContent = message;
    }, 40);
  }

  function maskKey(key) {
    if (typeof key !== 'string' || key.length === 0) return '';
    return `sk-••••••••${key.length > 4 ? key.slice(-4) : ''}`;
  }

  function localSlug(modelId) {
    const slug = String(modelId || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
      .replace(/-+$/g, '');
    return slug || 'model';
  }

  function sep() {
    return state.info && state.info.platform === 'win32' ? '\\' : '/';
  }

  function joinPath(base, leaf) {
    const trimmed = String(base || '').replace(/[\\/]+$/, '');
    return `${trimmed}${sep()}${leaf}`;
  }

  const describeError = window.StudioErrors.describeError;

  function noteError(error, route) {
    const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN';
    const status = error && typeof error.status === 'number' ? error.status : undefined;
    const rawMessage = error && typeof error.message === 'string' ? error.message : '';
    state.lastError = {
      code,
      ...(status !== undefined ? { status } : {}),
      route,
      message: rawMessage.slice(0, 300),
    };
  }

  function errorDetails(error, route) {
    return JSON.stringify(
      {
        code: error && error.code ? error.code : 'UNKNOWN',
        status: error && typeof error.status === 'number' ? error.status : undefined,
        route,
        time: new Date().toISOString(),
        appVersion: state.info ? state.info.version : '',
      },
      null,
      2,
    );
  }

  async function copyText(text, button) {
    try {
      await studio.copyText(text);
    } catch {
      announce('Не удалось скопировать текст в буфер обмена.');
      return;
    }
    if (button) {
      if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
      button.textContent = 'Скопировано';
      clearTimeout(button._copyTimer);
      button._copyTimer = setTimeout(() => {
        button.textContent = button.dataset.originalLabel;
      }, 1500);
    }
    announce('Скопировано в буфер обмена.');
  }

  async function withLoading(button, loadingLabel, task) {
    const label = button.querySelector('.btn-label');
    const original = label ? label.textContent : '';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const timer = setTimeout(() => {
      button.classList.add('is-loading');
      if (label) label.textContent = loadingLabel;
    }, 100);
    try {
      return await task();
    } finally {
      clearTimeout(timer);
      button.classList.remove('is-loading');
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (label) label.textContent = original;
    }
  }

  /* ---------- New Year theme & snow (renderer/newyear.js) ---------- */

  const newYear = window.StudioNewYear.create({ els, storageKey: NEWYEAR_STORAGE_KEY, greeting: window.TokenRouterGreeting });

  function applyNewYear(enabled, options) {
    newYear.apply(enabled, options);
  }

  function updateNewYearGreeting() {
    newYear.updateGreeting();
  }

  function initNewYear() {
    newYear.init();
  }

  function syncBypassFinePrint() {
    if (!els.installFinePrint || !els.bypassPermissions) return;
    els.installFinePrint.textContent = els.bypassPermissions.checked
      ? FINE_PRINT_BYPASS_ON
      : FINE_PRINT_BYPASS_OFF;
  }

  /* ---------- Navigation ---------- */

  function updateStepper(screen) {
    const order = ['key', 'model', 'install', 'done'];
    const index = order.indexOf(screen);
    els.stepper.querySelectorAll('.step').forEach((step) => {
      const stepIndex = Number(step.dataset.step); // 1..3
      const current = screen !== 'done' && stepIndex === index + 1;
      const done = screen === 'done' || stepIndex < index + 1;
      step.classList.toggle('is-current', current);
      step.classList.toggle('is-done', done);
      if (current) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
  }

  function showScreen(name) {
    const previous = state.screen;
    state.screen = name;
    state.navSeq += 1;
    // Leaving the catalog screen cancels any refresh still in flight so a
    // late response cannot overwrite state or announce on another screen.
    if (previous === 'model' && name !== 'model') cancelCatalogRefresh();
    const screens = Array.from(document.querySelectorAll('.screen'));
    for (const section of screens) {
      const active = section.dataset.screen === name;
      if (active) {
        section.hidden = false;
        section.classList.remove('is-active');
        void section.offsetWidth;
        section.classList.add('is-active');
      } else {
        section.hidden = true;
        section.classList.remove('is-active');
      }
    }
    updateStepper(name);
    syncScreenNav();
    syncRailNav();
    els.stage.scrollTop = 0;
    const activeSection = screens.find((s) => s.dataset.screen === name);
    const heading = activeSection ? activeSection.querySelector('h1') : null;
    if (heading) heading.focus({ preventScroll: true });
  }

  function navTargets() {
    if (state.screen === 'model') return { back: 'key', home: 'key' };
    if (state.screen === 'install') return { back: 'model', home: 'key' };
    if (state.screen === 'done') return { back: 'install', home: 'key' };
    if (state.screen === 'profiles' || state.screen === 'about') {
      return { back: state.auxReturn || 'key', home: 'key' };
    }
    return { back: null, home: null };
  }

  function navLocked() {
    return Boolean(state.installing || state.uninstalling || state.depsRetrying);
  }

  function syncScreenNav() {
    if (!els.navBack || !els.navHome) return;
    const targets = navTargets();
    const locked = navLocked();
    els.navBack.disabled = locked || !targets.back;
    els.navHome.disabled = locked || !targets.home;
  }

  function railLocked() {
    return Boolean(
      navLocked() ||
        state.keyLoading ||
        (state.components && state.components.busy) ||
        (state.rebuild && state.rebuild.busy) ||
        (state.profileDelete && state.profileDelete.busy) ||
        (state.keyUpdate && state.keyUpdate.busy),
    );
  }

  function syncRailNav() {
    const locked = railLocked();
    const map = [
      [els.navProfiles, state.screen === 'profiles'],
      [els.navComponents, Boolean(state.components && state.components.open)],
      [els.navAbout, state.screen === 'about'],
    ];
    for (const [button, active] of map) {
      if (!button) continue;
      button.disabled = locked;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    for (const button of [els.footProfiles, els.footAbout]) {
      if (button) button.disabled = locked;
    }
  }

  function focusKeyInputAtEnd() {
    els.keyInput.focus();
    if (els.keyInput.value) {
      const length = els.keyInput.value.length;
      try {
        els.keyInput.setSelectionRange(length, length);
      } catch {
        /* ignore */
      }
    }
  }

  function goBackToKey() {
    if (navLocked()) return;
    clearKeyErrors();
    showScreen('key');
    focusKeyInputAtEnd();
  }

  function goBackToModel() {
    if (navLocked()) return;
    clearInstallError();
    renderCatalogList({ animate: true });
    updateCatalogMeta();
    showScreen('model');
  }

  function goHome() {
    if (navLocked()) return;
    if (state.screen === 'key') return;
    state.auxReturn = 'key';
    showProfilesFlash('');
    state.profilesFlash = '';
    clearKeyErrors();
    clearCatalogError();
    clearModelError();
    clearInstallError();
    hideDepProgress();
    els.doneError.hidden = true;
    els.doneErrorText.textContent = '';
    showScreen('key');
    focusKeyInputAtEnd();
    announce('Главная страница.');
  }

  function leaveAuxScreen(target) {
    if (navLocked()) return;
    const dest = ['model', 'install', 'done'].includes(target) ? target : 'key';
    state.auxReturn = 'key';
    showProfilesFlash('');
    state.profilesFlash = '';
    if (dest === 'model') {
      clearInstallError();
      renderCatalogList({ animate: true });
      updateCatalogMeta();
      showScreen('model');
      return;
    }
    if (dest === 'install') {
      showScreen('install');
      syncInstallScreen();
      requestPreview();
      return;
    }
    if (dest === 'done') {
      showScreen('done');
      return;
    }
    clearKeyErrors();
    showScreen('key');
    focusKeyInputAtEnd();
  }

  function handleNavBack() {
    if (navLocked()) return;
    if (state.screen === 'profiles' || state.screen === 'about') {
      leaveAuxScreen(state.auxReturn);
      return;
    }
    if (state.screen === 'model') {
      goBackToKey();
      return;
    }
    if (state.screen === 'install') {
      goBackToModel();
      return;
    }
    if (state.screen === 'done') {
      clearInstallError();
      els.doneError.hidden = true;
      els.doneErrorText.textContent = '';
      hideDepProgress();
      showScreen('install');
      syncInstallScreen();
      requestPreview();
      announce('Возврат к параметрам установки.');
    }
  }

  /* ---------- Key step ---------- */

  function clearKeyErrors() {
    els.keyError.hidden = true;
    els.keyError.textContent = '';
    els.keyErrorBanner.hidden = true;
    els.keyErrorText.textContent = '';
    els.keyInput.removeAttribute('aria-invalid');
    state.keyError = null;
  }

  function showKeyFieldError(message) {
    els.keyErrorBanner.hidden = true;
    els.keyErrorText.textContent = '';
    state.keyError = null;
    els.keyError.textContent = message;
    els.keyError.hidden = false;
    els.keyInput.setAttribute('aria-invalid', 'true');
    els.keyInput.focus();
    announce(message);
  }

  function showKeyBannerError(error) {
    state.keyError = error;
    noteError(error, 'tr:listModels');
    els.keyError.hidden = true;
    els.keyErrorText.textContent = describeError(error.code, 'key');
    els.keyErrorBanner.hidden = false;
    els.keyInput.setAttribute('aria-invalid', 'true');
    announce(els.keyErrorText.textContent);
  }

  async function persistRememberChoice(apiKey) {
    const info = state.info;
    if (!info) return;
    if (els.rememberKey.checked && info.safeStorageAvailable) {
      try {
        const saved = await studio.rememberKey(apiKey);
        if (saved && saved.ok) {
          info.hasSavedKey = true;
          els.forgetKey.hidden = false;
          els.rememberHint.textContent = DEFAULT_REMEMBER_HINT;
        } else {
          els.rememberHint.textContent =
            'Не удалось сохранить ключ в хранилище ОС — ключ останется только в памяти.';
        }
      } catch {
        els.rememberHint.textContent =
          'Не удалось сохранить ключ в хранилище ОС — ключ останется только в памяти.';
      }
    } else if (info.hasSavedKey) {
      let forgotten = null;
      try {
        forgotten = await studio.forgetKey();
      } catch {
        forgotten = null;
      }
      if (forgotten && forgotten.ok === true) {
        info.hasSavedKey = false;
        els.forgetKey.hidden = true;
        els.rememberHint.textContent = DEFAULT_REMEMBER_HINT;
      } else {
        // The key is still in the OS vault; keep telling the user so.
        els.rememberHint.textContent =
          'Не удалось удалить сохранённый ключ из хранилища ОС — он остаётся сохранённым.';
      }
    }
  }

  async function handleKeySubmit() {
    if (state.keyLoading) return;
    const raw = els.keyInput.value.trim();
    clearKeyErrors();

    if (!raw) {
      showKeyFieldError('Введите API-ключ TokenRouter.');
      return;
    }
    if (!KEY_PATTERN.test(raw)) {
      showKeyFieldError(describeError('INVALID_KEY_FORMAT', 'key'));
      return;
    }

    state.keyLoading = true;
    syncRailNav();
    // A new key supersedes any catalog refresh still in flight for the old one.
    cancelCatalogRefresh();
    // Navigation generation: if the user somehow leaves the key step while the
    // check is in flight, the late result must not mutate the new screen or
    // announce into a hidden view.
    const submitScreen = state.screen;
    const submitSeq = state.navSeq;
    const isStale = () => state.screen !== submitScreen || state.navSeq !== submitSeq;
    try {
      await withLoading(els.keySubmit, 'Проверяю ключ…', async () => {
        let result;
        try {
          result = await studio.listModels(raw);
        } catch {
          result = { ok: false, error: { code: 'UNKNOWN' } };
        }
        if (isStale()) return;
        if (!result || !result.ok) {
          const error = (result && result.error) || { code: 'UNKNOWN' };
          showKeyBannerError(error);
          return;
        }
        if (isStale()) return;

        state.apiKey = raw;
        state.models = Array.isArray(result.models) ? result.models : [];
        state.fetchedAt = result.fetchedAt || null;
        state.catalogStatus = 'ready';
        state.search = '';
        state.filter = 'all';
        els.modelSearch.value = '';
        els.clearSearch.hidden = true;
        syncFilters();

        if (!state.selectedModelId || !state.models.some((m) => m.id === state.selectedModelId)) {
          const pick =
            state.models.find((m) => m.isRecommended) ||
            state.models.find((m) => m.isFree) ||
            state.models[0];
          state.selectedModelId = pick ? pick.id : null;
        }
        state.preview = null;
        state.previewFor = '';

        await persistRememberChoice(raw);
        if (isStale()) return;
        clearCatalogError();
        hideCatalogSkeleton();
        renderCatalogList({ animate: true });
        updateCatalogMeta();
        showScreen('model');
        announce(`Ключ принят. Доступно моделей: ${state.models.length}.`);
      });
    } finally {
      state.keyLoading = false;
      syncRailNav();
    }
  }

  /* ---------- Catalog step ---------- */

  function syncFilters() {
    for (const button of els.filterButtons) {
      const active = button.dataset.filter === state.filter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function filteredModels() {
    const query = state.search.trim().toLowerCase();
    return state.models.filter((model) => {
      if (state.filter === 'free' && !model.isFree) return false;
      if (!query) return true;
      const haystack = [model.id, model.provider, ...(model.tags || [])].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }

  function updateCatalogMeta() {
    if (state.catalogStatus === 'loading') {
      els.catalogMeta.textContent = 'Загружаю каталог с TokenRouter…';
      return;
    }
    if (state.catalogStatus === 'error' && state.models.length === 0) {
      els.catalogMeta.textContent = 'Каталог не загружен.';
      return;
    }
    const total = state.models.length;
    const shown = filteredModels().length;
    let time = '';
    if (state.fetchedAt) {
      const date = new Date(state.fetchedAt);
      if (!Number.isNaN(date.getTime())) {
        time = ` · обновлено в ${date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
      }
    }
    if (shown === total) {
      els.catalogMeta.textContent = `В каталоге моделей: ${total}${time}`;
    } else {
      els.catalogMeta.textContent = `Показано ${shown} из ${total}${time}`;
    }
  }

  function showModelError(message) {
    els.modelError.textContent = message;
    els.modelError.hidden = false;
  }

  function clearModelError() {
    els.modelError.hidden = true;
    els.modelError.textContent = '';
  }

  function clearCatalogError() {
    els.catalogError.hidden = true;
    els.catalogErrorText.textContent = '';
  }

  function showCatalogBannerError(error) {
    noteError(error, 'tr:listModels');
    els.catalogErrorText.textContent = describeError(error.code, 'catalog');
    els.catalogError.hidden = false;
  }

  function hideCatalogSkeleton() {
    els.modelSkeleton.hidden = true;
    els.modelList.hidden = false;
  }

  function renderCatalogList({ animate } = {}) {
    const items = filteredModels();
    clearModelError();

    if (state.models.length === 0) {
      els.modelList.replaceChildren();
      els.modelList.hidden = true;
      els.modelEmpty.hidden = true;
      return;
    }

    if (items.length === 0) {
      els.modelList.replaceChildren();
      els.modelList.hidden = true;
      els.modelEmpty.hidden = false;
      updateCatalogMeta();
      return;
    }

    els.modelEmpty.hidden = true;
    els.modelList.hidden = false;
    const fragment = document.createDocumentFragment();
    let index = 0;

    for (const model of items) {
      const row = el('label', 'model-row');
      if (!animate) row.classList.add('no-anim');
      row.style.setProperty('--delay', `${Math.min(index, 6) * 25}ms`);

      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'model';
      input.value = model.id;
      input.checked = model.id === state.selectedModelId;
      input.setAttribute('aria-describedby', `model-meta-${index}`);

      const mark = el('span', 'radio-mark');
      mark.setAttribute('aria-hidden', 'true');

      const info = el('span', 'model-info');
      info.appendChild(el('span', 'model-id', model.id));

      const metaParts = [];
      if (model.isRecommended) metaParts.push('Рекомендуется');
      metaParts.push(model.isFree ? 'Бесплатно' : 'Платно');
      if (model.provider) metaParts.push(model.provider);
      if (model.endpoints && model.endpoints.length > 0) {
        metaParts.push(model.endpoints.join(', '));
      }
      const meta = el('span', 'model-meta', metaParts.join(' · '));
      meta.id = `model-meta-${index}`;
      info.appendChild(meta);

      row.appendChild(input);
      row.appendChild(mark);
      row.appendChild(info);
      fragment.appendChild(row);
      index += 1;
    }

    els.modelList.replaceChildren(fragment);
    updateCatalogMeta();
  }

  function cancelCatalogRefresh() {
    state.catalogSeq += 1;
    if (state.catalogStatus === 'loading') {
      state.catalogStatus = state.models.length > 0 ? 'ready' : 'idle';
    }
    if (els.modelSkeleton) els.modelSkeleton.hidden = true;
  }

  async function refreshCatalog() {
    if (state.catalogStatus === 'loading') return;
    const apiKey = state.apiKey;
    if (!apiKey) {
      showScreen('key');
      return;
    }
    const seq = ++state.catalogSeq;
    const isStale = () => seq !== state.catalogSeq || state.apiKey !== apiKey;
    state.catalogStatus = 'loading';
    updateCatalogMeta();
    let skeletonTimer = null;
    if (state.models.length === 0) {
      skeletonTimer = setTimeout(() => {
        if (isStale() || state.catalogStatus !== 'loading') return;
        els.modelSkeleton.hidden = false;
        els.modelList.hidden = true;
        els.modelEmpty.hidden = true;
      }, 400);
    }
    try {
      await withLoading(els.refreshModels, 'Обновляю…', async () => {
        let result;
        try {
          result = await studio.listModels(apiKey);
        } catch {
          result = { ok: false, error: { code: 'UNKNOWN' } };
        }
        clearTimeout(skeletonTimer);
        if (isStale()) return;
        els.modelSkeleton.hidden = true;

        if (!result || !result.ok) {
          const error = (result && result.error) || { code: 'UNKNOWN' };
          state.catalogStatus = state.models.length > 0 ? 'ready' : 'error';
          showCatalogBannerError(error);
          if (state.models.length === 0) {
            els.modelList.hidden = true;
            els.modelEmpty.hidden = true;
          }
          updateCatalogMeta();
          announce(describeError(error.code, 'catalog'));
          return;
        }

        state.models = Array.isArray(result.models) ? result.models : [];
        state.fetchedAt = result.fetchedAt || null;
        state.catalogStatus = 'ready';
        clearCatalogError();
        if (!state.selectedModelId || !state.models.some((m) => m.id === state.selectedModelId)) {
          const pick =
            state.models.find((m) => m.isRecommended) ||
            state.models.find((m) => m.isFree) ||
            state.models[0];
          state.selectedModelId = pick ? pick.id : null;
          state.preview = null;
          state.previewFor = '';
        }
        renderCatalogList({ animate: true });
        updateCatalogMeta();
        announce(`Каталог обновлён. Доступно моделей: ${state.models.length}.`);
      });
    } finally {
      if (skeletonTimer) clearTimeout(skeletonTimer);
      if (!isStale()) els.modelSkeleton.hidden = true;
    }
  }

  function resetCatalogFilters() {
    state.search = '';
    state.filter = 'all';
    els.modelSearch.value = '';
    els.clearSearch.hidden = true;
    syncFilters();
    clearCatalogError();
    renderCatalogList({ animate: true });
    els.modelSearch.focus();
  }

  function selectedModel() {
    return state.models.find((m) => m.id === state.selectedModelId) || null;
  }

  /* ---------- Install step ---------- */

  function readToolingFromInfo(info) {
    if (!info || !info.ok) return;
    state.info = info;
  }

  const DEP_LABELS = { claude: 'Claude Code', uv: 'uv', litellm: 'LiteLLM' };
  const DEP_ORDER = ['claude', 'uv', 'litellm'];

  function applyTooling(tooling) {
    if (!tooling || !state.info) return;
    if (tooling.claude) state.info.claude = tooling.claude;
    if (tooling.litellm) state.info.litellm = tooling.litellm;
    if (tooling.uv) state.info.uv = tooling.uv;
  }

  function failedDepLabels(deps, tooling, mode) {
    if (!deps) return [];
    const activeMode = mode || state.mode;
    const failed = DEP_ORDER.filter((key) => deps[key] && deps[key].status === 'failed').map(
      (key) => DEP_LABELS[key],
    );
    if (failed.length > 0) return failed;
    if (deps.general && deps.general.status === 'failed') {
      const info = tooling || state.info || {};
      const labels = [];
      if (!(info.claude && info.claude.found)) labels.push(DEP_LABELS.claude);
      if (activeMode === 'proxy' && !(info.litellm && info.litellm.found)) labels.push(DEP_LABELS.litellm);
      return labels.length > 0 ? labels : ['компоненты'];
    }
    return [];
  }

  function depsFailureMessage(failed) {
    return `Не удалось автоматически установить: ${failed.join(', ')}. Проверьте подключение к интернету и нажмите «Повторить установку компонентов» — приложение попробует снова.`;
  }

  function hideDepProgress() {
    if (!els.depProgress) return;
    els.depProgress.hidden = true;
    els.depProgress.textContent = '';
  }

  function showDepProgress(message) {
    if (!els.depProgress) return;
    if (message) els.depProgress.textContent = message;
    els.depProgress.hidden = false;
  }

  function handleDepsProgress(progress) {
    if (!progress || typeof progress.message !== 'string' || !progress.message) return;
    if (state.components && state.components.busy === 'repair') {
      if (els.componentsProgress) {
        els.componentsProgress.textContent = progress.message;
        els.componentsProgress.hidden = false;
      }
      return;
    }
    if (state.depsRetrying) {
      els.doneDepsWarning.hidden = false;
      els.doneDepsText.textContent = progress.message;
      return;
    }
    if (state.installing) showDepProgress(progress.message);
  }

  function syncInstallScreen() {
    const info = state.info;
    if (!info) return;

    const model = selectedModel();
    els.summaryModel.textContent = model ? model.id : '—';
    els.summaryKey.textContent = maskKey(state.apiKey);

    for (const input of els.modeInputs) {
      input.checked = input.value === state.mode;
    }

    const litellmFound = Boolean(info.litellm && info.litellm.found);
    els.litellmStatus.textContent = litellmFound
      ? 'LiteLLM найден на этом компьютере'
      : 'LiteLLM не найден или повреждён — установится автоматически вместе с профилем';
    els.proxyHelp.hidden = !(state.mode === 'proxy' && !litellmFound);

    const claudeFound = Boolean(info.claude && info.claude.found);
    els.claudeStatus.textContent = claudeFound
      ? `Найден: ${info.claude.path}`
      : 'Claude Code не найден — установится автоматически вместе с профилем';
    els.claudeHelp.hidden = claudeFound;

    const isWin = info.platform === 'win32';
    els.shortcutRow.hidden = !isWin;
    els.shortcutDivider.hidden = !isWin;

    const slug =
      state.preview && state.previewFor === `${state.selectedModelId}|${state.mode}`
        ? state.preview.slug
        : localSlug(state.selectedModelId);
    els.installPath.textContent = joinPath(state.baseDir, slug);

    syncBypassFinePrint();
    renderFileList(els.fileList, previewFilesForCurrent(), state.previewPending);
  }

  function previewFilesForCurrent() {
    const key = `${state.selectedModelId}|${state.mode}`;
    if (state.preview && state.previewFor === key) return state.preview.files;
    return null;
  }

  function renderFileList(listEl, files, pending) {
    listEl.replaceChildren();
    if (files === null) {
      if (pending) {
        const li = el('li');
        li.appendChild(el('span', 'file-desc', 'Готовлю список файлов…'));
        listEl.appendChild(li);
      }
      return;
    }
    for (const file of files) {
      const li = el('li');
      li.appendChild(el('span', 'file-name', file.name));
      if (file.description) li.appendChild(el('span', 'file-desc', file.description));
      listEl.appendChild(li);
    }
  }

  let previewSeq = 0;

  async function requestPreview() {
    if (!state.selectedModelId) return;
    const modelId = state.selectedModelId;
    const mode = state.mode;
    const key = `${modelId}|${mode}`;
    if (state.preview && state.previewFor === key) return;

    const seq = ++previewSeq;
    state.previewPending = true;
    syncInstallScreen();
    try {
      const result = await studio.previewPlan({ modelId, mode });
      if (seq !== previewSeq) return;
      if (result && result.ok) {
        state.preview = result;
        state.previewFor = key;
      } else {
        state.preview = null;
        state.previewFor = '';
      }
    } catch {
      if (seq !== previewSeq) return;
      state.preview = null;
      state.previewFor = '';
    } finally {
      if (seq === previewSeq) state.previewPending = false;
    }
    if (state.screen === 'install') syncInstallScreen();
  }

  function clearInstallError() {
    els.installError.hidden = true;
    els.installErrorText.textContent = '';
    state.installError = null;
  }

  async function goToInstall() {
    if (state.catalogStatus === 'loading' || state.goingToInstall) return;
    if (!state.selectedModelId || !selectedModel()) {
      clearCatalogError();
      if (state.models.length === 0) {
        showModelError('Каталог пуст — обновите каталог, чтобы выбрать модель.');
        els.refreshModels.focus();
      } else {
        showModelError('Выберите модель из списка.');
        const first = els.modelList.querySelector('input[name="model"]');
        if (first) first.focus();
      }
      announce(els.modelError.textContent);
      return;
    }

    state.goingToInstall = true;
    if (els.toInstall) els.toInstall.disabled = true;
    const navSeq = state.navSeq;
    const modelId = state.selectedModelId;
    const apiKey = state.apiKey;
    let ready = false;
    try {
      // Re-check tooling when entering the install step.
      try {
        const info = await studio.getInfo();
        readToolingFromInfo(info);
      } catch {
        /* keep previous info */
      }
      // Ignore the response if the user navigated away or changed the model.
      ready =
        navSeq === state.navSeq &&
        state.screen === 'model' &&
        state.selectedModelId === modelId &&
        state.apiKey === apiKey;
    } finally {
      state.goingToInstall = false;
      if (els.toInstall) els.toInstall.disabled = false;
    }
    if (!ready) return;
    if (!state.baseDir) state.baseDir = state.info ? state.info.profileRoot : '';
    state.previewFor = '';
    state.preview = null;
    clearInstallError();

    const model = selectedModel();
    els.summaryModel.textContent = model ? model.id : '—';
    els.summaryKey.textContent = maskKey(state.apiKey);
    showScreen('install');
    syncInstallScreen();
    requestPreview();
  }

  async function chooseFolder() {
    if (state.installing) return;
    els.changeFolder.disabled = true;
    try {
      const result = await studio.chooseFolder();
      if (state.installing) return;
      if (result && result.ok && result.path) {
        state.baseDir = result.path;
        state.preview = null;
        state.previewFor = '';
        syncInstallScreen();
        requestPreview();
        announce('Папка установки изменена.');
      }
    } catch {
      /* dialog errors are non-fatal */
    } finally {
      if (!state.installing) els.changeFolder.disabled = false;
    }
  }

  function handleModeChange() {
    if (state.installing) return;
    const checked = els.modeInputs.find((input) => input.checked);
    if (!checked) return;
    state.mode = checked.value;
    syncInstallScreen();
    requestPreview();
  }

  function setInstallOptionsDisabled(disabled) {
    for (const input of els.modeInputs) input.disabled = disabled;
    for (const control of [els.bypassPermissions, els.createShortcut, els.changeFolder]) {
      if (control) control.disabled = disabled;
    }
  }

  async function handleInstall() {
    if (state.installing) return;
    clearInstallError();
    hideDepProgress();
    const model = selectedModel();
    if (!state.apiKey || !model) {
      showScreen('key');
      return;
    }

    const info = state.info;
    const payload = {
      apiKey: state.apiKey,
      modelId: model.id,
      mode: state.mode,
      bypassPermissions: Boolean(els.bypassPermissions && els.bypassPermissions.checked),
      createShortcut: Boolean(
        info && info.platform === 'win32' && els.createShortcut.checked,
      ),
    };
    if (info && state.baseDir && state.baseDir !== info.profileRoot) {
      payload.targetRoot = state.baseDir;
    }

    state.installing = true;
    state.installPayload = payload;
    setInstallOptionsDisabled(true);
    syncScreenNav();
    syncRailNav();
    showDepProgress('Проверяю компоненты…');
    try {
      await withLoading(els.installSubmit, 'Устанавливаю профиль…', async () => {
        let result;
        try {
          result = await studio.install(payload);
        } catch {
          result = { ok: false, error: { code: 'INSTALL_FAILED' } };
        }
        if (!result || !result.ok) {
          hideDepProgress();
          const error = (result && result.error) || { code: 'INSTALL_FAILED' };
          noteError(error, 'installer:install');
          state.installError = error;
          els.installErrorText.textContent = describeError(error.code, 'install');
          els.installError.hidden = false;
          announce(els.installErrorText.textContent);
          els.installSubmit.focus();
          return;
        }
        hideDepProgress();
        showDone(result, payload);
      });
    } finally {
      state.installing = false;
      state.installPayload = null;
      setInstallOptionsDisabled(false);
      syncScreenNav();
      syncRailNav();
    }
  }

  /* ---------- Done step ---------- */

  function showDone(result, sentPayload) {
    state.result = result;
    applyTooling(result.tooling);
    const info = state.info || {};
    const isWin = info.platform === 'win32';
    const claudeFound = Boolean(info.claude && info.claude.found);
    // Report what was actually installed: the echoed result/payload wins over
    // live state, so a control flipped mid-install cannot change the summary.
    const payload = sentPayload || state.installPayload || {};
    const installedMode = result.mode || payload.mode || state.mode;
    const bypassOn =
      result.bypassPermissions !== undefined
        ? result.bypassPermissions === true
        : Boolean(payload.bypassPermissions);

    state.shortcutPath = result.shortcutPath || '';

    els.donePath.textContent = result.dir;
    renderFileList(els.doneFiles, result.files || [], false);

    const proxyPort = result.proxyPort ? `:${result.proxyPort}` : '';
    const modeText =
      installedMode === 'proxy'
        ? `Лаунчер сам поднимет локальный LiteLLM-прокси на 127.0.0.1${proxyPort} и откроет Claude Code.`
        : 'Лаунчер подставит настройки модели и откроет Claude Code.';
    els.doneLead.textContent = `Профиль для ${result.displayName || result.slug} готов. ${modeText}`;

    const failed = failedDepLabels(result.deps, result.tooling || info, installedMode);
    if (failed.length > 0) {
      els.doneDepsWarning.hidden = false;
      els.doneDepsText.textContent = depsFailureMessage(failed);
    } else {
      els.doneDepsWarning.hidden = true;
      els.doneDepsText.textContent = '';
    }

    els.doneError.hidden = true;
    els.doneErrorText.textContent = '';

    els.launchClaude.hidden = !(claudeFound && isWin);
    els.launchClaude.disabled = false;
    els.openFolder.disabled = false;

    const bypassNote = bypassOn
      ? ' Включён режим bypassPermissions — Claude Code не запрашивает подтверждения.'
      : '';
    const tempWarnings = (Array.isArray(result.warnings) ? result.warnings : [])
      .map((item) => (item && typeof item.path === 'string' ? item.path : ''))
      .filter(Boolean);
    const tempNote =
      tempWarnings.length > 0
        ? ` Не удалось удалить временную папку (${tempWarnings.join(', ')}) — удалите её вручную: в ней могут остаться файлы профиля с ключом.`
        : '';
    if (state.shortcutPath) {
      els.doneNote.textContent = `Ярлык на рабочем столе: ${state.shortcutPath}.${bypassNote} В файле профиля хранится ваш API-ключ — не передавайте папку третьим лицам.${tempNote}`;
    } else {
      els.doneNote.textContent = `В файле профиля хранится ваш API-ключ — не передавайте папку третьим лицам.${bypassNote}${tempNote}`;
    }

    showScreen('done');
    announce(
      failed.length > 0
        ? 'Профиль установлен, но не все компоненты удалось установить автоматически.'
        : 'Профиль установлен.',
    );
  }

  async function handleRetryDeps() {
    if (state.depsRetrying || state.installing) return;
    state.depsRetrying = true;
    syncScreenNav();
    syncRailNav();
    const mode = (state.result && state.result.mode) || state.mode;
    els.doneError.hidden = true;
    els.doneDepsWarning.hidden = false;
    els.doneDepsText.textContent = 'Проверяю компоненты…';
    try {
      await withLoading(els.retryDeps, 'Устанавливаю компоненты…', async () => {
        let result;
        try {
          result = await studio.installDeps({ mode });
        } catch {
          result = { ok: false, error: { code: 'INSTALL_FAILED' } };
        }
        if (!result || !result.ok) {
          const error = (result && result.error) || { code: 'INSTALL_FAILED' };
          els.doneDepsWarning.hidden = false;
          els.doneDepsText.textContent = describeError(error.code, 'deps');
          announce(els.doneDepsText.textContent);
          return;
        }
        applyTooling(result.tooling);
        const failed = failedDepLabels(result.deps, result.tooling, mode);
        if (failed.length > 0) {
          els.doneDepsWarning.hidden = false;
          els.doneDepsText.textContent = depsFailureMessage(failed);
          announce(els.doneDepsText.textContent);
        } else {
          els.doneDepsWarning.hidden = true;
          els.doneDepsText.textContent = '';
          announce('Все компоненты установлены.');
        }
        const info = state.info || {};
        const claudeFound = Boolean(info.claude && info.claude.found);
        els.launchClaude.hidden = !(claudeFound && info.platform === 'win32');
      });
    } finally {
      state.depsRetrying = false;
      syncScreenNav();
      syncRailNav();
    }
  }

  function showDoneError(message) {
    els.doneErrorText.textContent = message;
    els.doneError.hidden = false;
    announce(message);
  }

  async function handleLaunchClaude() {
    if (state.launching || !state.result) return;
    state.launching = true;
    els.launchClaude.disabled = true;
    els.doneError.hidden = true;
    try {
      let result;
      try {
        result = await studio.launchClaude(state.result.launchPath);
      } catch {
        result = { ok: false, error: { code: 'LAUNCH_FAILED' } };
      }
      if (!result || !result.ok) {
        const error = (result && result.error) || { code: 'LAUNCH_FAILED' };
        noteError(error, 'claude:launch');
        showDoneError(describeError(error.code, 'launch'));
      } else {
        announce('Claude Code запускается в отдельном окне.');
      }
    } finally {
      state.launching = false;
      els.launchClaude.disabled = false;
    }
  }

  async function handleOpenFolder() {
    if (!state.result) return;
    els.doneError.hidden = true;
    try {
      const result = await studio.openPath(state.result.dir);
      if (!result || !result.ok) {
        const error = (result && result.error) || { code: 'OPEN_FAILED' };
        noteError(error, 'shell:openPath');
        showDoneError(describeError(error.code, 'launch'));
      }
    } catch {
      noteError({ code: 'OPEN_FAILED' }, 'shell:openPath');
      showDoneError(describeError('OPEN_FAILED', 'launch'));
    }
  }

  function handleInstallAnother() {
    state.result = null;
    state.preview = null;
    state.previewFor = '';
    clearInstallError();
    clearModelError();
    hideDepProgress();
    els.doneDepsWarning.hidden = true;
    els.doneDepsText.textContent = '';
    renderCatalogList({ animate: true });
    updateCatalogMeta();
    showScreen('model');
    announce('Выберите модель для нового профиля.');
  }

  /* ---------- Uninstall ---------- */

  function clearUninstallError() {
    if (!els.uninstallError) return;
    els.uninstallError.hidden = true;
    els.uninstallErrorText.textContent = '';
    state.uninstallError = null;
  }

  function showUninstallError(message) {
    els.uninstallErrorText.textContent = message;
    els.uninstallError.hidden = false;
    announce(message);
  }

  function planHasTargets(plan) {
    if (!plan) return false;
    return Boolean(
      (plan.profileDirs && plan.profileDirs.length) ||
        (plan.shortcuts && plan.shortcuts.length) ||
        (plan.claudePaths && plan.claudePaths.length) ||
        (plan.litellmPaths && plan.litellmPaths.length) ||
        plan.userDataDir ||
        plan.executable,
    );
  }

  function renderUninstallPlan(plan) {
    els.uninstallList.replaceChildren();
    const items = [];
    if (plan.profileDirs && plan.profileDirs.length) {
      items.push({
        title: 'Профили Claude Code, лаунчеры и сохранённые в них ключи',
        paths: plan.profileDirs,
      });
    }
    if (plan.shortcuts && plan.shortcuts.length) {
      items.push({ title: 'Ярлыки на рабочем столе', paths: plan.shortcuts });
    }
    if (plan.claudePaths && plan.claudePaths.length) {
      items.push({
        title: 'Claude Code — программа, настройки, история сессий и кэш',
        paths: plan.claudePaths,
      });
    }
    if (plan.litellmPaths && plan.litellmPaths.length) {
      items.push({
        title: 'LiteLLM — прокси, окружение uv, Python 3.13 и кэш',
        paths: plan.litellmPaths,
      });
    }
    if (plan.userDataDir) {
      items.push({ title: 'Сохранённый API-ключ и настройки TokenRouter Studio', paths: [plan.userDataDir] });
    }
    if (plan.executable) {
      items.push({ title: 'Установщик TokenRouter Studio (EXE)', paths: [plan.executable] });
    }
    const diagnostics = Array.isArray(plan.diagnostics)
      ? plan.diagnostics.filter((entry) => entry && typeof entry.path === 'string' && entry.path)
      : [];
    if (items.length === 0 && diagnostics.length === 0) {
      const li = el('li', 'confirm-item');
      li.appendChild(
        el(
          'span',
          'confirm-item-title',
          'Файлов TokenRouter Studio, Claude Code и LiteLLM не найдено — удалять нечего.',
        ),
      );
      els.uninstallList.appendChild(li);
      els.uninstallConfirm.disabled = true;
      return;
    }
    for (const item of items) {
      const li = el('li', 'confirm-item');
      li.appendChild(el('span', 'confirm-item-title', item.title));
      const paths = el('ul', 'confirm-paths');
      for (const target of item.paths) {
        const pathItem = el('li');
        pathItem.appendChild(el('code', '', target));
        paths.appendChild(pathItem);
      }
      li.appendChild(paths);
      els.uninstallList.appendChild(li);
    }
    if (diagnostics.length > 0) {
      const li = el('li', 'confirm-item');
      li.appendChild(
        el(
          'span',
          'confirm-item-title',
          'Пропущено: не подтверждено как файлы TokenRouter Studio — эти пути удалять не будем',
        ),
      );
      const paths = el('ul', 'confirm-paths');
      for (const entry of diagnostics) {
        const pathItem = el('li');
        pathItem.appendChild(el('code', '', entry.path));
        paths.appendChild(pathItem);
      }
      li.appendChild(paths);
      els.uninstallList.appendChild(li);
    }
    if (items.length === 0) {
      const li = el('li', 'confirm-item');
      li.appendChild(el('span', 'confirm-item-title', 'Удалять нечего — подтверждённых целей нет.'));
      els.uninstallList.insertBefore(li, els.uninstallList.firstChild);
      els.uninstallConfirm.disabled = true;
      return;
    }
    els.uninstallConfirm.disabled = false;
  }

  async function loadUninstallPreview() {
    state.uninstallPlan = null;
    state.uninstallToken = '';
    els.uninstallConfirm.disabled = true;
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю, что будет удалено…'));
    els.uninstallList.replaceChildren(loading);
    let result;
    try {
      result = await studio.uninstallPreview();
    } catch {
      result = null;
    }
    if (!els.uninstallDialog.open) return false;
    if (!result || !result.ok) {
      state.uninstallError = (result && result.error) || { code: 'UNINSTALL_FAILED' };
      noteError(state.uninstallError, 'app:uninstallPreview');
      els.uninstallList.replaceChildren();
      showUninstallError(describeError(state.uninstallError.code, 'uninstall'));
      return false;
    }
    state.uninstallPlan = result.plan;
    state.uninstallToken = typeof result.planToken === 'string' ? result.planToken : '';
    renderUninstallPlan(result.plan);
    return true;
  }

  async function openUninstallDialog() {
    if (!els.uninstallDialog || state.uninstalling) return;
    // The key check or any other modal/busy operation owns the UI: do not
    // open a second dialog on top of it from the rail or a shortcut.
    if (state.keyLoading || railLocked()) return;
    state.uninstallTrigger = els.uninstallOpen || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    state.uninstallPlan = null;
    state.uninstallToken = '';
    state.uninstalling = false;
    clearUninstallError();
    els.uninstallConfirm.disabled = true;
    els.uninstallCancel.disabled = false;
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю, что будет удалено…'));
    els.uninstallList.replaceChildren(loading);
    if (typeof els.uninstallDialog.showModal === 'function') els.uninstallDialog.showModal();
    else els.uninstallDialog.setAttribute('open', '');
    els.uninstallCancel.focus();
    await loadUninstallPreview();
  }

  function closeUninstallDialog() {
    if (!els.uninstallDialog || !els.uninstallDialog.open) return;
    if (typeof els.uninstallDialog.close === 'function') els.uninstallDialog.close('cancel');
    else els.uninstallDialog.removeAttribute('open');
  }

  function resetAfterUninstall() {
    state.apiKey = '';
    state.models = [];
    state.fetchedAt = null;
    state.catalogStatus = 'idle';
    state.selectedModelId = null;
    state.preview = null;
    state.previewFor = '';
    state.result = null;
    state.baseDir = state.info ? state.info.profileRoot : '';
    if (state.info) state.info.hasSavedKey = false;
    state.keyLoading = false;
    els.keyInput.value = '';
    els.rememberKey.checked = false;
    els.forgetKey.hidden = true;
    els.rememberHint.textContent = DEFAULT_REMEMBER_HINT;
    els.keyInput.type = 'password';
    els.toggleKey.setAttribute('aria-pressed', 'false');
    els.toggleKey.setAttribute('aria-label', 'Показать ключ');
    els.toggleKey.title = 'Показать ключ';
    clearKeyErrors();
    clearCatalogError();
    clearInstallError();
    clearModelError();
    hideDepProgress();
    els.doneDepsWarning.hidden = true;
    els.doneDepsText.textContent = '';
    els.doneError.hidden = true;
    els.doneErrorText.textContent = '';
    els.modelSkeleton.hidden = true;
    els.modelList.hidden = false;
    els.modelList.replaceChildren();
    state.search = '';
    state.filter = 'all';
    els.modelSearch.value = '';
    els.clearSearch.hidden = true;
    syncFilters();
    showScreen('key');
    els.keyInput.focus();
  }

  async function handleUninstallConfirm() {
    if (state.uninstalling) return;
    if (!planHasTargets(state.uninstallPlan)) return;
    state.uninstalling = true;
    clearUninstallError();
    els.uninstallCancel.disabled = true;

    let result = null;
    try {
      await withLoading(els.uninstallConfirm, 'Удаляю…', async () => {
        try {
          result = await studio.uninstall({ confirm: true, planToken: state.uninstallToken });
        } catch {
          result = { ok: false, error: { code: 'UNINSTALL_FAILED' } };
        }
      });
    } catch {
      result = null;
    }

    if (!result || !result.ok) {
      state.uninstalling = false;
      els.uninstallCancel.disabled = false;
      state.uninstallError = (result && result.error) || { code: 'UNINSTALL_FAILED' };
      noteError(state.uninstallError, 'app:uninstall');
      showUninstallError(describeError(state.uninstallError.code, 'uninstall'));
      if (state.uninstallError.code === 'PLAN_CHANGED') {
        await loadUninstallPreview();
      }
      els.uninstallConfirm.focus();
      return;
    }

    if (result.willExit) {
      // Keep state.uninstalling = true: the dialog stays locked until the app exits.
      els.uninstallConfirm.disabled = true;
      els.uninstallConfirm.setAttribute('aria-busy', 'true');
      els.uninstallCancel.disabled = true;
      const label = els.uninstallConfirm.querySelector('.btn-label');
      if (label) label.textContent = 'Удаление завершается…';
      const done = el('li', 'confirm-item');
      done.appendChild(
        el(
          'span',
          'confirm-item-title',
          'Файлы удаляются. Приложение закроется автоматически через несколько секунд — запускать его снова не нужно.',
        ),
      );
      els.uninstallList.replaceChildren(done);
      announce('Файлы удаляются. Приложение закроется автоматически.');
      return;
    }

    state.uninstalling = false;
    els.uninstallDialog.close('done');
    resetAfterUninstall();
    announce('Программа и данные TokenRouter Studio удалены с компьютера.');
  }

  /* ---------- Profiles: list & cards (B1) ---------- */

  function profileByDir(dir) {
    return state.profiles.find((item) => item && item.dir === dir) || null;
  }

  function cacheSummaryText(cache) {
    return cacheView.summaryText(cache);
  }

  function updateCacheSummary(cache) {
    if (!els.cacheSummary) return;
    const text = cacheSummaryText(cache);
    if (!text) {
      els.cacheSummary.hidden = true;
      els.cacheSummary.textContent = '';
      return;
    }
    els.cacheSummary.textContent = text;
    els.cacheSummary.hidden = false;
  }

  function clearProfilesError() {
    if (!els.profilesError) return;
    els.profilesError.hidden = true;
    els.profilesErrorText.textContent = '';
  }

  function showProfilesError(message) {
    if (!els.profilesError) return;
    els.profilesErrorText.textContent = message;
    els.profilesError.hidden = false;
    announce(message);
  }

  function showProfilesFlash(message) {
    if (!els.profilesFlash) return;
    if (!message) {
      els.profilesFlash.hidden = true;
      els.profilesFlash.textContent = '';
      return;
    }
    els.profilesFlash.textContent = message;
    els.profilesFlash.hidden = false;
  }

  function clearProfileUiState(dir) {
    delete state.profileBusy[dir];
    delete state.profileResults[dir];
    delete state.profileLogOpen[dir];
    delete state.profileProxy[dir];
    delete state.profileTestWarn[dir];
    delete state.profileLoadingStatus[dir];
    delete state.profileProbe[dir];
  }

  function pruneProfileState() {
    const dirs = new Set(state.profiles.map((profile) => profile.dir));
    const maps = [
      state.profileBusy,
      state.profileResults,
      state.profileLogOpen,
      state.profileProxy,
      state.profileTestWarn,
      state.profileLoadingStatus,
      state.profileProbe,
    ];
    for (const map of maps) {
      for (const key of Object.keys(map)) {
        if (!dirs.has(key)) delete map[key];
      }
    }
  }

  async function loadProfiles({ silent = false, button = null } = {}) {
    if (!els.profileList) return;
    if (state.profilesLoading) return;
    state.profilesLoading = true;
    const seq = ++state.profileLoadSeq;
    clearProfilesError();
    if (els.profilesRefresh) els.profilesRefresh.disabled = true;
    if (!state.profilesLoaded) {
      const loading = el('p', 'hint', 'Загружаю профили…');
      loading.setAttribute('role', 'status');
      els.profileList.replaceChildren(loading);
    }
    const task = async () => {
      let result;
      try {
        result = await studio.listProfiles();
      } catch {
        result = { ok: false, error: { code: 'LIST_FAILED' } };
      }
      if (seq !== state.profileLoadSeq) return;
      if (!result || !result.ok) {
        const error = (result && result.error) || { code: 'LIST_FAILED' };
        noteError(error, 'profiles:list');
        state.profilesLoaded = false;
        state.profiles = [];
        state.profilesCache = null;
        els.profileList.replaceChildren();
        els.profilesEmpty.hidden = true;
        updateCacheSummary(null);
        showProfilesError(describeError(error.code, 'profile'));
        return;
      }
      state.profiles = Array.isArray(result.profiles) ? result.profiles : [];
      state.profilesCache = result.cache || null;
      state.profilesRoot = typeof result.profileRoot === 'string' ? result.profileRoot : '';
      state.cacheDir = typeof result.cacheDir === 'string' ? result.cacheDir : '';
      state.profilesLoaded = true;
      pruneProfileState();
      renderProfiles();
      if (!silent) {
        const count = state.profiles.length;
        announce(count === 0 ? 'Профилей пока нет.' : `Загружено профилей: ${count}.`);
      }
      refreshProxyStatuses();
    };
    try {
      if (button) await withLoading(button, 'Загружаю…', task);
      else await task();
    } finally {
      state.profilesLoading = false;
      if (els.profilesRefresh) els.profilesRefresh.disabled = railLocked();
      syncRailNav();
    }
  }

  async function refreshProxyStatus(dir) {
    const profile = profileByDir(dir);
    if (!profile || profile.mode !== 'proxy' || !profile.port) return;
    // Отдельный счётчик: обновление статуса прокси не должно отменять
    // выполняющуюся загрузку списка профилей (и наоборот).
    const token = ++state.proxyProbeSeq;
    state.profileProbe[dir] = token;
    state.profileLoadingStatus[dir] = true;
    syncProfileCard(dir);
    let result;
    try {
      result = await studio.proxyStatus(dir);
    } catch {
      result = { ok: false, error: { code: 'DIAGNOSE_FAILED' } };
    }
    if (state.profileProbe[dir] !== token) return;
    delete state.profileLoadingStatus[dir];
    if (!profileByDir(dir)) return;
    if (result && result.ok) {
      state.profileProxy[dir] = {
        status: result.status || null,
        log: typeof result.log === 'string' ? result.log : '',
        logExists: Boolean(result.logExists),
        error: '',
      };
    } else {
      const error = (result && result.error) || { code: 'DIAGNOSE_FAILED' };
      state.profileProxy[dir] = {
        status: result && result.status ? result.status : null,
        log: result && typeof result.log === 'string' ? result.log : '',
        logExists: Boolean(result && result.logExists),
        error: error.code || 'DIAGNOSE_FAILED',
      };
    }
    syncProfileCard(dir);
  }

  function refreshProxyStatuses() {
    for (const profile of state.profiles) {
      if (profile && profile.mode === 'proxy' && profile.port) refreshProxyStatus(profile.dir);
    }
  }

  function applyProxyOutcome(dir, result) {
    const res = result || {};
    const prev = state.profileProxy[dir] || {};
    const next = {
      status: res.status !== undefined ? res.status : prev.status || null,
      log: typeof res.log === 'string' ? res.log : prev.log || '',
      logExists: res.logExists !== undefined ? Boolean(res.logExists) : Boolean(prev.logExists),
      error: res.ok ? '' : (res.error && res.error.code) || 'PROXY_START_FAILED',
    };
    state.profileProxy[dir] = next;
    syncProfileCard(dir);
    return next;
  }

  function tailLines(text, maxLines) {
    const lines = String(text || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.trim() !== '');
    if (lines.length <= maxLines) return lines.join('\n');
    return lines.slice(lines.length - maxLines).join('\n');
  }

  const ACTION_BUSY_LABELS = {
    launch: 'Запускаю…',
    test: 'Проверяю модель…',
    'test-confirm': 'Проверяю модель…',
    shortcut: 'Создаю ярлык…',
    'proxy-start': 'Запускаю…',
    'proxy-stop': 'Останавливаю…',
    'proxy-restart': 'Перезапускаю…',
    update: 'Обновляю файлы…',
    health: 'Проверяю профиль…',
  };

  function makeActionButton(className, action, label) {
    const button = el('button', className);
    button.type = 'button';
    button.dataset.action = action;
    button.dataset.label = label;
    button.appendChild(el('span', 'btn-label', label));
    const spinner = el('span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    button.appendChild(spinner);
    return button;
  }

  function buildProfileCard(profile) {
    const dir = profile.dir;
    const card = el('article', 'profile-card');
    card.dataset.dir = dir;

    const head = el('header', 'profile-head');
    const title = el('div', 'profile-title');
    title.appendChild(el('h2', 'profile-name', profile.displayName || profile.slug || dir));
    title.appendChild(el('p', 'profile-model', profile.modelId || '—'));
    head.appendChild(title);

    const badges = el('div', 'profile-badges');
    const modeLabel = MODE_LABELS[profile.mode] || (profile.mode ? profile.mode : 'Режим не распознан');
    const modeBadge = el('span', 'badge', modeLabel);
    if (profile.mode === 'proxy') modeBadge.classList.add('badge-proxy');
    if (!profile.mode) modeBadge.classList.add('badge-warn');
    badges.appendChild(modeBadge);
    if (profile.mode === 'proxy' && profile.port) {
      badges.appendChild(el('span', 'badge', `Порт ${profile.port}`));
    }
    if (!profile.dirExists) badges.appendChild(el('span', 'badge badge-danger', 'Папка не найдена'));
    else if (!profile.hasSettings) badges.appendChild(el('span', 'badge badge-warn', 'Нет settings-файла'));
    const maintenanceBadge = maintenanceBadgeFor(profile.maintenance);
    if (maintenanceBadge) {
      const badge = el('span', 'badge profile-maintenance ' + maintenanceBadge.className, maintenanceBadge.label);
      badges.appendChild(badge);
    }
    head.appendChild(badges);
    card.appendChild(head);

    const meta = el('dl', 'profile-meta');
    const dirRow = el('div', 'profile-meta-row');
    dirRow.appendChild(el('dt', '', 'Папка'));
    const dirDd = el('dd');
    dirDd.appendChild(el('code', '', dir));
    dirRow.appendChild(dirDd);
    meta.appendChild(dirRow);
    const shortcutRow = el('div', 'profile-meta-row');
    shortcutRow.appendChild(el('dt', '', 'Ярлык'));
    const shortcutDd = el('dd');
    shortcutDd.appendChild(el('code', '', profile.shortcutPath || '—'));
    if (profile.shortcutPath) {
      shortcutDd.appendChild(
        document.createTextNode(
          profile.shortcutExists ? ' — на рабочем столе' : ' — не найден, можно пересоздать',
        ),
      );
    }
    shortcutRow.appendChild(shortcutDd);
    meta.appendChild(shortcutRow);
    card.appendChild(meta);

    const cacheText = cacheView.profileText(profile);
    if (cacheText) {
      const cacheLine = el('p', 'profile-cache', cacheText);
      card.appendChild(cacheLine);
    }

    if (profile.mode === 'proxy' && profile.port) {
      const proxy = el('div', 'profile-proxy');
      const row = el('div', 'proxy-status-row');
      const dot = el('span', 'status-dot tone-muted');
      dot.setAttribute('aria-hidden', 'true');
      row.appendChild(dot);
      row.appendChild(el('span', 'proxy-status-label', 'Проверяю прокси…'));
      proxy.appendChild(row);

      const controls = el('div', 'proxy-controls');
      controls.appendChild(makeActionButton('btn btn-ghost btn-sm', 'proxy-start', 'Запустить'));
      controls.appendChild(makeActionButton('btn btn-ghost btn-sm', 'proxy-stop', 'Остановить'));
      controls.appendChild(makeActionButton('btn btn-ghost btn-sm', 'proxy-restart', 'Перезапустить'));
      const logToggle = el('button', 'link-btn', 'Показать журнал');
      logToggle.type = 'button';
      logToggle.dataset.action = 'log';
      logToggle.dataset.label = 'Показать журнал';
      logToggle.setAttribute('aria-expanded', 'false');
      controls.appendChild(logToggle);
      proxy.appendChild(controls);

      const logBox = el('div', 'proxy-log-box');
      logBox.hidden = true;
      const logActions = el('div', 'proxy-log-actions');
      logActions.appendChild(el('span', 'hint', 'Последние строки proxy.log'));
      const copyLog = el('button', 'link-btn', 'Скопировать журнал');
      copyLog.type = 'button';
      copyLog.dataset.action = 'log-copy';
      logActions.appendChild(copyLog);
      logBox.appendChild(logActions);
      const logPre = el('pre', 'proxy-log');
      logPre.appendChild(el('code'));
      logBox.appendChild(logPre);
      proxy.appendChild(logBox);

      card.appendChild(proxy);
    }

    const result = el('p', 'profile-result');
    result.hidden = true;
    result.appendChild(el('span', 'profile-result-text'));
    result.appendChild(el('span', 'profile-result-actions'));
    card.appendChild(result);

    const actions = el('div', 'profile-actions');
    actions.appendChild(makeActionButton('btn btn-primary btn-sm', 'launch', 'Запустить Claude Code'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'open', 'Открыть папку'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'shortcut', 'Пересоздать ярлык'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'key', 'Обновить API-ключ'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'test', 'Проверить модель'));
    const maintenance = profile.maintenance || {};
    if (maintenance.canUpdate) {
      const updateButton = makeActionButton(
        'btn btn-ghost btn-sm profile-update-action',
        'update',
        maintenance.requiresModifiedConsent ? 'Восстановить файлы профиля' : 'Обновить файлы профиля',
      );
      actions.appendChild(updateButton);
    }
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'health', 'Проверить профиль'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm', 'rebuild', 'Пересобрать с другой моделью'));
    actions.appendChild(makeActionButton('btn btn-ghost btn-sm profile-delete', 'delete', 'Удалить профиль'));
    card.appendChild(actions);

    return card;
  }

  function renderProfiles() {
    if (!els.profileList) return;
    updateCacheSummary(state.profilesCache);
    if (els.profilesRoot) {
      els.profilesRoot.textContent = state.profilesRoot ? `Папка профилей: ${state.profilesRoot}` : '';
    }
    if (state.profiles.length === 0) {
      els.profileList.replaceChildren();
      els.profilesEmpty.hidden = false;
      return;
    }
    els.profilesEmpty.hidden = true;
    const fragment = document.createDocumentFragment();
    for (const profile of state.profiles) fragment.appendChild(buildProfileCard(profile));
    els.profileList.replaceChildren(fragment);
    for (const profile of state.profiles) syncProfileCard(profile.dir);
  }

  function profileCard(dir) {
    if (!els.profileList) return null;
    const cards = els.profileList.querySelectorAll('.profile-card');
    for (const card of cards) {
      if (card.dataset.dir === dir) return card;
    }
    return null;
  }

  function setProfileBusy(dir, action) {
    if (action) state.profileBusy[dir] = action;
    else delete state.profileBusy[dir];
    syncProfileCard(dir);
  }

  function setProfileResult(dir, tone, text, kind) {
    if (!text) delete state.profileResults[dir];
    else state.profileResults[dir] = { tone: tone || 'info', text: String(text), kind: kind || '' };
    syncProfileCard(dir);
  }

  function applyProfileResultButtonState(dir, actionsEl) {
    const busy = state.profileBusy[dir] || '';
    const locked =
      Boolean(busy) ||
      Boolean(state.installing || state.uninstalling) ||
      Boolean(state.components && state.components.busy);
    for (const button of actionsEl.querySelectorAll('button[data-action]')) {
      const action = button.dataset.action;
      button.disabled = locked;
      const isBusy =
        Boolean(busy) && (busy === action || (busy === 'test' && action === 'test-confirm'));
      button.classList.toggle('is-loading', isBusy);
      if (isBusy) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      const labelEl = button.querySelector('.btn-label');
      if (labelEl) {
        const baseLabel = button.dataset.label || '';
        labelEl.textContent = isBusy && ACTION_BUSY_LABELS[action] ? ACTION_BUSY_LABELS[action] : baseLabel;
      }
    }
  }

  function fillProfileResult(card, dir) {
    const box = card.querySelector('.profile-result');
    if (!box) return;
    const res = state.profileResults[dir];
    const textEl = box.querySelector('.profile-result-text');
    const actionsEl = box.querySelector('.profile-result-actions');
    if (!res || !res.text) {
      box.hidden = true;
      box.className = 'profile-result';
      if (textEl) textEl.textContent = '';
      if (actionsEl) {
        actionsEl.replaceChildren();
        delete actionsEl.dataset.kind;
      }
      return;
    }
    box.hidden = false;
    box.className = `profile-result tone-${res.tone || 'info'}`;
    if (textEl) textEl.textContent = res.text;
    if (actionsEl) {
      const kind = res.kind === 'test-confirm' ? 'test-confirm' : '';
      // Rebuild the action buttons only when the result kind changes; keeping
      // the same nodes lets syncProfileCard's busy-state loop reach them.
      if (actionsEl.dataset.kind !== kind) {
        actionsEl.replaceChildren();
        actionsEl.dataset.kind = kind;
        if (kind === 'test-confirm') {
          actionsEl.appendChild(makeActionButton('btn btn-primary btn-sm', 'test-confirm', 'Отправить запрос'));
          actionsEl.appendChild(makeActionButton('btn btn-ghost btn-sm', 'test-cancel', 'Отмена'));
        }
      }
      applyProfileResultButtonState(dir, actionsEl);
    }
  }

  function syncProxyUi(card, profile) {
    const proxy = card.querySelector('.profile-proxy');
    if (!proxy) return;
    const dir = profile.dir;
    const info = state.profileProxy[dir] || null;
    const status = info && info.status ? info.status : null;
    const loading = Boolean(state.profileLoadingStatus[dir]);
    let meta;
    if (loading) meta = { tone: 'muted', label: 'Проверяю прокси…' };
    else if (status && PROXY_STATE_META[status.state]) meta = PROXY_STATE_META[status.state];
    else if (info && info.error) meta = { tone: 'warn', label: describeError(info.error, 'proxy') };
    else meta = { tone: 'muted', label: 'Статус прокси неизвестен' };

    const dot = proxy.querySelector('.status-dot');
    const labelEl = proxy.querySelector('.proxy-status-label');
    if (dot) dot.className = `status-dot tone-${meta.tone}`;
    if (labelEl) labelEl.textContent = meta.label;

    const open = Boolean(state.profileLogOpen[dir]);
    const logBox = proxy.querySelector('.proxy-log-box');
    const codeEl = proxy.querySelector('.proxy-log code');
    const logText = tailLines(info && info.log, 14);
    if (logBox) logBox.hidden = !open;
    if (codeEl) {
      const emptyText =
        info && info.logExists === false ? 'Файл proxy.log ещё не создан.' : 'Журнал пока пуст.';
      codeEl.textContent = logText || emptyText;
    }
    const logToggle = proxy.querySelector('button[data-action="log"]');
    if (logToggle) {
      logToggle.textContent = open ? 'Скрыть журнал' : 'Показать журнал';
      logToggle.dataset.label = logToggle.textContent;
      logToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    const copyLog = proxy.querySelector('button[data-action="log-copy"]');
    if (copyLog) copyLog.disabled = !logText;
  }

  function syncProfileCard(dir) {
    const card = profileCard(dir);
    const profile = profileByDir(dir);
    if (!card || !profile) return;
    const busy = state.profileBusy[dir] || '';
    const locked =
      Boolean(busy) ||
      Boolean(state.installing || state.uninstalling) ||
      Boolean(state.components && state.components.busy);
    const proxyInfo = state.profileProxy[dir] || null;
    const proxyState = proxyInfo && proxyInfo.status && proxyInfo.status.state ? proxyInfo.status.state : '';
    const hasDir = Boolean(profile.dirExists);
    const hasSettings = Boolean(profile.hasSettings);
    const proxyActive = proxyState === 'running' || proxyState === 'mismatch' || proxyState === 'unhealthy';

    card.classList.toggle('is-busy', Boolean(busy));
    const buttons = card.querySelectorAll('button[data-action]');
    for (const button of buttons) {
      const action = button.dataset.action;
      let disabled = locked;
      if (action === 'launch') disabled = disabled || !hasDir || !profile.launchExists;
      else if (action === 'open') disabled = disabled || !hasDir;
      else if (action === 'shortcut') disabled = disabled || !hasDir;
      else if (action === 'key') disabled = disabled || !hasDir;
      else if (action === 'test') disabled = disabled || !hasSettings;
      else if (action === 'rebuild') disabled = disabled || !hasSettings;
      else if (action === 'update') disabled = disabled || !hasDir || !(profile.maintenance && profile.maintenance.canUpdate);
      else if (action === 'health') disabled = disabled || !hasDir || !hasSettings;
      else if (action === 'proxy-start') disabled = disabled || proxyActive;
      else if (action === 'proxy-stop') disabled = disabled || !proxyActive;
      else if (action === 'proxy-restart') disabled = disabled || proxyState === 'foreign';
      else if (action === 'log-copy') disabled = disabled || !tailLines(proxyInfo && proxyInfo.log, 14);
      button.disabled = Boolean(disabled);
      const isBusy = Boolean(busy) && (busy === action || (busy === 'test' && action === 'test-confirm'));
      button.classList.toggle('is-loading', isBusy);
      if (isBusy) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      const labelEl = button.querySelector('.btn-label');
      const baseLabel = button.dataset.label || '';
      if (labelEl) {
        labelEl.textContent = isBusy && ACTION_BUSY_LABELS[action] ? ACTION_BUSY_LABELS[action] : baseLabel;
      }
    }
    card.querySelectorAll('button[data-action="log"]').forEach((button) => {
      button.disabled = locked;
    });
    if (proxyInfo || profile.mode === 'proxy') syncProxyUi(card, profile);
    fillProfileResult(card, dir);
  }

  /* ---------- Profiles: actions ---------- */

  async function profileLaunch(dir) {
    if (state.profileBusy[dir]) return;
    setProfileBusy(dir, 'launch');
    let result;
    try {
      result = await studio.launchProfile(dir);
    } catch {
      result = { ok: false, error: { code: 'LAUNCH_FAILED' } };
    }
    setProfileBusy(dir, '');
    if (result && result.ok) {
      setProfileResult(dir, 'ok', 'Claude Code запущен в отдельном окне.');
      announce('Claude Code запущен.');
      return;
    }
    const error = (result && result.error) || { code: 'LAUNCH_FAILED' };
    noteError(error, 'profiles:launch');
    const message = describeError(error.code, 'launch');
    setProfileResult(dir, 'error', message);
    announce(message);
  }

  async function profileOpen(dir) {
    if (state.profileBusy[dir]) return;
    setProfileBusy(dir, 'open');
    let result;
    try {
      result = await studio.openPath(dir);
    } catch {
      result = { ok: false, error: { code: 'OPEN_FAILED' } };
    }
    setProfileBusy(dir, '');
    if (result && result.ok) {
      setProfileResult(dir, 'info', 'Папка профиля открыта в проводнике.');
      return;
    }
    const error = (result && result.error) || { code: 'OPEN_FAILED' };
    noteError(error, 'shell:openPath');
    const message = describeError(error.code, 'profile');
    setProfileResult(dir, 'error', message);
    announce(message);
  }

  async function profileShortcut(dir) {
    if (state.profileBusy[dir]) return;
    setProfileBusy(dir, 'shortcut');
    let result;
    try {
      result = await studio.recreateShortcut(dir);
    } catch {
      result = { ok: false, error: { code: 'SHORTCUT_FAILED' } };
    }
    setProfileBusy(dir, '');
    if (result && result.ok) {
      setProfileResult(dir, 'ok', 'Ярлык на рабочем столе пересоздан.');
      announce('Ярлык пересоздан.');
      loadProfiles({ silent: true });
      return;
    }
    const error = (result && result.error) || { code: 'SHORTCUT_FAILED' };
    noteError(error, 'profiles:recreateShortcut');
    const message = describeError(error.code, 'profile');
    setProfileResult(dir, 'error', message);
    announce(message);
  }

  async function profileProxyAction(dir, kind) {
    if (state.profileBusy[dir]) return;
    const method = kind === 'proxy-start' ? 'proxyStart' : kind === 'proxy-stop' ? 'proxyStop' : 'proxyRestart';
    setProfileBusy(dir, kind);
    let result;
    try {
      result = await studio[method](dir);
    } catch {
      result = {
        ok: false,
        error: { code: kind === 'proxy-stop' ? 'STOP_FAILED' : 'PROXY_START_FAILED' },
      };
    }
    setProfileBusy(dir, '');
    applyProxyOutcome(dir, result);
    if (result && result.ok) {
      if (kind === 'proxy-stop') {
        setProfileResult(dir, 'ok', 'Прокси остановлен.');
        announce('Прокси остановлен.');
      } else if (result.already) {
        setProfileResult(dir, 'info', 'Прокси уже запущен.');
      } else if (kind === 'proxy-restart') {
        setProfileResult(dir, 'ok', 'Прокси перезапущен.');
        announce('Прокси перезапущен.');
      } else {
        setProfileResult(dir, 'ok', 'Прокси запущен.');
        announce('Прокси запущен.');
      }
      return;
    }
    const error = (result && result.error) || {
      code: kind === 'proxy-stop' ? 'STOP_FAILED' : 'PROXY_START_FAILED',
    };
    const route =
      kind === 'proxy-start'
        ? 'profiles:proxyStart'
        : kind === 'proxy-stop'
          ? 'profiles:proxyStop'
          : 'profiles:proxyRestart';
    noteError(error, route);
    let message = describeError(error.code, 'proxy');
    if (error.code === 'PORT_IN_USE' && result && result.status) {
      if (result.status.state === 'mismatch') {
        message = 'Прокси уже запущен со старым мастер-ключом. Нажмите «Перезапустить», чтобы применить новый ключ.';
      } else if (result.status.state === 'unhealthy') {
        message = 'Порт профиля занят запущенным прокси, который не отвечает. Нажмите «Перезапустить», чтобы перезапустить его.';
      } else if (typeof result.status.port === 'number') {
        message = `${message} Порт: ${result.status.port}.`;
      }
    }
    setProfileResult(dir, 'error', message);
    announce(message);
  }

  async function handleTestActionResult(dir, action) {
    if (action === 'cancel') {
      delete state.profileTestWarn[dir];
      setProfileResult(dir, '', '');
      announce('Проверка модели отменена.');
      return;
    }
    if (action === 'test') {
      state.profileTestWarn[dir] = true;
      setProfileResult(dir, 'info', TEST_MODEL_WARNING, 'test-confirm');
      announce('Подтвердите отправку тестового запроса.');
      return;
    }
    if (state.profileBusy[dir]) return;
    if (!profileByDir(dir)) return;
    setProfileBusy(dir, 'test');
    let result;
    try {
      result = await studio.testProfileModel(dir);
    } catch {
      result = { ok: false, error: { code: 'NETWORK' } };
    }
    setProfileBusy(dir, '');
    delete state.profileTestWarn[dir];
    if (result && result.ok) {
      const latency = Number.isFinite(result.latencyMs) ? `${result.latencyMs} мс` : '';
      let line = latency ? `Модель ответила за ${latency}.` : 'Модель ответила.';
      if (result.status) line += ` HTTP ${result.status}.`;
      const text = typeof result.text === 'string' ? result.text.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      if (text) line += ` Ответ: «${text}»`;
      setProfileResult(dir, 'ok', line);
      announce('Модель ответила.');
      return;
    }
    const error = (result && result.error) || { code: 'NETWORK' };
    noteError(error, 'profiles:testModel');
    let message = describeError(error.code, 'test');
    if (typeof error.status === 'number') message += ` Код ответа: ${error.status}.`;
    if (typeof error.message === 'string' && error.message.trim()) {
      message += ` Детали: ${error.message.trim().slice(0, 160)}`;
    }
    setProfileResult(dir, 'error', message);
    announce('Модель не ответила.');
  }

  function handleProfileListClick(event) {
    const target = event.target instanceof Element ? event.target.closest('button[data-action]') : null;
    if (!target || target.disabled) return;
    const card = target.closest('.profile-card');
    if (!card) return;
    const dir = card.dataset.dir;
    const profile = profileByDir(dir);
    if (!profile) return;
    const action = target.dataset.action;
    if (action === 'launch') profileLaunch(dir);
    else if (action === 'open') profileOpen(dir);
    else if (action === 'shortcut') profileShortcut(dir);
    else if (action === 'key') openKeyUpdateDialog(dir, target);
    else if (action === 'test') handleTestActionResult(dir, 'test');
    else if (action === 'test-confirm') handleTestActionResult(dir, 'confirm');
    else if (action === 'test-cancel') handleTestActionResult(dir, 'cancel');
    else if (action === 'update') openProfileUpdateDialog(dir, target);
    else if (action === 'health') openHealthDialog(dir, target);
    else if (action === 'rebuild') openRebuildDialog(dir, target);
    else if (action === 'delete') openDeleteDialog(dir, target);
    else if (action === 'proxy-start') profileProxyAction(dir, 'proxy-start');
    else if (action === 'proxy-stop') profileProxyAction(dir, 'proxy-stop');
    else if (action === 'proxy-restart') profileProxyAction(dir, 'proxy-restart');
    else if (action === 'log') {
      state.profileLogOpen[dir] = !state.profileLogOpen[dir];
      if (state.profileLogOpen[dir]) refreshProxyStatus(dir);
      syncProfileCard(dir);
    } else if (action === 'log-copy') {
      const info = state.profileProxy[dir];
      const text = info && typeof info.log === 'string' ? info.log : '';
      if (text) copyText(text, target);
    }
  }

  /* ---------- Profiles: key update dialog (B3) ---------- */

  function showKeyUpdateFieldError(message) {
    els.keyUpdateError.textContent = message;
    els.keyUpdateError.hidden = false;
    els.keyUpdateInput.setAttribute('aria-invalid', 'true');
    els.keyUpdateInput.focus();
  }

  function clearKeyUpdateFieldError() {
    els.keyUpdateError.hidden = true;
    els.keyUpdateError.textContent = '';
    els.keyUpdateInput.removeAttribute('aria-invalid');
  }

  function resetKeyUpdateState() {
    state.keyUpdate.dir = '';
    state.keyUpdate.name = '';
    state.keyUpdate.busy = false;
    state.keyUpdate.done = false;
    state.keyUpdate.masterKeyChanged = false;
  }

  function openKeyUpdateDialog(dir, trigger) {
    if (!els.keyUpdateDialog || state.keyUpdate.busy) return;
    const profile = profileByDir(dir);
    if (!profile) return;
    resetKeyUpdateState();
    state.keyUpdate.dir = dir;
    state.keyUpdate.name = profile.displayName || profile.slug || dir;
    state.keyUpdateTrigger = trigger || document.activeElement;
    els.keyUpdateLead.textContent = `Новый ключ заменит текущий API-ключ в файлах профиля «${state.keyUpdate.name}» (модель ${profile.modelId || '—'}).`;
    els.keyUpdateInput.value = '';
    els.keyUpdateInput.type = 'password';
    clearKeyUpdateFieldError();
    const field = els.keyUpdateInput.closest('.field');
    if (field) field.hidden = false;
    els.keyUpdateWarning.hidden = true;
    els.keyUpdateWarningText.textContent = '';
    els.keyUpdateDanger.hidden = true;
    els.keyUpdateDangerText.textContent = '';
    els.keyUpdateCancel.hidden = false;
    els.keyUpdateCancel.disabled = false;
    els.keyUpdateSubmit.hidden = false;
    els.keyUpdateSubmit.disabled = false;
    els.keyUpdateRestartProxy.hidden = false;
    els.keyUpdateRestartProxy.disabled = false;
    els.keyUpdateWarningClose.disabled = false;
    if (typeof els.keyUpdateDialog.showModal === 'function') els.keyUpdateDialog.showModal();
    else els.keyUpdateDialog.setAttribute('open', '');
    els.keyUpdateInput.focus();
  }

  function closeKeyUpdateDialog(returnValue) {
    if (!els.keyUpdateDialog) return;
    if (state.keyUpdate.busy) return;
    if (typeof els.keyUpdateDialog.close === 'function') {
      if (els.keyUpdateDialog.open) els.keyUpdateDialog.close(returnValue || 'cancel');
      return;
    }
    els.keyUpdateDialog.removeAttribute('open');
    const trigger = state.keyUpdateTrigger;
    state.keyUpdateTrigger = null;
    resetKeyUpdateState();
    els.keyUpdateInput.value = '';
    const field = els.keyUpdateInput.closest('.field');
    if (field) field.hidden = false;
    if (trigger && document.contains(trigger)) trigger.focus();
    syncRailNav();
  }

  async function handleKeyUpdateSubmit() {
    if (state.keyUpdate.busy || state.keyUpdate.done) return;
    const dir = state.keyUpdate.dir;
    if (!dir) return;
    const raw = els.keyUpdateInput.value.trim();
    clearKeyUpdateFieldError();
    els.keyUpdateDanger.hidden = true;
    els.keyUpdateDangerText.textContent = '';
    if (!raw) {
      showKeyUpdateFieldError('Введите новый API-ключ.');
      return;
    }
    if (!KEY_PATTERN.test(raw)) {
      showKeyUpdateFieldError(describeError('INVALID_KEY_FORMAT', 'keyUpdate'));
      return;
    }
    state.keyUpdate.busy = true;
    syncRailNav();
    els.keyUpdateCancel.disabled = true;
    let result;
    await withLoading(els.keyUpdateSubmit, 'Проверяю ключ…', async () => {
      let check;
      try {
        check = await studio.listModels(raw);
      } catch {
        check = { ok: false, error: { code: 'NETWORK' } };
      }
      if (!check || !check.ok) {
        const error = (check && check.error) || { code: 'NETWORK' };
        noteError(error, 'tr:listModels');
        result = { ok: false, error };
        return;
      }
      try {
        result = await studio.updateProfileKey({ dir, apiKey: raw });
      } catch {
        result = { ok: false, error: { code: 'UPDATE_FAILED' } };
      }
    });
    state.keyUpdate.busy = false;
    if (!els.keyUpdateDialog.open && !els.keyUpdateDialog.hasAttribute('open')) return;
    if (!result || !result.ok) {
      const error = (result && result.error) || { code: 'UPDATE_FAILED' };
      noteError(error, 'profiles:updateKey');
      els.keyUpdateCancel.disabled = false;
      els.keyUpdateDangerText.textContent = describeError(error.code, 'keyUpdate');
      els.keyUpdateDanger.hidden = false;
      announce(els.keyUpdateDangerText.textContent);
      syncRailNav();
      return;
    }
    const name = result.displayName || state.keyUpdate.name;
    const mode = result.mode;
    if (result.masterKeyChanged && mode === 'proxy') {
      state.keyUpdate.done = true;
      state.keyUpdate.masterKeyChanged = true;
      els.keyUpdateInput.value = '';
      const field = els.keyUpdateInput.closest('.field');
      if (field) field.hidden = true;
      els.keyUpdateLead.textContent = `API-ключ для профиля «${name}» обновлён.`;
      els.keyUpdateWarningText.textContent =
        'Это прокси-профиль: мастер-ключ в настройках изменился. Чтобы прокси заработал с новым ключом, перезапустите его.';
      els.keyUpdateWarning.hidden = false;
      els.keyUpdateCancel.hidden = true;
      els.keyUpdateSubmit.hidden = true;
      els.keyUpdateRestartProxy.disabled = false;
      els.keyUpdateRestartProxy.hidden = false;
      els.keyUpdateWarningClose.disabled = false;
      setProfileResult(dir, 'warn', 'API-ключ обновлён. Перезапустите прокси, чтобы применить новый мастер-ключ.');
      els.keyUpdateRestartProxy.focus();
      announce('API-ключ обновлён. Перезапустите прокси, чтобы применить новый мастер-ключ.');
      syncRailNav();
      return;
    }
    closeKeyUpdateDialog('done');
    setProfileResult(dir, 'ok', 'API-ключ обновлён.');
    announce('API-ключ обновлён.');
    if (mode === 'proxy') refreshProxyStatus(dir);
    syncRailNav();
  }

  async function handleKeyUpdateRestartProxy() {
    if (state.keyUpdate.busy) return;
    const dir = state.keyUpdate.dir;
    if (!dir) return;
    state.keyUpdate.busy = true;
    syncRailNav();
    els.keyUpdateWarningClose.disabled = true;
    els.keyUpdateDanger.hidden = true;
    els.keyUpdateDangerText.textContent = '';
    let result;
    await withLoading(els.keyUpdateRestartProxy, 'Перезапускаю прокси…', async () => {
      try {
        result = await studio.proxyRestart(dir);
      } catch {
        result = { ok: false, error: { code: 'PROXY_START_FAILED' } };
      }
    });
    state.keyUpdate.busy = false;
    if (!els.keyUpdateDialog.open && !els.keyUpdateDialog.hasAttribute('open')) return;
    applyProxyOutcome(dir, result);
    if (result && result.ok) {
      closeKeyUpdateDialog('done');
      setProfileResult(dir, 'ok', 'API-ключ обновлён, прокси перезапущен с новым ключом.');
      announce('API-ключ обновлён, прокси перезапущен.');
      syncRailNav();
      return;
    }
    const error = (result && result.error) || { code: 'PROXY_START_FAILED' };
    noteError(error, 'profiles:proxyRestart');
    els.keyUpdateWarningClose.disabled = false;
    els.keyUpdateDangerText.textContent = describeError(error.code, 'proxy');
    els.keyUpdateDanger.hidden = false;
    setProfileResult(
      dir,
      'warn',
      'API-ключ обновлён, но перезапустить прокси не удалось. Попробуйте кнопку «Перезапустить» в карточке профиля.',
    );
    announce(els.keyUpdateDangerText.textContent);
    syncRailNav();
  }

  /* ---------- Profiles: rebuild dialog (B3) ---------- */

  function rebuildOptionLabel(model) {
    const tags = [];
    if (model.isRecommended) tags.push('рекомендуется');
    if (model.isFree) tags.push('бесплатно');
    if (model.provider) tags.push(model.provider);
    return tags.length ? `${model.id} — ${tags.join(', ')}` : model.id;
  }

  function fillRebuildModels(models, currentId) {
    const seen = new Set();
    const options = [];
    if (currentId && !models.some((model) => model && model.id === currentId)) {
      seen.add(currentId);
      options.push({ id: currentId, label: `${currentId} — текущая модель` });
    }
    for (const model of models) {
      if (!model || typeof model.id !== 'string' || !model.id || seen.has(model.id)) continue;
      seen.add(model.id);
      options.push({
        id: model.id,
        label: model.id === currentId ? `${model.id} — текущая модель` : rebuildOptionLabel(model),
      });
    }
    const fragment = document.createDocumentFragment();
    for (const option of options) {
      const node = el('option', '', option.label);
      node.value = option.id;
      fragment.appendChild(node);
    }
    els.rebuildModel.replaceChildren(fragment);
    if (currentId && seen.has(currentId)) els.rebuildModel.value = currentId;
    else if (options.length > 0) els.rebuildModel.value = options[0].id;
  }

  function setRebuildControlsDisabled(disabled) {
    els.rebuildModel.disabled = disabled;
    els.rebuildSubmit.disabled = disabled;
    for (const radio of els.rebuildModeInputs) radio.disabled = disabled;
  }

  function setRebuildCancelDisabled(disabled) {
    if (els.rebuildCancel) els.rebuildCancel.disabled = disabled;
  }

  async function loadRebuildCatalog(dir, seq) {
    const profile = profileByDir(dir);
    const currentId = profile ? profile.modelId : '';
    state.rebuild.loading = true;
    els.rebuildError.hidden = true;
    els.rebuildError.textContent = '';
    if (els.rebuildRetry) {
      els.rebuildRetry.hidden = true;
      els.rebuildRetry.disabled = false;
    }
    els.rebuildModel.replaceChildren();
    els.rebuildCatalogHint.textContent = 'Загружаю каталог моделей…';
    els.rebuildCatalogHint.hidden = false;
    setRebuildControlsDisabled(true);

    let result;
    try {
      result = await studio.profileCatalog(dir);
    } catch {
      result = { ok: false, error: { code: 'NETWORK' } };
    }
    if (seq !== state.rebuild.seq) return;
    state.rebuild.loading = false;
    if (!els.rebuildDialog.open && !els.rebuildDialog.hasAttribute('open')) return;
    if (!result || !result.ok) {
      const error = (result && result.error) || { code: 'NETWORK' };
      noteError(error, 'profiles:catalog');
      els.rebuildCatalogHint.hidden = true;
      const noKey = error.code === 'KEY_MISSING' || error.code === 'NO_KEY';
      const message = noKey
        ? 'В профиле не найден API-ключ — каталог моделей недоступен. Сначала обновите API-ключ.'
        : describeError(error.code, 'rebuild');
      els.rebuildError.textContent = message;
      els.rebuildError.hidden = false;
      // Controls stay disabled until a catalog is loaded; a transient failure
      // offers a retry button instead of leaving the dialog stuck.
      if (!noKey && els.rebuildRetry) {
        els.rebuildRetry.hidden = false;
        els.rebuildRetry.disabled = false;
      }
      announce(message);
      return;
    }
    const models = Array.isArray(result.models) ? result.models : [];
    state.rebuild.models = models;
    fillRebuildModels(models, currentId);
    setRebuildControlsDisabled(false);
    let time = '';
    if (result.fetchedAt) {
      const date = new Date(result.fetchedAt);
      if (!Number.isNaN(date.getTime())) {
        time = ` · обновлён в ${date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
      }
    }
    els.rebuildCatalogHint.textContent = `Каталог TokenRouter · моделей: ${models.length}${time}`;
    els.rebuildCatalogHint.hidden = false;
    els.rebuildModel.focus();
  }

  async function handleRebuildRetry() {
    if (!els.rebuildDialog || state.rebuild.busy || state.rebuild.loading) return;
    const dir = state.rebuild.dir;
    if (!dir || !profileByDir(dir)) return;
    state.rebuild.seq += 1;
    const seq = state.rebuild.seq;
    if (els.rebuildRetry) els.rebuildRetry.disabled = true;
    await loadRebuildCatalog(dir, seq);
  }

  async function openRebuildDialog(dir, trigger) {
    if (!els.rebuildDialog || state.rebuild.busy) return;
    const profile = profileByDir(dir);
    if (!profile) return;
    state.rebuild.dir = dir;
    state.rebuild.seq += 1;
    const seq = state.rebuild.seq;
    state.rebuild.busy = false;
    state.rebuild.loading = true;
    state.rebuild.models = [];
    state.rebuildTrigger = trigger || document.activeElement;
    els.rebuildLead.textContent = `Профиль «${profile.displayName || profile.slug || dir}» сейчас использует модель ${profile.modelId || '—'}. Выберите новую модель и режим подключения.`;
    els.rebuildError.hidden = true;
    els.rebuildError.textContent = '';
    els.rebuildDanger.hidden = true;
    els.rebuildDangerText.textContent = '';
    if (els.rebuildRetry) els.rebuildRetry.hidden = true;
    els.rebuildModel.replaceChildren();
    setRebuildCancelDisabled(false);
    setRebuildControlsDisabled(true);
    for (const radio of els.rebuildModeInputs) {
      radio.checked = radio.value === (profile.mode === 'proxy' ? 'proxy' : 'direct');
    }
    if (typeof els.rebuildDialog.showModal === 'function') els.rebuildDialog.showModal();
    else els.rebuildDialog.setAttribute('open', '');
    syncRailNav();
    await loadRebuildCatalog(dir, seq);
  }

  function closeRebuildDialog(returnValue) {
    if (!els.rebuildDialog) return;
    if (state.rebuild.busy) return;
    if (typeof els.rebuildDialog.close === 'function') {
      if (els.rebuildDialog.open) els.rebuildDialog.close(returnValue || 'cancel');
      return;
    }
    els.rebuildDialog.removeAttribute('open');
    state.rebuild.seq += 1;
    state.rebuild.models = [];
    state.rebuild.loading = false;
    els.rebuildModel.replaceChildren();
    if (els.rebuildRetry) els.rebuildRetry.hidden = true;
    setRebuildCancelDisabled(false);
    const trigger = state.rebuildTrigger;
    state.rebuildTrigger = null;
    if (trigger && document.contains(trigger)) trigger.focus();
    syncRailNav();
  }

  async function handleRebuildSubmit() {
    if (!els.rebuildDialog || state.rebuild.busy) return;
    const dir = state.rebuild.dir;
    const profile = profileByDir(dir);
    if (!profile) return;
    const modelId = els.rebuildModel.value;
    const modeInput = els.rebuildModeInputs.find((radio) => radio.checked);
    const mode = modeInput ? modeInput.value : '';
    els.rebuildError.hidden = true;
    els.rebuildError.textContent = '';
    els.rebuildDanger.hidden = true;
    els.rebuildDangerText.textContent = '';
    if (!modelId) {
      els.rebuildError.textContent = 'Выберите модель.';
      els.rebuildError.hidden = false;
      els.rebuildModel.focus();
      return;
    }
    if (mode !== 'direct' && mode !== 'proxy') {
      els.rebuildError.textContent = 'Выберите режим подключения.';
      els.rebuildError.hidden = false;
      return;
    }
    if (modelId === profile.modelId && mode === profile.mode) {
      els.rebuildError.textContent =
        'Эта модель и режим уже используются профилем — выберите другие параметры.';
      els.rebuildError.hidden = false;
      return;
    }
    state.rebuild.busy = true;
    setRebuildControlsDisabled(true);
    setRebuildCancelDisabled(true);
    syncRailNav();
    let result;
    await withLoading(els.rebuildSubmit, 'Пересобираю профиль…', async () => {
      try {
        result = await studio.rebuildProfile({ dir, modelId, mode, confirm: true });
      } catch {
        result = { ok: false, error: { code: 'REBUILD_FAILED' } };
      }
    });
    state.rebuild.busy = false;
    setRebuildCancelDisabled(false);
    const stillOpen = els.rebuildDialog.open || els.rebuildDialog.hasAttribute('open');
    if (stillOpen) setRebuildControlsDisabled(!(state.rebuild.models && state.rebuild.models.length));
    syncRailNav();
    if (!stillOpen) return;
    if (!result || !result.ok) {
      const error = (result && result.error) || { code: 'REBUILD_FAILED' };
      noteError(error, 'profiles:rebuild');
      const message = describeError(error.code, 'rebuild');
      els.rebuildDangerText.textContent = message;
      els.rebuildDanger.hidden = false;
      announce(message);
      return;
    }
    closeRebuildDialog('done');
    if (result.oldDir && result.oldDir !== result.dir) clearProfileUiState(result.oldDir);
    clearProfileUiState(result.dir);
    applyTooling(result.tooling);
    const parts = [];
    parts.push(
      `Профиль «${result.displayName || profile.displayName || dir}» пересобран: модель ${result.modelId || modelId}, режим «${MODE_LABELS[result.mode] || result.mode || mode}».`,
    );
    if (result.moved) parts.push('Папка профиля перемещена под новое имя.');
    if (result.shortcutFailed) {
      parts.push('Ярлык на рабочем столе обновить не удалось — нажмите «Пересоздать ярлык».');
    }
    const tempWarnings = (Array.isArray(result.warnings) ? result.warnings : [])
      .map((item) => (item && typeof item.path === 'string' ? item.path : ''))
      .filter(Boolean);
    if (tempWarnings.length > 0) {
      parts.push(
        `Не удалось удалить временную папку (${tempWarnings.join(', ')}) — удалите её вручную: в ней могут остаться файлы профиля с ключом.`,
      );
    }
    const failed = failedDepLabels(result.deps, result.tooling, result.mode || mode);
    if (failed.length > 0) {
      parts.push(
        `Не удалось автоматически установить: ${failed.join(', ')}. Откройте «Компоненты» и нажмите «Проверить и починить».`,
      );
    }
    const tone = failed.length > 0 || result.shortcutFailed || tempWarnings.length > 0 ? 'warn' : 'ok';
    await loadProfiles({ silent: true });
    setProfileResult(result.dir, tone, parts.join(' '));
    announce(parts[0]);
  }

  /* ---------- Profiles: delete dialog (B1) ---------- */

  function renderDeletePlan(plan) {
    els.profileDeleteList.replaceChildren();
    if (!plan) return;
    if (!plan.allowed) {
      const item = el('li', 'confirm-item');
      item.appendChild(
        el('span', 'confirm-item-title', describeError(plan.reason || 'UNSAFE_PATH', 'delete')),
      );
      els.profileDeleteList.appendChild(item);
      return;
    }
    if (plan.dir && plan.dirExists) {
      const item = el('li', 'confirm-item');
      item.appendChild(el('span', 'confirm-item-title', 'Папка профиля (вместе с API-ключом и настройками)'));
      const paths = el('ul', 'confirm-paths');
      const li = el('li');
      li.appendChild(el('code', '', plan.dirPath || plan.dir));
      paths.appendChild(li);
      item.appendChild(paths);
      els.profileDeleteList.appendChild(item);
    }
    if (plan.shortcut && plan.shortcutExists) {
      const item = el('li', 'confirm-item');
      item.appendChild(el('span', 'confirm-item-title', 'Ярлык на рабочем столе'));
      const paths = el('ul', 'confirm-paths');
      const li = el('li');
      li.appendChild(el('code', '', plan.shortcutPath || plan.shortcut));
      paths.appendChild(li);
      item.appendChild(paths);
      els.profileDeleteList.appendChild(item);
    }
    if (plan.nothingToDelete) {
      const item = el('li', 'confirm-item');
      item.appendChild(
        el(
          'span',
          'confirm-item-title',
          'Файлов на диске нет — будет удалена только запись о профиле из списка приложения.',
        ),
      );
      els.profileDeleteList.appendChild(item);
    }
  }

  async function loadProfileDeletePreview(dir) {
    state.profileDelete.plan = null;
    state.profileDelete.token = '';
    els.profileDeleteError.hidden = true;
    els.profileDeleteErrorText.textContent = '';
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю файлы профиля…'));
    els.profileDeleteList.replaceChildren(loading);
    els.profileDeleteConfirm.disabled = true;
    let result;
    try {
      result = await studio.deleteProfilePreview(dir);
    } catch {
      result = { ok: false, error: { code: 'DELETE_FAILED' } };
    }
    if (state.profileDelete.dir !== dir) return;
    if (!els.profileDeleteDialog.open && !els.profileDeleteDialog.hasAttribute('open')) return;
    if (!result || !result.ok) {
      const error = (result && result.error) || { code: 'DELETE_FAILED' };
      noteError(error, 'profiles:deletePreview');
      els.profileDeleteList.replaceChildren();
      els.profileDeleteErrorText.textContent = describeError(error.code, 'delete');
      els.profileDeleteError.hidden = false;
      return;
    }
    const plan = result.plan || null;
    const view = result.view || null;
    state.profileDelete.plan = plan;
    state.profileDelete.token = typeof result.planToken === 'string' ? result.planToken : '';
    if (view && view.displayName) {
      state.profileDelete.name = view.displayName;
      els.profileDeleteLead.textContent = `Профиль «${view.displayName}» будет удалён без возможности восстановления.`;
    }
    renderDeletePlan(plan);
    els.profileDeleteConfirm.disabled = !(plan && plan.allowed);
  }

  async function openDeleteDialog(dir, trigger) {
    if (!els.profileDeleteDialog || state.profileDelete.busy) return;
    const profile = profileByDir(dir);
    if (!profile) return;
    state.profileDelete.dir = dir;
    state.profileDelete.name = profile.displayName || profile.slug || dir;
    state.profileDelete.plan = null;
    state.profileDelete.token = '';
    state.profileDelete.busy = false;
    state.profileDeleteTrigger = trigger || document.activeElement;
    els.profileDeleteLead.textContent = `Профиль «${state.profileDelete.name}» будет удалён без возможности восстановления.`;
    els.profileDeleteError.hidden = true;
    els.profileDeleteErrorText.textContent = '';
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю файлы профиля…'));
    els.profileDeleteList.replaceChildren(loading);
    els.profileDeleteConfirm.disabled = true;
    if (typeof els.profileDeleteDialog.showModal === 'function') {
      els.profileDeleteDialog.showModal();
    } else {
      els.profileDeleteDialog.setAttribute('open', '');
    }
    syncRailNav();
    els.profileDeleteCancel.focus();
    await loadProfileDeletePreview(dir);
  }

  function closeProfileDeleteDialog(returnValue) {
    if (!els.profileDeleteDialog) return;
    if (state.profileDelete.busy) return;
    if (typeof els.profileDeleteDialog.close === 'function') {
      if (els.profileDeleteDialog.open) els.profileDeleteDialog.close(returnValue || 'cancel');
      return;
    }
    els.profileDeleteDialog.removeAttribute('open');
    const trigger = state.profileDeleteTrigger;
    state.profileDeleteTrigger = null;
    state.profileDelete.plan = null;
    state.profileDelete.token = '';
    state.profileDelete.dir = '';
    state.profileDelete.name = '';
    els.profileDeleteList.replaceChildren();
    if (trigger && document.contains(trigger)) trigger.focus();
    syncRailNav();
  }

  async function handleProfileDeleteConfirm() {
    if (state.profileDelete.busy) return;
    const dir = state.profileDelete.dir;
    if (!dir) return;
    const plan = state.profileDelete.plan;
    if (!plan || !plan.allowed) {
      els.profileDeleteConfirm.disabled = true;
      return;
    }
    state.profileDelete.busy = true;
    syncRailNav();
    els.profileDeleteCancel.disabled = true;
    els.profileDeleteError.hidden = true;
    els.profileDeleteErrorText.textContent = '';
    let result;
    await withLoading(els.profileDeleteConfirm, 'Удаляю профиль…', async () => {
      try {
        result = await studio.deleteProfile({ dir, confirm: true, planToken: state.profileDelete.token || '' });
      } catch {
        result = { ok: false, error: { code: 'DELETE_FAILED' } };
      }
    });
    state.profileDelete.busy = false;
    els.profileDeleteCancel.disabled = false;
    if (!els.profileDeleteDialog.open && !els.profileDeleteDialog.hasAttribute('open')) return;
    if (!result || !result.ok) {
      const error = (result && result.error) || { code: 'DELETE_FAILED' };
      noteError(error, 'profiles:delete');
      const message = describeError(error.code, 'delete');
      if (error.code === 'PLAN_CHANGED') {
        await loadProfileDeletePreview(dir);
        if (state.profileDelete.dir !== dir) return;
        els.profileDeleteErrorText.textContent = message;
        els.profileDeleteError.hidden = false;
      } else {
        els.profileDeleteErrorText.textContent = message;
        els.profileDeleteError.hidden = false;
      }
      announce(message);
      syncRailNav();
      return;
    }
    const name = state.profileDelete.name;
    const nothing = Boolean(result.nothingToDelete);
    closeProfileDeleteDialog('done');
    clearProfileUiState(dir);
    state.profilesFlash = nothing
      ? `Профиль «${name}» удалён из списка (файлов на диске не было).`
      : `Профиль «${name}» удалён.`;
    showProfilesFlash(state.profilesFlash);
    announce(state.profilesFlash);
    await loadProfiles({ silent: true });
  }

  /* ---------- Components dialog (B5) ---------- */

  /* ---------- Profiles: versioned generated-file updates ---------- */

  const UPDATE_STATE_LABELS = {
    current: 'актуален',
    outdated: 'устарел',
    modified: 'изменён вручную',
    missing: 'отсутствует',
    unsafe: 'небезопасный тип файла',
  };

  function syncProfileUpdateControls() {
    const info = state.profileUpdate;
    const requiresConsent = Boolean(info.report && info.report.requiresModifiedConsent);
    const consentGiven = !requiresConsent || Boolean(els.profileUpdateAllow && els.profileUpdateAllow.checked);
    if (els.profileUpdateAllow) els.profileUpdateAllow.disabled = info.busy;
    if (els.profileUpdateCancel) els.profileUpdateCancel.disabled = info.busy;
    if (els.profileUpdateSubmit) {
      els.profileUpdateSubmit.disabled = info.busy || !consentGiven;
      els.profileUpdateSubmit.classList.toggle('is-loading', info.busy);
      if (info.busy) els.profileUpdateSubmit.setAttribute('aria-busy', 'true');
      else els.profileUpdateSubmit.removeAttribute('aria-busy');
    }
  }

  function hideProfileUpdateError() {
    if (!els.profileUpdateError) return;
    els.profileUpdateError.hidden = true;
    els.profileUpdateErrorText.textContent = '';
  }

  function showProfileUpdateError(message) {
    if (!els.profileUpdateError) return;
    els.profileUpdateErrorText.textContent = message;
    els.profileUpdateError.hidden = false;
  }

  async function openProfileUpdateDialog(dir, trigger) {
    if (!els.profileUpdateDialog || state.profileUpdate.busy) return;
    const profile = profileByDir(dir);
    if (!profile) return;
    let result;
    try {
      result = await studio.profileUpdatePreview(dir);
    } catch {
      result = null;
    }
    if (!result || !result.ok || !result.report) {
      const code = result && result.error ? result.error.code : 'UPDATE_PREVIEW_FAILED';
      setProfileResult(dir, 'error', describeError(code, 'profile'));
      return;
    }
    const report = result.report;
    if (!report.canUpdate || !result.planToken) {
      const messages = {
        current: 'Файлы профиля уже соответствуют установленной версии.',
        legacy: 'Профиль создан старой версией без манифеста. Пересоберите его, чтобы включить версионируемое обслуживание.',
        invalid: 'Манифест профиля повреждён. Пересоберите профиль.',
        unsafe: 'Один из генерируемых файлов имеет небезопасный тип. Обновление остановлено.',
      };
      setProfileResult(dir, report.status === 'current' ? 'ok' : 'warn', messages[report.status] || 'Автоматическое обновление файлов сейчас недоступно.');
      return;
    }
    state.profileUpdate.dir = dir;
    state.profileUpdate.report = report;
    state.profileUpdate.planToken = result.planToken;
    state.profileUpdate.busy = false;
    state.profileUpdate.trigger = trigger || document.activeElement;
    els.profileUpdateLead.textContent = 'Профиль «' + (profile.displayName || profile.slug || dir) + '»: установлен шаблон ' + report.templateVersion + ', доступен шаблон ' + report.currentTemplate + '.';
    const counts = report.counts || {};
    els.profileUpdateSummary.textContent =
      'Будет обновлено: устаревших ' + (counts.outdated || 0) + ', отсутствующих ' + (counts.missing || 0) + ', изменённых вручную ' + (counts.modified || 0) + '. Актуальные файлы не перезаписываются.';
    els.profileUpdateList.replaceChildren();
    for (const file of report.files || []) {
      if (file.state === 'current') continue;
      const item = el('li', 'profile-update-item');
      item.appendChild(el('code', '', file.name));
      const badge = el('span', 'badge ' + (file.state === 'outdated' || file.state === 'missing' ? 'badge-warn' : file.state === 'modified' ? 'badge-proxy' : 'badge-danger'), UPDATE_STATE_LABELS[file.state] || file.state);
      item.appendChild(badge);
      els.profileUpdateList.appendChild(item);
    }
    const requiresConsent = report.requiresModifiedConsent === true;
    els.profileUpdateModified.hidden = !requiresConsent;
    els.profileUpdateAllow.checked = false;
    hideProfileUpdateError();
    syncProfileUpdateControls();
    if (typeof els.profileUpdateDialog.showModal === 'function') els.profileUpdateDialog.showModal();
    else els.profileUpdateDialog.setAttribute('open', '');
    if (requiresConsent) els.profileUpdateAllow.focus();
    else if (!els.profileUpdateSubmit.disabled) els.profileUpdateSubmit.focus();
  }

  function closeProfileUpdateDialog() {
    if (!els.profileUpdateDialog || state.profileUpdate.busy) return;
    if (typeof els.profileUpdateDialog.close === 'function') {
      if (els.profileUpdateDialog.open) els.profileUpdateDialog.close('cancel');
      return;
    }
    els.profileUpdateDialog.removeAttribute('open');
    const trigger = state.profileUpdate.trigger;
    state.profileUpdate.trigger = null;
    state.profileUpdate.dir = '';
    state.profileUpdate.report = null;
    state.profileUpdate.planToken = '';
    if (trigger && document.contains(trigger)) trigger.focus();
  }

  async function handleProfileUpdateSubmit() {
    const info = state.profileUpdate;
    if (info.busy || !info.report || !info.dir) return;
    const report = info.report;
    const allowModified = els.profileUpdateAllow.checked === true;
    if (report.requiresModifiedConsent && !allowModified) {
      showProfileUpdateError('Подтвердите замену изменённых вручную файлов или отмените обновление.');
      return;
    }
    info.busy = true;
    hideProfileUpdateError();
    syncProfileUpdateControls();
    const dir = info.dir;
    const profile = profileByDir(dir);
    let result;
    try {
      result = await studio.profileUpdateFiles({
        dir,
        planToken: info.planToken,
        confirm: true,
        allowModified,
      });
    } catch {
      result = { ok: false, error: { code: 'UPDATE_FAILED' } };
    }
    info.busy = false;
    if (!result || !result.ok) {
      const code = result && result.error ? result.error.code : 'UPDATE_FAILED';
      showProfileUpdateError(describeError(code, 'profile'));
      syncProfileUpdateControls();
      return;
    }
    closeProfileUpdateDialog();
    let message = 'Файлы профиля уже актуальны.';
    if (Array.isArray(result.changed) && result.changed.length > 0) {
      message = 'Файлы профиля обновлены: ' + result.changed.length + ' ' + (result.changed.length === 1 ? 'файл' : 'файлов') + '.';
      if (result.backupDir) message += ' Копии изменённых вручную файлов сохранены в папке резервных копий профиля.';
      if (result.proxyStopped) message += ' Прокси был остановлен для обновления — запустите его снова.';
    }
    try {
      await loadProfiles({ silent: true });
    } catch {
      /* список обновится при следующем открытии */
    }
    setProfileResult(dir, 'ok', message + ' ' + ((profile && profile.displayName) || ''));
  }

  /* ---------- Profiles: unified health report ---------- */

  const HEALTH_TONES = {
    ok: { badge: 'badge-ok', label: 'Норма' },
    warn: { badge: 'badge-warn', label: 'Внимание' },
    error: { badge: 'badge-danger', label: 'Ошибка' },
    info: { badge: '', label: 'Справка' },
  };

  function syncHealthControls() {
    const info = state.profileHealth;
    const busy = info.busy || info.exporting;
    if (els.healthRecheck) {
      els.healthRecheck.disabled = busy;
      els.healthRecheck.classList.toggle('is-loading', info.busy);
      if (info.busy) els.healthRecheck.setAttribute('aria-busy', 'true');
      else els.healthRecheck.removeAttribute('aria-busy');
    }
    if (els.healthExport) {
      els.healthExport.disabled = busy || !info.report;
      els.healthExport.classList.toggle('is-loading', info.exporting);
      if (info.exporting) els.healthExport.setAttribute('aria-busy', 'true');
      else els.healthExport.removeAttribute('aria-busy');
    }
    if (els.healthClose) els.healthClose.disabled = busy;
  }

  function hideHealthError() {
    if (!els.healthError) return;
    els.healthError.hidden = true;
    els.healthErrorText.textContent = '';
  }

  function showHealthError(message) {
    if (!els.healthError) return;
    els.healthErrorText.textContent = message;
    els.healthError.hidden = false;
  }

  function renderHealthReport(report) {
    const info = report && report.profile ? report.profile : {};
    const modeLabel = info.mode === 'proxy' ? 'LiteLLM-прокси' : info.mode === 'direct' ? 'Напрямую' : 'режим не распознан';
    const parts = [];
    if (info.modelId) parts.push(info.modelId);
    parts.push(modeLabel);
    if (info.port) parts.push('порт ' + info.port);
    if (info.templateVersion) parts.push('шаблон ' + info.templateVersion);
    const updated = cacheView.formatUpdated(Date.parse(report.generatedAt));
    if (updated) parts.push('проверено ' + updated);
    els.healthMeta.textContent = parts.join(' · ');
    els.healthMeta.hidden = false;
    els.healthList.replaceChildren();
    for (const check of Array.isArray(report.checks) ? report.checks : []) {
      const tone = HEALTH_TONES[check.state] || HEALTH_TONES.info;
      const item = el('li', 'health-item tone-' + (check.state || 'info'));
      const head = el('div', 'health-item-head');
      head.appendChild(el('span', '', check.title || check.id || 'Проверка'));
      head.appendChild(el('span', 'badge ' + tone.badge, tone.label));
      item.appendChild(head);
      item.appendChild(el('div', 'health-item-detail', check.detail || ''));
      els.healthList.appendChild(item);
    }
    if (els.healthResult) els.healthResult.hidden = true;
  }

  async function runProfileHealth(dir) {
    if (state.profileHealth.busy || !state.profileHealth.open) return;
    state.profileHealth.busy = true;
    hideHealthError();
    if (els.healthResult) els.healthResult.hidden = true;
    syncHealthControls();
    let result;
    try {
      result = await studio.profileHealth(dir);
    } catch {
      result = null;
    }
    state.profileHealth.busy = false;
    if (!state.profileHealth.open || state.profileHealth.dir !== dir) return;
    if (!result || !result.ok || !result.report) {
      state.profileHealth.report = null;
      els.healthList.replaceChildren(el('li', 'health-item tone-error', 'Проверка не завершилась. Попробуйте ещё раз.'));
      els.healthMeta.hidden = true;
      showHealthError(describeError(result && result.error ? result.error.code : 'HEALTH_FAILED', 'profile'));
      syncHealthControls();
      return;
    }
    state.profileHealth.report = result.report;
    renderHealthReport(result.report);
    syncHealthControls();
  }

  async function openHealthDialog(dir, trigger) {
    if (!els.healthDialog || state.profileHealth.busy || state.profileHealth.open) return;
    const profile = profileByDir(dir);
    if (!profile) return;
    state.profileHealth.open = true;
    state.profileHealth.dir = dir;
    state.profileHealth.name = profile.displayName || profile.slug || dir;
    state.profileHealth.report = null;
    state.profileHealth.exporting = false;
    state.profileHealth.busy = false;
    state.profileHealth.trigger = trigger || document.activeElement;
    els.healthTitle.textContent = 'Проверка профиля';
    els.healthLead.textContent = 'Профиль «' + state.profileHealth.name + '»: файлы и версия шаблона, компоненты и локальный прокси. Проверка ничего не изменяет.';
    els.healthMeta.hidden = true;
    els.healthResult.hidden = true;
    hideHealthError();
    els.healthList.replaceChildren(el('li', 'health-item tone-info', 'Проверяю…'));
    syncHealthControls();
    if (typeof els.healthDialog.showModal === 'function') els.healthDialog.showModal();
    else els.healthDialog.setAttribute('open', '');
    await runProfileHealth(dir);
  }

  function closeHealthDialog() {
    if (!els.healthDialog || state.profileHealth.busy || state.profileHealth.exporting) return;
    if (typeof els.healthDialog.close === 'function') {
      if (els.healthDialog.open) els.healthDialog.close('close');
      return;
    }
    els.healthDialog.removeAttribute('open');
    const trigger = state.profileHealth.trigger;
    state.profileHealth.open = false;
    state.profileHealth.trigger = null;
    state.profileHealth.report = null;
    state.profileHealth.dir = '';
    if (trigger && document.contains(trigger)) trigger.focus();
  }

  async function handleExportHealth() {
    const info = state.profileHealth;
    if (!info.open || !info.dir || info.busy || info.exporting) return;
    info.exporting = true;
    hideHealthError();
    if (els.healthResult) els.healthResult.hidden = true;
    syncHealthControls();
    let result;
    try {
      result = await studio.exportProfileHealth(info.dir);
    } catch {
      result = null;
    }
    info.exporting = false;
    if (!info.open) return;
    if (!result || !result.ok) {
      showHealthError(describeError(result && result.error ? result.error.code : 'EXPORT_FAILED', 'profile'));
    } else if (result.canceled) {
      els.healthResult.className = 'state-text tone-info';
      els.healthResult.textContent = 'Сохранение отчёта отменено.';
      els.healthResult.hidden = false;
    } else {
      els.healthResult.className = 'state-text tone-ok';
      els.healthResult.textContent = 'Отчёт сохранён: ' + result.path;
      els.healthResult.hidden = false;
      announce('Отчёт о здоровье профиля сохранён.');
    }
    syncHealthControls();
  }

  function componentItem(title, ok, detailLines) {
    const item = el('li', 'confirm-item component-item');
    const line = el('div', 'component-line');
    const dot = el('span', `status-dot tone-${ok ? 'ok' : 'warn'}`);
    dot.setAttribute('aria-hidden', 'true');
    line.appendChild(dot);
    line.appendChild(el('span', 'confirm-item-title', title));
    line.appendChild(el('span', `badge ${ok ? 'badge-ok' : 'badge-warn'}`, ok ? 'готово' : 'требует внимания'));
    item.appendChild(line);
    for (const text of detailLines) {
      if (!text) continue;
      const detail = el('span', 'component-detail', text);
      item.appendChild(detail);
    }
    return item;
  }

  function renderComponentsDiagnosis(diagnosis) {
    if (!els.componentsList) return;
    if (!diagnosis) {
      els.componentsList.replaceChildren();
      els.componentsRepair.disabled = true;
      return;
    }
    const claude = diagnosis.claude || {};
    const uv = diagnosis.uv || {};
    const litellm = diagnosis.litellm || {};
    const issues = Array.isArray(litellm.issues) ? litellm.issues : [];
    const issueTexts = issues.map((code) => COMPONENT_ISSUE_LABELS[code] || code);
    const items = [];

    items.push(
      componentItem(
        'Claude Code',
        Boolean(claude.found),
        claude.found
          ? [claude.version ? `Версия ${claude.version}` : 'Установлен', claude.path || '']
          : ['Не найден на этом компьютере — установится при установке профиля или нажатием «Проверить и починить».'],
      ),
    );

    items.push(
      componentItem(
        'uv',
        Boolean(uv.found),
        uv.found
          ? [uv.version ? `Версия ${uv.version}` : 'Установлен', uv.path || '']
          : ['Не найден на этом компьютере — нужен для установки LiteLLM.'],
      ),
    );

    const litellmDetails = [];
    if (litellm.found) {
      litellmDetails.push(litellm.healthy ? 'Окружение готово и отвечает' : 'Окружение найдено, но требует починки');
      if (litellm.venvDir) litellmDetails.push(`Окружение: ${litellm.venvDir}`);
      if (issueTexts.length > 0) litellmDetails.push(`Проблемы: ${issueTexts.join('; ')}`);
    } else {
      litellmDetails.push('Не найден — установится при установке прокси-профиля или нажатием «Проверить и починить».');
      if (issueTexts.length > 0) litellmDetails.push(`Проблемы: ${issueTexts.join('; ')}`);
    }
    items.push(componentItem('LiteLLM', Boolean(litellm.found && litellm.healthy), litellmDetails));

    els.componentsList.replaceChildren(...items);
    els.componentsRepair.disabled = !diagnosis.needsRepair || state.components.busy === 'repair';
  }

  async function runComponentsDiagnose() {
    state.components.busy = 'diagnose';
    els.componentsError.hidden = true;
    els.componentsErrorText.textContent = '';
    els.componentsProgress.hidden = true;
    els.componentsProgress.textContent = '';
    els.componentsRepair.disabled = true;
    els.componentsClose.disabled = true;
    els.componentsRecheck.disabled = true;
    syncRailNav();
    try {
      let result;
      try {
        result = await studio.diagnoseComponents();
      } catch {
        result = { ok: false, error: { code: 'DIAGNOSE_FAILED' } };
      }
      state.components.busy = '';
      if (!els.componentsDialog.open && !els.componentsDialog.hasAttribute('open')) return;
      if (!result || !result.ok) {
        const error = (result && result.error) || { code: 'DIAGNOSE_FAILED' };
        noteError(error, 'components:diagnose');
        state.components.diagnosis = null;
        els.componentsList.replaceChildren();
        els.componentsErrorText.textContent = describeError(error.code, 'components');
        els.componentsError.hidden = false;
        els.componentsRepair.disabled = true;
        return;
      }
      state.components.diagnosis = result.diagnosis || null;
      renderComponentsDiagnosis(state.components.diagnosis);
    } finally {
      state.components.busy = '';
      els.componentsClose.disabled = false;
      els.componentsRecheck.disabled = false;
      syncRailNav();
    }
  }

  async function openComponentsDialog(trigger) {
    if (!els.componentsDialog || state.components.busy) return;
    state.components.open = true;
    state.components.trigger = trigger || document.activeElement;
    state.components.diagnosis = null;
    els.componentsError.hidden = true;
    els.componentsErrorText.textContent = '';
    els.componentsProgress.hidden = true;
    els.componentsProgress.textContent = '';
    els.componentsRepair.disabled = true;
    els.componentsRepair.hidden = false;
    els.componentsRepair.classList.remove('is-loading');
    els.componentsRecheck.disabled = false;
    els.componentsClose.disabled = false;
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю Claude Code, uv и LiteLLM…'));
    els.componentsList.replaceChildren(loading);
    if (typeof els.componentsDialog.showModal === 'function') els.componentsDialog.showModal();
    else els.componentsDialog.setAttribute('open', '');
    syncRailNav();
    els.componentsClose.focus();
    await runComponentsDiagnose();
  }

  function closeComponentsDialog(returnValue) {
    if (!els.componentsDialog) return;
    if (state.components.busy) return;
    if (typeof els.componentsDialog.close === 'function') {
      if (els.componentsDialog.open) els.componentsDialog.close(returnValue || 'cancel');
      return;
    }
    els.componentsDialog.removeAttribute('open');
    const trigger = state.components.trigger;
    state.components.trigger = null;
    state.components.open = false;
    state.components.busy = '';
    state.components.diagnosis = null;
    els.componentsList.replaceChildren();
    if (trigger && document.contains(trigger)) trigger.focus();
    syncRailNav();
  }

  async function handleComponentsRecheck() {
    if (state.components.busy) return;
    const loading = el('li', 'confirm-item');
    loading.appendChild(el('span', 'confirm-item-title', 'Проверяю Claude Code, uv и LiteLLM…'));
    els.componentsList.replaceChildren(loading);
    els.componentsRepair.disabled = true;
    await withLoading(els.componentsRecheck, 'Проверяю…', runComponentsDiagnose);
  }

  async function handleComponentsRepair() {
    if (state.components.busy) return;
    if (!state.components.diagnosis || !state.components.diagnosis.needsRepair) return;
    state.components.busy = 'repair';
    els.componentsError.hidden = true;
    els.componentsErrorText.textContent = '';
    els.componentsProgress.textContent = 'Проверяю компоненты…';
    els.componentsProgress.hidden = false;
    els.componentsClose.disabled = true;
    els.componentsRecheck.disabled = true;
    els.componentsRepair.disabled = true;
    syncRailNav();
    try {
      await withLoading(els.componentsRepair, 'Устанавливаю компоненты…', async () => {
        let result;
        try {
          result = await studio.repairComponents();
        } catch {
          result = { ok: false, error: { code: 'REPAIR_FAILED' } };
        }
        if (!els.componentsDialog.open && !els.componentsDialog.hasAttribute('open')) return;
        if (!result || !result.ok) {
          const error = (result && result.error) || { code: 'REPAIR_FAILED' };
          noteError(error, 'components:repair');
          els.componentsErrorText.textContent = describeError(error.code, 'components');
          els.componentsError.hidden = false;
          announce(els.componentsErrorText.textContent);
          return;
        }
        applyTooling(result.tooling);
        if (!els.componentsDialog.open && !els.componentsDialog.hasAttribute('open')) return;
        // The repair result must carry a fresh diagnosis. If the main process
        // could not produce one, re-check explicitly instead of keeping the
        // pre-repair diagnosis on screen as if it were current.
        let freshDiagnosis =
          result.diagnosis && typeof result.diagnosis === 'object' ? result.diagnosis : null;
        if (!freshDiagnosis) {
          try {
            const recheck = await studio.diagnoseComponents();
            if (recheck && recheck.ok && recheck.diagnosis && typeof recheck.diagnosis === 'object') {
              freshDiagnosis = recheck.diagnosis;
            }
          } catch {
            freshDiagnosis = null;
          }
        }
        if (!els.componentsDialog.open && !els.componentsDialog.hasAttribute('open')) return;
        const failed = failedDepLabels(result.deps, result.tooling, 'proxy');
        if (!freshDiagnosis) {
          state.components.diagnosis = null;
          renderComponentsDiagnosis(null);
          els.componentsErrorText.textContent =
            'Компоненты установлены, но проверить их состояние после починки не удалось. Нажмите «Проверить ещё раз», чтобы увидеть актуальный результат.';
          els.componentsError.hidden = false;
          announce(els.componentsErrorText.textContent);
          return;
        }
        state.components.diagnosis = freshDiagnosis;
        renderComponentsDiagnosis(state.components.diagnosis);
        if (failed.length > 0) {
          els.componentsErrorText.textContent = `Не удалось автоматически установить: ${failed.join(', ')}. Проверьте подключение к интернету и нажмите «Проверить и починить» ещё раз.`;
          els.componentsError.hidden = false;
          announce(els.componentsErrorText.textContent);
        } else if (freshDiagnosis.needsRepair) {
          els.componentsErrorText.textContent =
            'Починка завершена, но часть компонентов всё ещё требует внимания. Нажмите «Проверить ещё раз».';
          els.componentsError.hidden = false;
          announce(els.componentsErrorText.textContent);
        } else {
          announce('Компоненты проверены и починены.');
        }
      });
    } finally {
      state.components.busy = '';
      // The progress line is transient: every terminal path (success, failed
      // steps, error) must leave only the error notice or the fresh diagnosis.
      els.componentsProgress.hidden = true;
      els.componentsProgress.textContent = '';
      if (els.componentsDialog.open || els.componentsDialog.hasAttribute('open')) {
        els.componentsClose.disabled = false;
        els.componentsRecheck.disabled = false;
        renderComponentsDiagnosis(state.components.diagnosis);
      }
      syncRailNav();
    }
  }

  /* ---------- About & updates (C1) ---------- */

  async function openExternalUrl(url) {
    try {
      const result = await studio.openExternal(url);
      return Boolean(result && result.ok);
    } catch {
      return false;
    }
  }

  function applyAbout(about) {
    const osNames = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
    const platformName = osNames[about.platform] || about.platform || '—';
    els.aboutVersion.textContent = about.version
      ? `TokenRouter Studio ${about.version}${about.isPackaged === false ? ' (режим разработки)' : ''}`
      : '—';
    els.aboutDeveloper.textContent = about.developer || 'DaHoH666';
    els.aboutRuntime.textContent = `Electron ${about.electron || '—'} · Chromium ${about.chrome || '—'} · Node ${about.node || '—'}`;
    els.aboutSystem.textContent = `${platformName} ${about.osRelease || ''} · ${about.arch || ''}`.trim();
    els.aboutRepo.dataset.url = about.repoUrl || REPO_FALLBACK;
    els.aboutReleases.dataset.url = about.releasesUrl || RELEASES_FALLBACK;
    els.aboutIssues.dataset.url = about.issuesUrl || ISSUES_FALLBACK;
  }

  async function loadAbout() {
    if (!els.aboutVersion) return;
    if (state.about) {
      applyAbout(state.about);
      return;
    }
    els.aboutVersion.textContent = 'Загружаю…';
    els.aboutDeveloper.textContent = '—';
    els.aboutRuntime.textContent = '—';
    els.aboutSystem.textContent = '—';
    els.aboutRepo.dataset.url = REPO_FALLBACK;
    els.aboutReleases.dataset.url = RELEASES_FALLBACK;
    els.aboutIssues.dataset.url = ISSUES_FALLBACK;
    let result;
    try {
      result = await studio.getAbout();
    } catch {
      result = null;
    }
    if (state.screen !== 'about') {
      if (result && result.ok) state.about = result;
      return;
    }
    if (!result || !result.ok) {
      els.aboutVersion.textContent = 'не удалось получить';
      return;
    }
    state.about = result;
    applyAbout(result);
  }

  async function openAboutLink(kind) {
    const about = state.about || {};
    let url = '';
    if (kind === 'repo') url = about.repoUrl || els.aboutRepo.dataset.url || REPO_FALLBACK;
    else if (kind === 'releases') url = about.releasesUrl || els.aboutReleases.dataset.url || RELEASES_FALLBACK;
    else if (kind === 'issues') url = about.issuesUrl || els.aboutIssues.dataset.url || ISSUES_FALLBACK;
    else if (kind === 'release') {
      url = els.updateOpenRelease.dataset.url || about.releasesUrl || RELEASES_FALLBACK;
    }
    const ok = await openExternalUrl(url);
    if (!ok) announce('Не удалось открыть ссылку в браузере.');
  }

  function showUpdateResult(tone, text) {
    els.updateResult.className = `state-text tone-${tone}`;
    els.updateResult.textContent = text;
    els.updateResult.hidden = false;
  }

  function formatMegabytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '';
    return (value / 1048576).toFixed(1).replace('.', ',') + ' МБ';
  }

  function syncUpdateControls() {
    const busy = state.updateChecking || state.updateDownloading || state.updateInstalling;
    const offer = state.updateCheck;
    const hasAsset = Boolean(offer && offer.hasUpdate && offer.asset);
    if (els.updateDownload) {
      els.updateDownload.hidden = !(hasAsset && !state.updateDownloaded);
      els.updateDownload.disabled = busy || state.updateDownloading;
      els.updateDownload.classList.toggle('is-loading', state.updateDownloading);
      if (state.updateDownloading) els.updateDownload.setAttribute('aria-busy', 'true');
      else els.updateDownload.removeAttribute('aria-busy');
    }
    if (els.updateInstall) {
      els.updateInstall.hidden = !state.updateDownloaded;
      els.updateInstall.disabled = busy || !(state.updateDownloaded && state.updateDownloaded.canInstall);
      els.updateInstall.classList.toggle('is-loading', state.updateInstalling);
      if (state.updateInstalling) els.updateInstall.setAttribute('aria-busy', 'true');
      else els.updateInstall.removeAttribute('aria-busy');
    }
    if (els.updateProgressWrap) els.updateProgressWrap.hidden = !state.updateDownloading;
    if (els.updateProgress) {
      const percent = Math.max(0, Math.min(100, Number(state.updateProgress) || 0));
      els.updateProgress.value = percent;
      els.updateProgress.textContent = percent + '%';
    }
    if (els.checkUpdates && !state.updateChecking) els.checkUpdates.disabled = state.updateDownloading || state.updateInstalling;
    if (els.updateOpenRelease && busy) els.updateOpenRelease.disabled = true;
    else if (els.updateOpenRelease) els.updateOpenRelease.disabled = false;
  }

  function handleUpdateProgress(progress) {
    if (!state.updateDownloading || !progress || !Number.isFinite(progress.received)) return;
    const total = Number.isFinite(progress.total) && progress.total > 0 ? progress.total : 0;
    state.updateProgress = Number.isFinite(progress.percent) ? progress.percent : 0;
    if (els.updateProgressText) {
      els.updateProgressText.textContent = total
        ? 'Скачано ' + formatMegabytes(progress.received) + ' из ' + formatMegabytes(total) + ' · ' + state.updateProgress + '%'
        : 'Скачано ' + formatMegabytes(progress.received);
    }
    syncUpdateControls();
  }

  async function handleCheckUpdates() {
    if (state.updateChecking || state.updateDownloading || state.updateInstalling) return;
    state.updateChecking = true;
    state.updateCheck = null;
    state.updateDownloaded = null;
    state.updateProgress = 0;
    els.updateOpenRelease.hidden = true;
    delete els.updateOpenRelease.dataset.url;
    els.updateResult.hidden = true;
    els.updateResult.textContent = '';
    els.updateResult.className = 'state-text';
    hideUpdateProgress();
    syncUpdateControls();
    try {
      await withLoading(els.checkUpdates, 'Проверяю обновления…', async () => {
        let result;
        try {
          result = await studio.checkUpdates();
        } catch {
          result = { ok: false, error: 'Не удалось проверить обновления' };
        }
        if (!result || !result.ok) {
          const message = result && typeof result.error === 'string' ? result.error : '';
          noteError({ code: 'UPDATE_CHECK_FAILED', message }, 'app:checkUpdates');
          showUpdateResult('error', describeError('UPDATE_CHECK_FAILED', 'update'));
          return;
        }
        state.updateCheck = result;
        if (result.hasUpdate) {
          let message = 'Доступна новая версия ' + result.latest + ' — у вас ' + result.current + '.';
          if (result.asset) {
            const size = formatMegabytes(result.asset.size);
            message += ' Файл для Windows' + (size ? ' · ' + size : '') + ': перед установкой будет проверен SHA-256.';
          } else {
            message += ' Готовый установочный файл для этой версии не опубликован — откройте релиз на GitHub.';
          }
          showUpdateResult('ok', message);
          els.updateOpenRelease.dataset.url =
            typeof result.url === 'string' && result.url ? result.url : RELEASES_FALLBACK;
          els.updateOpenRelease.hidden = false;
        } else {
          showUpdateResult('ok', 'У вас последняя версия — ' + result.current + '.');
        }
        announce(els.updateResult.textContent);
      });
    } finally {
      state.updateChecking = false;
      syncUpdateControls();
    }
  }

  function hideUpdateProgress() {
    if (els.updateProgressWrap) els.updateProgressWrap.hidden = true;
    if (els.updateProgressText) els.updateProgressText.textContent = '';
    if (els.updateProgress) {
      els.updateProgress.value = 0;
      els.updateProgress.textContent = '0%';
    }
  }

  async function handleDownloadUpdate() {
    if (state.updateDownloading || state.updateInstalling || state.updateChecking) return;
    if (!state.updateCheck || !state.updateCheck.asset) return;
    state.updateDownloading = true;
    state.updateProgress = 0;
    if (els.updateProgressText) els.updateProgressText.textContent = 'Подключаюсь к GitHub…';
    els.updateResult.hidden = true;
    syncUpdateControls();
    let result;
    try {
      result = await studio.downloadUpdate();
    } catch {
      result = null;
    }
    state.updateDownloading = false;
    if (!result || !result.ok) {
      const code = result && result.error ? result.error.code : 'UPDATE_DOWNLOAD_FAILED';
      noteError({ code }, 'app:downloadUpdate');
      hideUpdateProgress();
      showUpdateResult('error', describeError(code, 'update'));
      syncUpdateControls();
      return;
    }
    state.updateDownloaded = result;
    state.updateProgress = 100;
    hideUpdateProgress();
    let message = 'Обновление ' + result.version + ' загружено и проверено по SHA-256';
    if (result.size) message += ' (' + formatMegabytes(result.size) + ')';
    message += '. ';
    message += result.canInstall
      ? 'Нажмите «Установить и перезапустить»: приложение закроется, заменит свой EXE и запустится снова.'
      : 'Автоматическая установка доступна только в собранной Windows-версии приложения.';
    showUpdateResult('ok', message);
    syncUpdateControls();
    announce('Обновление загружено и проверено.');
  }

  async function handleInstallUpdate() {
    if (!state.updateDownloaded || state.updateInstalling || state.updateDownloading) return;
    state.updateInstalling = true;
    showUpdateResult('info', 'Запускаю установку обновления…');
    syncUpdateControls();
    let result;
    try {
      result = await studio.installUpdate();
    } catch {
      result = null;
    }
    if (!result || !result.ok) {
      state.updateInstalling = false;
      const code = result && result.error ? result.error.code : 'UPDATE_INSTALL_FAILED';
      noteError({ code }, 'app:installUpdate');
      showUpdateResult('error', describeError(code, 'update'));
      syncUpdateControls();
      return;
    }
    showUpdateResult('ok', 'Обновление устанавливается. Приложение закроется и запустится снова с версией ' + result.version + '.');
    syncUpdateControls();
  }

  function showDiagnosticsResult(tone, text) {
    els.diagnosticsResult.className = `state-text tone-${tone}`;
    els.diagnosticsResult.textContent = text;
    els.diagnosticsResult.hidden = false;
  }

  async function handleCopyDiagnostics() {
    if (state.diagnosticsCopying) return;
    state.diagnosticsCopying = true;
    els.diagnosticsResult.hidden = true;
    els.diagnosticsResult.textContent = '';
    els.diagnosticsResult.className = 'state-text';
    try {
      await withLoading(els.copyDiagnostics, 'Собираю диагностику…', async () => {
        let result;
        try {
          result = await studio.getDiagnostics({ lastError: state.lastError || null });
        } catch {
          result = { ok: false, error: { code: 'DIAGNOSTICS_FAILED' } };
        }
        if (!result || !result.ok || typeof result.text !== 'string' || !result.text) {
          const error = (result && result.error) || { code: 'DIAGNOSTICS_FAILED' };
          noteError(error, 'app:diagnostics');
          showDiagnosticsResult('error', describeError(error.code, 'components'));
          return;
        }
        try {
          await studio.copyText(result.text);
        } catch {
          showDiagnosticsResult('error', 'Не удалось скопировать текст в буфер обмена.');
          return;
        }
        const lines = result.text.split(/\r?\n/).length;
        showDiagnosticsResult(
          'ok',
          `Диагностика скопирована в буфер обмена (${lines} строк). Вставьте её в баг-репорт на GitHub.`,
        );
        announce('Диагностика скопирована в буфер обмена.');
      });
    } finally {
      state.diagnosticsCopying = false;
    }
  }

  /* ---------- Section switches ---------- */

  async function openProfiles() {
    if (railLocked()) return;
    if (state.screen === 'profiles') {
      loadProfiles({ button: els.profilesRefresh });
      return;
    }
    if (state.screen !== 'profiles' && state.screen !== 'about') state.auxReturn = state.screen;
    showScreen('profiles');
    loadProfiles({ silent: state.profilesLoaded });
  }

  function openAbout() {
    if (railLocked()) return;
    if (state.screen !== 'profiles' && state.screen !== 'about') state.auxReturn = state.screen;
    showScreen('about');
    loadAbout();
  }

  function openComponents() {
    if (railLocked()) return;
    openComponentsDialog(els.navComponents || document.activeElement);
  }

  function startNewProfile() {
    if (railLocked()) return;
    state.auxReturn = 'key';
    showProfilesFlash('');
    state.profilesFlash = '';
    if (state.apiKey && state.models.length > 0) {
      clearInstallError();
      renderCatalogList({ animate: true });
      updateCatalogMeta();
      showScreen('model');
      announce('Выберите модель для нового профиля.');
      return;
    }
    goHome();
  }

  /* ---------- Static wiring ---------- */

  function wireEvents() {
    els.keyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      handleKeySubmit();
    });

    els.keyInput.addEventListener('input', () => {
      if (!els.keyError.hidden || !els.keyErrorBanner.hidden || els.keyInput.hasAttribute('aria-invalid')) {
        clearKeyErrors();
      }
    });

    els.toggleKey.addEventListener('click', () => {
      const revealed = els.keyInput.type === 'text';
      els.keyInput.type = revealed ? 'password' : 'text';
      els.toggleKey.setAttribute('aria-pressed', revealed ? 'false' : 'true');
      const label = revealed ? 'Показать ключ' : 'Скрыть ключ';
      els.toggleKey.setAttribute('aria-label', label);
      els.toggleKey.title = label;
      els.keyInput.focus();
    });

    els.openTokenrouter.addEventListener('click', async () => {
      try {
        const result = await studio.openExternal('https://tokenrouter.com');
        if (!result || !result.ok) announce('Не удалось открыть сайт tokenrouter.com.');
      } catch {
        announce('Не удалось открыть сайт tokenrouter.com.');
      }
    });

    els.forgetKey.addEventListener('click', async () => {
      let result = null;
      try {
        result = await studio.forgetKey();
      } catch {
        result = null;
      }
      if (!result || result.ok !== true) {
        announce('Не удалось удалить сохранённый ключ с устройства. Закройте программы, которые могут использовать файл, и попробуйте снова.');
        return;
      }
      if (state.info) state.info.hasSavedKey = false;
      els.forgetKey.hidden = true;
      els.rememberKey.checked = false;
      els.keyInput.value = '';
      els.keyInput.type = 'password';
      els.toggleKey.setAttribute('aria-pressed', 'false');
      els.toggleKey.setAttribute('aria-label', 'Показать ключ');
      els.toggleKey.title = 'Показать ключ';
      els.rememberHint.textContent = DEFAULT_REMEMBER_HINT;
      clearKeyErrors();
      els.keyInput.focus();
      announce('Сохранённый ключ удалён с устройства.');
    });

    els.copyKeyError.addEventListener('click', () => {
      copyText(errorDetails(state.keyError, 'tr:listModels'), els.copyKeyError);
    });

    els.modelList.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.name !== 'model') return;
      state.selectedModelId = target.value;
      clearModelError();
      state.preview = null;
      state.previewFor = '';
    });

    els.modelSearch.addEventListener('input', () => {
      state.search = els.modelSearch.value;
      els.clearSearch.hidden = state.search.length === 0;
      renderCatalogList({ animate: false });
      updateCatalogMeta();
    });

    els.modelSearch.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && els.modelSearch.value) {
        event.preventDefault();
        state.search = '';
        els.modelSearch.value = '';
        els.clearSearch.hidden = true;
        renderCatalogList({ animate: true });
        updateCatalogMeta();
      }
    });

    els.clearSearch.addEventListener('click', () => {
      state.search = '';
      els.modelSearch.value = '';
      els.clearSearch.hidden = true;
      renderCatalogList({ animate: true });
      updateCatalogMeta();
      els.modelSearch.focus();
    });

    for (const button of els.filterButtons) {
      button.addEventListener('click', () => {
        if (state.filter === button.dataset.filter) return;
        state.filter = button.dataset.filter;
        syncFilters();
        renderCatalogList({ animate: true });
        updateCatalogMeta();
      });
    }

    els.resetCatalog.addEventListener('click', resetCatalogFilters);

    els.refreshModels.addEventListener('click', refreshCatalog);
    els.retryCatalog.addEventListener('click', refreshCatalog);

    els.backToKey.addEventListener('click', goBackToKey);

    els.toInstall.addEventListener('click', goToInstall);

    for (const input of els.modeInputs) {
      input.addEventListener('change', handleModeChange);
    }

    if (els.bypassPermissions) {
      els.bypassPermissions.addEventListener('change', syncBypassFinePrint);
    }

    if (els.newyearToggle) {
      els.newyearToggle.addEventListener('click', () => {
        const next = els.newyearToggle.getAttribute('aria-checked') !== 'true';
        applyNewYear(next);
        announce(next ? 'Новогоднее оформление включено.' : 'Новогоднее оформление выключено.');
      });
    }

    els.changeFolder.addEventListener('click', chooseFolder);

    els.copyInstallError.addEventListener('click', () => {
      copyText(errorDetails(state.installError, 'installer:install'), els.copyInstallError);
    });

    els.backToModel.addEventListener('click', goBackToModel);

    els.installSubmit.addEventListener('click', handleInstall);

    if (els.navBack) els.navBack.addEventListener('click', handleNavBack);
    if (els.navHome) els.navHome.addEventListener('click', goHome);
    if (els.retryDeps) els.retryDeps.addEventListener('click', handleRetryDeps);

    if (typeof studio.onDepsProgress === 'function') {
      studio.onDepsProgress(handleDepsProgress);
    }

    els.launchClaude.addEventListener('click', handleLaunchClaude);
    els.openFolder.addEventListener('click', handleOpenFolder);
    els.installAnother.addEventListener('click', handleInstallAnother);

    if (els.uninstallOpen) {
      els.uninstallOpen.addEventListener('click', openUninstallDialog);
    }

    if (els.uninstallDialog) {
      els.uninstallDialog.addEventListener('cancel', (event) => {
        if (state.uninstalling) event.preventDefault();
      });
      els.uninstallDialog.addEventListener('close', () => {
        const trigger = state.uninstallTrigger;
        state.uninstallTrigger = null;
        if (els.uninstallDialog.returnValue === 'done') return;
        if (trigger && document.contains(trigger)) trigger.focus();
        else if (els.uninstallOpen) els.uninstallOpen.focus();
      });
      els.uninstallDialog.addEventListener('click', (event) => {
        if (event.target === els.uninstallDialog && !state.uninstalling) closeUninstallDialog();
      });
    }

    if (els.uninstallCancel) {
      els.uninstallCancel.addEventListener('click', () => {
        if (!state.uninstalling) closeUninstallDialog();
      });
    }

    if (els.uninstallConfirm) {
      els.uninstallConfirm.addEventListener('click', handleUninstallConfirm);
    }

    if (els.copyUninstallError) {
      els.copyUninstallError.addEventListener('click', () => {
        copyText(errorDetails(state.uninstallError, 'app:uninstall'), els.copyUninstallError);
      });
    }

    /* ---------- Profiles screen wiring (B1–B6) ---------- */

    if (els.navProfiles) els.navProfiles.addEventListener('click', openProfiles);
    if (els.footProfiles) els.footProfiles.addEventListener('click', openProfiles);
    if (els.navAbout) els.navAbout.addEventListener('click', openAbout);
    if (els.footAbout) els.footAbout.addEventListener('click', openAbout);
    if (els.navComponents) els.navComponents.addEventListener('click', openComponents);
    if (els.profilesRefresh) {
      els.profilesRefresh.addEventListener('click', () => loadProfiles({ button: els.profilesRefresh }));
    }
    if (els.profilesNew) els.profilesNew.addEventListener('click', startNewProfile);
    if (els.profileList) els.profileList.addEventListener('click', handleProfileListClick);

    /* ---------- Key update dialog wiring (B3) ---------- */

    if (els.keyUpdateDialog) {
      els.keyUpdateDialog.addEventListener('cancel', (event) => {
        if (state.keyUpdate.busy) event.preventDefault();
      });
      els.keyUpdateDialog.addEventListener('close', () => {
        const trigger = state.keyUpdateTrigger;
        state.keyUpdateTrigger = null;
        resetKeyUpdateState();
        els.keyUpdateInput.value = '';
        clearKeyUpdateFieldError();
        const field = els.keyUpdateInput.closest('.field');
        if (field) field.hidden = false;
        els.keyUpdateWarning.hidden = true;
        els.keyUpdateDanger.hidden = true;
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.keyUpdateDialog.addEventListener('click', (event) => {
        if (event.target === els.keyUpdateDialog && !state.keyUpdate.busy) {
          closeKeyUpdateDialog();
        }
      });
    }
    if (els.keyUpdateCancel) {
      els.keyUpdateCancel.addEventListener('click', () => {
        if (!state.keyUpdate.busy) closeKeyUpdateDialog();
      });
    }
    if (els.keyUpdateSubmit) {
      els.keyUpdateSubmit.addEventListener('click', handleKeyUpdateSubmit);
    }
    if (els.keyUpdateInput) {
      els.keyUpdateInput.addEventListener('input', clearKeyUpdateFieldError);
      els.keyUpdateInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (!state.keyUpdate.busy && !state.keyUpdate.done) handleKeyUpdateSubmit();
        }
      });
    }
    if (els.keyUpdateRestartProxy) {
      els.keyUpdateRestartProxy.addEventListener('click', handleKeyUpdateRestartProxy);
    }
    if (els.keyUpdateWarningClose) {
      els.keyUpdateWarningClose.addEventListener('click', () => {
        if (!state.keyUpdate.busy) closeKeyUpdateDialog('done');
      });
    }

    /* ---------- Rebuild dialog wiring (B3) ---------- */

    if (els.rebuildDialog) {
      els.rebuildDialog.addEventListener('cancel', (event) => {
        if (state.rebuild.busy) event.preventDefault();
      });
      els.rebuildDialog.addEventListener('close', () => {
        const trigger = state.rebuildTrigger;
        state.rebuildTrigger = null;
        state.rebuild.seq += 1;
        state.rebuild.busy = false;
        state.rebuild.loading = false;
        state.rebuild.models = [];
        state.rebuild.dir = '';
        els.rebuildModel.replaceChildren();
        els.rebuildError.hidden = true;
        els.rebuildError.textContent = '';
        els.rebuildDanger.hidden = true;
        els.rebuildDangerText.textContent = '';
        if (els.rebuildRetry) els.rebuildRetry.hidden = true;
        setRebuildCancelDisabled(false);
        setRebuildControlsDisabled(false);
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.rebuildDialog.addEventListener('click', (event) => {
        if (event.target === els.rebuildDialog && !state.rebuild.busy) closeRebuildDialog();
      });
    }
    if (els.rebuildCancel) {
      els.rebuildCancel.addEventListener('click', () => {
        if (!state.rebuild.busy) closeRebuildDialog();
      });
    }
    if (els.rebuildSubmit) {
      els.rebuildSubmit.addEventListener('click', handleRebuildSubmit);
    }
    if (els.rebuildRetry) {
      els.rebuildRetry.addEventListener('click', handleRebuildRetry);
    }
    if (els.rebuildModel) {
      els.rebuildModel.addEventListener('change', () => {
        els.rebuildError.hidden = true;
        els.rebuildError.textContent = '';
      });
    }

    /* ---------- Profile delete dialog wiring (B1) ---------- */

    if (els.profileDeleteDialog) {
      els.profileDeleteDialog.addEventListener('cancel', (event) => {
        if (state.profileDelete.busy) event.preventDefault();
      });
      els.profileDeleteDialog.addEventListener('close', () => {
        const trigger = state.profileDeleteTrigger;
        state.profileDeleteTrigger = null;
        state.profileDelete.busy = false;
        state.profileDelete.plan = null;
        state.profileDelete.token = '';
        state.profileDelete.dir = '';
        state.profileDelete.name = '';
        els.profileDeleteList.replaceChildren();
        els.profileDeleteError.hidden = true;
        els.profileDeleteErrorText.textContent = '';
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.profileDeleteDialog.addEventListener('click', (event) => {
        if (event.target === els.profileDeleteDialog && !state.profileDelete.busy) {
          closeProfileDeleteDialog();
        }
      });
    }
    if (els.profileDeleteCancel) {
      els.profileDeleteCancel.addEventListener('click', () => {
        if (!state.profileDelete.busy) closeProfileDeleteDialog();
      });
    }
    if (els.profileDeleteConfirm) {
      els.profileDeleteConfirm.addEventListener('click', handleProfileDeleteConfirm);
    }

    /* ---------- Profile update dialog wiring ---------- */

    if (els.profileUpdateDialog) {
      els.profileUpdateDialog.addEventListener('cancel', (event) => {
        if (state.profileUpdate.busy) event.preventDefault();
      });
      els.profileUpdateDialog.addEventListener('close', () => {
        const trigger = state.profileUpdate.trigger;
        state.profileUpdate.trigger = null;
        state.profileUpdate.dir = '';
        state.profileUpdate.report = null;
        state.profileUpdate.planToken = '';
        state.profileUpdate.busy = false;
        els.profileUpdateList.replaceChildren();
        els.profileUpdateModified.hidden = true;
        els.profileUpdateAllow.checked = false;
        hideProfileUpdateError();
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.profileUpdateDialog.addEventListener('click', (event) => {
        if (event.target === els.profileUpdateDialog && !state.profileUpdate.busy) closeProfileUpdateDialog();
      });
    }
    if (els.profileUpdateCancel) {
      els.profileUpdateCancel.addEventListener('click', () => {
        if (!state.profileUpdate.busy) closeProfileUpdateDialog();
      });
    }
    if (els.profileUpdateAllow) {
      els.profileUpdateAllow.addEventListener('change', () => {
        hideProfileUpdateError();
        syncProfileUpdateControls();
      });
    }
    if (els.profileUpdateSubmit) {
      els.profileUpdateSubmit.addEventListener('click', handleProfileUpdateSubmit);
    }

    /* ---------- Profile health dialog wiring ---------- */

    if (els.healthDialog) {
      els.healthDialog.addEventListener('cancel', (event) => {
        if (state.profileHealth.busy || state.profileHealth.exporting) event.preventDefault();
      });
      els.healthDialog.addEventListener('close', () => {
        const trigger = state.profileHealth.trigger;
        state.profileHealth.trigger = null;
        state.profileHealth.open = false;
        state.profileHealth.dir = '';
        state.profileHealth.name = '';
        state.profileHealth.report = null;
        state.profileHealth.busy = false;
        state.profileHealth.exporting = false;
        els.healthList.replaceChildren();
        els.healthMeta.hidden = true;
        els.healthMeta.textContent = '';
        els.healthResult.hidden = true;
        els.healthResult.textContent = '';
        hideHealthError();
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.healthDialog.addEventListener('click', (event) => {
        if (event.target === els.healthDialog && !state.profileHealth.busy && !state.profileHealth.exporting) {
          closeHealthDialog();
        }
      });
    }
    if (els.healthClose) els.healthClose.addEventListener('click', closeHealthDialog);
    if (els.healthRecheck) {
      els.healthRecheck.addEventListener('click', () => {
        if (state.profileHealth.dir) runProfileHealth(state.profileHealth.dir);
      });
    }
    if (els.healthExport) els.healthExport.addEventListener('click', handleExportHealth);

    /* ---------- Components dialog wiring (B5) ---------- */

    if (els.componentsDialog) {
      els.componentsDialog.addEventListener('cancel', (event) => {
        if (state.components.busy) event.preventDefault();
      });
      els.componentsDialog.addEventListener('close', () => {
        const trigger = state.components.trigger;
        state.components.trigger = null;
        state.components.open = false;
        state.components.busy = '';
        state.components.diagnosis = null;
        els.componentsList.replaceChildren();
        els.componentsProgress.hidden = true;
        els.componentsProgress.textContent = '';
        els.componentsError.hidden = true;
        els.componentsErrorText.textContent = '';
        if (trigger && document.contains(trigger)) trigger.focus();
        syncRailNav();
      });
      els.componentsDialog.addEventListener('click', (event) => {
        if (event.target === els.componentsDialog && !state.components.busy) {
          closeComponentsDialog();
        }
      });
    }
    if (els.componentsClose) {
      els.componentsClose.addEventListener('click', () => closeComponentsDialog());
    }
    if (els.componentsRecheck) {
      els.componentsRecheck.addEventListener('click', handleComponentsRecheck);
    }
    if (els.componentsRepair) {
      els.componentsRepair.addEventListener('click', handleComponentsRepair);
    }

    /* ---------- About screen wiring (C1–C2) ---------- */

    if (els.aboutRepo) els.aboutRepo.addEventListener('click', () => openAboutLink('repo'));
    if (els.aboutReleases) els.aboutReleases.addEventListener('click', () => openAboutLink('releases'));
    if (els.aboutIssues) els.aboutIssues.addEventListener('click', () => openAboutLink('issues'));
    if (els.updateOpenRelease) {
      els.updateOpenRelease.addEventListener('click', () => openAboutLink('release'));
    }
    if (els.checkUpdates) els.checkUpdates.addEventListener('click', handleCheckUpdates);
    if (els.updateDownload) els.updateDownload.addEventListener('click', handleDownloadUpdate);
    if (els.updateInstall) els.updateInstall.addEventListener('click', handleInstallUpdate);
    if (studio.onUpdateProgress) studio.onUpdateProgress(handleUpdateProgress);
    if (els.copyDiagnostics) els.copyDiagnostics.addEventListener('click', handleCopyDiagnostics);

    els.stage.addEventListener('keydown', (event) => {
      // Let the skip link move focus to main without scrolling the document body.
      if (event.key === 'Escape' && state.screen === 'key' && !els.keyErrorBanner.hidden) {
        clearKeyErrors();
      }
    });
  }

  async function init() {
    wireEvents();
    initNewYear();
    syncBypassFinePrint();
    syncRailNav();

    try {
      const info = await studio.getInfo();
      if (info && info.ok) state.info = info;
    } catch {
      state.info = null;
    }

    const info = state.info;
    if (info) {
      state.baseDir = info.profileRoot || '';
      els.version.textContent = `TokenRouter Studio ${info.version}`;

      if (!info.safeStorageAvailable) {
        els.rememberKey.disabled = true;
        els.rememberKey.checked = false;
        els.rememberHint.textContent =
          'Системное шифрованное хранилище недоступно — ключ не сохраняется на диске.';
      }

      if (info.hasSavedKey && info.safeStorageAvailable) {
        try {
          const saved = await studio.getSavedKey();
          if (saved && saved.ok && saved.key) {
            els.keyInput.value = saved.key;
            els.rememberKey.checked = true;
            els.forgetKey.hidden = false;
          }
        } catch {
          /* ignore */
        }
      }
    }

    if (els.keyInput.value) {
      els.keyInput.focus();
      announce('Сохранённый ключ подставлен. Нажмите «Проверить ключ».');
    } else {
      els.keyInput.focus();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
