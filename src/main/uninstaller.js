'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHORTCUT_MARKER = '(TokenRouter Studio)';
const REGISTRY_VERSION = 1;
const REGISTRY_FILE = 'installations.json';

const DEVICE_PREFIX_RE = /^[\\/]{2}[?.][\\/]/;
const PROFILE_DIR_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/\-]{0,127}$/;

function normCase(value, platform) {
  const text = String(value);
  return platform === 'win32' ? text.toLowerCase() : text;
}

function resolverFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Windows silently strips trailing dots and spaces from path components, so
 * `C:\dir\profile.` and `C:\dir\profile ` alias `C:\dir\profile`. Any such
 * component is rejected instead of being guessed at.
 */
function hasAmbiguousWindowsSegment(value) {
  for (const part of String(value).split(/[\\/]+/)) {
    if (!part || part === '.' || part === '..') continue;
    if (/[. ]$/.test(part)) return true;
  }
  return false;
}

function defaultRealpath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    try {
      return fs.realpathSync(target);
    } catch {
      return '';
    }
  }
}

/**
 * Resolves `target` to a canonical absolute path: device-namespace prefixes
 * (`\\?\`, `\\.\`), control characters and empty input are rejected (returns
 * ''). Symlinks, junctions, 8.3 short names and letter case are resolved by
 * walking up to the nearest existing ancestor, so non-existent paths are still
 * compared against their real parent.
 */
function canonicalize(target, platform = process.platform, realpath = defaultRealpath) {
  if (typeof target !== 'string' || target.trim() === '') return '';
  if (hasControlChars(target)) return '';
  const resolver = resolverFor(platform);
  const trimmed = target.trim();
  if (platform === 'win32' && DEVICE_PREFIX_RE.test(trimmed)) return '';
  // Checked on the raw value: trimming would silently turn "...\name " into "...\name".
  if (platform === 'win32' && hasAmbiguousWindowsSegment(target)) return '';
  let resolved;
  try {
    resolved = resolver.resolve(trimmed);
  } catch {
    return '';
  }
  if (platform === 'win32' && (DEVICE_PREFIX_RE.test(resolved) || /^[\\/]{2}/.test(resolved))) return '';
  if (platform === 'win32' && hasAmbiguousWindowsSegment(resolved)) return '';
  // A canonical path must survive `resolve()` unchanged: no `.`/`..` parts and
  // no trailing dots/spaces that Windows would reinterpret.
  const roundTrip = (candidate) => {
    if (typeof candidate !== 'string' || !candidate) return '';
    if (platform === 'win32') {
      if (DEVICE_PREFIX_RE.test(candidate) || /^[\\/]{2}/.test(candidate)) return '';
      if (hasAmbiguousWindowsSegment(candidate)) return '';
    }
    let normalized;
    try {
      normalized = resolver.resolve(candidate);
    } catch {
      return '';
    }
    return normalized === candidate ? candidate : '';
  };
  const tail = [];
  let current = resolved;
  for (let i = 0; i < 128; i++) {
    const real = realpath(current);
    if (real) {
      try {
        return roundTrip(resolver.resolve(real, ...tail.reverse()));
      } catch {
        return '';
      }
    }
    let parent;
    let base;
    try {
      parent = resolver.dirname(current);
      base = resolver.basename(current);
    } catch {
      return roundTrip(resolved);
    }
    if (!parent || parent === current) break;
    if (base) {
      if (platform === 'win32' && (base === '.' || base === '..' || /[. ]$/.test(base))) return '';
      tail.push(base);
    }
    current = parent;
  }
  return roundTrip(resolved);
}

function pathKey(target, platform = process.platform, realpath = defaultRealpath) {
  const canonical = canonicalize(target, platform, realpath);
  return canonical ? normCase(canonical, platform) : '';
}

function isSameOrInside(parent, child, platform = process.platform, realpath = defaultRealpath) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false;
  const p = pathKey(parent, platform, realpath);
  const c = pathKey(child, platform, realpath);
  if (!p || !c) return false;
  if (p === c) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

function pathDepth(target, platform = process.platform) {
  const resolver = resolverFor(platform);
  const resolved = resolver.resolve(target);
  const root = resolver.parse(resolved).root;
  return resolved
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean).length;
}

/**
 * Returns true when `target` is safe to delete: not a drive root, deep enough,
 * never the home directory or one of its ancestors, and never a protected path
 * (or an ancestor of one) such as the parent of userData. Paths are
 * canonicalized first so junctions, symlinks, 8.3 names and `\\?\` device
 * prefixes cannot slip past the lexical checks.
 */
function isSafeRemovalTarget(target, options = {}) {
  const { homeDir = '', platform = process.platform, protectedPaths = [], minDepth = 2, realpath = defaultRealpath } = options;
  const canonical = canonicalize(target, platform, realpath);
  if (!canonical) return false;
  const resolver = resolverFor(platform);
  const root = resolver.parse(canonical).root;
  if (normCase(canonical, platform) === normCase(root, platform)) return false;
  if (pathDepth(canonical, platform) < minDepth) return false;
  if (homeDir) {
    // Equal to home or an ancestor of home.
    if (isSameOrInside(canonical, homeDir, platform, realpath)) return false;
  }
  for (const guarded of protectedPaths) {
    if (!guarded) continue;
    // Target equals or contains a protected path.
    if (isSameOrInside(canonical, guarded, platform, realpath)) return false;
  }
  return true;
}

/**
 * True when `dir` really is a profile folder created by TokenRouter Studio:
 * its name is a sanitized slug, it contains `settings.<slug>.json` and a
 * matching launcher, and the settings describe a valid model. Used before a
 * path taken from the install registry or a desktop shortcut is deleted or
 * trusted as a launch target.
 */
function isVerifiedProfileDir(dir, options = {}) {
  const {
    platform = process.platform,
    statSync = (p) => fs.statSync(p),
    readdirSync = (p) => fs.readdirSync(p),
    readFileSync = (p, enc) => fs.readFileSync(p, enc),
    expectedModelId = '',
  } = options;
  const canonical = canonicalize(dir, platform);
  if (!canonical) return false;
  const resolver = resolverFor(platform);
  const slug = resolver.basename(canonical);
  if (!PROFILE_DIR_NAME_RE.test(slug)) return false;
  let stat;
  try {
    stat = statSync(canonical);
  } catch {
    return false;
  }
  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(canonical);
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  const names = new Set(entries);
  if (!names.has(`settings.${slug}.json`)) return false;
  if (!names.has(`launch-${slug}.cmd`) && !names.has(`launch-${slug}.sh`)) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolver.join(canonical, `settings.${slug}.json`), 'utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const env = parsed.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return false;
  const modelId = env.ANTHROPIC_MODEL;
  if (typeof modelId !== 'string' || !MODEL_ID_RE.test(modelId) || modelId.includes('..')) return false;
  if (typeof env.ANTHROPIC_BASE_URL !== 'string' || !env.ANTHROPIC_BASE_URL) return false;
  if (parsed.model !== modelId) return false;
  if (typeof expectedModelId === 'string' && expectedModelId && modelId !== expectedModelId) return false;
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

const TRACKED_COMPONENTS = ['claude', 'uv', 'litellm'];

/**
 * Records which external tools the app installed itself. Older registry files
 * have no provenance, so every component defaults to false: pre-existing
 * Claude Code / uv / LiteLLM installations are then left untouched.
 */
function sanitizeInstalledByApp(raw) {
  const result = {};
  for (const component of TRACKED_COMPONENTS) {
    result[component] = Boolean(raw && typeof raw === 'object' && raw[component] === true);
  }
  return result;
}

const REGISTRY_PATH_MAX_LENGTH = 2048;
const LAUNCH_FILE_RE = /^launch-[a-z0-9][a-z0-9-]{0,47}\.(?:cmd|sh)$/i;
const SHORTCUT_FILE_RE = /\.lnk$/i;

/**
 * Registry paths are internal state: only canonical absolute paths without
 * device prefixes, UNC shares, `.`/`..` segments, trailing dots/spaces or
 * control characters are accepted. Anything else (e.g. from a tampered
 * installations.json) makes the whole entry invalid.
 */
function sanitizeRegistryPath(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value) return '';
  if (value.length > REGISTRY_PATH_MAX_LENGTH) return '';
  if (hasControlChars(value)) return '';
  if (DEVICE_PREFIX_RE.test(value) || /^[\\/]{2}/.test(value)) return '';
  if (/(^|[\\/])\.\.?([\\/]|$)/.test(value)) return '';
  if (hasAmbiguousWindowsSegment(value)) return '';
  if (!path.isAbsolute(value)) return '';
  let resolved;
  try {
    resolved = path.resolve(value);
  } catch {
    return '';
  }
  return resolved === value ? resolved : '';
}

/** Returns '' when the optional field is absent, or null when it is invalid. */
function sanitizeOptionalRegistryField(value, validate) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return null;
  const cleaned = validate(value);
  return cleaned ? cleaned : null;
}

function validateRegistryLaunchPath(value, dir) {
  const launch = sanitizeRegistryPath(value);
  if (!launch) return '';
  if (!LAUNCH_FILE_RE.test(path.basename(launch))) return '';
  if (normCase(path.dirname(launch), process.platform) !== normCase(dir, process.platform)) return '';
  return launch;
}

function validateRegistryShortcutPath(value) {
  const shortcut = sanitizeRegistryPath(value);
  if (!shortcut) return '';
  const name = path.basename(shortcut);
  if (!SHORTCUT_FILE_RE.test(name) || name.replace(SHORTCUT_FILE_RE, '').trim() === '') return '';
  if (pathDepth(shortcut, process.platform) < 2) return '';
  return shortcut;
}

function validateRegistryModelId(value) {
  if (!MODEL_ID_RE.test(value) || value.includes('..')) return '';
  return value;
}

function sanitizeInstallEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const dir = sanitizeRegistryPath(entry.dir);
  if (!dir) return null;
  if (!PROFILE_DIR_NAME_RE.test(path.basename(dir))) return null;
  if (pathDepth(dir, process.platform) < 2) return null;
  const launchPath = sanitizeOptionalRegistryField(entry.launchPath, (value) => validateRegistryLaunchPath(value, dir));
  const modelId = sanitizeOptionalRegistryField(entry.modelId, validateRegistryModelId);
  const shortcutPath = sanitizeOptionalRegistryField(entry.shortcutPath, validateRegistryShortcutPath);
  if (launchPath === null || modelId === null || shortcutPath === null) return null;
  return {
    dir,
    launchPath,
    modelId,
    shortcutPath,
    ...sanitizeEntryMeta(entry),
  };
}

function sanitizeRegistry(raw) {
  const result = {
    version: REGISTRY_VERSION,
    installs: [],
    installedByApp: sanitizeInstalledByApp(raw && raw.installedByApp),
  };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.installs)) return result;
  for (const entry of raw.installs) {
    const install = sanitizeInstallEntry(entry);
    if (install) result.installs.push(install);
  }
  return result;
}

/**
 * Persistent record of profiles and shortcuts created by the app. Stored in
 * userData so custom install folders can be cleaned up later.
 */
function createInstallRegistry({ userDataDir }) {
  const file = path.join(userDataDir, REGISTRY_FILE);

  const empty = () => ({ version: REGISTRY_VERSION, installs: [], installedByApp: sanitizeInstalledByApp(null) });

  function load() {
    try {
      return sanitizeRegistry(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      return empty();
    }
  }

  function save(data) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function addInstall(entry) {
    if (!entry || typeof entry !== 'object') return false;
    try {
      const normalized = { ...entry };
      if (typeof normalized.dir !== 'string' || normalized.dir.trim() === '') return false;
      normalized.dir = path.resolve(normalized.dir);
      for (const field of ['launchPath', 'shortcutPath']) {
        if (typeof normalized[field] === 'string' && normalized[field].trim() !== '') {
          normalized[field] = path.resolve(normalized[field]);
        }
      }
      const install = sanitizeInstallEntry(normalized);
      if (!install) return false;
      const data = load();
      const dirKey = normCase(install.dir, process.platform);
      const installs = data.installs.filter((item) => normCase(item.dir, process.platform) !== dirKey);
      installs.push(install);
      save({ version: REGISTRY_VERSION, installs, installedByApp: data.installedByApp });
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
      save({ version: REGISTRY_VERSION, installs, installedByApp: data.installedByApp });
      return true;
    } catch {
      return false;
    }
  }

  function listInstalls() {
    return load().installs;
  }

  function getInstalledByApp() {
    return load().installedByApp;
  }

  function markInstalledByApp(component) {
    if (!TRACKED_COMPONENTS.includes(component)) return false;
    try {
      const data = load();
      if (data.installedByApp[component] === true) return true;
      const installedByApp = { ...data.installedByApp, [component]: true };
      save({ version: REGISTRY_VERSION, installs: data.installs, installedByApp });
      return true;
    } catch {
      return false;
    }
  }

  return { file, load, addInstall, removeInstall, listInstalls, getInstalledByApp, markInstalledByApp };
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
    lstatSync = (target) => fs.lstatSync(target),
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
  const canonicalDir = canonicalize(entry.dir, platform);
  if (!canonicalDir) return { ...empty, dirPath, reason: 'UNSAFE_PATH' };
  // Deleting through a symlink or NTFS junction would recursively remove the
  // link target instead of a real profile folder.
  let dirIsLink = false;
  try {
    const info = lstatSync(dirPath);
    dirIsLink = Boolean(info && typeof info.isSymbolicLink === 'function' && info.isSymbolicLink());
  } catch {
    dirIsLink = false;
  }
  if (dirIsLink) return { ...empty, dirPath: canonicalDir, reason: 'UNSAFE_PATH' };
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
    !notInForbidden(canonicalDir) ||
    !isSafeRemovalTarget(canonicalDir, { homeDir, platform, protectedPaths })
  ) {
    return { ...empty, dirPath: canonicalDir, reason: 'UNSAFE_PATH' };
  }
  const dirExists = safeExists(canonicalDir);
  if (dirExists && !isVerifiedProfileDir(canonicalDir, { platform })) {
    return { ...empty, dirPath: canonicalDir, dirExists: true, reason: 'UNVERIFIED_PROFILE' };
  }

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
    const lnkCanonical = canonicalize(lnkResolved, platform);
    const desktopCanonical = canonicalize(desktopDir, platform);
    shortcutSafe = Boolean(lnkCanonical && desktopCanonical) && isSameOrInside(desktopCanonical, lnkCanonical, platform);
    // The shortcut must be a direct child of the desktop folder.
    if (shortcutSafe) {
      shortcutSafe = normCase(path.dirname(lnkCanonical), platform) === normCase(desktopCanonical, platform);
    }
    if (shortcutSafe && shortcutExists && typeof readShortcut === 'function') {
      let tracked = null;
      try {
        tracked = readShortcut(lnkCanonical);
      } catch {
        tracked = null;
      }
      if (tracked && typeof tracked.description === 'string' && tracked.description.includes(SHORTCUT_MARKER)) {
        shortcut = lnkCanonical;
      }
    }
  }
  const nothingToDelete = !dirExists && !shortcut;
  return {
    allowed: true,
    reason: '',
    dir: dirExists ? canonicalDir : '',
    dirPath: canonicalDir,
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
 * Explicit paths for Claude Code, LiteLLM and their uv environment, split by
 * component (`claude`, `litellm`, `uv`) so the uninstaller can remove only the
 * tools the app installed itself. `uvRoots` holds a whole `%APPDATA%\uv`
 * folder when it contains nothing but the app's own LiteLLM/uv layout and may
 * therefore be deleted as a single unit. These paths are generated here (never
 * taken from the renderer or a registry) and filtered again for existence and
 * safety by `collectUninstallPlan`.
 */
function collectToolPaths({ homeDir, platform, appDataDir, localAppDataDir, listFiles }) {
  const claude = [];
  const litellm = [];
  const uv = [];
  const uvRoots = [];
  if (!homeDir) return { claude, litellm, uv, uvRoots };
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

  const litellmBins = win ? ['litellm.exe', 'litellm-proxy.exe', 'lite.exe'] : ['litellm', 'litellm-proxy', 'lite'];
  for (const name of litellmBins) litellm.push(path.join(localBin, name));
  const uvBins = win ? ['uv.exe', 'uvx.exe'] : ['uv', 'uvx'];
  for (const name of uvBins) uv.push(path.join(localBin, name));
  litellm.push(path.join(home, '.local', 'state', 'litellm-ds-cache'));

  if (win) {
    if (appDataDir) {
      const appData = path.resolve(appDataDir);
      const uvDir = path.join(appData, 'uv');
      const toolsDir = path.join(uvDir, 'tools');
      const pythonDir = path.join(uvDir, 'python');
      litellm.push(path.join(toolsDir, 'litellm'));
      const pythons = listDirSafe(pythonDir, listFiles) || [];
      for (const name of pythons) {
        if (UV_PYTHON_PATTERN.test(name)) uv.push(path.join(pythonDir, name));
      }
      if (typeof listFiles === 'function' && uvLayoutIsOnlyOurs({ uvDir, toolsDir, pythonDir, listFiles })) {
        uvRoots.push(uvDir);
      }
    }
    if (localAppDataDir) {
      uv.push(path.join(path.resolve(localAppDataDir), 'uv', 'cache'));
    }
  } else {
    litellm.push(path.join(home, '.local', 'share', 'uv', 'tools', 'litellm'));
    uv.push(path.join(home, '.cache', 'uv'));
  }

  // Existence is checked by the caller after the safety filters, so tests can
  // inspect the candidate list.
  return {
    claude: dedupePaths(claude, platform, true),
    litellm: dedupePaths(litellm, platform, true),
    uv: dedupePaths(uv, platform, true),
    uvRoots: dedupePaths(uvRoots, platform, true),
  };
}

/**
 * Builds the list of everything to delete on uninstall:
 * profile folders (default + custom), desktop shortcuts, and — only when the
 * app installed them itself (see `installedByApp` provenance; passing
 * `undefined` keeps the legacy unfiltered behaviour) — Claude Code and
 * LiteLLM/uv, plus, for packaged builds, the userData folder and the portable
 * executable.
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
    installedByApp,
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
  if (defaultDataDir) profileCandidates.push({ path: defaultDataDir, trusted: true, source: 'default' });

  const diagnostics = [];
  const canonicalKey = (value) => {
    const canonical = canonicalize(value, platform);
    return canonical ? normCase(canonical, platform) : '';
  };
  const profileRootPath = defaultDataDir ? path.join(path.resolve(defaultDataDir), 'profiles') : '';
  // A desktop shortcut's launch arguments are attacker-controlled: the folder
  // they point at must either live inside the default profile root or be a
  // folder recorded in the install registry (and pass the profile check).
  const insideProfileRoot = (candidate) =>
    Boolean(profileRootPath) && isSameOrInside(profileRootPath, candidate, platform);

  const registryEntries = (Array.isArray(installs) ? installs : []).filter(
    (entry) => entry && typeof entry === 'object',
  );
  const registryDirKeys = new Set();
  const registryShortcutCandidates = [];
  for (const entry of registryEntries) {
    if (typeof entry.dir === 'string' && entry.dir) {
      const key = canonicalKey(entry.dir);
      if (key) registryDirKeys.add(key);
      profileCandidates.push({ path: entry.dir, trusted: false, source: 'registry' });
    }
    if (
      typeof entry.shortcutPath === 'string' &&
      /\.lnk$/i.test(entry.shortcutPath) &&
      typeof readShortcut === 'function'
    ) {
      registryShortcutCandidates.push({ entry, shortcutPath: entry.shortcutPath });
    }
  }

  const managed = findManagedShortcuts({ desktopDir, readShortcut, listFiles, platform });
  for (const item of managed) {
    if (item.launchDir) profileCandidates.push({ path: item.launchDir, trusted: false, source: 'shortcut' });
  }

  const acceptedProfileCandidates = profileCandidates.filter(({ path: candidate, trusted, source }) => {
    if (typeof candidate !== 'string' || !candidate) return false;
    if (!notInForbidden(candidate) || !isSafeRemovalTarget(candidate, safeOptions)) return false;
    if (!existsSafe(candidate)) return false;
    // Registry entries and shortcut launch dirs are untrusted input: only
    // folders that really look like a TokenRouter profile are deleted.
    if (!trusted && !isVerifiedProfileDir(candidate, { platform })) return false;
    if (source === 'shortcut') {
      const key = canonicalKey(candidate);
      if (!key) return false;
      if (!insideProfileRoot(candidate) && !registryDirKeys.has(key)) return false;
    }
    return true;
  });
  const profileDirs = dedupePaths(
    acceptedProfileCandidates.map((item) => item.path),
    platform,
    true,
  );
  // Includes profile folders nested inside the default data folder that the
  // deduplication above collapsed into their parent.
  const keptProfileKeys = new Set(acceptedProfileCandidates.map((item) => canonicalKey(item.path)).filter(Boolean));
  const desktopKey = desktopDir ? canonicalKey(desktopDir) : '';
  const isDesktopChild = (lnkPath) => {
    if (!desktopKey) return false;
    const canonical = canonicalize(lnkPath, platform);
    if (!canonical) return false;
    return normCase(path.dirname(canonical), platform) === desktopKey;
  };

  const shortcutCandidates = [];
  // Desktop shortcuts are deleted only when they really belong to a profile
  // that is being removed in this run. Marker-only shortcuts (a planted .lnk
  // with the description text but no matching verified profile) are skipped
  // and reported as diagnostics instead.
  for (const item of managed) {
    if (!isDesktopChild(item.path)) {
      diagnostics.push({ path: item.path, reason: 'UNSAFE_SHORTCUT' });
      continue;
    }
    const launchKey = item.launchDir ? canonicalKey(item.launchDir) : '';
    if (!launchKey || !keptProfileKeys.has(launchKey)) {
      diagnostics.push({ path: item.path, reason: 'UNVERIFIED_SHORTCUT' });
      continue;
    }
    shortcutCandidates.push(item.path);
  }
  for (const { entry, shortcutPath } of registryShortcutCandidates) {
    let tracked;
    try {
      tracked = readShortcut(shortcutPath);
    } catch {
      tracked = null;
    }
    if (!tracked || typeof tracked.description !== 'string' || !tracked.description.includes(SHORTCUT_MARKER)) {
      if (existsSafe(shortcutPath)) diagnostics.push({ path: shortcutPath, reason: 'UNVERIFIED_SHORTCUT' });
      continue;
    }
    // A tracked shortcut is only trusted when it is a direct child of the
    // desktop folder, so a tampered registry cannot point deletion at an
    // arbitrary .lnk elsewhere.
    if (!isDesktopChild(shortcutPath)) {
      diagnostics.push({ path: shortcutPath, reason: 'SHORTCUT_OUTSIDE_DESKTOP' });
      continue;
    }
    const dirKey = canonicalKey(entry.dir);
    const launchDir = parseLaunchDirFromShortcut(tracked, platform);
    const launchKey = launchDir ? canonicalKey(launchDir) : '';
    if (!dirKey || !keptProfileKeys.has(dirKey) || launchKey !== dirKey) {
      diagnostics.push({ path: shortcutPath, reason: 'UNVERIFIED_SHORTCUT' });
      continue;
    }
    shortcutCandidates.push(shortcutPath);
  }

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
  const filteredClaude = rawTools.claude.filter(isSafeToolTarget);
  const filteredLitellm = rawTools.litellm.filter(isSafeToolTarget);
  const filteredUv = rawTools.uv.filter(isSafeToolTarget);
  const filteredUvRoots = rawTools.uvRoots.filter(isSafeToolTarget);
  // When the caller supplies provenance, tools that the app did not install
  // are never deleted. `undefined` keeps the legacy behaviour for callers
  // that predate provenance tracking.
  const provenance =
    installedByApp && typeof installedByApp === 'object' ? sanitizeInstalledByApp(installedByApp) : null;
  let claudePaths;
  let litellmPaths;
  if (provenance) {
    claudePaths = dedupePaths(provenance.claude ? filteredClaude : [], platform, true);
    const owned = [];
    if (provenance.litellm) owned.push(...filteredLitellm);
    if (provenance.uv) owned.push(...filteredUv);
    // The whole uv folder is removed as one unit only when both its owners
    // (uv and LiteLLM) were installed by the app.
    if (provenance.uv && provenance.litellm) owned.push(...filteredUvRoots);
    litellmPaths = dedupePaths(owned, platform, true);
  } else {
    claudePaths = dedupePaths(filteredClaude, platform, true);
    litellmPaths = dedupePaths([...filteredLitellm, ...filteredUv, ...filteredUvRoots], platform, true);
  }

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
    diagnostics,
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
  // The script path travels through an environment variable: if it were passed
  // on the cmd.exe command line, a temp folder containing cmd metacharacters
  // (for example `&` without spaces, which libuv does not quote) would split
  // the command and the deferred cleanup would silently never run.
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
        '-Command',
        '& $env:TR_CLEANUP_SCRIPT',
      ],
      // Never inherit the current working directory: in the portable build it is
      // the temporary extraction folder, and holding it open would stop the
      // portable stub from removing that folder when the app exits.
      {
        // eslint-disable-next-line node/no-process-env
        env: { ...process.env, TR_CLEANUP_SCRIPT: scriptPath },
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
  canonicalize,
  pathKey,
  isSameOrInside,
  isSafeRemovalTarget,
  isVerifiedProfileDir,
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
