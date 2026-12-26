'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, session, clipboard } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { spawn } = require('node:child_process');

const {
  createTokenRouterClient,
  isValidKeyShape,
  isValidModelId,
} = require('./tokenrouter');
const { PROFILE_MANIFEST_NAME } = require('./profileManifest');
const {
  createInstallPlan,
  writeInstall,
  buildLaunchCommand,
  deriveMasterKey,
  proxyPortFor,
  resolveProfileSlug,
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
  isVerifiedProfileDir,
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
  verifyProfileProxyOwner,
  checkPortListening,
  tailLog,
  stopProfileProxyProcesses,
  startProxy,
  stopProxy,
  detectLogFailure,
} = require('./proxy');
const { inspectProfileTemplates, applyProfileTemplateUpdate } = require('./profileMaintenance');
const { buildProfileHealthReport, buildHealthArchive } = require('./profileHealth');
const {
  downloadVerifiedUpdate,
  pruneUpdateDirectory,
  hashFile,
  writeUpdateInstallScript,
  launchUpdateInstaller,
} = require('./updates');
const {
  readProfileSettings,
  readProfileSecrets,
  buildProfileView,
  applyApiKeyUpdate,
  shortcutFileName,
  shortcutWriteOperation,
  buildShortcutPayload,
  testModelRequest,
  readCacheSummary,
  cacheStateDir,
} = require('./profiles');

const SMOKE_TEST = process.env.TR_STUDIO_SMOKE === '1';
if (SMOKE_TEST) {
  const smokeData = path.join(os.tmpdir(), 'tr-studio-smoke-' + process.pid);
  app.setPath('userData', smokeData);
  process.on('exit', () => {
    try {
      fs.rmSync(smokeData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      /* best effort cleanup of the isolated smoke profile */
    }
  });
}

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
let lastUpdateCheck = null;
let downloadedUpdate = null;
let updateDownloadInFlight = false;
let updateInstalling = false;
const profileBusy = new Set();
const tokenRouter = createTokenRouterClient({ userAgent: 'TokenRouterStudio/' + app.getVersion() });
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

/**
 * Picks a proxy port for a model: the port already recorded for this model
 * when it is free, otherwise the deterministic port derived from the model id,
 * probing forward inside the profile range when another model already owns it
 * or another process is listening on it.
 */
async function chooseProxyPort(modelId, options = {}) {
  const isListening =
    typeof options.isPortListening === 'function' ? options.isPortListening : checkPortListening;
  const usedByOthers = new Set();
  let ownPort = 0;
  for (const entry of registryInstalls()) {
    if (!entry || !Number.isInteger(entry.port)) continue;
    if (entry.port < PROXY_PORT_MIN || entry.port > PROXY_PORT_MAX) continue;
    if (entry.modelId === modelId) {
      if (!ownPort) ownPort = entry.port;
    } else {
      usedByOthers.add(entry.port);
    }
  }
  if (ownPort && !usedByOthers.has(ownPort)) return ownPort;
  let candidate = proxyPortFor(modelId);
  const span = PROXY_PORT_MAX - PROXY_PORT_MIN + 1;
  for (let i = 0; i < span; i++) {
    if (!usedByOthers.has(candidate)) {
      let busy = false;
      try {
        busy = Boolean(await isListening(candidate));
      } catch {
        busy = false;
      }
      if (!busy) return candidate;
    }
    candidate = candidate >= PROXY_PORT_MAX ? PROXY_PORT_MIN : candidate + 1;
  }
  throw new Error('PORT_UNAVAILABLE');
}

function registryEntry(dir) {
  return findInstall(registryInstalls(), dir, process.platform);
}

function profileContext(rawDir) {
  const entry = registryEntry(rawDir);
  if (!entry) return null;
  const view = buildProfileView(entry, {});
  let verified = false;
  if (view.dirExists && view.dir) {
    try {
      verified = isVerifiedProfileDir(view.dir);
    } catch {
      verified = false;
    }
  }
  return { entry, view, verified };
}

/**
 * Guard for `profiles:*` handlers that read, run or rewrite files inside the
 * profile folder: the folder must exist and look like a real TokenRouter profile.
 */
function requireVerifiedProfile(ctx) {
  if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
  if (!ctx.view.dirExists) return { ok: false, error: { code: 'NOT_FOUND' } };
  if (!ctx.verified) return { ok: false, error: { code: 'UNVERIFIED_PROFILE' } };
  return null;
}

function profileMaintenanceFor(view) {
  try {
    const secrets = readProfileSecrets(view.dir, readProfileSettings(view.dir));
    return inspectProfileTemplates({
      dir: view.dir,
      view,
      secrets,
      cacheOptimizerSource: view.mode === 'proxy' ? readCacheOptimizerSource() : undefined,
      appVersion: app.getVersion(),
    });
  } catch {
    return {
      status: 'unavailable',
      templateVersion: 0,
      currentTemplate: null,
      appVersion: '',
      canUpdate: false,
      requiresModifiedConsent: false,
      counts: { current: 0, outdated: 0, modified: 0, missing: 0, unsafe: 0 },
      files: [],
      revision: '',
    };
  }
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

const SHORTCUT_MARKER = '(TokenRouter Studio)';

function shortcutDescription(modelId) {
  return `Claude Code — ${modelId} ${SHORTCUT_MARKER}`;
}

/**
 * A desktop shortcut file name may only be reused when the file does not exist
 * yet or when it already is a TokenRouter Studio shortcut for the same model.
 * Foreign files and shortcuts of other models are never overwritten.
 */
function shortcutNameTaken(lnkPath, modelId) {
  if (!fs.existsSync(lnkPath)) return false;
  const existing = readShortcutSafe(lnkPath);
  if (!existing || typeof existing.description !== 'string') return true;
  if (!existing.description.includes(SHORTCUT_MARKER)) return true;
  return existing.description !== shortcutDescription(modelId);
}

/**
 * Creates or replaces the desktop shortcut of a profile. When the default file
 * name is taken by a foreign file or another model, a slug-qualified name is
 * used instead. An existing shortcut is only ever replaced after the check
 * confirmed it belongs to this model; a missing one is created with the
 * 'create' operation, because 'replace' fails when the .lnk does not exist.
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
    let lnk = path.join(desktop, shortcutFileName(modelId, slug));
    if (shortcutNameTaken(lnk, modelId)) {
      lnk = path.join(desktop, shortcutFileName(modelId, slug, { alternate: true }));
      if (shortcutNameTaken(lnk, modelId)) return { ok: false, code: 'SHORTCUT_FAILED' };
    }
    const created = shell.writeShortcutLink(lnk, shortcutWriteOperation(fs.existsSync(lnk)), payload);
    if (!created) return { ok: false, code: 'SHORTCUT_FAILED' };
    return { ok: true, path: lnk };
  } catch {
    return { ok: false, code: 'SHORTCUT_FAILED' };
  }
}

/**
 * True when `file` is a regular (non-symlink) file directly inside `dir`,
 * with both paths resolved to their real on-disk location.
 */
function isRegularFileInside(dir, file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const realDir = fs.realpathSync.native(path.resolve(dir));
    const realFile = fs.realpathSync.native(path.resolve(file));
    return samePath(path.dirname(realFile), realDir);
  } catch {
    return false;
  }
}

/**
 * Launcher path for a registry entry, derived from the verified profile folder
 * and its slug — a recorded `launchPath` is never trusted on its own. When the
 * registry records a path, it must point to that same derived launcher.
 */
function registryLaunchPath(entry) {
  if (!entry || typeof entry.dir !== 'string' || !entry.dir) return '';
  let dir;
  try {
    dir = path.resolve(entry.dir);
  } catch {
    return '';
  }
  if (!isVerifiedProfileDir(dir)) return '';
  const view = buildProfileView(entry, {});
  if (!view.launchPath) return '';
  let resolved;
  try {
    resolved = path.resolve(view.launchPath);
  } catch {
    return '';
  }
  if (!samePath(path.dirname(resolved), dir)) return '';
  if (!/^launch-[a-z0-9][a-z0-9-]{0,47}\.(?:cmd|sh)$/i.test(path.basename(resolved))) return '';
  if (!isRegularFileInside(dir, resolved)) return '';
  if (typeof entry.launchPath === 'string' && entry.launchPath) {
    let recorded;
    try {
      recorded = path.resolve(entry.launchPath);
    } catch {
      return '';
    }
    if (!samePath(recorded, resolved)) return '';
  }
  return resolved;
}

/**
 * Registry-based launch authorization: only the launcher derived for a verified
 * profile in the app's registry (or one installed in this session) may be run.
 */
function authorizeLaunch(launchPath) {
  if (typeof launchPath !== 'string' || !launchPath.trim()) return '';
  if (/^[\\/]{2}[?.][\\/]/.test(launchPath.trim()) || /[\u0000-\u001f\u007f]/.test(launchPath)) return '';
  let resolved;
  try {
    resolved = path.resolve(launchPath);
  } catch {
    return '';
  }
  for (const [dir, known] of installedDirs) {
    if (samePath(known, resolved) && isVerifiedProfileDir(dir) && isRegularFileInside(dir, resolved)) {
      return resolved;
    }
  }
  for (const entry of registryInstalls()) {
    const recorded = registryLaunchPath(entry);
    if (recorded && samePath(recorded, resolved)) return recorded;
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
  let installedByApp = { claude: false, uv: false, litellm: false };
  try {
    installs = installRegistry ? installRegistry.listInstalls() : [];
    installedByApp = installRegistry ? installRegistry.getInstalledByApp() : installedByApp;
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
    installedByApp,
    isPackaged: app.isPackaged,
    portableExe: process.env.PORTABLE_EXECUTABLE_FILE || '',
    readShortcut: readShortcutSafe,
    listFiles: (dir) => fs.readdirSync(dir),
    exists: (target) => fs.existsSync(target),
  });
}

async function buildHealthReportForContext(ctx) {
  const { view } = ctx;
  const maintenance = profileMaintenanceFor(view);
  let components = null;
  try {
    components = diagnoseComponents({ homeDir: os.homedir() });
  } catch {
    components = null;
  }
  let proxy = null;
  let logFailure = '';
  if (view.mode === 'proxy' && view.port) {
    try {
      const secrets = secretsFor(view);
      proxy = await diagnoseProxyStatus({
        port: view.port,
        masterKey: secrets.masterKey || '',
        profileDir: view.dir,
      });
    } catch {
      proxy = null;
    }
    try {
      const tail = tailLog(view.dir, { maxLines: 120 });
      logFailure = detectLogFailure(tail.text || '');
    } catch {
      logFailure = '';
    }
  }
  return buildProfileHealthReport({
    appVersion: app.getVersion(),
    profile: view,
    maintenance,
    components,
    proxy,
    logFailure,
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

// One dependency installation at a time: concurrent installers would fight
// over the shared tool folders (uv / LiteLLM stop + reinstall).
let depsInstallInFlight = false;

async function installDependencies(event, mode, extra = {}) {
  if (depsInstallInFlight) {
    throw new Error('BUSY');
  }
  depsInstallInFlight = true;
  try {
    const outcome = await ensureDependencies({
      mode,
      ...extra,
      onProgress: (progress) => sendDepsProgress(event, progress),
    });
    // Remember which tools the app installed itself so the uninstaller never
    // removes Claude Code / uv / LiteLLM installations that existed before.
    try {
      const results = outcome && outcome.results;
      for (const component of ['claude', 'uv', 'litellm']) {
        if (results && results[component] && results[component].status === 'installed' && installRegistry) {
          installRegistry.markInstalledByApp(component);
        }
      }
    } catch {
      /* provenance is best-effort; the uninstaller stays conservative without it */
    }
    return outcome;
  } finally {
    depsInstallInFlight = false;
  }
}

function readCacheOptimizerSource() {
  try {
    const file = path.join(app.getAppPath(), 'resources', 'cache_optimizer.py');
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Resolves a renderer-supplied folder path for shell.openPath. Only existing
 * directories inside an installed profile folder, a verified registered profile
 * or a user-approved root folder are allowed; files are never opened.
 */
function resolveAllowedDir(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, code: 'NOT_ALLOWED' };
  const trimmed = targetPath.trim();
  if (/^[\\/]{2}[?.][\\/]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, code: 'NOT_ALLOWED' };
  }
  let resolved;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return { ok: false, code: 'NOT_ALLOWED' };
  }
  let canonical;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    return { ok: false, code: 'NOT_FOUND' };
  }
  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch {
    return { ok: false, code: 'NOT_FOUND' };
  }
  if (!stat.isDirectory()) return { ok: false, code: 'NOT_ALLOWED' };
  const candidates = [];
  for (const dir of installedDirs.keys()) candidates.push(dir);
  for (const entry of registryInstalls()) {
    if (entry && typeof entry.dir === 'string' && entry.dir && isVerifiedProfileDir(entry.dir)) {
      candidates.push(entry.dir);
    }
  }
  for (const root of allowedRoots) candidates.push(root);
  for (const dir of candidates) {
    let canonicalDir = '';
    try {
      canonicalDir = fs.realpathSync.native(path.resolve(dir));
    } catch {
      canonicalDir = '';
    }
    if (!canonicalDir) continue;
    if (samePath(canonical, canonicalDir) || isInsideDir(canonical, canonicalDir)) {
      return { ok: true, path: canonical };
    }
  }
  return { ok: false, code: 'NOT_ALLOWED' };
}

/**
 * Confirmation tokens bind a destructive action to the exact plan the user was
 * shown. Preview handlers store the hash of the canonical target list and
 * return an opaque token; confirm handlers rebuild the plan, recompute the
 * hash and reject with PLAN_CHANGED when the targets are no longer identical.
 */
const PLAN_TOKEN_TTL_MS = 10 * 60 * 1000;
const planTokens = new Map(); // scope -> { token, hash, createdAt }

function targetListHash(targets) {
  const normalized = Array.from(
    new Set(
      (Array.isArray(targets) ? targets : [])
        .filter((value) => typeof value === 'string' && value.trim() !== '')
        .map((value) => {
          try {
            return normKey(value);
          } catch {
            return value;
          }
        }),
    ),
  ).sort();
  return crypto.createHash('sha256').update(normalized.join('\n'), 'utf8').digest('hex');
}

function prunePlanTokens(now) {
  for (const [scope, issued] of planTokens) {
    if (now - issued.createdAt > PLAN_TOKEN_TTL_MS) planTokens.delete(scope);
  }
}

function issuePlanToken(scope, hash) {
  const now = Date.now();
  prunePlanTokens(now);
  const token = crypto.randomBytes(16).toString('hex');
  planTokens.set(scope, { token, hash, createdAt: now });
  return token;
}

function verifyPlanToken(scope, payload, currentHash) {
  const issued = planTokens.get(scope);
  if (!issued || Date.now() - issued.createdAt > PLAN_TOKEN_TTL_MS) return { ok: false, code: 'PLAN_CHANGED' };
  const supplied = payload && typeof payload.planToken === 'string' ? payload.planToken : '';
  if (!supplied) return { ok: false, code: 'PLAN_CHANGED' };
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(issued.token, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, code: 'PLAN_CHANGED' };
  if (issued.hash !== currentHash) return { ok: false, code: 'PLAN_CHANGED' };
  return { ok: true };
}

function profileDeleteScope(entry) {
  return `profile-delete:${normKey(entry.dir)}`;
}

function profileRemovalTargets(plan) {
  return [
    plan.allowed ? 'allowed' : 'blocked',
    plan.dirExists ? 'dir-exists' : '',
    plan.shortcutExists ? 'shortcut-exists' : '',
    plan.nothingToDelete ? 'nothing' : '',
    plan.dir,
    plan.dirPath,
    plan.shortcut,
    plan.shortcutPath,
  ];
}

function uninstallPlanTargets(plan) {
  return [
    ...(plan.profileDirs || []),
    ...(plan.shortcuts || []),
    ...(plan.claudePaths || []),
    ...(plan.litellmPaths || []),
    ...(plan.pruneDirs || []),
    plan.localBinDir,
    plan.userDataDir,
    plan.executable,
    plan.willExit ? 'exit' : '',
  ];
}

/**
 * Formats the target list for the native confirmation dialog so the user sees
 * the actual paths, not just counts.
 */
function formatDialogTargets(targets, limit = 15) {
  const list = (Array.isArray(targets) ? targets : []).filter((value) => typeof value === 'string' && value);
  const shown = list.slice(0, limit).map((value) => `• ${value}`);
  if (list.length > limit) shown.push(`• … и ещё ${list.length - limit}`);
  return shown.join('\n');
}

/**
 * Extra confirmation in the main process for destructive actions, independent
 * of the renderer dialogs. Returns true only when the user picks the confirm
 * button (the cancel button is the default).
 */
async function confirmDestructive({ title, message, detail, confirmLabel }) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  try {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: [confirmLabel || 'Удалить', 'Отмена'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: title || APP_NAME,
      message: message || '',
      detail: detail || '',
    });
    return Boolean(result && result.response === 0);
  } catch {
    return false;
  }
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

  if (SMOKE_TEST) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const result = await mainWindow.webContents.executeJavaScript(
            '(async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); for (let i = 0; i < 40; i += 1) { if (document.getElementById("app-version").textContent.includes("TokenRouter Studio " + ' + JSON.stringify(app.getVersion()) + ')) break; await wait(100); } const info = await window.studio.getInfo(); const profiles = await window.studio.listProfiles(); const about = await window.studio.getAbout(); const ids = ["profile-update-dialog", "health-dialog", "update-download", "update-install"]; document.getElementById("nav-profiles").click(); let card = null; for (let i = 0; i < 30 && !card; i += 1) { card = document.querySelector(".profile-card"); if (!card) await wait(100); } const dir = card ? card.dataset.dir : ""; const preview = dir ? await window.studio.profileUpdatePreview(dir) : null; const health = dir ? await window.studio.profileHealth(dir) : null; let healthUiOk = false; const healthButton = card ? card.querySelector("button[data-action=health]") : null; if (healthButton) healthButton.click(); for (let i = 0; i < 80; i += 1) { const dlg = document.getElementById("health-dialog"); if (dlg && dlg.open && dlg.querySelectorAll(".health-item").length >= 2 && !dlg.textContent.includes("Проверяю…")) { healthUiOk = true; break; } await wait(100); } const healthDialog = document.getElementById("health-dialog"); if (healthDialog && healthDialog.open) document.getElementById("health-close").click(); let updateUiOk = false; let updatedStatus = ""; let updateDebug = ""; const oldCards = Array.from(document.querySelectorAll(".profile-card")); const oldCard = oldCards.find((c) => c.dataset.dir.endsWith("smoke-outdated")); const oldDir = oldCard ? oldCard.dataset.dir : ""; updateDebug = oldCards.length + "|" + oldDir + "|"; if (oldDir) { const before = await window.studio.profileUpdatePreview(oldDir); updateDebug += before && before.ok ? before.report.status + "|" : "ERR|"; } const updateButton = oldCard ? oldCard.querySelector("button[data-action=update]") : null; updateDebug += updateButton ? "btn|" : "nobtn|"; if (updateButton) { updateButton.click(); let dialogReady = false; for (let i = 0; i < 80; i += 1) { const ud = document.getElementById("profile-update-dialog"); if (ud && ud.open && ud.querySelectorAll(".profile-update-item").length >= 1) { dialogReady = true; break; } await wait(100); } updateDebug += dialogReady ? "open|" : "noopen|"; if (dialogReady) { const submitBtn = document.getElementById("profile-update-submit"); updateDebug += submitBtn && !submitBtn.disabled ? "submit|" : "disabled|"; if (submitBtn && !submitBtn.disabled) { submitBtn.click(); for (let i = 0; i < 100; i += 1) { await wait(100); const check = await window.studio.profileUpdatePreview(oldDir); if (check && check.ok && check.report.status === "current") { updatedStatus = check.report.status; const ud = document.getElementById("profile-update-dialog"); if (!ud || !ud.open) updateUiOk = true; break; } } const ud2 = document.getElementById("profile-update-dialog"); updateDebug += ud2 ? (ud2.open ? "stillopen|" : "closed|") : "gone|"; updateDebug += (document.getElementById("profile-update-error-text").textContent || "").slice(0, 120); } } } return { ok: Boolean(info && info.ok && profiles && profiles.ok && about && about.ok && card && preview && preview.ok && preview.report.status === "current" && !preview.planToken && health && health.ok && health.report && health.report.checks.some((c) => c.id === "files" && c.state === "ok") && healthUiOk && updateUiOk), healthUiOk, updateUiOk, updatedStatus, version: info && info.version, screens: document.querySelectorAll("[data-screen]").length, studioMethods: Object.keys(window.studio).length, newControls: ids.every((id) => Boolean(document.getElementById(id))), rendererBound: Array.isArray(profiles && profiles.profiles), nodeExposed: typeof window.require !== "undefined" || typeof window.process !== "undefined", title: document.title, profileCard: Boolean(card), cacheLine: Boolean(card && card.querySelector(".profile-cache")), maintenanceBadge: Boolean(card && card.querySelector(".profile-maintenance")), previewStatus: preview && preview.report ? preview.report.status : "", healthOverall: health && health.report ? health.report.overall : "", healthChecks: health && health.report ? health.report.checks.length : 0 }; })()',
            true,
          );
          process.stdout.write('\n__TR_STUDIO_SMOKE__' + JSON.stringify(result) + '\n');
          app.exit(result && result.ok && !result.nodeExposed ? 0 : 1);
        } catch (error) {
          process.stderr.write('SMOKE_EXCEPTION ' + String(error && error.message ? error.message : error) + '\\n');
          app.exit(1);
        }
      }, 500);
    });
  }
  mainWindow.loadFile(INDEX_FILE);

  mainWindow.once('ready-to-show', () => {
    if (!SMOKE_TEST) mainWindow.show();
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
    let cleared = false;
    try {
      cleared = keyStore.clear() === true;
    } catch {
      cleared = false;
    }
    return cleared ? { ok: true } : { ok: false, error: { code: 'CLEAR_FAILED' } };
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
      appVersion: app.getVersion(),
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
      // The readable slug is lossy ("a/b-c" and "a-b/c" collide): reuse it only
      // for a free folder or a verified profile of this same model, otherwise
      // fall back to the deterministic hash-qualified slug.
      const slug = resolveProfileSlug(baseDir, modelId);
      if (!slug) {
        return { ok: false, error: { code: 'ALREADY_EXISTS' } };
      }
      const bypassPermissions = data.bypassPermissions === true;
      const plan = createInstallPlan({
        modelId,
        apiKey,
        mode,
        masterKey,
        slug,
        bypassPermissions,
        cacheOptimizerSource: mode === 'proxy' ? readCacheOptimizerSource() : undefined,
        appVersion: app.getVersion(),
        port: mode === 'proxy' ? await chooseProxyPort(modelId) : undefined,
      });
      const profileDir = path.join(baseDir, plan.slug);
      // Never clobber a folder that is not already a TokenRouter profile for
      // this exact model (e.g. a slug collision between two different models).
      if (fs.existsSync(profileDir)) {
        let lstat = null;
        try {
          lstat = fs.lstatSync(profileDir);
        } catch {
          lstat = null;
        }
        const disk =
          lstat && !lstat.isSymbolicLink() ? readProfileSettings(profileDir, {}) : { hasSettings: false, modelId: '' };
        if (
          !lstat ||
          lstat.isSymbolicLink() ||
          !disk.hasSettings ||
          disk.modelId !== modelId ||
          !isVerifiedProfileDir(profileDir, { expectedModelId: modelId })
        ) {
          return { ok: false, error: { code: 'ALREADY_EXISTS' } };
        }
      }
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
      } catch (error) {
        depsOutcome = {
          ok: false,
          detection: detectTooling(),
          results: { general: { status: 'failed', code: knownErrorCode(error, 'INSTALL_FAILED') } },
        };
      }

      return {
        ok: true,
        dir: result.dir,
        slug: plan.slug,
        displayName: plan.displayName,
        // Echo the effective options so the renderer reports what was actually
        // installed, even if the user flipped a control while the install ran.
        mode,
        bypassPermissions,
        proxyPort: plan.proxyPort,
        launchPath,
        shortcutPath,
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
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
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'INSTALL_FAILED') } };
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
    const allowed = resolveAllowedDir(target);
    if (!allowed.ok) return { ok: false, error: { code: allowed.code } };
    try {
      const message = await shell.openPath(allowed.path);
      return message ? { ok: false, error: { code: 'OPEN_FAILED' } } : { ok: true };
    } catch {
      return { ok: false, error: { code: 'OPEN_FAILED' } };
    }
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
    let cache = { available: false };
    try {
      cache = readCacheSummary({});
    } catch {
      cache = { available: false };
    }
    const rawProfiles = registryInstalls()
      .filter((entry) => entry && typeof entry.dir === 'string' && entry.dir)
      .map((entry) => buildProfileView(entry, {}))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ru'));
    const profiles = rawProfiles.map((view) => {
      const maintenance = view.dirExists ? profileMaintenanceFor(view) : { status: 'unavailable', canUpdate: false };
      const profileCache =
        view.profileId && cache.available && cache.byProfile && cache.byProfile[view.profileId]
          ? { available: true, ...cache.byProfile[view.profileId] }
          : { available: false };
      return { ...view, maintenance, cache: profileCache };
    });
    const overview = { ...cache };
    delete overview.byProfile;
    return { ok: true, profiles, cache: overview, profileRoot: profileRootDir(), cacheDir: cacheStateDir({}) };
  });

  handle('profiles:launch', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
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
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const { view } = ctx;
    if (!isValidModelId(view.modelId) || !view.launchPath || !view.launchExists) {
      return { ok: false, error: { code: 'NOT_FOUND' } };
    }
    const launchPath = authorizeLaunch(view.launchPath);
    if (!launchPath) return { ok: false, error: { code: 'NOT_ALLOWED' } };
    const created = createShortcutForProfile({
      modelId: view.modelId,
      slug: view.slug,
      dir: view.dir,
      launchPath,
    });
    if (!created.ok) return { ok: false, error: { code: created.code || 'SHORTCUT_FAILED' } };
    try {
      if (installRegistry) {
        installRegistry.addInstall({
          dir: view.dir,
          launchPath,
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
      const planToken = plan.allowed
        ? issuePlanToken(profileDeleteScope(entry), targetListHash(profileRemovalTargets(plan)))
        : '';
      return {
        ok: true,
        plan,
        planToken,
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
      // The user must confirm exactly the targets shown in the preview dialog.
      const scope = profileDeleteScope(entry);
      const tokenCheck = verifyPlanToken(scope, data, targetListHash(profileRemovalTargets(plan)));
      if (!tokenCheck.ok) return { ok: false, error: { code: tokenCheck.code } };
      const confirmed = await confirmDestructive({
        title: 'Удаление профиля',
        message: `Удалить профиль «${ctx.view.displayName}» без возможности восстановления?`,
        detail: plan.nothingToDelete
          ? 'Файлов на диске нет — будет удалена только запись о профиле из списка приложения.'
          : `Будут удалены папка ${plan.dirPath || plan.dir}${
              plan.shortcut ? ` и ярлык ${plan.shortcutPath || plan.shortcut}` : ''
            }.`,
        confirmLabel: 'Удалить профиль',
      });
      if (!confirmed) return { ok: false, error: { code: 'CANCELLED' } };
      planTokens.delete(scope);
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
    if (view.dirExists && !ctx.verified) return { ok: false, error: { code: 'UNVERIFIED_PROFILE' } };
    if (view.mode !== 'proxy' || !view.port) return { ok: false, error: { code: 'NOT_PROXY' } };
    const secrets = secretsFor(view);
    try {
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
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
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      if (!secrets.masterKey) return { ok: false, error: { code: 'KEY_MISSING' } };
      const before = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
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
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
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
    if (view.dirExists && !ctx.verified) return { ok: false, error: { code: 'UNVERIFIED_PROFILE' } };
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      await stopProfileProxyProcesses(view.dir);
      const stopped = await stopProxy({ port: view.port });
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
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
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const secrets = secretsFor(view);
      if (!secrets.masterKey) return { ok: false, error: { code: 'KEY_MISSING' } };
      await stopProfileProxyProcesses(view.dir);
      const stopped = await stopProxy({ port: view.port });
      if (stopped.ok && !stopped.stopped) {
        const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
        const log = tailLog(view.dir, { maxLines: 40 });
        return { ok: false, error: { code: 'PORT_IN_USE' }, status, log: log.text, logExists: log.exists };
      }
      const started = await startProxy({ profileDir: view.dir, port: view.port });
      const log = tailLog(view.dir, { maxLines: 40 });
      if (!started.ok) {
        return { ok: false, error: { code: started.code || 'PROXY_START_FAILED' }, log: log.text, logExists: log.exists };
      }
      const status = await diagnoseProxyStatus({ port: view.port, masterKey: secrets.masterKey, profileDir: view.dir });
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
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const { view } = ctx;
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const outcome = applyApiKeyUpdate({
        profileDir: view.dir,
        apiKey,
        meta: {
          modelId: view.modelId,
          mode: view.mode,
          slug: view.slug,
          bypassPermissions: view.bypassPermissions,
          port: view.port,
          appVersion: app.getVersion(),
        },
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
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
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

  handle('profiles:health', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    try {
      const report = await buildHealthReportForContext(ctx);
      return { ok: true, report };
    } catch {
      return { ok: false, error: { code: 'HEALTH_FAILED' } };
    }
  });

  handle('profiles:exportHealth', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    try {
      const report = await buildHealthReportForContext(ctx);
      const diagnosis = diagnoseComponents({ homeDir: os.homedir() });
      const diagnosticsText = buildDiagnostics({
        appVersion: app.getVersion(),
        platform: process.platform,
        osRelease: os.type() + ' ' + os.release(),
        arch: process.arch,
        electronVersion: process.versions.electron || '',
        chromeVersion: process.versions.chrome || '',
        nodeVersion: process.versions.node || '',
        isPackaged: app.isPackaged,
        components: diagnosis,
        profileRoot: profileRootDir(),
        profileCount: registryInstalls().length,
        homeDir: os.homedir(),
      });
      const proxyLog = ctx.view.mode === 'proxy' ? tailLog(ctx.view.dir, { maxLines: 200 }).text || '' : '';
      const archive = buildHealthArchive({ report, diagnosticsText, proxyLog });
      const stamp = report.generatedAt.replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      const safeSlug = String(ctx.view.slug || 'profile').replace(/[^a-z0-9-]/gi, '') || 'profile';
      const options = {
        title: 'Сохранить отчёт о здоровье профиля',
        defaultPath: path.join(app.getPath('documents'), 'TokenRouter-Studio-' + safeSlug + '-' + stamp + '.zip'),
        filters: [{ name: 'ZIP-архив с отчётом', extensions: ['zip'] }],
      };
      const picked =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showSaveDialog(mainWindow, options)
          : await dialog.showSaveDialog(options);
      if (!picked || picked.canceled || typeof picked.filePath !== 'string' || !picked.filePath) {
        return { ok: true, canceled: true };
      }
      await fs.promises.writeFile(picked.filePath, archive, { mode: 0o600 });
      return { ok: true, canceled: false, path: picked.filePath, bytes: archive.length };
    } catch {
      return { ok: false, error: { code: 'EXPORT_FAILED' } };
    }
  });

  handle('profiles:updatePreview', (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const key = normKey(ctx.view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    const report = profileMaintenanceFor(ctx.view);
    if (!report.canUpdate || !report.revision) return { ok: true, report, planToken: '' };
    const planToken = issuePlanToken('profile-update:' + key, report.revision);
    return { ok: true, report, planToken };
  });

  handle('profiles:updateFiles', async (_event, payload) => {
    const data = payload || {};
    if (data.confirm !== true) return { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } };
    const ctx = profileContext(data.dir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const key = normKey(ctx.view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    try {
      const report = profileMaintenanceFor(ctx.view);
      const scope = 'profile-update:' + key;
      const tokenCheck = verifyPlanToken(scope, data, report.revision || '');
      if (!tokenCheck.ok || !report.canUpdate) return { ok: false, error: { code: 'PLAN_CHANGED' } };
      if (report.requiresModifiedConsent && data.allowModified !== true) {
        return { ok: false, error: { code: 'MODIFIED_FILES' } };
      }
      const secrets = secretsFor(ctx.view);
      if (!isValidKeyShape(secrets.apiKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
      const touchesRuntime =
        ctx.view.mode === 'proxy' &&
        report.files.some(
          (file) =>
            file.state !== 'current' &&
            ['config.yaml', 'env', 'proxy.cmd', 'proxy.sh', 'cache_optimizer.py'].includes(file.name),
        );
      let proxyStopped = false;
      if (touchesRuntime && process.platform === 'win32') {
        try {
          const stopTree = await stopProfileProxyProcesses(ctx.view.dir);
          const stopWait = ctx.view.port ? await stopProxy({ port: ctx.view.port }) : { ok: true, stopped: true };
          proxyStopped = Boolean(stopTree && stopTree.stopped && stopWait && stopWait.stopped);
        } catch {
          proxyStopped = false;
        }
      }
      const outcome = applyProfileTemplateUpdate({
        dir: ctx.view.dir,
        view: ctx.view,
        secrets,
        revision: report.revision,
        cacheOptimizerSource: ctx.view.mode === 'proxy' ? readCacheOptimizerSource() : undefined,
        appVersion: app.getVersion(),
        allowModified: data.allowModified === true,
      });
      planTokens.delete(scope);
      const changed = Array.isArray(outcome.changed) ? outcome.changed : [];
      return {
        ok: true,
        alreadyCurrent: Boolean(outcome.alreadyCurrent),
        changed: changed.filter((name) => name !== PROFILE_MANIFEST_NAME),
        manifestUpdated: changed.includes(PROFILE_MANIFEST_NAME),
        backupDir: typeof outcome.backupDir === 'string' ? outcome.backupDir : '',
        proxyStopped,
        templateVersion: outcome.templateVersion,
      };
    } catch (error) {
      if (SMOKE_TEST) process.stderr.write('UPDATE_FILES_ERROR ' + String(error && error.stack ? error.stack : error) + '\n');
      return {
        ok: false,
        error: { code: error && /^[A-Z_]+$/.test(String(error.message)) ? error.message : 'UPDATE_FAILED' },
      };
    } finally {
      profileBusy.delete(key);
    }
  });

  handle('profiles:rebuild', async (event, payload) => {
    const data = payload || {};
    if (data.confirm !== true) return { ok: false, error: { code: 'CONFIRMATION_REQUIRED' } };
    const modelId = typeof data.modelId === 'string' ? data.modelId : '';
    if (!isValidModelId(modelId)) return { ok: false, error: { code: 'INVALID_MODEL' } };
    const ctx = profileContext(data.dir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const { entry, view } = ctx;
    const mode = data.mode === undefined ? view.mode : data.mode;
    if (!['direct', 'proxy'].includes(mode)) return { ok: false, error: { code: 'INVALID_MODE' } };
    const key = normKey(view.dir);
    if (profileBusy.has(key)) return { ok: false, error: { code: 'BUSY' } };
    profileBusy.add(key);
    let reservedKey = '';
    try {
      const removal = collectProfileRemovalPlan(entry, removalOptions());
      if (!removal.allowed) return { ok: false, error: { code: removal.reason || 'UNSAFE_PATH' } };
      const secrets = secretsFor(view);
      if (!isValidKeyShape(secrets.apiKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
      const masterKey = mode === 'proxy' ? deriveMasterKey(secrets.apiKey, modelId) : undefined;
      const oldDir = path.resolve(view.dir);
      const parentDir = path.dirname(oldDir);
      const slug = resolveProfileSlug(parentDir, modelId);
      if (!slug) return { ok: false, error: { code: 'ALREADY_EXISTS' } };
      const plan = createInstallPlan({
        modelId,
        apiKey: secrets.apiKey,
        mode,
        masterKey,
        slug,
        bypassPermissions: view.bypassPermissions === true,
        cacheOptimizerSource: mode === 'proxy' ? readCacheOptimizerSource() : undefined,
        appVersion: app.getVersion(),
        port: mode === 'proxy' ? await chooseProxyPort(modelId) : undefined,
      });
      const newDir = path.join(parentDir, plan.slug);
      const sameDir = samePath(oldDir, newDir);
      if (!sameDir) {
        // Reserve the destination folder before the confirmation dialog so a
        // concurrent delete/rebuild/edit of that folder is rejected as BUSY
        // instead of racing with the swap and registry update below.
        reservedKey = normKey(newDir);
        if (profileBusy.has(reservedKey)) return { ok: false, error: { code: 'BUSY' } };
        profileBusy.add(reservedKey);
        if (fs.existsSync(newDir)) return { ok: false, error: { code: 'ALREADY_EXISTS' } };
      }
      const confirmed = await confirmDestructive({
        title: 'Пересборка профиля',
        message: `Пересобрать профиль «${view.displayName}» под модель ${plan.displayName}?`,
        detail: `Файлы профиля в папке ${view.dir} будут заменены. API-ключ профиля сохраняется.`,
        confirmLabel: 'Пересобрать',
      });
      if (!confirmed) return { ok: false, error: { code: 'CANCELLED' } };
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
      } catch (error) {
        depsOutcome = {
          ok: false,
          detection: detectTooling(),
          results: { general: { status: 'failed', code: knownErrorCode(error, 'INSTALL_FAILED') } },
        };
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
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
        files: plan.files.map((file) => ({ name: file.name, description: file.description, sensitive: Boolean(file.sensitive) })),
        deps: depsOutcome.results,
        tooling: depsOutcome.detection,
      };
    } catch (error) {
      return { ok: false, error: { code: knownErrorCode(error, 'REBUILD_FAILED') } };
    } finally {
      if (reservedKey) profileBusy.delete(reservedKey);
      profileBusy.delete(key);
    }
  });

  handle('profiles:testModel', async (_event, rawDir) => {
    const ctx = profileContext(rawDir);
    if (!ctx) return { ok: false, error: { code: 'INVALID_PROFILE' } };
    const bad = requireVerifiedProfile(ctx);
    if (bad) return bad;
    const { view } = ctx;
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
        profileDir: view.dir,
        verifyOwner: verifyProfileProxyOwner,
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
      } catch (error) {
        depsOutcome = {
          ok: false,
          detection: detectTooling(),
          results: { general: { status: 'failed', code: knownErrorCode(error, 'INSTALL_FAILED') } },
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
      const result = await checkForUpdates({ fetchImpl: globalThis.fetch, currentVersion: app.getVersion() });
      lastUpdateCheck = result && result.ok ? result : null;
      return result;
    } catch {
      lastUpdateCheck = null;
      return { ok: false, error: 'Не удалось проверить обновления' };
    }
  });

  function sendUpdateProgress(event, payload) {
    try {
      if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('updates:progress', payload);
    } catch {
      /* окно могло закрыться во время загрузки */
    }
  }

  handle('app:downloadUpdate', async (event) => {
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    if (updateDownloadInFlight || updateInstalling) return { ok: false, error: { code: 'BUSY' } };
    const offer = lastUpdateCheck;
    if (!offer || !offer.hasUpdate || !offer.asset) return { ok: false, error: { code: 'NO_UPDATE' } };
    const asset = offer.asset;
    updateDownloadInFlight = true;
    try {
      const updatesDir = path.join(app.getPath('userData'), 'updates');
      const result = await downloadVerifiedUpdate({
        url: asset.url,
        expectedSha256: asset.sha256,
        expectedSize: asset.size,
        destinationDir: updatesDir,
        fileName: asset.name,
        fetchImpl: globalThis.fetch,
        userAgent: 'TokenRouterStudio/' + app.getVersion(),
        onProgress: (progress) => sendUpdateProgress(event, progress),
      });
      downloadedUpdate = {
        version: offer.latest,
        name: asset.name,
        path: result.path,
        sha256: result.sha256,
        size: result.size,
      };
      try {
        pruneUpdateDirectory(updatesDir, asset.name);
      } catch {
        /* старая загрузка не должна ломать только что проверенную */
      }
      return {
        ok: true,
        version: offer.latest,
        fileName: asset.name,
        size: result.size,
        sha256: result.sha256,
        canInstall: app.isPackaged && process.platform === 'win32',
      };
    } catch (error) {
      const code = error && /^[A-Z_]+$/.test(String(error.code || error.message)) ? String(error.code || error.message) : 'UPDATE_DOWNLOAD_FAILED';
      return { ok: false, error: { code } };
    } finally {
      updateDownloadInFlight = false;
    }
  });

  handle('app:installUpdate', async () => {
    if (process.platform !== 'win32') return { ok: false, error: { code: 'UNSUPPORTED' } };
    if (!app.isPackaged) return { ok: false, error: { code: 'NOT_PACKAGED' } };
    if (updateDownloadInFlight || updateInstalling) return { ok: false, error: { code: 'BUSY' } };
    const ready = downloadedUpdate;
    if (!ready) return { ok: false, error: { code: 'NO_UPDATE' } };
    try {
      const updatesDir = path.resolve(app.getPath('userData'), 'updates');
      const source = path.resolve(ready.path);
      if (path.dirname(source) !== updatesDir || path.basename(source) !== ready.name || !fs.existsSync(source)) {
        return { ok: false, error: { code: 'NOT_FOUND' } };
      }
      const actual = await hashFile(source);
      if (actual.sha256 !== ready.sha256 || actual.size !== ready.size) {
        try {
          fs.rmSync(source, { force: true });
        } catch {
          /* повреждённый файл всё равно нельзя запускать */
        }
        downloadedUpdate = null;
        return { ok: false, error: { code: 'CHECKSUM_MISMATCH' } };
      }
      const targetSource = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
      const target = path.resolve(String(targetSource || ''));
      let targetStat = null;
      try {
        targetStat = fs.lstatSync(target);
      } catch {
        targetStat = null;
      }
      if (
        !targetStat ||
        !targetStat.isFile() ||
        targetStat.isSymbolicLink() ||
        path.extname(target).toLowerCase() !== '.exe' ||
        source.toLowerCase() === target.toLowerCase()
      ) {
        return { ok: false, error: { code: 'INVALID_DESTINATION' } };
      }
      const scriptPath = writeUpdateInstallScript({
        oldPid: process.pid,
        sourcePath: source,
        targetPath: target,
        logPath: path.join(app.getPath('userData'), 'update.log'),
        scriptDir: updatesDir,
      });
      const launched = launchUpdateInstaller({ scriptPath, env: process.env });
      if (!launched.ok) {
        try {
          fs.rmSync(scriptPath, { force: true });
        } catch {
          /* ignore */
        }
        return { ok: false, error: { code: 'SPAWN_FAILED' } };
      }
      updateInstalling = true;
      setTimeout(() => app.quit(), 900);
      return { ok: true, restarting: true, version: ready.version };
    } catch (error) {
      const code = error && /^[A-Z_]+$/.test(String(error.code || error.message)) ? String(error.code || error.message) : 'UPDATE_INSTALL_FAILED';
      return { ok: false, error: { code } };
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
      const plan = buildUninstallPlan();
      const planToken = issuePlanToken('uninstall', targetListHash(uninstallPlanTargets(plan)));
      return { ok: true, plan, planToken };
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
      // Only the exact plan shown in the preview dialog may be executed.
      const tokenCheck = verifyPlanToken('uninstall', payload, targetListHash(uninstallPlanTargets(plan)));
      if (!tokenCheck.ok) {
        uninstallInProgress = false;
        return { ok: false, error: { code: tokenCheck.code } };
      }
      const externalTools = [];
      if (plan.claudePaths.length > 0) externalTools.push('Claude Code');
      if (plan.litellmPaths.length > 0) externalTools.push('LiteLLM и окружение uv');
      const toolsNote =
        externalTools.length > 0
          ? `${externalTools.join(', ')} (установлены приложением)`
          : 'только то, что установило приложение (посторонние Claude Code, uv и LiteLLM не затрагиваются)';
      const targetLines = formatDialogTargets([
        ...plan.profileDirs,
        ...plan.shortcuts,
        ...plan.claudePaths,
        ...plan.litellmPaths,
        ...plan.pruneDirs,
        plan.localBinDir,
        plan.userDataDir,
        plan.executable,
      ]);
      const confirmed = await confirmDestructive({
        title: 'Удаление TokenRouter Studio',
        message: 'Удалить TokenRouter Studio и связанные данные?',
        detail: `Будут удалены профили Claude Code (${plan.profileDirs.length}) вместе с сохранёнными ключами, ярлыки (${plan.shortcuts.length}), данные приложения, а также ${toolsNote}. Отменить это действие нельзя.${
          targetLines ? `\n\n${targetLines}` : ''
        }`,
        confirmLabel: 'Удалить всё',
      });
      if (!confirmed) {
        uninstallInProgress = false;
        return { ok: false, error: { code: 'CANCELLED' } };
      }
      planTokens.delete('uninstall');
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

      // Claude Code and LiteLLM (with their uv environment) are removed only
      // when the app installed them itself (see plan.claudePaths / litellmPaths).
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
    if (SMOKE_TEST) {
      try {
        const fixtureRoot = path.join(app.getPath('userData'), 'profiles');
        allowedRoots.add(fixtureRoot);
        const fixtureModel = 'deepseek/smoke-fixture';
        const fixtureKey = 'sk-smoke-fixture-0123456789abcdef01234567';
        const plan = createInstallPlan({
          modelId: fixtureModel,
          apiKey: fixtureKey,
          mode: 'proxy',
          masterKey: deriveMasterKey(fixtureKey, fixtureModel),
          slug: 'smoke-fixture',
          port: 4898,
          bypassPermissions: false,
          cacheOptimizerSource: readCacheOptimizerSource(),
          appVersion: app.getVersion(),
        });
        const written = writeInstall(path.join(fixtureRoot, plan.slug), plan, { allowedRoot: fixtureRoot });
        installRegistry.addInstall({
          dir: written.dir,
          launchPath: buildLaunchCommand(written.dir, plan.slug, 'proxy'),
          modelId: fixtureModel,
          shortcutPath: '',
          mode: 'proxy',
          port: 4898,
          slug: plan.slug,
        });
        // A second fixture has one untouched generated file from an older template.
        const oldModel = 'deepseek/smoke-outdated';
        const oldPlan = createInstallPlan({
          modelId: oldModel,
          apiKey: fixtureKey,
          mode: 'proxy',
          masterKey: deriveMasterKey(fixtureKey, oldModel),
          slug: 'smoke-outdated',
          port: 4899,
          bypassPermissions: false,
          cacheOptimizerSource: readCacheOptimizerSource(),
          appVersion: app.getVersion(),
        });
        const oldWritten = writeInstall(path.join(fixtureRoot, oldPlan.slug), oldPlan, { allowedRoot: fixtureRoot });
        const oldReadme = '# README from an older template\n';
        fs.writeFileSync(path.join(oldWritten.dir, 'README.txt'), oldReadme, 'utf8');
        const oldManifestPath = path.join(oldWritten.dir, PROFILE_MANIFEST_NAME);
        const oldManifest = JSON.parse(fs.readFileSync(oldManifestPath, 'utf8'));
        oldManifest.templateVersion = 1;
        oldManifest.files['README.txt'] = crypto.createHash('sha256').update(oldReadme, 'utf8').digest('hex');
        fs.writeFileSync(oldManifestPath, JSON.stringify(oldManifest, null, 2) + '\n', 'utf8');
        installRegistry.addInstall({
          dir: oldWritten.dir,
          launchPath: buildLaunchCommand(oldWritten.dir, oldPlan.slug, 'proxy'),
          modelId: oldModel,
          shortcutPath: '',
          mode: 'proxy',
          port: 4899,
          slug: oldPlan.slug,
        });
      } catch (error) {
        process.stderr.write('SMOKE_FIXTURE_FAILED ' + String(error && error.message ? error.message : error) + '\n');
      }
    }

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
