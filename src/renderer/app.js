'use strict';

(() => {
  const studio = window.studio;
  const $ = (id) => document.getElementById(id);

  const KEY_PATTERN = /^[A-Za-z0-9._\-]{8,256}$/;
  const DEFAULT_REMEMBER_HINT =
    'Шифруется средствами ОС. Без этой опции ключ хранится только в памяти до закрытия окна.';
  const NEWYEAR_STORAGE_KEY = 'tr-studio-newyear';
  const FINE_PRINT_BYPASS_ON =
    'Профиль включает режим bypassPermissions: Claude Code выполняет команды и правки без запросов подтверждения. В файле профиля будет храниться ваш API-ключ.';
  const FINE_PRINT_BYPASS_OFF =
    'Профиль не запрашивает обход подтверждений (bypassPermissions) — Claude Code сохранит стандартные ограничения. В файле профиля будет храниться ваш API-ключ.';

  const state = {
    info: null,
    screen: 'key',
    apiKey: '',
    models: [],
    fetchedAt: null,
    catalogStatus: 'idle',
    search: '',
    filter: 'all',
    selectedModelId: null,
    mode: 'proxy',
    baseDir: '',
    preview: null,
    previewFor: '',
    previewPending: false,
    keyLoading: false,
    installing: false,
    launching: false,
    depsRetrying: false,
    shortcutPath: '',
    result: null,
    keyError: null,
    installError: null,
    uninstallPlan: null,
    uninstallError: null,
    uninstalling: false,
    uninstallTrigger: null,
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

  function describeError(code, context) {
    switch (code) {
      case 'INVALID_KEY_FORMAT':
        return 'Ключ может содержать только латинские буквы, цифры, точку, дефис и подчёркивание — проверьте, что он скопирован целиком.';
      case 'KEY_REJECTED':
        if (context === 'catalog') {
          return 'TokenRouter больше не принимает этот ключ. Вернитесь к шагу 1 и проверьте ключ снова.';
        }
        return 'TokenRouter отклонил этот ключ. Скопируйте действующий ключ из раздела API Keys в кабинете TokenRouter и попробуйте снова.';
      case 'RATE_LIMITED':
        return 'TokenRouter ограничил частоту запросов. Подождите минуту и попробуйте снова.';
      case 'TIMEOUT':
        if (context === 'deps') {
          return 'Установка компонента заняла слишком много времени. Проверьте подключение к интернету и попробуйте снова.';
        }
        return 'TokenRouter не ответил за 20 секунд. Проверьте подключение к интернету и попробуйте снова.';
      case 'NETWORK':
        return 'Не удалось связаться с api.tokenrouter.com. Проверьте подключение к интернету и попробуйте снова.';
      case 'API_ERROR':
        return 'TokenRouter временно недоступен. Попробуйте ещё раз через несколько минут.';
      case 'BAD_RESPONSE':
        return 'TokenRouter вернул неожиданный ответ. Попробуйте ещё раз через несколько минут.';
      case 'NOT_ALLOWED':
        if (context === 'install') {
          return 'Эта папка недоступна для записи из приложения. Выберите папку заново кнопкой «Изменить папку».';
        }
        return 'Действие отклонено. Откройте папку профиля и запустите ярлык вручную.';
      case 'INVALID_KEY':
        return 'Ключ не прошёл проверку перед установкой. Вернитесь к шагу 1 и проверьте его снова.';
      case 'INVALID_MODEL':
        return 'Модель не прошла проверку. Вернитесь к шагу 2 и выберите модель заново.';
      case 'INVALID_MODE':
        return 'Режим подключения не распознан. Выберите режим заново.';
      case 'INVALID_DESTINATION':
        return 'Папка установки недопустима. Выберите другую папку и попробуйте снова.';
      case 'INSTALL_FAILED':
        if (context === 'deps') {
          return 'Не удалось установить компоненты. Проверьте подключение к интернету и попробуйте снова.';
        }
        return 'Не удалось записать файлы профиля. Проверьте права на папку и попробуйте снова.';
      case 'NOT_DETECTED':
        return 'Установщик завершился, но компонент так и не появился. Проверьте подключение к интернету и попробуйте снова.';
      case 'UV_NOT_AVAILABLE':
        return 'Не удалось подготовить uv для установки LiteLLM. Проверьте подключение к интернету и попробуйте снова.';
      case 'SPAWN_FAILED':
        return 'Не удалось запустить установщик компонента. Попробуйте ещё раз.';
      case 'NOT_FOUND':
        return 'Лаунчер не найден в папке профиля. Откройте папку и запустите launch-файл вручную.';
      case 'LAUNCH_FAILED':
        return 'Не удалось запустить Claude Code. Откройте папку профиля и запустите ярлык вручную.';
      case 'UNSUPPORTED':
        return 'Автозапуск доступен только в Windows. Откройте папку профиля и запустите лаунчер вручную.';
      case 'OPEN_FAILED':
        return 'Не удалось открыть папку профиля. Откройте её вручную по пути из профиля.';
      case 'CONFIRMATION_REQUIRED':
        return 'Подтвердите удаление в диалоговом окне и попробуйте снова.';
      case 'UNINSTALL_FAILED':
        return 'Программа не смогла запустить удаление. Попробуйте ещё раз, а если файлы останутся — удалите их вручную по списку из окна подтверждения.';
      default:
        if (context === 'deps') {
          return 'Не удалось установить компоненты. Проверьте подключение к интернету и попробуйте снова.';
        }
        if (context === 'uninstall') {
          return 'Не удалось удалить файлы. Попробуйте ещё раз или удалите их вручную по списку из окна подтверждения.';
        }
        if (context === 'install') {
          return 'Не удалось установить профиль. Попробуйте ещё раз или выберите другую папку.';
        }
        return 'Не удалось проверить ключ. Попробуйте ещё раз.';
    }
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

  /* ---------- New Year theme & snow ---------- */

  const snow = {
    ctx: null,
    flakes: [],
    raf: 0,
    running: false,
    reduced: false,
    width: 0,
    height: 0,
    dpr: 1,
    lastTime: 0,
  };

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function snowCount() {
    const area = snow.width * snow.height;
    return Math.max(24, Math.min(90, Math.round(area / 22000)));
  }

  function resizeSnowCanvas() {
    const canvas = els.snowLayer;
    if (!canvas) return;
    const width = Math.max(1, window.innerWidth || 1);
    const height = Math.max(1, window.innerHeight || 1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    snow.width = width;
    snow.height = height;
    snow.dpr = dpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    if (snow.ctx) snow.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function makeFlakes(count) {
    const flakes = [];
    for (let i = 0; i < count; i += 1) {
      flakes.push({
        x: Math.random() * snow.width,
        y: Math.random() * snow.height,
        r: 1 + Math.random() * 2.4,
        speed: 14 + Math.random() * 34,
        drift: 8 + Math.random() * 22,
        phase: Math.random() * Math.PI * 2,
        alpha: 0.3 + Math.random() * 0.45,
      });
    }
    snow.flakes = flakes;
  }

  function drawSnow() {
    const ctx = snow.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, snow.width, snow.height);
    for (const flake of snow.flakes) {
      ctx.beginPath();
      ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 246, 221, ${flake.alpha})`;
      ctx.fill();
    }
  }

  function snowTick(time) {
    if (!snow.running) return;
    const elapsed = snow.lastTime ? (time - snow.lastTime) / 1000 : 0.016;
    const dt = Math.min(0.05, Math.max(0, elapsed));
    snow.lastTime = time;
    for (const flake of snow.flakes) {
      flake.y += flake.speed * dt;
      flake.phase += dt * 0.8;
      flake.x += Math.sin(flake.phase) * flake.drift * dt;
      if (flake.y - flake.r > snow.height) {
        flake.y = -flake.r * 2;
        flake.x = Math.random() * snow.width;
      }
      if (flake.x < -flake.r * 2) flake.x = snow.width + flake.r;
      else if (flake.x > snow.width + flake.r * 2) flake.x = -flake.r;
    }
    drawSnow();
    snow.raf = window.requestAnimationFrame(snowTick);
  }

  function stopSnow() {
    snow.running = false;
    if (snow.raf) {
      window.cancelAnimationFrame(snow.raf);
      snow.raf = 0;
    }
    if (snow.ctx) snow.ctx.clearRect(0, 0, snow.width, snow.height);
  }

  function startSnow() {
    const canvas = els.snowLayer;
    if (!canvas) return;
    if (!snow.ctx) snow.ctx = canvas.getContext('2d');
    stopSnow();
    resizeSnowCanvas();
    makeFlakes(snowCount());
    snow.reduced = prefersReducedMotion();
    if (snow.reduced) {
      // Reduced motion: draw one static frame instead of animating.
      drawSnow();
      return;
    }
    snow.running = true;
    snow.lastTime = 0;
    snow.raf = window.requestAnimationFrame(snowTick);
  }

  function applyNewYear(enabled, { persist = true } = {}) {
    const on = Boolean(enabled);
    document.documentElement.dataset.theme = on ? 'newyear' : '';
    if (els.newyearToggle) {
      els.newyearToggle.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    if (on) startSnow();
    else stopSnow();
    if (persist) {
      try {
        window.localStorage.setItem(NEWYEAR_STORAGE_KEY, on ? '1' : '0');
      } catch {
        /* storage can be unavailable — the theme still works for this session */
      }
    }
  }

  function readNewYearPreference() {
    try {
      return window.localStorage.getItem(NEWYEAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function updateNewYearGreeting() {
    if (!els.newyearBadge) return;
    const api = window.TokenRouterGreeting;
    const text = api && typeof api.newYearGreeting === 'function' ? api.newYearGreeting(new Date()) : '';
    els.newyearBadge.textContent = text;
    els.newyearBadge.hidden = !text;
  }

  let greetingTimer = 0;

  function scheduleGreetingRefresh() {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
    const delay = Math.max(1000, Math.min(nextMidnight.getTime() - now.getTime(), 2147483647));
    window.clearTimeout(greetingTimer);
    greetingTimer = window.setTimeout(() => {
      updateNewYearGreeting();
      scheduleGreetingRefresh();
    }, delay);
  }

  function initNewYear() {
    applyNewYear(readNewYearPreference(), { persist: false });
    updateNewYearGreeting();
    scheduleGreetingRefresh();

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) updateNewYearGreeting();
    });

    window.addEventListener('resize', () => {
      if (document.documentElement.dataset.theme !== 'newyear') return;
      const keepRunning = snow.running;
      resizeSnowCanvas();
      makeFlakes(snowCount());
      if (snow.reduced || !keepRunning) drawSnow();
    });

    if (window.matchMedia) {
      const query = window.matchMedia('(prefers-reduced-motion: reduce)');
      const onChange = () => {
        if (document.documentElement.dataset.theme === 'newyear') startSnow();
      };
      if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
      else if (typeof query.addListener === 'function') query.addListener(onChange);
    }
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
    state.screen = name;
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
    els.stage.scrollTop = 0;
    const activeSection = screens.find((s) => s.dataset.screen === name);
    const heading = activeSection ? activeSection.querySelector('h1') : null;
    if (heading) heading.focus({ preventScroll: true });
  }

  function navTargets() {
    if (state.screen === 'model') return { back: 'key', home: 'key' };
    if (state.screen === 'install') return { back: 'model', home: 'key' };
    if (state.screen === 'done') return { back: 'install', home: 'key' };
    return { back: null, home: null };
  }

  function syncScreenNav() {
    if (!els.navBack || !els.navHome) return;
    const targets = navTargets();
    const locked = state.installing || state.uninstalling;
    els.navBack.disabled = locked || !targets.back;
    els.navHome.disabled = locked || !targets.home;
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
    if (state.installing || state.uninstalling) return;
    clearKeyErrors();
    showScreen('key');
    focusKeyInputAtEnd();
  }

  function goBackToModel() {
    if (state.installing || state.uninstalling) return;
    clearInstallError();
    renderCatalogList({ animate: true });
    updateCatalogMeta();
    showScreen('model');
  }

  function goHome() {
    if (state.installing || state.uninstalling) return;
    if (state.screen === 'key') return;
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

  function handleNavBack() {
    if (state.installing || state.uninstalling) return;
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
      try {
        await studio.forgetKey();
      } catch {
        /* ignore */
      }
      info.hasSavedKey = false;
      els.forgetKey.hidden = true;
      els.rememberHint.textContent = DEFAULT_REMEMBER_HINT;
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
    try {
      await withLoading(els.keySubmit, 'Проверяю ключ…', async () => {
        let result;
        try {
          result = await studio.listModels(raw);
        } catch {
          result = { ok: false, error: { code: 'UNKNOWN' } };
        }
        if (!result || !result.ok) {
          const error = (result && result.error) || { code: 'UNKNOWN' };
          showKeyBannerError(error);
          return;
        }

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
        clearCatalogError();
        hideCatalogSkeleton();
        renderCatalogList({ animate: true });
        updateCatalogMeta();
        showScreen('model');
        announce(`Ключ принят. Доступно моделей: ${state.models.length}.`);
      });
    } finally {
      state.keyLoading = false;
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

  async function refreshCatalog() {
    if (state.catalogStatus === 'loading') return;
    const apiKey = state.apiKey;
    if (!apiKey) {
      showScreen('key');
      return;
    }
    state.catalogStatus = 'loading';
    updateCatalogMeta();
    let skeletonTimer = null;
    if (state.models.length === 0) {
      skeletonTimer = setTimeout(() => {
        if (state.catalogStatus !== 'loading') return;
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
      els.modelSkeleton.hidden = true;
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

  function failedDepLabels(deps, tooling) {
    if (!deps) return [];
    const failed = DEP_ORDER.filter((key) => deps[key] && deps[key].status === 'failed').map(
      (key) => DEP_LABELS[key],
    );
    if (failed.length > 0) return failed;
    if (deps.general && deps.general.status === 'failed') {
      const info = tooling || state.info || {};
      const labels = [];
      if (!(info.claude && info.claude.found)) labels.push(DEP_LABELS.claude);
      if (state.mode === 'proxy' && !(info.litellm && info.litellm.found)) labels.push(DEP_LABELS.litellm);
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
    if (state.catalogStatus === 'loading') return;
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

    // Re-check tooling when entering the install step.
    try {
      const info = await studio.getInfo();
      readToolingFromInfo(info);
    } catch {
      /* keep previous info */
    }
    if (!state.baseDir) state.baseDir = state.info ? state.info.profileRoot : '';
    state.mode = 'proxy';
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
    els.changeFolder.disabled = true;
    try {
      const result = await studio.chooseFolder();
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
      els.changeFolder.disabled = false;
    }
  }

  function handleModeChange() {
    const checked = els.modeInputs.find((input) => input.checked);
    if (!checked) return;
    state.mode = checked.value;
    syncInstallScreen();
    requestPreview();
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
    syncScreenNav();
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
          state.installError = error;
          els.installErrorText.textContent = describeError(error.code, 'install');
          els.installError.hidden = false;
          announce(els.installErrorText.textContent);
          els.installSubmit.focus();
          return;
        }
        hideDepProgress();
        showDone(result);
      });
    } finally {
      state.installing = false;
      syncScreenNav();
    }
  }

  /* ---------- Done step ---------- */

  function showDone(result) {
    state.result = result;
    applyTooling(result.tooling);
    const info = state.info || {};
    const isWin = info.platform === 'win32';
    const claudeFound = Boolean(info.claude && info.claude.found);

    state.shortcutPath = result.shortcutPath || '';

    els.donePath.textContent = result.dir;
    renderFileList(els.doneFiles, result.files || [], false);

    const proxyPort = result.proxyPort ? `:${result.proxyPort}` : '';
    const modeText =
      state.mode === 'proxy'
        ? `Лаунчер сам поднимет локальный LiteLLM-прокси на 127.0.0.1${proxyPort} и откроет Claude Code.`
        : 'Лаунчер подставит настройки модели и откроет Claude Code.';
    els.doneLead.textContent = `Профиль для ${result.displayName || result.slug} готов. ${modeText}`;

    const failed = failedDepLabels(result.deps, result.tooling || info);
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

    const bypassOn = Boolean(els.bypassPermissions && els.bypassPermissions.checked);
    const bypassNote = bypassOn
      ? ' Включён режим bypassPermissions — Claude Code не запрашивает подтверждения.'
      : '';
    if (state.shortcutPath) {
      els.doneNote.textContent = `Ярлык на рабочем столе: ${state.shortcutPath}.${bypassNote} В файле профиля хранится ваш API-ключ — не передавайте папку третьим лицам.`;
    } else {
      els.doneNote.textContent = `В файле профиля хранится ваш API-ключ — не передавайте папку третьим лицам.${bypassNote}`;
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
    const mode = state.mode;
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
        const failed = failedDepLabels(result.deps, result.tooling);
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
        showDoneError(describeError(error.code, 'launch'));
      }
    } catch {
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
    if (items.length === 0) {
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
    els.uninstallConfirm.disabled = false;
  }

  async function openUninstallDialog() {
    if (!els.uninstallDialog || state.uninstalling) return;
    state.uninstallTrigger = els.uninstallOpen || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    state.uninstallPlan = null;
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

    let result;
    try {
      result = await studio.uninstallPreview();
    } catch {
      result = null;
    }
    if (!els.uninstallDialog.open) return;
    if (!result || !result.ok) {
      state.uninstallError = (result && result.error) || { code: 'UNINSTALL_FAILED' };
      els.uninstallList.replaceChildren();
      showUninstallError(describeError(state.uninstallError.code, 'uninstall'));
      return;
    }
    state.uninstallPlan = result.plan;
    renderUninstallPlan(result.plan);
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
          result = await studio.uninstall({ confirm: true });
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
      showUninstallError(describeError(state.uninstallError.code, 'uninstall'));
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
      try {
        await studio.forgetKey();
      } catch {
        /* ignore */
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
