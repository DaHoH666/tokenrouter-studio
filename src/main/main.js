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
  friendlyName,
  deriveMasterKey,
  PROXY_PORT_MIN,
  PROXY_PORT_MAX,
} = require('./installer');
const { createKeyStore } = require('./keyStore');
const { detectDependencies, ensureDependencies } = require('./deps');
const {
  createInstallRegistry,
  collectUninstallPlan,
  removePaths,
  pruneEmptyDirs,
  spawnWindowsCleanup,
} = require('./uninstaller');

const APP_NAME = 'TokenRouter Studio';
const APP_DEVELOPER = 'DaHoH666';
const APP_COPYRIGHT = '© 2026 DaHoH666';
const ALLOWED_EXTERNAL_HOSTS = new Set(['tokenrouter.com', 'www.tokenrouter.com']);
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
const tokenRouter = createTokenRouterClient();
const installedDirs = new Map(); // profileDir -> launchPath
const allowedRoots = new Set();

function profileRootDir() {
  return path.join(os.homedir(), '.tokenrouter', 'profiles');
}

function appDataRootDir() {
  return path.join(os.homedir(), '.tokenrouter');
}

function readShortcutSafe(lnkPath) {
  try {
    return shell.readShortcutLink(lnkPath);
  } catch {
    return null;
  }
}

function buildUninstallPlan() {
  let installs = [];
  try {
    installs = installRegistry ? installRegistry.listInstalls() : [];
  } catch {
    installs = [];
  }
  let desktopDir = '';
  try {
    desktopDir = app.getPath('desktop');
  } catch {
    desktopDir = '';
  }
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

async function installDependencies(event, mode) {
  return ensureDependencies({
    mode,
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
    if (resolved === dir || resolved.startsWith(dir + path.sep)) return true;
  }
  for (const root of allowedRoots) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return true;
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
        try {
          const desktop = app.getPath('desktop');
          const safeName = friendlyName(modelId).replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || plan.slug;
          const lnk = path.join(desktop, `Claude - ${safeName}.lnk`);
          const created = shell.writeShortcutLink(lnk, 'desktop', {
            target: process.env.ComSpec || 'cmd.exe',
            args: `/c "${launchPath}"`,
            cwd: result.dir,
            description: `Claude Code — ${modelId} (TokenRouter Studio)`,
            icon: process.execPath,
            iconIndex: 0,
          });
          if (created) shortcutPath = lnk;
        } catch {
          shortcutPath = '';
        }
      }

      try {
        if (installRegistry) {
          installRegistry.addInstall({ dir: result.dir, launchPath, modelId, shortcutPath });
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
    const resolved = path.resolve(String(launchPath || ''));
    const expected = installedDirs.get(path.dirname(resolved));
    if (!expected || path.resolve(expected) !== resolved) {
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
    try {
      const url = new URL(String(rawUrl));
      if (url.protocol !== 'https:' || !ALLOWED_EXTERNAL_HOSTS.has(url.hostname)) {
        return { ok: false, error: { code: 'NOT_ALLOWED' } };
      }
      await shell.openExternal(url.toString());
      return { ok: true };
    } catch {
      return { ok: false, error: { code: 'INVALID_URL' } };
    }
  });

  handle('clipboard:write', (_event, text) => {
    const value = typeof text === 'string' ? text.slice(0, 8192) : '';
    clipboard.writeText(value);
    return { ok: true };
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
