'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, session, clipboard } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { spawn } = require('node:child_process');

const {
  createTokenRouterClient,
  isValidKeyShape,
  isValidModelId,
} = require('./tokenrouter');
const {
  createInstallPlan,
  writeInstall,
  buildLaunchCommand,
  deriveMasterKey,
  PROXY_PORT_MIN,
  PROXY_PORT_MAX,
} = require('./installer');
const { createKeyStore } = require('./keyStore');
const { detectDependencies, ensureDependencies, diagnoseComponents } = require('./deps');
const {
  createInstallRegistry,
  collectUninstallPlan,
  collectProfileRemovalPlan,
  findInstall,
  removePaths,
  pruneEmptyDirs,
  spawnWindowsCleanup,
} = require('./uninstaller');
const {
  isAllowedExternalUrl,
  checkForUpdates,
  buildDiagnostics,
  maskSecrets,
  REPO_URL,
  RELEASES_URL,
  ISSUES_URL,
} = require('./about');
const {
  diagnoseProxyStatus,
  tailLog,
  stopProfileProxyProcesses,
  startProxy,
  stopProxy,
} = require('./proxy');
const {
  readProfileSettings,
  readProfileSecrets,
  buildProfileView,
  applyApiKeyUpdate,
  shortcutFileName,
  buildShortcutPayload,
  testModelRequest,
  readCacheSummary,
  cacheStateDir,
} = require('./profiles');

const APP_NAME = 'TokenRouter Studio';
const APP_DEVELOPER = 'DaHoH666';
const APP_COPYRIGHT = '© 2026 DaHoH666';
const INDEX_FILE = path.join(__dirname, '..', 'renderer', 'index.html');
const ICON_FILE = path.join(__dirname, '..', 'renderer', 'assets', 'icon.png');

function canonicalPath(filePath) {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const INDEX_CANONICAL = canonicalPath(INDEX_FILE);
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let mainWindow = null;
let keyStore = null;
let installRegistry = null;
let uninstallInProgress = false;
let repairInProgress = false;
const profileBusy = new Set();
const tokenRouter = createTokenRouterClient();
const installedDirs = new Map(); // profileDir -> launchPath
const allowedRoots = new Set();

function profileRootDir() {
  return path.join(os.homedir(), '.tokenrouter', 'profiles');
}

function appDataRootDir() {
  return path.join(os.homedir(), '.tokenrouter');
}

function safeDesktopDir() {
  try {
    return app.getPath('desktop');
  } catch {
    return '';
  }
}

function readShortcutSafe(lnkPath) {
  try {
    return shell.readShortcutLink(lnkPath);
  } catch {
    return null;
  }
}

function normKey(target) {
  const resolved = path.resolve(String(target));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  try {
    return normKey(a) === normKey(b);
  } catch {
    return false;
  }
}

function isInsideDir(target, dir) {
  try {
    const t = normKey(target);
    const d = normKey(dir);
    return t === d || t.startsWith(d + path.sep);
  } catch {
    return false;
  }
}

function knownErrorCode(error, fallback) {
  const message = error && typeof error.message === 'string' ? error.message : '';
  return /^[A-Z][A-Z0-9_]{1,40}$/.test(message) ? message : fallback;
}

function registryInstalls() {
  try {
    return installRegistry ? installRegistry.listInstalls() : [];
  } catch {
    return [];
  }
}

function registryEntry(dir) {
  return findInstall(registryInstalls(), dir, process.platform);
}

function profileContext(rawDir) {
  const entry = registryEntry(rawDir);
  if (!entry) return null;
  return { entry, view: buildProfileView(entry, {}) };
}

function secretsFor(view) {
  try {
    return readProfileSecrets(view.dir, readProfileSettings(view.dir));
  } catch {
    return { apiKey: '', masterKey: '', mode: view.mode, port: view.port, modelId: view.modelId, settingsKey: '' };
  }
}

function removalOptions() {
  return {
    homeDir: os.homedir(),
    platform: process.platform,
    userDataDir: app.getPath('userData'),
    defaultDataDir: appDataRootDir(),
    desktopDir: safeDesktopDir(),
    readShortcut: readShortcutSafe,
    exists: (target) => fs.existsSync(target),
  };
}

/**
 * Creates or replaces the desktop shortcut of a profile. Uses the documented
 * 'replace' operation, so recreating a shortcut never changes its contents.
 */
function createShortcutForProfile({ modelId, slug, dir, launchPath }) {
  if (process.platform !== 'win32') return { ok: false, code: 'UNSUPPORTED' };
  const desktop = safeDesktopDir();
  if (!desktop) return { ok: false, code: 'SHORTCUT_FAILED' };
  const payload = buildShortcutPayload({
    launchPath,
    dir,
    modelId,
    comSpec: process.env.ComSpec || 'cmd.exe',
    execPath: process.execPath,
  });
  if (!payload) return { ok: false, code: 'SHORTCUT_FAILED' };
  try {
    const lnk = path.join(desktop, shortcutFileName(modelId, slug));
    const created = shell.writeShortcutLink(lnk, 'replace', payload);
    if (!created) return { ok: false, code: 'SHORTCUT_FAILED' };
    return { ok: true, path: lnk };
  } catch {
    return { ok: false, code: 'SHORTCUT_FAILED' };
  }
}

/**
 * Launcher path recorded in the registry for an entry, but only when the
 * launcher lives directly inside the profile folder.
 */
function registryLaunchPath(entry) {
  if (!entry || typeof entry.dir !== 'string' || !entry.dir) return '';
  let dir;
  try {
    dir = path.resolve(entry.dir);
  } catch {
    return '';
  }
  if (typeof entry.launchPath === 'string' && entry.launchPath) {
    try {
      const recorded = path.resolve(entry.launchPath);
      if (samePath(path.dirname(recorded), dir)) return recorded;
    } catch {
      /* fall through to the computed launcher */
    }
  }
  const view = buildProfileView(entry, {});
  if (view.launchPath && samePath(path.dirname(view.launchPath), dir)) return path.resolve(view.launchPath);
  return '';
}

/**
 * Registry-based launch authorization: only the launcher recorded for a
 * profile in the app's registry (or one installed in this session) may be run.
 */
function authorizeLaunch(launchPath) {
  if (typeof launchPath !== 'string' || !launchPath.trim()) return '';
  let resolved;
  try {
    resolved = path.resolve(launchPath);
  } catch {
    return '';
  }
  const known = installedDirs.get(path.dirname(resolved));
  if (known && samePath(known, resolved)) return resolved;
  for (const entry of registryInstalls()) {
    const recorded = registryLaunchPath(entry);
    if (recorded && samePath(recorded, resolved)) return resolved;
  }
  return '';
}

function sanitizeClientError(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = typeof raw.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(raw.code) ? raw.code : 'ERROR';
  const status = Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : 0;
  const route = typeof raw.route === 'string' && /^[a-z0-9:._-]{1,60}$/i.test(raw.route) ? raw.route : '';
  const message = typeof raw.message === 'string' ? maskSecrets(raw.message).slice(0, 300) : '';
  return { code, status, route, message };
}

function buildUninstallPlan() {
  let installs = [];
  try {
    installs = installRegistry ? installRegistry.listInstalls() : [];
  } catch {
    installs = [];
  }
  const desktopDir = safeDesktopDir();
  const homeDir = os.homedir();
  return collectUninstallPlan({
    homeDir,
    platform: process.platform,
    userDataDir: app.getPath('userData'),
    defaultDataDir: appDataRootDir(),
    appDataDir: process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
    localAppDataDir: process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'),
    desktopDir,
    installs,
    isPackaged: app.isPackaged,
    portableExe: process.env.PORTABLE_EXECUTABLE_FILE || '',
    readShortcut: readShortcutSafe,
    listFiles: (dir) => fs.readdirSync(dir),
    exists: (target) => fs.existsSync(target),
  });
}

function detectTooling() {
  return detectDependencies({ homeDir: os.homedir() });
}

function sendDepsProgress(event, progress) {
  try {
    if (event && event.sender && !event.sender.isDestroyed()) {
      event.sender.send('deps:progress', progress);
    }
  } catch {
    /* renderer may be gone */
  }
}

async function installDependencies(event, mode, extra = {}) {
  return ensureDependencies({
    mode,
    ...extra,
    onProgress: (progress) => sendDepsProgress(event, progress),
  });
}

function readCacheOptimizerSource() {
  try {
    const file = path.join(app.getAppPath(), 'resources', 'cache_optimizer.py');
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function isAllowedToOpen(targetPath) {
  let resolved;
  try {
    resolved = path.resolve(String(targetPath));
  } catch {
    return false;
  }
  for (const dir of installedDirs.keys()) {
    if (isInsideDir(resolved, dir)) return true;
  }
  for (const entry of registryInstalls()) {
    if (entry && typeof entry.dir === 'string' && entry.dir && isInsideDir(resolved, entry.dir)) return true;
  }
  for (const root of allowedRoots) {
    if (isInsideDir(resolved, root)) return true;
  }
  return false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    show: false,
    backgroundColor: '#0A0C11',
    title: APP_NAME,
    icon: ICON_FILE,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  mainWindow.loadFile(INDEX_FILE);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function isAllowedAppUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('file://')) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' || parsed.search || parsed.hash) return false;
  let target;
  try {
    target = fileURLToPath(parsed);
  } catch {
    return false;
  }
  const actual = canonicalPath(target);
  // Packaged portable builds can run from an 8.3 short path, so compare canonical paths.
  return process.platform === 'win32'
    ? actual.toLowerCase() === INDEX_CANONICAL.toLowerCase()
    : actual === INDEX_CANONICAL;
}

function hardenWebContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const blockNavigation = (event, url) => {
    if (!isAllowedAppUrl(url)) event.preventDefault();
  };
  contents.on('will-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

function isTrustedSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const frame = event && event.senderFrame;
  if (!frame) return false;
  return frame === mainWindow.webContents.mainFrame && isAllowedAppUrl(frame.url);
}

function handle(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) {
      return { ok: false, error: { code: 'NOT_ALLOWED' } };
    }
    return handler(event, ...args);
  });
}

function registerIpc() {
  handle('app:info', () => {
    const tooling = detectTooling();
    return {
      ok: true,
      version: app.getVersion(),
      developer: APP_DEVELOPER,
      copyright: APP_COPYRIGHT,
      platform: process.platform,
      profileRoot: profileRootDir(),
      safeStorageAvailable: keyStore.available(),
      hasSavedKey: Boolean(keyStore.load()),
      claude: tooling.claude,
      litellm: tooling.litellm,
      uv: tooling.uv,
      proxyPortRange: { min: PROXY_PORT_MIN, max: PROXY_PORT_MAX },
    };
  });

  handle('tr:listModels', async (_event, rawKey) => {
    const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!isValidKeyShape(apiKey)) return { ok: false, error: { code: 'INVALID_KEY_FORMAT' } };
    try {
      const result = await tokenRouter.listModels(apiKey);
      return { ok: true, models: result.models, fetchedAt: result.fetchedAt };
    } catch (error) {
      return {
        ok: false,
        error: { code: error && error.code ? error.code : 'UNKNOWN', status: error && error.status },
      };
    }
  });

  handle('store:get', () => {
    const key = keyStore.load();
    return { ok: true, key: key && isValidKeyShape(key) ? key : null };
  });

  handle('store:remember', (_event, rawKey) => {
    const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!isValidKeyShape(apiKey)) return { ok: false, error: { code: 'INVALID_KEY_FORMAT' } };
    if (!keyStore.available()) return { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } };
    const saved = keyStore.save(apiKey);
    return saved ? { ok: true, saved: true } : { ok: false, error: { code: 'STORAGE_FAILED' } };
  });

  handle('store:forget', () => {
    keyStore.clear();
    return { ok: true };
  });

  handle('installer:chooseFolder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку для профилей',
      defaultPath: profileRootDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: true, path: null };
    const chosen = path.resolve(result.filePaths[0]);
    allowedRoots.add(chosen);
    return { ok: true, path: chosen };
  });

  handle('installer:preview', (_event, payload) => {
    const { modelId, mode } = payload || {};
    if (!isValidModelId(modelId) || !['direct', 'proxy'].includes(mode)) {
      return { ok: false, error: { code: 'INVALID_REQUEST' } };
    }
    const plan = createInstallPlan({
      modelId,
      apiKey: 'sk-preview00000000',
      mode,
      masterKey: 'sk-0123456789abcdef0123456789abcdef0123456789abcdef',
      bypassPermissions: Boolean(payload && payload.bypassPermissions === true),
      cacheOptimizerSource: mode === 'proxy' ? readCacheOptimizerSource() : undefined,
    });
    return {
      ok: true,
      slug: plan.slug,
      displayName: plan.displayName,
      files: plan.files.map((file) => ({ name: file.name, description: file.description })),
    };
  });

  handle('installer:install', async (event, payload) => {
    const data = payload || {};
    const apiKey = typeof data.apiKey === 'string' ? data.apiKey.trim() : '';
    const modelId = typeof data.modelId === 'string' ? data.modelId : '';
    const mode = data.mode;
    if (!isValidKeyShape(apiKey)) return { ok: false, error: { code: 'INVALID_KEY_FORMAT' } };
    if (!isValidModelId(modelId)) return { ok: false, error: { code: 'INVALID_MODEL' } };
    if (!['direct', 'proxy'].includes(mode)) return { ok: false, error: { code: 'INVALID_MODE' } };

    try {
      let baseDir;
      if (data.targetRoot) {
        baseDir = path.resolve(String(data.targetRoot));
        if (!allowedRoots.has(baseDir)) return { ok: false, error: { code: 'NOT_ALLOWED' } };
      } else {
        baseDir = profileRootDir();
      }
      allowedRoots.add(baseDir);
      // Derived (not random) so reinstalling the same profile keeps the same
      // local master key and a still-running proxy keeps working.
      const masterKey = mode === 'proxy' ? deriveMasterKey(apiKey, modelId) : undefined;
      const plan = createInstallPlan({
        modelId,
        apiKey,
        mode,
        masterKey,
        bypassPermissions: Boolean(data.bypassPermissions === true),
        cacheOptimizerSource: mode === 'proxy' ? readCacheOptimizerSource() : undefined,
      });
      const profileDir = path.join(baseDir, plan.slug);
      const result = writeInstall(profileDir, plan, { allowedRoot: baseDir });
      const launchPath = buildLaunchCommand(result.dir, plan.slug, mode);

      installedDirs.set(result.dir, launchPath);

      let shortcutPath = '';
      if (data.createShortcut && process.platform === 'win32') {
        const created = createShortcutForProfile({ modelId, slug: plan.slug, dir: result.dir, launchPath });
        if (created.ok) shortcutPath = created.path;
      }

      try {
        if (installRegistry) {
          installRegistry.addInstall({
            dir: result.dir,
            launchPath,
            modelId,
            shortcutPath,
            mode,
            port: plan.proxyPort || 0,
            slug: plan.slug,
          });
        }
      } catch {
        /* the registry is best-effort; default folders are still removed by path */
      }

      // Missing tools are installed automatically; a failure here never loses
      // the profile that was just written — the renderer offers a retry.
      let depsOutcome = { ok: true, detection: detectTooling(), results: {} };
      try {
        depsOutcome = await installDependencies(event, mode);
      } catch {
        depsOutcome = {
          ok: false,
          detection: detectTooling(),
          results: { general: { status: 'failed', code: 'INSTALL_FAILED' } },
        };
      }

      return {
        ok: true,
        dir: result.dir,
        slug: plan.slug,
        displayName: plan.displayName,
        proxyPort: plan.proxyPort,
        launchPath,
        shortcutPath,
        files: plan.files.map((file) => ({ name: file.name, description: file.description, sensitive: Boolean(file.sensitive) })),
        deps: depsOutcome.results,
        tooling: depsOutcome.detection,
      };
    } catch (error) {
      const code = error && /^[A-Z_]+$/.test(String(error.message)) ? error.message : 'INSTALL_FAILED';
      return { ok: false, error: { code } };
    }
  });

  handle('deps:install', async (event, payload) => {
    const mode = payload && payload.mode;
    if (!['direct', 'proxy'].includes(mode)) {
      return { ok: false, error: { code: 'INVALID_MODE' } };
    }
    try {
      const outcome = await installDependencies(event, mode);
      return { ok: true, deps: outcome.results, tooling: outcome.detection };
    } catch {
      return { ok: false, error: { code: 'INSTALL_FAILED' } };
    }
  });

  handle('claude:launch', async (_event, launchPath) => {
    const resolved = authorizeLaunch(launchPath);
    if (!resolved) {
      return { ok: false, error: { code: 'NOT_ALLOWED' } };
    }
    if (!fs.existsSync(resolved)) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    try {
      // shell.openPath hands the launcher to the OS shell without a command-line
      // string of our own, so the validated path cannot inject extra arguments.
      const message = await shell.openPath(resolved);
      return message ? { ok: false, error: { code: 'LAUNCH_FAILED' } } : { ok: true };
    } catch {
      return { ok: false, error: { code: 'LAUNCH_FAILED' } };
    }
  });

  handle('shell:openPath', async (_event, target) => {
    if (!isAllowedToOpen(target)) return { ok: false, error: { code: 'NOT_ALLOWED' } };
    const resolved = path.resolve(String(target));
    if (!fs.existsSync(resolved)) return { ok: false, error: { code: 'NOT_FOUND' } };
    const message = await shell.openPath(resolved);
    return message ? { ok: false, error: { code: 'OPEN_FAILED' } } : { ok: true };
  });

  handle('shell:openExternal', async (_event, rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl) return { ok: false, error: { code: 'INVALID_URL' } };
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, error: { code: 'INVALID_URL' } };
    }
    const allowed = isAllowedExternalUrl(parsed.toString());
    if (!allowed) return { ok: false, error: { code: 'NOT_ALLOWED' } };
    try {
      await shell.openExternal(allowed);
      return { ok: true };
    } catch {
      return { ok: false, error: { code: 'OPEN_FAILED' } };
    }
  });

  handle('clipboard:write', (_event, text) => {
    const value = typeof text === 'string' ? text.slice(0, 200000) : '';
    clipboard.writeText(value);
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // Мои профили (B1–B4, B6)
  // -------------------------------------------------------------------------

  handle('profiles:list', () => {
    const profiles = registryInstalls()
      .filter((entry) => entry && typeof entry.dir === 'string' && entry.dir)
      .map((entry) => buildProfileView(entry, {}))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ru'));
    let cache = { available: false };
    try {
      cache = readCacheSummary({});
    } catch {
      cache = { available: false };
    }
    return { ok: true, profiles, cache, profileRoot: profileRootDir(), cacheDir: cacheStateDir({}) };
  });

  handle('profiles:launch', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const launchPath = authorizeLaunch(ctx.view.launchPath);
    if (!launchPath) return { ok: false, error: { code: 'NOT_ALLOWED' } };
    if (!fs.existsSync(launchPath)) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    try {
      const message = await shell.openPath(launchPath);
      return message ? { ok: false, error: { code: 'LAUNCH_FAILED' } } : { ok: true };
    } catch {
      return { ok: false, error: { code: 'LAUNCH_FAILED' } };
    }
  });

  handle('profiles:recreateShortcut', (_event, rawDir) => {
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (!isValidModelId(view.modelId) || !view.dirExists || !view.launchPath || !view.launchExists) {
      return { ok: false, error: { code: 'NOT_FOUND' } };
    }
    const created = createShortcutForProfile({
      modelId: view.modelId,
      slug: view.slug,
      dir: view.dir,
      launchPath: view.launchPath,
    });
    if (!created.ok) return { ok: false, error: { code: created.code || 'SHORTCUT_FAILED' } };
    try {
      if (installRegistry) {
        installRegistry.addInstall({
          dir: view.dir,
          launchPath: view.launchPath,
          modelId: view.modelId,
          shortcutPath: created.path,
          mode: view.mode,
          port: view.port,
          slug: view.slug,
        });
      }
    } catch {
      /* registry is best-effort */
    }
    return { ok: true, shortcutPath: created.path };
  });

  handle('profiles:deletePreview', (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    try {
      const { entry, view } = ctx;
      const plan = collectProfileRemovalPlan(entry, removalOptions());
      return {
        ok: true,
        plan,
        view: {
          dir: view.dir,
          displayName: view.displayName,
          modelId: view.modelId,
          mode: view.mode,
          slug: view.slug,
          port: view.port,
          bypassPermissions: view.bypassPermissions,
        },
      };
    } catch {
      return { ok: false, error: { code: 'DELETE_FAILED' } };
    }
  });

  handle('profiles:delete', async (_event, payload) => {
    const data = payload || {};
    if (data.confirm !== true) return { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } };
    const ctx = profileContext(data.dir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { entry } = ctx;
    const key = normKey(entry.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const plan = collectProfileRemovalPlan(entry, removalOptions());
      if (!plan.allowed) return { ok: false, error: { code: plan.reason || 'UNSAFE_PATH' } };
      if (plan.nothingToDelete) {
        try {
          if (installRegistry) installRegistry.removeInstall(entry.dir);
        } catch {
          /* registry is best-effort */
        }
        installedDirs.delete(path.resolve(entry.dir));
        return { ok: true, removed: { dir: '', shortcut: '' }, nothingToDelete: true };
      }
      // Stop only the proxy processes launched from this profile folder.
      if (process.platform === 'win32' && plan.dirExists) {
        try {
          await stopProfileProxyProcesses(plan.dirPath);
        } catch {
          /* best effort */
        }
      }
      const targets = [plan.shortcut, plan.dir].filter(Boolean);
      const result = removePaths(targets);
      if (result.failed.length > 0) {
        return { ok: false, error: { code: 'DELETE_FAILED' }, failed: result.failed.length };
      }
      const removed = {
        dir: plan.dir && result.removed.includes(plan.dir) ? plan.dir : '',
        shortcut: plan.shortcut && result.removed.includes(plan.shortcut) ? plan.shortcut : '',
      };
      try {
        if (installRegistry) installRegistry.removeInstall(entry.dir);
      } catch {
        /* registry is best-effort */
      }
      installedDirs.delete(path.resolve(entry.dir));
      return { ok: true, removed };
    } catch {
      return { ok: false, error: { code: 'DELETE_FAILED' } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:proxyStatus', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (view.mode !== 'proxy' || !view.port) return { ok: false, error: { code: 'NOT_PROXY' } };
    const secrets = secretsFor(view);
    try {
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
      const log = tailLog(view.dir, { maxLines: 40 });
      return { ok: true, status, log: log.text, logExists: log.exists };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'DIAGNOSE_FAILED') } };
    }
  });

  handle('profiles:proxyStart', async (_event, rawDir) => {
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (view.mode !== 'proxy' || !view.port) return { ok: false, error: { code: 'NOT_PROXY' } };
    if (!view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      if (!secrets.masterKey) return { ok: false, error: { code: 'KEY_MISSING' } };
      const before = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
      if (before.state === 'running') {
        const log = tailLog(view.dir, { maxLines: 40 });
        return { ok: true, already: true, status: before, log: log.text, logExists: log.exists };
      }
      if (before.state === 'mismatch' || before.state === 'foreign') {
        return { ok: false, error: { code: 'PORT_IN_USE' }, status: before };
      }
      if (before.state === 'unhealthy') {
        // Something already listens on the profile port without a working API:
        // stop this profile's own processes first so the fresh start is clean.
        try {
          await stopProfileProxyProcesses(view.dir);
          await stopProxy({ port: view.port, timeoutMs: 2500 });
        } catch {
          /* best effort */
        }
      }
      const started = await startProxy({ profileDir: view.dir, port: view.port });
      if (!started.ok) {
        const log = tailLog(view.dir, { maxLines: 40 });
        return { ok: false, error: { code: started.code || 'PROXY_START_FAILED' }, log: log.text, logExists: log.exists };
      }
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
      const log = tailLog(view.dir, { maxLines: 40 });
      return { ok: true, status, log: log.text, logExists: log.exists };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'PROXY_START_FAILED') } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:proxyStop', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (view.mode !== 'proxy' || !view.port) return { ok: false, error: { code: 'NOT_PROXY' } };
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      await stopProfileProxyProcesses(view.dir);
      const stopped = await stopProxy({ port: view.port });
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
      const log = tailLog(view.dir, { maxLines: 40 });
      if (!stopped.ok || !stopped.stopped) {
        return { ok: false, error: { code: 'STOP_FAILED' }, status, log: log.text, logExists: log.exists };
      }
      return { ok: true, status, log: log.text, logExists: log.exists };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'STOP_FAILED') } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:proxyRestart', async (_event, rawDir) => {
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (view.mode !== 'proxy' || !view.port) return { ok: false, error: { code: 'NOT_PROXY' } };
    if (!view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      if (!secrets.masterKey) return { ok: false, error: { code: 'KEY_MISSING' } };
      await stopProfileProxyProcesses(view.dir);
      const stopped = await stopProxy({ port: view.port });
      if (stopped.ok && !stopped.stopped) {
        const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
        const log = tailLog(view.dir, { maxLines: 40 });
        return { ok: false, error: { code: 'PORT_IN_USE' }, status, log: log.text, logExists: log.exists };
      }
      const started = await startProxy({ profileDir: view.dir, port: view.port });
      const log = tailLog(view.dir, { maxLines: 40 });
      if (!started.ok) {
        return { ok: false, error: { code: started.code || 'PROXY_START_FAILED' }, log: log.text, logExists: log.exists };
      }
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey });
      return { ok: true, status, log: log.text, logExists: log.exists };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'PROXY_START_FAILED') } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:updateKey', async (_event, payload) => {
    const data = payload || {};
    const apiKey = typeof data.apiKey === 'string' ? data.apiKey.trim() : '';
    if (!isValidKeyShape(apiKey)) return { ok: false, error: { code: 'INVALID_KEY_FORMAT' } };
    const ctx = profileContext(data.dir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (!view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const outcome = applyApiKeyUpdate({
        profileDir: view.dir,
        apiKey,
        meta: { modelId: view.modelId, mode: view.mode, slug: view.slug, bypassPermissions: view.bypassPermissions },
        cacheOptimizerSource: view.mode === 'proxy' ? readCacheOptimizerSource() : undefined,
      });
      return {
        ok: true,
        slug: outcome.slug,
        displayName: outcome.displayName,
        mode: outcome.mode,
        port: outcome.port,
        masterKeyChanged: outcome.masterKeyChanged === true,
      };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'UPDATE_FAILED') } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:catalog', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const secrets = secretsFor(ctx.view);
    if (!isValidKeyShape(secrets.apiKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
    try {
      const result = await tokenRouter.listModels(secrets.apiKey);
      return { ok: true, models: result.models, fetchedAt: result.fetchedAt };
    } catch (error) {
      return {
        ok: false,
        error: { code: error && error.code ? error.code : 'UNKNOWN', status: error && error.status },
      };
    }
  });

  handle('profiles:rebuild', async (event, payload) => {
    const data = payload || {};
    if (data.confirm !== true) return { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } };
    const modelId = typeof data.modelId === 'string' ? data.modelId : '';
    if (!isValidModelId(modelId)) return { ok: false, error: { code: 'INVALID_MODEL' } };
    const ctx = profileContext(data.dir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { entry, view } = ctx;
    if (!view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
    const mode = data.mode === undefined ? view.mode : data.mode;
    if (!['direct', 'proxy'].includes(mode)) return { ok: false, error: { code: 'INVALID_MODE' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const removal = collectProfileRemovalPlan(entry, removalOptions());
      if (!removal.allowed) return { ok: false, error: { code: removal.reason || 'UNSAFE_PATH' } };
      const secrets = secretsFor(view);
      if (!isValidKeyShape(secrets.apiKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
      const masterKey = mode === 'proxy' ? deriveMasterKey(secrets.apiKey, modelId) : undefined;
      const plan = createInstallPlan({
        modelId,
        apiKey: secrets.apiKey,
        mode,
        masterKey,
        bypassPermissions: view.bypassPermissions === true,
        cacheOptimizerSource: mode === 'proxy' ? readCacheOptimizerSource() : undefined,
      });
      const oldDir = path.resolve(view.dir);
      const parentDir = path.dirname(oldDir);
      const newDir = path.join(parentDir, plan.slug);
      const sameDir = samePath(oldDir, newDir);
      if (!sameDir) {
        if (profileBusy.has(normKey(newDir))) return { ok: false, error: { code: 'BUSY' } };
        if (fs.existsSync(newDir)) return { ok: false, error: { code: 'ALREADY_EXISTS' } };
      }
      const oldShortcutPath = view.shortcutPath && fs.existsSync(view.shortcutPath) ? view.shortcutPath : '';
      // Stop only the proxy processes of the old profile folder before changing its files.
      if (process.platform === 'win32' && view.mode === 'proxy') {
        try {
          await stopProfileProxyProcesses(oldDir);
          if (view.port) await stopProxy({ port: view.port });
        } catch {
          /* best effort */
        }
      }
      const result = writeInstall(newDir, plan, { allowedRoot: parentDir });
      const launchPath = buildLaunchCommand(result.dir, plan.slug, mode);
      let shortcutPath = '';
      let shortcutFailed = false;
      if (oldShortcutPath && process.platform === 'win32') {
        const created = createShortcutForProfile({ modelId, slug: plan.slug, dir: result.dir, launchPath });
        if (created.ok) shortcutPath = created.path;
        else shortcutFailed = true;
      }
      if (sameDir) {
        // Remove files generated for the previous mode that the new plan no longer contains.
        const keep = new Set(plan.files.map((file) => file.name));
        const stale = new Set(['config.yaml', 'env', 'proxy.cmd', 'proxy.sh', 'cache_optimizer.py', 'README.txt']);
        for (const slug of new Set([view.slug, plan.slug].filter(Boolean))) {
          stale.add(`settings.${slug}.json`);
          stale.add(`launch-${slug}.cmd`);
          stale.add(`launch-${slug}.sh`);
        }
        for (const name of stale) {
          if (keep.has(name)) continue;
          try {
            fs.unlinkSync(path.join(result.dir, name));
          } catch {
            /* already absent or locked */
          }
        }
      }
      const oldShortcutRemovable =
        oldShortcutPath && (shortcutPath ? !samePath(oldShortcutPath, shortcutPath) : !sameDir);
      if (oldShortcutRemovable) {
        const tracked = readShortcutSafe(oldShortcutPath);
        if (tracked && typeof tracked.description === 'string' && tracked.description.includes('(TokenRouter Studio)')) {
          try {
            fs.unlinkSync(oldShortcutPath);
          } catch {
            /* best effort */
          }
        }
      }
      if (!sameDir) {
        try {
          fs.rmSync(oldDir, { recursive: true, force: true });
        } catch {
          /* the new profile is written; the old folder may stay behind */
        }
      }
      installedDirs.delete(oldDir);
      installedDirs.set(result.dir, launchPath);
      try {
        if (installRegistry) {
          if (!sameDir) installRegistry.removeInstall(oldDir);
          installRegistry.addInstall({
            dir: result.dir,
            launchPath,
            modelId,
            shortcutPath,
            mode,
            port: plan.proxyPort || 0,
            slug: plan.slug,
          });
        }
      } catch {
        /* registry is best-effort */
      }
      let depsOutcome = { ok: true, detection: detectTooling(), results: {} };
      try {
        depsOutcome = await installDependencies(event, mode);
      } catch {
        depsOutcome = { ok: false, detection: detectTooling(), results: { general: { status: 'failed', code: 'INSTALL_FAILED' } } };
      }
      return {
        ok: true,
        dir: result.dir,
        oldDir: sameDir ? '' : oldDir,
        moved: !sameDir,
        slug: plan.slug,
        displayName: plan.displayName,
        modelId,
        mode,
        proxyPort: plan.proxyPort || 0,
        launchPath,
        shortcutPath,
        shortcutFailed,
        files: plan.files.map((file) => ({ name: file.name, description: file.description, sensitive: Boolean(file.sensitive) })),
        deps: depsOutcome.results,
        tooling: depsOutcome.detection,
      };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'REBUILD_FAILED') } };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:testModel', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const { view } = ctx;
    if (!view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
    if (!isValidModelId(view.modelId) || (view.mode !== 'direct' && view.mode !== 'proxy')) {
      return { ok: false, error: { code: 'INVALID_PROFILE' } };
    }
    const secrets = secretsFor(view);
    try {
      return await testModelRequest({
        mode: view.mode,
        modelId: view.modelId,
        apiKey: secrets.apiKey,
        masterKey: secrets.masterKey,
        port: view.port,
        userAgent: 'TokenRouterStudio/' + app.getVersion(),
      });
    } catch {
      return { ok: false, error: { code: 'NETWORK' } };
    }
  });

  handle('cache:summary', () => {
    try {
      return { ok: true, cache: readCacheSummary({}) };
    } catch {
      return { ok: true, cache: { available: false } };
    }
  });

  // -------------------------------------------------------------------------
  // Диагностика компонентов (B5)
  // -------------------------------------------------------------------------

  handle('components:diagnose', () => {
    try {
      return { ok: true, diagnosis: diagnoseComponents({ homeDir: os.homedir() }) };
    } catch {
      return { ok: false, error: { code: 'DIAGNOSE_FAILED' } };
    }
  });

  handle('components:repair', async (event) => {
    if (repairInProgress) return { ok: false, error: { code: 'BUSY' } };
    repairInProgress = true;
    try {
      let before = null;
      try {
        before = diagnoseComponents({ homeDir: os.homedir() });
      } catch {
        before = null;
      }
      // A LiteLLM that is present but damaged (for example missing a2a-sdk)
      // is not re-detected as missing, so the reinstall has to be forced.
      const forceLitellm = Boolean(
        before &&
          before.litellm &&
          before.litellm.found &&
          Array.isArray(before.litellm.issues) &&
          before.litellm.issues.length > 0,
      );
      let depsOutcome;
      try {
        depsOutcome = await installDependencies(event, 'proxy', { forceLitellm });
      } catch {
        depsOutcome = {
          ok: false,
          detection: detectTooling(),
          results: { general: { status: 'failed', code: 'INSTALL_FAILED' } },
        };
      }
      let diagnosis = null;
      try {
        diagnosis = diagnoseComponents({ homeDir: os.homedir() });
      } catch {
        diagnosis = null;
      }
      return { ok: true, deps: depsOutcome.results, tooling: depsOutcome.detection, diagnosis };
    } catch {
      return { ok: false, error: { code: 'REPAIR_FAILED' } };
    } finally {
      repairInProgress = false;
    }
  });

  // -------------------------------------------------------------------------
  // О программе, обновления, диагностика (C1–C2)
  // -------------------------------------------------------------------------

  handle('app:about', () => ({
    ok: true,
    version: app.getVersion(),
    developer: APP_DEVELOPER,
    copyright: APP_COPYRIGHT,
    electron: process.versions.electron || '',
    chrome: process.versions.chrome || '',
    node: process.versions.node || '',
    platform: process.platform,
    osRelease: `${os.type()} ${os.release()}`,
    arch: process.arch,
    repoUrl: REPO_URL,
    releasesUrl: RELEASES_URL,
    issuesUrl: ISSUES_URL,
    isPackaged: app.isPackaged,
  }));

  handle('app:checkUpdates', async () => {
    try {
      return await checkForUpdates({ fetchImpl: globalThis.fetch, currentVersion: app.getVersion() });
    } catch {
      return { ok: false, error: 'Не удалось проверить обновления' };
    }
  });

  handle('app:diagnostics', (_event, clientInfo) => {
    try {
      const diagnosis = diagnoseComponents({ homeDir: os.homedir() });
      const lastError = sanitizeClientError(clientInfo && clientInfo.lastError);
      const text = buildDiagnostics({
        appVersion: app.getVersion(),
        platform: process.platform,
        osRelease: `${os.type()} ${os.release()}`,
        arch: process.arch,
        electronVersion: process.versions.electron || '',
        chromeVersion: process.versions.chrome || '',
        nodeVersion: process.versions.node || '',
        isPackaged: app.isPackaged,
        components: diagnosis,
        profileRoot: profileRootDir(),
        profileCount: registryInstalls().length,
        lastError,
        homeDir: os.homedir(),
      });
      return { ok: true, text };
    } catch {
      return { ok: false, error: { code: 'DIAGNOSTICS_FAILED' } };
    }
  });

  handle('app:uninstallPreview', () => {
    try {
      return { ok: true, plan: buildUninstallPlan() };
    } catch {
      return { ok: false, error: { code: 'UNINSTALL_FAILED' } };
    }
  });

  handle('app:uninstall', async (_event, payload) => {
    if (!payload || payload.confirm !== true) {
      return { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } };
    }
    if (uninstallInProgress) {
      return { ok: false, error: { code: 'UNINSTALL_FAILED' } };
    }
    uninstallInProgress = true;
    try {
      const plan = buildUninstallPlan();
      const removed = {
        profiles: [],
        shortcuts: [],
        claude: [],
        litellm: [],
        data: false,
        executable: false,
      };
      const failed = [];

      const shortcutsResult = removePaths(plan.shortcuts);
      removed.shortcuts = shortcutsResult.removed;
      failed.push(...shortcutsResult.failed);

      const profilesResult = removePaths(plan.profileDirs);
      removed.profiles = profilesResult.removed;
      failed.push(...profilesResult.failed);

      // Claude Code and LiteLLM (with their uv environment) are removed too, so
      // no traces of the tools the app relied on stay on the machine.
      const claudeResult = removePaths(plan.claudePaths);
      removed.claude = claudeResult.removed;
      failed.push(...claudeResult.failed);

      const litellmResult = removePaths(plan.litellmPaths);
      removed.litellm = litellmResult.removed;
      failed.push(...litellmResult.failed);

      // Drop parent folders (e.g. ~/.local) only when nothing else lives there.
      try {
        pruneEmptyDirs(plan.pruneDirs);
      } catch {
        /* best effort; the deferred cleanup repeats this after exit */
      }

      // Wipe the saved key and renderer storage before userData is removed.
      try {
        if (keyStore) keyStore.clear();
      } catch {
        /* best effort */
      }
      try {
        if (session.defaultSession) {
          await session.defaultSession.clearStorageData();
          await session.defaultSession.clearCache();
        }
      } catch {
        /* best effort */
      }

      const deferred = [];
      for (const leftover of failed) {
        if (plan.willExit && !deferred.includes(leftover)) deferred.push(leftover);
      }
      if (plan.userDataDir) deferred.push(plan.userDataDir);
      if (plan.executable) deferred.push(plan.executable);

      if (deferred.length > 0 && process.platform === 'win32') {
        const waitPids = [process.pid, process.ppid].filter((value) => Number.isInteger(value) && value > 0);
        try {
          spawnWindowsCleanup({
            targets: deferred,
            waitPids,
            spawn,
            stopProcesses: true,
            pruneDirs: plan.pruneDirs,
            localBinDir: plan.localBinDir,
          });
        } catch {
          uninstallInProgress = false;
          return { ok: false, error: { code: 'UNINSTALL_FAILED' } };
        }
        removed.data = Boolean(plan.userDataDir);
        removed.executable = Boolean(plan.executable);
        setTimeout(() => {
          app.quit();
        }, 700);
        return { ok: true, willExit: true, removed, failed: 0 };
      }

      uninstallInProgress = false;
      return { ok: true, willExit: false, removed, failed: failed.length };
    } catch {
      uninstallInProgress = false;
      return { ok: false, error: { code: 'UNINSTALL_FAILED' } };
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.enableSandbox();
  if (process.platform === 'win32') app.setAppUserModelId('com.tokenrouter.studio');
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: app.getVersion(),
    copyright: APP_COPYRIGHT,
  });

  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents);
  });

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    keyStore = createKeyStore({ userDataDir: app.getPath('userData'), safeStorage });
    installRegistry = createInstallRegistry({ userDataDir: app.getPath('userData') });
    allowedRoots.add(profileRootDir());

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [CSP],
        },
      });
    });
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.setDevicePermissionHandler(() => false);

    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
