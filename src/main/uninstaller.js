'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHORTCUT_MARKER = '(TokenRouter Studio)';
const REGISTRY_VERSION = 1;
const REGISTRY_FILE = 'installations.json';

function normCase(value, platform) {
  const text = String(value);
  return platform === 'win32' ? text.toLowerCase() : text;
}

function isSameOrInside(parent, child, platform = process.platform) {
  if (!parent || !child) return false;
  const p = normCase(path.resolve(parent), platform);
  const c = normCase(path.resolve(child), platform);
  if (p === c) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

function pathDepth(target) {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  return resolved
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean).length;
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Returns true when `target` is safe to delete: not a drive root, deep enough,
 * never the home directory or one of its ancestors, and never a protected path
 * (or an ancestor of one) such as the parent of userData.
 */
function isSafeRemovalTarget(target, options = {}) {
  const { homeDir = '', platform = process.platform, protectedPaths = [], minDepth = 2 } = options;
  if (typeof target !== 'string' || target.trim() === '') return false;
  if (hasControlChars(target)) return false;
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) return false;
  if (pathDepth(resolved) < minDepth) return false;
  if (homeDir) {
    // Equal to home or an ancestor of home.
    if (isSameOrInside(resolved, homeDir, platform)) return false;
  }
  for (const guarded of protectedPaths) {
    if (!guarded) continue;
    // Target equals or contains a protected path.
    if (isSameOrInside(resolved, guarded, platform)) return false;
  }
  return true;
}

function sanitizeEntryMeta(entry) {
  const mode = entry && (entry.mode === 'direct' || entry.mode === 'proxy') ? entry.mode : '';
  const port =
    entry && Number.isInteger(entry.port) && entry.port >= 1024 && entry.port <= 65535 ? entry.port : 0;
  const slug =
    entry && typeof entry.slug === 'string' && /^[a-z0-9-]{1,48}$/.test(entry.slug) ? entry.slug : '';
  return { mode, port, slug };
}

function sanitizeRegistry(raw) {
  const result = { version: REGISTRY_VERSION, installs: [] };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.installs)) return result;
  for (const entry of raw.installs) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.dir !== 'string' || entry.dir.trim() === '') continue;
    result.installs.push({
      dir: entry.dir,
      launchPath: typeof entry.launchPath === 'string' ? entry.launchPath : '',
      modelId: typeof entry.modelId === 'string' ? entry.modelId : '',
      shortcutPath: typeof entry.shortcutPath === 'string' ? entry.shortcutPath : '',
      ...sanitizeEntryMeta(entry),
    });
  }
  return result;
}

/**
 * Persistent record of profiles and shortcuts created by the app. Stored in
 * userData so custom install folders can be cleaned up later.
 */
function createInstallRegistry({ userDataDir }) {
  const file = path.join(userDataDir, REGISTRY_FILE);

  function load() {
    try {
      return sanitizeRegistry(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      return { version: REGISTRY_VERSION, installs: [] };
    }
  }

  function save(data) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function addInstall(entry) {
    if (!entry || typeof entry.dir !== 'string' || entry.dir.trim() === '') return false;
    try {
      const data = load();
      const dir = path.resolve(entry.dir);
      const installs = data.installs.filter(
        (item) => normCase(path.resolve(item.dir), process.platform) !== normCase(dir, process.platform),
      );
      installs.push({
        dir,
        launchPath: typeof entry.launchPath === 'string' ? entry.launchPath : '',
        modelId: typeof entry.modelId === 'string' ? entry.modelId : '',
        shortcutPath: typeof entry.shortcutPath === 'string' ? entry.shortcutPath : '',
        ...sanitizeEntryMeta(entry),
      });
      save({ version: REGISTRY_VERSION, installs });
      return true;
    } catch {
      return false;
    }
  }

  function removeInstall(dir) {
    if (typeof dir !== 'string' || dir.trim() === '') return false;
    try {
      const data = load();
      const key = normCase(path.resolve(dir), process.platform);
      const installs = data.installs.filter(
        (item) => normCase(path.resolve(item.dir), process.platform) !== key,
      );
      if (installs.length === data.installs.length) return false;
      save({ version: REGISTRY_VERSION, installs });
      return true;
    } catch {
      return false;
    }
  }

  function listInstalls() {
    return load().installs;
  }

  return { file, load, addInstall, removeInstall, listInstalls };
}

function findInstall(installs, dir, platform = process.platform) {
  if (!Array.isArray(installs) || typeof dir !== 'string' || !dir.trim()) return null;
  let key;
  try {
    key = normCase(path.resolve(dir), platform);
  } catch {
    return null;
  }
  for (const entry of installs) {
    if (!entry || typeof entry.dir !== 'string' || !entry.dir.trim()) continue;
    try {
      if (normCase(path.resolve(entry.dir), platform) === key) return entry;
    } catch {
      /* ignore malformed entry */
    }
  }
  return null;
}

/**
 * План удаления одного профиля (B1): только его папка и его ярлык на рабочем
 * столе. Папка проверяется теми же правилами безопасности, что и при полном
 * удалении; ярлык удаляется, только если он лежит на рабочем столе и несёт
 * маркер TokenRouter Studio.
 */
function collectProfileRemovalPlan(entry, options = {}) {
  const {
    homeDir = '',
    platform = process.platform,
    userDataDir = '',
    defaultDataDir = '',
    desktopDir = '',
    readShortcut,
    exists = fs.existsSync,
  } = options;
  const empty = {
    allowed: false,
    reason: '',
    dir: '',
    dirPath: '',
    dirExists: false,
    shortcut: '',
    shortcutPath: '',
    shortcutExists: false,
    nothingToDelete: false,
  };
  if (!entry || typeof entry !== 'object' || typeof entry.dir !== 'string' || !entry.dir.trim()) {
    return { ...empty, reason: 'INVALID_PROFILE' };
  }
  if (hasControlChars(entry.dir)) return { ...empty, reason: 'UNSAFE_PATH' };
  const dirPath = path.resolve(entry.dir);
  const protectedPaths = [];
  if (userDataDir) protectedPaths.push(path.dirname(path.resolve(userDataDir)));
  if (defaultDataDir) protectedPaths.push(path.resolve(defaultDataDir));
  const forbiddenSubtrees = [];
  if (homeDir) {
    const home = path.resolve(homeDir);
    forbiddenSubtrees.push(path.join(home, '.claude'), path.join(home, '.local'));
  }
  const notInForbidden = (candidate) =>
    forbiddenSubtrees.every((subtree) => !isSameOrInside(subtree, candidate, platform));
  const safeExists = (target) => {
    try {
      return Boolean(exists(target));
    } catch {
      return false;
    }
  };
  if (
    !notInForbidden(dirPath) ||
    !isSafeRemovalTarget(dirPath, { homeDir, platform, protectedPaths })
  ) {
    return { ...empty, dirPath, reason: 'UNSAFE_PATH' };
  }
  const dirExists = safeExists(dirPath);

  const shortcutPath = typeof entry.shortcutPath === 'string' ? entry.shortcutPath : '';
  let shortcutExists = safeExists(shortcutPath);
  let shortcut = '';
  let shortcutSafe = false;
  if (
    platform === 'win32' &&
    shortcutPath &&
    /\.lnk$/i.test(shortcutPath) &&
    !hasControlChars(shortcutPath) &&
    desktopDir
  ) {
    const lnkResolved = path.resolve(shortcutPath);
    shortcutSafe = isSameOrInside(desktopDir, lnkResolved, platform);
    // The shortcut must be a direct child of the desktop folder.
    if (shortcutSafe) {
      shortcutSafe = normCase(path.dirname(lnkResolved), platform) === normCase(path.resolve(desktopDir), platform);
    }
    if (shortcutSafe && shortcutExists && typeof readShortcut === 'function') {
      let tracked = null;
      try {
        tracked = readShortcut(lnkResolved);
      } catch {
        tracked = null;
      }
      if (tracked && typeof tracked.description === 'string' && tracked.description.includes(SHORTCUT_MARKER)) {
        shortcut = lnkResolved;
      }
    }
  }
  const nothingToDelete = !dirExists && !shortcut;
  return {
    allowed: true,
    reason: '',
    dir: dirExists ? dirPath : '',
    dirPath,
    dirExists,
    shortcut,
    shortcutPath,
    shortcutExists,
    nothingToDelete,
  };
}

/**
 * Extracts the profile folder a legacy shortcut launches from its arguments
 * (`cmd.exe /c "<profile>\launch.cmd"`).
 */
function parseLaunchDirFromShortcut(shortcut, platform = process.platform) {
  if (!shortcut || typeof shortcut.args !== 'string') return '';
  const match = /"([^"]+\.(?:cmd|bat))"/i.exec(shortcut.args) || /(\S+\.(?:cmd|bat))/i.exec(shortcut.args);
  if (!match) return '';
  const resolver = platform === 'win32' ? path.win32 : path.posix;
  return resolver.dirname(resolver.resolve(match[1]));
}

/**
 * Finds shortcuts on the desktop that were created by TokenRouter Studio.
 * Identification relies on the description marker written at install time.
 */
function findManagedShortcuts({ desktopDir, readShortcut, listFiles, platform = process.platform } = {}) {
  if (platform !== 'win32' || !desktopDir || typeof readShortcut !== 'function') return [];
  let entries = [];
  try {
    entries = listFiles ? listFiles(desktopDir) : fs.readdirSync(desktopDir);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const found = [];
  for (const name of entries) {
    if (typeof name !== 'string' || !/\.lnk$/i.test(name)) continue;
    const lnkPath = path.join(desktopDir, name);
    let shortcut;
    try {
      shortcut = readShortcut(lnkPath);
    } catch {
      continue;
    }
    if (!shortcut || typeof shortcut !== 'object') continue;
    if (typeof shortcut.description !== 'string' || !shortcut.description.includes(SHORTCUT_MARKER)) continue;
    found.push({ path: lnkPath, launchDir: parseLaunchDirFromShortcut(shortcut, platform) });
  }
  return found;
}

function dedupePaths(paths, platform, removeNested) {
  const seen = new Set();
  const unique = [];
  for (const item of paths) {
    const resolved = path.resolve(item);
    const key = normCase(resolved, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolved);
  }
  if (!removeNested) return unique;
  const sorted = unique.slice().sort((a, b) => pathDepth(a) - pathDepth(b));
  const kept = [];
  for (const candidate of sorted) {
    if (kept.some((parent) => isSameOrInside(parent, candidate, platform))) continue;
    kept.push(candidate);
  }
  return kept;
}

const UV_PYTHON_PATTERN = /^cpython-3\.13(?:[.-]|$)/i;
const UV_BOOKKEEPING = new Set(['.gitignore', '.lock', '.temp']);

function listDirSafe(dir, listFiles) {
  try {
    const reader = typeof listFiles === 'function' ? listFiles : (target) => fs.readdirSync(target);
    const entries = reader(dir);
    return Array.isArray(entries) ? entries.filter((name) => typeof name === 'string') : null;
  } catch {
    return null;
  }
}

/**
 * True when `%APPDATA%\uv` holds only what the app's own uv + LiteLLM install
 * produced (the litellm tool, Python 3.13 runtimes and uv bookkeeping files).
 * In that case the whole uv data folder can be removed without touching other
 * uv tools the user may have installed.
 */
function uvLayoutIsOnlyOurs({ uvDir, toolsDir, pythonDir, listFiles }) {
  const top = listDirSafe(uvDir, listFiles);
  if (!top) return false;
  if (!top.every((name) => UV_BOOKKEEPING.has(name) || name === 'tools' || name === 'python')) return false;
  if (top.includes('tools')) {
    const tools = listDirSafe(toolsDir, listFiles);
    if (!tools) return false;
    if (!tools.every((name) => UV_BOOKKEEPING.has(name) || name === 'litellm')) return false;
  }
  if (top.includes('python')) {
    const pythons = listDirSafe(pythonDir, listFiles);
    if (!pythons) return false;
    if (!pythons.every((name) => UV_BOOKKEEPING.has(name) || UV_PYTHON_PATTERN.test(name))) return false;
  }
  return true;
}

/**
 * Explicit paths for Claude Code, LiteLLM and their uv environment. These are
 * generated here (never taken from the renderer or a registry) and filtered
 * again for existence and safety by `collectUninstallPlan`.
 */
function collectToolPaths({ homeDir, platform, appDataDir, localAppDataDir, listFiles }) {
  const claude = [];
  const litellm = [];
  if (!homeDir) return { claude, litellm };
  const win = platform === 'win32';
  const home = path.resolve(homeDir);
  const localBin = path.join(home, '.local', 'bin');

  claude.push(
    path.join(home, '.claude'),
    path.join(home, '.claude.json'),
    win ? path.join(localBin, 'claude.exe') : path.join(localBin, 'claude'),
    path.join(home, '.local', 'share', 'claude'),
    path.join(home, '.local', 'state', 'claude'),
    path.join(home, '.cache', 'claude'),
  );
  if (win && localAppDataDir) {
    claude.push(path.join(path.resolve(localAppDataDir), 'claude-cli-nodejs'));
  }

  const binNames = win
    ? ['litellm.exe', 'litellm-proxy.exe', 'lite.exe', 'uv.exe', 'uvx.exe']
    : ['litellm', 'litellm-proxy', 'lite', 'uv', 'uvx'];
  for (const name of binNames) litellm.push(path.join(localBin, name));
  litellm.push(path.join(home, '.local', 'state', 'litellm-ds-cache'));

  if (win) {
    if (appDataDir) {
      const appData = path.resolve(appDataDir);
      const uvDir = path.join(appData, 'uv');
      const toolsDir = path.join(uvDir, 'tools');
      const pythonDir = path.join(uvDir, 'python');
      if (typeof listFiles === 'function' && uvLayoutIsOnlyOurs({ uvDir, toolsDir, pythonDir, listFiles })) {
        litellm.push(uvDir);
      } else {
        litellm.push(path.join(toolsDir, 'litellm'));
        const pythons = listDirSafe(pythonDir, listFiles) || [];
        for (const name of pythons) {
          if (UV_PYTHON_PATTERN.test(name)) litellm.push(path.join(pythonDir, name));
        }
      }
    }
    if (localAppDataDir) {
      litellm.push(path.join(path.resolve(localAppDataDir), 'uv', 'cache'));
    }
  } else {
    litellm.push(
      path.join(home, '.local', 'share', 'uv', 'tools', 'litellm'),
      path.join(home, '.cache', 'uv'),
    );
  }

  // Existence is checked by the caller after the safety filters, so tests can
  // inspect the candidate list.
  return {
    claude: dedupePaths(claude, platform, true),
    litellm: dedupePaths(litellm, platform, true),
  };
}

/**
 * Builds the list of everything to delete on uninstall:
 * profile folders (default + custom), desktop shortcuts, Claude Code itself
 * (`~/.claude`, `~/.claude.json`, binary and caches), LiteLLM with its uv
 * environment, and — for packaged builds — the userData folder and the
 * portable executable.
 */
function collectUninstallPlan(options = {}) {
  const {
    homeDir = '',
    platform = process.platform,
    userDataDir = '',
    defaultDataDir = '',
    desktopDir = '',
    installs = [],
    isPackaged = false,
    portableExe = '',
    readShortcut,
    listFiles,
    exists = fs.existsSync,
  } = options;
  let { appDataDir = '', localAppDataDir = '' } = options;
  if (platform === 'win32' && homeDir) {
    const home = path.resolve(homeDir);
    if (!appDataDir) appDataDir = path.join(home, 'AppData', 'Roaming');
    if (!localAppDataDir) localAppDataDir = path.join(home, 'AppData', 'Local');
  }

  const protectedPaths = [];
  const forbiddenSubtrees = [];
  if (homeDir) {
    forbiddenSubtrees.push(path.join(homeDir, '.claude'), path.join(homeDir, '.local'));
  }
  if (userDataDir) {
    protectedPaths.push(path.dirname(path.resolve(userDataDir)));
  }
  const safeOptions = { homeDir, platform, protectedPaths };
  const notInForbidden = (candidate) =>
    forbiddenSubtrees.every((subtree) => !isSameOrInside(subtree, candidate, platform));
  const existsSafe = (target) => {
    try {
      return Boolean(exists(target));
    } catch {
      return false;
    }
  };

  const profileCandidates = [];
  if (defaultDataDir) profileCandidates.push(defaultDataDir);

  const shortcutCandidates = [];
  const managed = findManagedShortcuts({ desktopDir, readShortcut, listFiles, platform });
  for (const item of managed) {
    shortcutCandidates.push(item.path);
    if (item.launchDir) profileCandidates.push(item.launchDir);
  }

  for (const entry of Array.isArray(installs) ? installs : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.dir === 'string' && entry.dir) profileCandidates.push(entry.dir);
    if (
      typeof entry.shortcutPath === 'string' &&
      /\.lnk$/i.test(entry.shortcutPath) &&
      typeof readShortcut === 'function'
    ) {
      // Only trust a tracked shortcut if it still carries our marker.
      let tracked;
      try {
        tracked = readShortcut(entry.shortcutPath);
      } catch {
        tracked = null;
      }
      if (tracked && typeof tracked.description === 'string' && tracked.description.includes(SHORTCUT_MARKER)) {
        shortcutCandidates.push(entry.shortcutPath);
      }
    }
  }

  const profileDirs = dedupePaths(
    profileCandidates.filter(
      (candidate) =>
        notInForbidden(candidate) && isSafeRemovalTarget(candidate, safeOptions) && existsSafe(candidate),
    ),
    platform,
    true,
  );

  const shortcuts = dedupePaths(
    shortcutCandidates.filter(
      (candidate) =>
        typeof candidate === 'string' &&
        /\.lnk$/i.test(candidate) &&
        notInForbidden(candidate) &&
        isSafeRemovalTarget(candidate, safeOptions) &&
        existsSafe(candidate),
    ),
    platform,
    false,
  );

  const rawTools = collectToolPaths({
    homeDir,
    platform,
    appDataDir,
    localAppDataDir,
    listFiles,
  });
  const toolRoots = [homeDir, appDataDir, localAppDataDir].filter(Boolean).map((item) => path.resolve(item));
  const isSafeToolTarget = (candidate) => {
    if (!existsSafe(candidate)) return false;
    if (!isSafeRemovalTarget(candidate, safeOptions)) return false;
    const resolved = path.resolve(candidate);
    return toolRoots.some(
      (root) =>
        isSameOrInside(root, resolved, platform) &&
        normCase(root, platform) !== normCase(resolved, platform),
    );
  };
  const claudePaths = dedupePaths(rawTools.claude.filter(isSafeToolTarget), platform, true);
  const litellmPaths = dedupePaths(rawTools.litellm.filter(isSafeToolTarget), platform, true);

  const pruneCandidates = [];
  let localBinDir = '';
  if (homeDir) {
    const home = path.resolve(homeDir);
    localBinDir = path.join(home, '.local', 'bin');
    pruneCandidates.push(
      localBinDir,
      path.join(home, '.local', 'share'),
      path.join(home, '.local', 'state'),
      path.join(home, '.local'),
      path.join(home, '.cache'),
    );
  }
  if (platform === 'win32' && localAppDataDir) {
    pruneCandidates.push(path.join(path.resolve(localAppDataDir), 'uv'));
  }
  const pruneDirs = dedupePaths(
    pruneCandidates.filter(
      (candidate) =>
        existsSafe(candidate) &&
        isSafeRemovalTarget(candidate, safeOptions) &&
        toolRoots.some((root) => isSameOrInside(root, candidate, platform)),
    ),
    platform,
    false,
  ).sort((a, b) => pathDepth(b) - pathDepth(a));

  let dataDir = '';
  if (isPackaged && userDataDir) {
    const resolved = path.resolve(userDataDir);
    if (existsSafe(resolved) && notInForbidden(resolved) && isSafeRemovalTarget(resolved, safeOptions)) {
      dataDir = resolved;
    }
  }

  let executable = '';
  if (isPackaged && portableExe) {
    const resolved = path.resolve(String(portableExe));
    if (
      /\.exe$/i.test(resolved) &&
      existsSafe(resolved) &&
      notInForbidden(resolved) &&
      isSafeRemovalTarget(resolved, { ...safeOptions, minDepth: 1 })
    ) {
      executable = resolved;
    }
  }

  return {
    profileDirs,
    shortcuts,
    claudePaths,
    litellmPaths,
    pruneDirs,
    localBinDir,
    userDataDir: dataDir,
    executable,
    willExit: Boolean(dataDir || executable),
  };
}

/**
 * Deletes files and folders one by one, collecting what was removed and what
 * could not be removed (for a deferred retry after the app exits).
 */
function removePaths(targets, options = {}) {
  const { rm = (target) => fs.rmSync(target, { recursive: true, force: true }), exists = fs.existsSync } = options;
  const removed = [];
  const failed = [];
  for (const target of Array.isArray(targets) ? targets : []) {
    if (typeof target !== 'string' || !target) continue;
    try {
      if (!exists(target)) continue;
      rm(target);
      if (exists(target)) failed.push(target);
      else removed.push(target);
    } catch {
      failed.push(target);
    }
  }
  return { removed, failed };
}

/**
 * Removes directories from `dirs` only when they are empty, deepest first.
 * Used after deleting tool files to remove now-empty parents such as
 * `~/.local/bin` or `~/.local` without touching anything else the user keeps.
 */
function pruneEmptyDirs(dirs, options = {}) {
  const {
    readdir = (dir) => fs.readdirSync(dir),
    rmdir = (dir) => fs.rmdirSync(dir),
    exists = fs.existsSync,
  } = options;
  const ordered = dedupePaths(
    (Array.isArray(dirs) ? dirs : []).filter((dir) => typeof dir === 'string' && dir.trim() !== ''),
    process.platform,
    false,
  ).sort((a, b) => pathDepth(b) - pathDepth(a));
  const removed = [];
  for (const dir of ordered) {
    try {
      if (!exists(dir)) continue;
      if (readdir(dir).length > 0) continue;
      rmdir(dir);
      removed.push(dir);
    } catch {
      /* keep non-empty or locked directories */
    }
  }
  return removed;
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * PowerShell script that waits for the given PIDs to exit and then deletes the
 * targets with retries (the running EXE and userData are locked until exit).
 * Optionally stops processes running from inside the targets (Claude Code,
 * LiteLLM), removes now-empty parent folders, and drops the `~/.local\bin`
 * entry from the user PATH once that folder is gone.
 */
function buildWindowsCleanupScript(options = {}) {
  const {
    targets = [],
    waitPids = [],
    waitMs = 20000,
    retries = 80,
    retryDelayMs = 250,
    stopProcesses = false,
    pruneDirs = [],
    localBinDir = '',
  } = options;
  const safeTargets = Array.from(new Set((targets || []).filter((t) => typeof t === 'string' && t.length > 0)));
  const pids = (waitPids || []).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
  const safePruneDirs = Array.from(
    new Set((Array.isArray(pruneDirs) ? pruneDirs : []).filter((dir) => typeof dir === 'string' && dir.length > 0)),
  );
  const lines = ["$ErrorActionPreference = 'SilentlyContinue'", '$waitIds = @()'];

  if (pids.length > 0) {
    lines.push(
      `$waitIds = @(${pids.join(', ')})`,
      `$deadline = (Get-Date).AddMilliseconds(${Math.max(1000, Number(waitMs) || 20000)})`,
      'while ((Get-Date) -lt $deadline) {',
      '  $alive = $false',
      '  foreach ($procId in $waitIds) {',
      '    if (Get-Process -Id $procId -ErrorAction SilentlyContinue) { $alive = $true }',
      '  }',
      '  if (-not $alive) { break }',
      '  Start-Sleep -Milliseconds 200',
      '}',
    );
  }

  lines.push('$targets = @(', ...safeTargets.map((target) => `  ${quotePowerShell(target)}`), ')');

  if (stopProcesses) {
    lines.push(
      '$stopTargets = @($targets | ForEach-Object { $_.TrimEnd(\'\\\').ToLowerInvariant() })',
      'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {',
      '  $exe = $_.ExecutablePath',
      '  if (-not $exe) { return }',
      '  if ($_.ProcessId -eq $PID -or $waitIds -contains $_.ProcessId) { return }',
      '  $exeLower = $exe.ToLowerInvariant()',
      '  foreach ($stopTarget in $stopTargets) {',
      '    if ($exeLower -eq $stopTarget -or $exeLower.StartsWith($stopTarget + \'\\\')) {',
      '      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
      '      break',
      '    }',
      '  }',
      '}',
    );
  }

  lines.push(
    'function Remove-Target([string]$target) {',
    '  if (-not (Test-Path -LiteralPath $target)) { return }',
    '  $item = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue',
    '  if ($item -and $item.PSIsContainer) {',
    '    try { [System.IO.Directory]::Delete($target, $true) }',
    '    catch { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }',
    '  } else {',
    '    try {',
    '      [System.IO.File]::SetAttributes($target, [System.IO.FileAttributes]::Normal)',
    '      [System.IO.File]::Delete($target)',
    '    } catch { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }',
    '  }',
    '}',
    'Start-Sleep -Milliseconds 300',
    `$retries = ${Math.max(1, Math.floor(Number(retries) || 80))}`,
    'foreach ($target in $targets) {',
    '  for ($i = 0; $i -lt $retries; $i++) {',
    '    if (-not (Test-Path -LiteralPath $target)) { break }',
    '    Remove-Target $target',
    '    if (-not (Test-Path -LiteralPath $target)) { break }',
    `    Start-Sleep -Milliseconds ${Math.max(50, Math.floor(Number(retryDelayMs) || 250))}`,
    '  }',
    '}',
  );

  if (safePruneDirs.length > 0) {
    lines.push(
      '$pruneDirs = @(',
      ...safePruneDirs.map((dir) => `  ${quotePowerShell(dir)}`),
      ')',
      'foreach ($dir in $pruneDirs) {',
      '  if (-not (Test-Path -LiteralPath $dir)) { continue }',
      '  $item = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue',
      '  if (-not $item -or -not $item.PSIsContainer) { continue }',
      '  $children = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)',
      '  if ($children.Count -eq 0) {',
      '    try { [System.IO.Directory]::Delete($dir, $false) } catch {}',
      '  }',
      '}',
    );
  }

  if (typeof localBinDir === 'string' && localBinDir.length > 0) {
    lines.push(
      `$localBin = ${quotePowerShell(localBinDir)}`,
      'if (-not (Test-Path -LiteralPath $localBin)) {',
      "  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
      '  if ($userPath) {',
      "    $needle = $localBin.TrimEnd('\\').ToLowerInvariant()",
      "    $segments = @($userPath -split ';' | Where-Object { $_.Trim() -ne '' })",
      "    $kept = @($segments | Where-Object { $_.Trim().TrimEnd('\\').ToLowerInvariant() -ne $needle })",
      '    if ($kept.Count -lt $segments.Count) {',
      "      [Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')",
      '    }',
      '  }',
      '}',
    );
  }

  return lines.join('\r\n');
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

/**
 * Starts a detached, hidden PowerShell process that removes targets after the
 * current process (and its portable launcher stub) have exited.
 */
function spawnWindowsCleanup({ targets, waitPids, spawn, tempDir, ...rest } = {}) {
  if (typeof spawn !== 'function') throw new Error('SPAWN_REQUIRED');
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const script = buildWindowsCleanupScript({ targets, waitPids, ...rest });
  // The script can list dozens of paths, which overflows cmd.exe's ~8 KB
  // command-line limit when passed via -EncodedCommand (the launcher would fail
  // silently and leave everything behind). Hand PowerShell a short-lived UTF-16LE
  // script file instead; it deletes itself once the cleanup has finished.
  const dir = typeof tempDir === 'string' && tempDir ? tempDir : os.tmpdir();
  const scriptPath = path.join(
    dir,
    `tokenrouter-cleanup-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.ps1`,
  );
  const fullScript = `${script}\r\nRemove-Item -LiteralPath ${quotePowerShell(scriptPath)} -Force -ErrorAction SilentlyContinue\r\n`;
  const bom = Buffer.from([0xff, 0xfe]);
  fs.writeFileSync(scriptPath, Buffer.concat([bom, Buffer.from(fullScript, 'utf16le')]), { mode: 0o600, flag: 'wx' });
  // Launch through `cmd /c start /b`: spawning powershell.exe directly with
  // DETACHED_PROCESS makes it exit immediately on some Windows configurations,
  // while `start /b` reliably keeps it alive after the parent exits.
  const comspec = process.env.ComSpec || 'cmd.exe';
  let child;
  try {
    child = spawn(
      comspec,
      [
        '/d',
        '/s',
        '/c',
        'start',
        '""',
        '/b',
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
      // Never inherit the current working directory: in the portable build it is
      // the temporary extraction folder, and holding it open would stop the
      // portable stub from removing that folder when the app exits.
      {
        cwd: process.env.SystemRoot || 'C:\\Windows',
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
  } catch (error) {
    try {
      fs.unlinkSync(scriptPath);
    } catch {
      /* best effort */
    }
    throw error;
  }
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

module.exports = {
  SHORTCUT_MARKER,
  REGISTRY_FILE,
  UV_PYTHON_PATTERN,
  isSameOrInside,
  isSafeRemovalTarget,
  sanitizeEntryMeta,
  sanitizeRegistry,
  createInstallRegistry,
  findInstall,
  collectProfileRemovalPlan,
  parseLaunchDirFromShortcut,
  findManagedShortcuts,
  collectToolPaths,
  uvLayoutIsOnlyOurs,
  collectUninstallPlan,
  removePaths,
  pruneEmptyDirs,
  quotePowerShell,
  buildWindowsCleanupScript,
  encodePowerShellCommand,
  spawnWindowsCleanup,
};
