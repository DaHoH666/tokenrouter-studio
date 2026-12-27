'use strict';

/**
 * Профили TokenRouter Studio: чтение метаданных профиля с диска, обновление
 * API-ключа, проверочный запрос к модели, статистика кэша DeepSeek.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isValidKeyShape, isValidModelId, API_BASE } = require('./tokenrouter');
const {
  createInstallPlan,
  deriveMasterKey,
  friendlyName,
  sanitizeSlug,
  proxyPortFor,
  buildLaunchCommand,
  PROXY_PORT_MIN,
  PROXY_PORT_MAX,
} = require('./installer');
const { isVerifiedProfileDir } = require('./uninstaller');
const { parseEnvText, verifyProfileProxyOwner } = require('./proxy');
const { maskSecrets } = require('./about');
const {
  PROFILE_MANIFEST_NAME,
  parseManifestText,
  updateManifestDigests,
} = require('./profileManifest');

const MAX_TEST_RESPONSE_BYTES = 200000;
const MAX_CACHE_SUMMARY_BYTES = 256 * 1024;

const MASTER_KEY_PATTERN = /^sk-[a-f0-9]{24,128}$/;
const SETTINGS_FILE_RE = /^settings\.([a-z0-9-]{1,48})\.json$/;
const PROFILE_DIR_NAME_RE = /^[a-z0-9-]{1,48}$/;
const ANTHROPIC_VERSION = '2023-06-01';
const CACHE_STATE_REL = path.join('.local', 'state', 'litellm-ds-cache');

function isValidMasterKeyShape(value) {
  return typeof value === 'string' && MASTER_KEY_PATTERN.test(value);
}

function parsePort(value) {
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : 0;
}

function parseBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string') return { mode: '', port: 0 };
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed === API_BASE) return { mode: 'direct', port: 0 };
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(trimmed);
  if (match) {
    const port = parsePort(Number(match[1]));
    if (port) return { mode: 'proxy', port };
  }
  return { mode: '', port: 0 };
}

function resolveProfileDir(profileDir, options = {}) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return '';
  const raw = profileDir.trim();
  if (/^[\\/]{2}/.test(raw)) return ''; // UNC / device paths are never profile folders
  const resolved = path.resolve(raw);
  if (!PROFILE_DIR_NAME_RE.test(path.basename(resolved))) return '';
  const lstatSync = options.lstatSync || fs.lstatSync;
  // Reject symlinks/junctions in any existing path component so that a
  // registry entry or IPC argument cannot redirect writes outside the folder.
  const root = path.parse(resolved).root;
  let current = root;
  for (const part of resolved.slice(root.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      break; // remaining components do not exist yet
    }
    if (!stat) break;
    if (stat.isSymbolicLink()) return '';
    if (current === resolved && typeof stat.isDirectory === 'function' && !stat.isDirectory()) return '';
  }
  return resolved;
}

/**
 * Читает settings.<slug>.json профиля. Возвращает только метаданные — сам
 * API-ключ из env наружу не отдаётся.
 */
function readProfileSettings(profileDir, options = {}) {
  const { readdir = fs.readdirSync, readFileSync = fs.readFileSync } = options;
  const dir = typeof profileDir === 'string' && profileDir.trim() ? path.resolve(profileDir) : '';
  const empty = { hasSettings: false, slug: '', modelId: '', mode: '', port: 0, baseUrl: '', bypassPermissions: false };
  if (!dir) return empty;
  let names = [];
  try {
    names = readdir(dir);
  } catch {
    return empty;
  }
  let slug = '';
  for (const name of Array.isArray(names) ? names : []) {
    if (typeof name !== 'string') continue;
    const match = SETTINGS_FILE_RE.exec(name);
    if (match) {
      slug = match[1];
      break;
    }
  }
  if (!slug) return empty;
  let parsed;
  try {
    parsed = JSON.parse(String(readFileSync(path.join(dir, `settings.${slug}.json`), 'utf8')));
  } catch {
    return { ...empty, slug };
  }
  if (!parsed || typeof parsed !== 'object') return { ...empty, slug };
  const env = parsed.env && typeof parsed.env === 'object' ? parsed.env : {};
  const modelId =
    typeof env.ANTHROPIC_MODEL === 'string' && isValidModelId(env.ANTHROPIC_MODEL) ? env.ANTHROPIC_MODEL : '';
  const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : '';
  const parsedUrl = parseBaseUrl(baseUrl);
  const bypassPermissions = Boolean(
    parsed.permissions && parsed.permissions.defaultMode === 'bypassPermissions',
  );
  return {
    hasSettings: true,
    slug,
    modelId,
    mode: parsedUrl.mode,
    port: parsedUrl.port,
    baseUrl,
    bypassPermissions,
  };
}

/**
 * Секреты профиля (только для main-процесса): ключ TokenRouter и мастер-ключ
 * локального прокси. Никогда не возвращаются в renderer и не логируются.
 */
function readProfileSecrets(profileDir, disk, options = {}) {
  const { readFileSync = fs.readFileSync } = options;
  const result = { apiKey: '', masterKey: '', mode: '', port: 0, modelId: '', settingsKey: '' };
  if (!disk || typeof disk !== 'object' || !disk.hasSettings) return result;
  const dir = path.resolve(profileDir);
  result.mode = disk.mode;
  result.port = disk.port;
  result.modelId = disk.modelId;
  let env = null;
  try {
    env = JSON.parse(String(readFileSync(path.join(dir, `settings.${disk.slug}.json`), 'utf8')));
  } catch {
    env = null;
  }
  const settingsEnv = env && env.env && typeof env.env === 'object' ? env.env : {};
  const settingsKey = typeof settingsEnv.ANTHROPIC_API_KEY === 'string' ? settingsEnv.ANTHROPIC_API_KEY.trim() : '';
  result.settingsKey = settingsKey;
  if (disk.mode === 'direct') {
    if (isValidKeyShape(settingsKey)) result.apiKey = settingsKey;
    return result;
  }
  let envValues = null;
  try {
    envValues = parseEnvText(String(readFileSync(path.join(dir, 'env'), 'utf8')));
  } catch {
    envValues = null;
  }
  if (envValues) {
    if (isValidKeyShape(envValues.TOKENROUTER_API_KEY)) result.apiKey = envValues.TOKENROUTER_API_KEY;
    if (isValidMasterKeyShape(envValues.LITELLM_MASTER_KEY)) result.masterKey = envValues.LITELLM_MASTER_KEY;
  }
  if (!result.masterKey && isValidMasterKeyShape(settingsKey)) result.masterKey = settingsKey;
  return result;
}

/**
 * Представление профиля для экрана «Мои профили»: данные из реестра,
 * дополненные тем, что реально лежит в папке профиля.
 */
function buildProfileView(entry, options = {}) {
  const { exists = fs.existsSync, readdir, readFileSync } = options;
  const dir = entry && typeof entry.dir === 'string' ? path.resolve(entry.dir) : '';
  const safeExists = (target) => {
    if (!target) return false;
    try {
      return Boolean(exists(target));
    } catch {
      return false;
    }
  };
  const disk = readProfileSettings(dir, { readdir, readFileSync });
  const entryModel = entry && typeof entry.modelId === 'string' && isValidModelId(entry.modelId) ? entry.modelId : '';
  const modelId = disk.modelId || entryModel;
  const slug = disk.slug || (entry && typeof entry.slug === 'string' && PROFILE_DIR_NAME_RE.test(entry.slug) ? entry.slug : '') || (modelId ? sanitizeSlug(modelId) : '');
  let mode = disk.mode;
  if (!mode && entry && (entry.mode === 'direct' || entry.mode === 'proxy')) mode = entry.mode;
  if (!mode && entry && parsePort(entry.port)) mode = 'proxy';
  let port = 0;
  if (mode === 'proxy') {
    port = disk.port || parsePort(entry && entry.port) || (modelId ? proxyPortFor(modelId) : 0);
  }
  // The launcher path is always derived from the profile folder and its slug;
  // a recorded `launchPath` from the registry is never trusted for execution.
  const launchPath = dir && slug ? path.resolve(buildLaunchCommand(dir, slug, mode || 'direct')) : '';
  const shortcutPath = entry && typeof entry.shortcutPath === 'string' ? entry.shortcutPath : '';
  const dirExists = safeExists(dir);
  let profileId = '';
  if (mode === 'proxy' && dirExists) {
    try {
      const read = typeof readFileSync === 'function' ? readFileSync : fs.readFileSync;
      const values = parseEnvText(String(read(path.join(dir, 'env'), 'utf8')));
      if (typeof values.TR_STUDIO_PROFILE_ID === 'string' && /^trp_[a-f0-9]{24}$/.test(values.TR_STUDIO_PROFILE_ID)) {
        profileId = values.TR_STUDIO_PROFILE_ID;
      }
    } catch {
      profileId = '';
    }
  }
  return {
    dir,
    slug,
    modelId,
    profileId,
    displayName: modelId ? friendlyName(modelId) : path.basename(dir) || 'Профиль',
    mode,
    port,
    launchPath,
    launchExists: safeExists(launchPath),
    shortcutPath,
    shortcutExists: safeExists(shortcutPath),
    dirExists,
    hasSettings: disk.hasSettings,
    bypassPermissions: disk.bypassPermissions,
  };
}

function atomicWrite(target, content, options = {}) {
  const { writeFileSync = fs.writeFileSync, renameSync = fs.renameSync, chmodSync = fs.chmodSync, platform = process.platform } = options;
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
    if (platform !== 'win32') {
      try {
        chmodSync(temp, 0o600);
      } catch {
        /* best-effort */
      }
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/**
 * Перезаписывает API-ключ в существующем профиле: settings.<slug>.json и
 * (для proxy) env. Мастер-ключ прокси выводится из API-ключа, поэтому при его
 * изменении возвращается masterKeyChanged — renderer предложит перезапуск.
 */
function applyApiKeyUpdate(options = {}) {
  const { profileDir, apiKey, meta, cacheOptimizerSource } = options || {};
  const dir = resolveProfileDir(profileDir);
  if (!dir) throw new Error('INVALID_PROFILE');
  if (!isValidKeyShape(apiKey)) throw new Error('INVALID_KEY');
  if (!meta || typeof meta !== 'object') throw new Error('INVALID_PROFILE');
  const modelId = meta.modelId;
  const mode = meta.mode;
  if (!isValidModelId(modelId)) throw new Error('INVALID_MODEL');
  if (mode !== 'direct' && mode !== 'proxy') throw new Error('INVALID_MODE');
  const masterKey = mode === 'proxy' ? deriveMasterKey(apiKey, modelId) : undefined;
  const explicitPort =
    mode === 'proxy' && Number.isInteger(meta.port) && meta.port >= PROXY_PORT_MIN && meta.port <= PROXY_PORT_MAX
      ? meta.port
      : undefined;
  const plan = createInstallPlan({
    modelId,
    apiKey,
    mode,
    masterKey,
    bypassPermissions: meta.bypassPermissions === true,
    cacheOptimizerSource: mode === 'proxy' ? cacheOptimizerSource : undefined,
    port: explicitPort,
    appVersion: meta.appVersion,
  });
  if (meta.slug && meta.slug !== plan.slug) throw new Error('INVALID_PROFILE');
  let profileStat;
  try {
    profileStat = fs.lstatSync(dir);
  } catch {
    profileStat = null;
  }
  if (!profileStat) throw new Error('NOT_FOUND');
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) throw new Error('INVALID_PROFILE');
  if (!isVerifiedProfileDir(dir, { expectedModelId: modelId })) throw new Error('UNVERIFIED_PROFILE');

  let oldMasterKey = '';
  if (mode === 'proxy') {
    try {
      const oldEnv = parseEnvText(fs.readFileSync(path.join(dir, 'env'), 'utf8'));
      oldMasterKey = typeof oldEnv.LITELLM_MASTER_KEY === 'string' ? oldEnv.LITELLM_MASTER_KEY : '';
    } catch {
      oldMasterKey = '';
    }
  }

  const writes = [];
  for (const file of plan.files) {
    const isSettings = file.name === `settings.${plan.slug}.json`;
    const isEnv = file.name === 'env';
    if (!isSettings && !isEnv) continue;
    if (isEnv && mode !== 'proxy') continue;
    writes.push({ name: file.name, target: path.join(dir, file.name), content: file.content });
  }
  if (writes.length !== (mode === 'proxy' ? 2 : 1)) throw new Error('WRITE_FAILED');

  // Keep the versioned manifest honest after a key rotation. Only profiles that
  // already have a valid manifest are updated: a legacy or damaged profile must
  // not acquire a manifest claiming its older generated files are current.
  try {
    const manifestPath = path.join(dir, PROFILE_MANIFEST_NAME);
    const manifestStat = fs.lstatSync(manifestPath);
    if (manifestStat.isFile() && !manifestStat.isSymbolicLink()) {
      const oldManifest = parseManifestText(fs.readFileSync(manifestPath, 'utf8'));
      if (oldManifest) {
        writes.push({
          name: PROFILE_MANIFEST_NAME,
          target: manifestPath,
          content: updateManifestDigests(oldManifest, writes),
        });
      }
    }
  } catch {
    /* no manifest or unreadable: key update itself must still work */
  }

  // Snapshot the files we are about to replace so a failed second write
  // (settings written, env failed) restores the previous working profile.
  const snapshots = new Map();
  for (const item of writes) {
    try {
      snapshots.set(item.target, { exists: true, content: fs.readFileSync(item.target) });
    } catch {
      snapshots.set(item.target, { exists: false, content: null });
    }
  }
  const written = [];
  try {
    for (const item of writes) {
      atomicWrite(item.target, item.content);
      written.push(item);
    }
  } catch (error) {
    for (const item of written.reverse()) {
      const snapshot = snapshots.get(item.target);
      try {
        if (snapshot && snapshot.exists) atomicWrite(item.target, snapshot.content);
        else fs.rmSync(item.target, { force: true });
      } catch {
        /* rollback continues */
      }
    }
    throw error;
  }
  return {
    slug: plan.slug,
    displayName: plan.displayName,
    mode,
    port: plan.proxyPort || 0,
    masterKeyChanged: mode === 'proxy' ? oldMasterKey !== masterKey : false,
    files: written.filter((item) => item.name !== PROFILE_MANIFEST_NAME).map((item) => item.name),
  };
}

function shortcutFileName(modelId, slug, options = {}) {
  const safeName = friendlyName(modelId).replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || slug;
  // Two different models can produce the same friendly name (for example when
  // only the vendor prefix differs); the alternate name adds the unique slug.
  if (options && options.alternate) {
    const safeSlug = typeof slug === 'string' ? slug.replace(/[^a-z0-9-]/gi, '').slice(0, 48) || 'profile' : 'profile';
    return `Claude - ${safeName} (${safeSlug}).lnk`;
  }
  return `Claude - ${safeName}.lnk`;
}

/**
 * Operation for Electron's `shell.writeShortcutLink`. Its `'replace'` mode
 * only overwrites an existing shortcut and returns false when the .lnk does
 * not exist yet (for example on the first installation or after the user
 * deleted the shortcut, which surfaced as SHORTCUT_FAILED). A missing file is
 * created with `'create'`; an existing shortcut is replaced in place.
 */
function shortcutWriteOperation(exists) {
  return exists ? 'replace' : 'create';
}

/**
 * Icon for the desktop shortcut. In a portable build `process.execPath` points
 * inside the per-run temp folder, which is removed when the app exits, so a
 * shortcut pointing at it loses the app icon after the first run.
 * `PORTABLE_EXECUTABLE_FILE` is the stable EXE the user started, so it is
 * preferred when present.
 */
function shortcutIconPath(env, execPath) {
  const portable = env && typeof env.PORTABLE_EXECUTABLE_FILE === 'string' ? env.PORTABLE_EXECUTABLE_FILE : '';
  return portable || (typeof execPath === 'string' ? execPath : '');
}

function buildShortcutPayload({ launchPath, dir, modelId, comSpec, execPath }) {
  if (typeof launchPath !== 'string' || !launchPath || /^[\\/]{2}/.test(launchPath) || /["%\r\n]/.test(launchPath)) return null;
  if (typeof dir !== 'string' || !dir || /^[\\/]{2}/.test(dir) || /["\r\n]/.test(dir)) return null;
  if (!isValidModelId(modelId)) return null;
  const resolvedDir = path.resolve(dir);
  const slug = path.basename(resolvedDir);
  if (!PROFILE_DIR_NAME_RE.test(slug)) return null;
  const resolvedLaunch = path.resolve(launchPath);
  const dirName = path.dirname(resolvedLaunch);
  const sameDir = process.platform === 'win32' ? dirName.toLowerCase() === resolvedDir.toLowerCase() : dirName === resolvedDir;
  if (!sameDir) return null;
  const base = path.basename(resolvedLaunch);
  const expected = path.basename(buildLaunchCommand(resolvedDir, slug, 'direct'));
  const validName = process.platform === 'win32' ? base.toLowerCase() === expected.toLowerCase() : base === expected;
  if (!validName) return null;
  return {
    target: comSpec || 'cmd.exe',
    args: `/c "${resolvedLaunch}"`,
    cwd: resolvedDir,
    description: `Claude Code — ${modelId} (TokenRouter Studio)`,
    icon: execPath || '',
    iconIndex: 0,
  };
}

function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string' || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
}

/**
 * Reads a fetch response body with a hard byte cap and abort support so a
 * misbehaving (or hostile) listener cannot stream unbounded data or hang the
 * request past its timeout. Works with real ReadableStream bodies and with the
 * minimal `{ ok, status, text() }` stubs used by tests.
 */
async function readResponseText(response, signal, maxBytes) {
  const abortError = () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    return error;
  };
  if (signal && signal.aborted) throw abortError();
  let onAbort = null;
  let abortPromise = null;
  if (signal) {
    abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {});
  }
  const raceAbort = (promise) => (abortPromise ? Promise.race([promise, abortPromise]) : promise);
  try {
    if (response && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      let out = '';
      const cancelReader = () => {
        try {
          Promise.resolve(reader.cancel()).catch(() => {});
        } catch {
          /* ignore */
        }
      };
      if (onAbort) {
        signal.addEventListener('abort', cancelReader, { once: true });
      }
      try {
        while (true) {
          const { done, value } = await raceAbort(reader.read());
          if (done) break;
          if (signal && signal.aborted) throw abortError();
          const chunk = value instanceof Uint8Array ? value : Buffer.from(value || []);
          if (total + chunk.length > maxBytes) {
            out += decoder.decode(chunk.subarray(0, Math.max(0, maxBytes - total)), { stream: false });
            cancelReader();
            total = maxBytes;
            break;
          }
          total += chunk.length;
          out += decoder.decode(chunk, { stream: true });
        }
      } finally {
        if (onAbort) signal.removeEventListener('abort', cancelReader);
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      out += decoder.decode();
      return truncateUtf8(out, maxBytes);
    }
    let raw = '';
    if (response && typeof response.text === 'function') {
      const pending = Promise.resolve().then(() => response.text());
      pending.catch(() => {});
      raw = String(await raceAbort(pending));
    }
    return truncateUtf8(raw, maxBytes);
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function extractMessageText(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.content)) return null;
  const parts = [];
  for (const block of payload.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('').trim();
}

function extractErrorMessage(raw, status) {
  let message = '';
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string') message = data.error.message;
      else if (typeof data.error === 'string') message = data.error;
      else if (typeof data.message === 'string') message = data.message;
    }
  } catch {
    message = '';
  }
  if (!message) message = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return maskSecrets(message).slice(0, 200) || `HTTP ${status}`;
}

/**
 * Минимальный проверочный запрос к модели (до 16 токенов ответа).
 * direct — api.tokenrouter.com с ключом TokenRouter; proxy — 127.0.0.1 с
 * мастер-ключом профиля. Ключ уходит только в заголовке x-api-key.
 */
async function testModelRequest(options = {}) {
  const {
    mode,
    modelId,
    apiKey,
    masterKey,
    port,
    profileDir = '',
    verifyOwner = null,
    prompt = 'ping',
    maxTokens = 16,
    fetchImpl = globalThis.fetch,
    timeoutMs = 25000,
    userAgent = 'TokenRouterStudio/1.0',
  } = options;
  if (!isValidModelId(modelId)) return { ok: false, error: { code: 'INVALID_MODEL' } };
  let url;
  let key;
  if (mode === 'direct') {
    if (!isValidKeyShape(apiKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
    url = `${API_BASE}/v1/messages`;
    key = apiKey;
  } else if (mode === 'proxy') {
    if (!isValidMasterKeyShape(masterKey)) return { ok: false, error: { code: 'KEY_MISSING' } };
    if (!parsePort(port)) return { ok: false, error: { code: 'INVALID_PORT' } };
    url = `http://127.0.0.1:${port}/v1/messages`;
    key = masterKey;
    // Мастер-ключ нельзя отправлять первому попавшемуся локальному слушателю:
    // убеждаемся, что порт принадлежит процессу этого профиля.
    const checkOwner = typeof verifyOwner === 'function' ? verifyOwner : profileDir ? verifyProfileProxyOwner : null;
    if (checkOwner) {
      let verdict = 'UNKNOWN';
      try {
        verdict = String(await checkOwner(port, profileDir)).toUpperCase();
      } catch {
        verdict = 'UNKNOWN';
      }
      if (verdict !== 'OK') {
        return { ok: false, error: { code: verdict === 'NONE' ? 'NETWORK' : 'PORT_IN_USE' } };
      }
    }
  } else {
    return { ok: false, error: { code: 'INVALID_MODE' } };
  }
  if (typeof fetchImpl !== 'function') return { ok: false, error: { code: 'NETWORK' } };
  const tokens = Math.max(1, Math.min(64, Number.isInteger(maxTokens) ? maxTokens : 16));
  const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim().slice(0, 200) : 'ping';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 25000));
  const started = Date.now();
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': ANTHROPIC_VERSION,
          accept: 'application/json',
          'user-agent': userAgent,
        },
        body: JSON.stringify({ model: modelId, max_tokens: tokens, messages: [{ role: 'user', content: text }] }),
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch (error) {
      const latencyMs = Date.now() - started;
      if (error && (error.name === 'AbortError' || controller.signal.aborted)) {
        return { ok: false, error: { code: 'TIMEOUT' }, latencyMs };
      }
      return { ok: false, error: { code: 'NETWORK' }, latencyMs };
    }
    let raw = '';
    try {
      raw = await readResponseText(response, controller.signal, MAX_TEST_RESPONSE_BYTES);
    } catch (error) {
      const aborted = controller.signal.aborted || (error && error.name === 'AbortError');
      if (aborted) {
        return { ok: false, error: { code: 'TIMEOUT' }, latencyMs: Date.now() - started };
      }
      raw = '';
    }
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      const status = response.status;
      let code = 'API_ERROR';
      if (status === 401 || status === 403) code = 'KEY_REJECTED';
      else if (status === 429) code = 'RATE_LIMITED';
      else if (status === 404) code = 'MODEL_NOT_FOUND';
      return {
        ok: false,
        latencyMs,
        error: { code, status, message: extractErrorMessage(raw, status) },
      };
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return { ok: false, latencyMs, error: { code: 'BAD_RESPONSE', status: response.status } };
    }
    const messageText = extractMessageText(payload);
    if (messageText === null) {
      return { ok: false, latencyMs, error: { code: 'BAD_RESPONSE', status: response.status } };
    }
    return {
      ok: true,
      latencyMs,
      status: response.status,
      text: messageText.slice(0, 300),
      model: typeof payload.model === 'string' ? payload.model.slice(0, 128) : modelId,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Статистика кэша DeepSeek из summary.json (только чтение, без ключей).
 */
function parseCacheUpdated(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{9,13}$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) ? numeric : null;
    }
    const normalized = trimmed.includes('T') || !trimmed.includes(' ') ? trimmed : trimmed.replace(' ', 'T');
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readCacheSummary(options = {}) {
  const { stateDir, env = process.env, homeDir = os.homedir(), readFileSync = fs.readFileSync, statSync = fs.statSync } = options;
  const dir =
    typeof stateDir === 'string' && stateDir
      ? stateDir
      : env.LITELLM_CACHE_STATE_DIR || path.join(homeDir, CACHE_STATE_REL);
  const file = path.join(path.resolve(dir), 'summary.json');
  let raw;
  try {
    if (readFileSync === fs.readFileSync) {
      const stat = statSync(file);
      if (!stat || typeof stat.size !== 'number' || stat.size > MAX_CACHE_SUMMARY_BYTES) return { available: false };
    }
    raw = String(readFileSync(file, 'utf8'));
  } catch {
    return { available: false };
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_CACHE_SUMMARY_BYTES) return { available: false };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { available: false };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { available: false };
  const toCount = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  const readBucket = (raw) => {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const calls = toCount(source.calls);
    const hit = toCount(source.hit);
    const miss = toCount(source.miss);
    const total = hit + miss;
    // Legacy summaries sometimes stored only `hit` plus a precomputed hit_rate.
    let hitRate =
      !Number.isFinite(source.miss) && Number.isFinite(source.hit_rate)
        ? source.hit_rate
        : total > 0
          ? hit / total
          : Number.isFinite(source.hit_rate)
            ? source.hit_rate
            : 0;
    if (!Number.isFinite(hitRate) || hitRate < 0) hitRate = 0;
    if (hitRate > 1) hitRate = 1;
    return { calls, hit, miss, hitRate, updated: parseCacheUpdated(source.updated) };
  };
  const readSources = (raw) => {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
      provider: readBucket(source.provider),
      estimate: readBucket(source.estimate),
    };
  };
  const summary = readBucket(data);
  summary.available = true;
  summary.bySource = readSources(data.by_source);
  summary.byProfile = {};
  if (data.by_profile && typeof data.by_profile === 'object' && !Array.isArray(data.by_profile)) {
    for (const id of Object.keys(data.by_profile).slice(0, 64)) {
      if (id !== 'legacy' && !/^trp_[a-f0-9]{24}$/.test(id)) continue;
      const raw = data.by_profile[id];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = readBucket(raw);
      entry.bySource = readSources(raw.by_source);
      summary.byProfile[id] = entry;
    }
  }
  return summary;
}

function cacheStateDir(options = {}) {
  const { env = process.env, homeDir = os.homedir() } = options;
  return env.LITELLM_CACHE_STATE_DIR || path.join(homeDir, CACHE_STATE_REL);
}

module.exports = {
  MASTER_KEY_PATTERN,
  SETTINGS_FILE_RE,
  CACHE_STATE_REL,
  isValidMasterKeyShape,
  resolveProfileDir,
  readProfileSettings,
  readProfileSecrets,
  buildProfileView,
  applyApiKeyUpdate,
  shortcutFileName,
  shortcutWriteOperation,
  shortcutIconPath,
  buildShortcutPayload,
  extractMessageText,
  testModelRequest,
  readCacheSummary,
  cacheStateDir,
};
