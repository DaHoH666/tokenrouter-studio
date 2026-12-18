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
} = require('./installer');
const { parseEnvText } = require('./proxy');
const { maskSecrets } = require('./about');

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

function resolveProfileDir(profileDir) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return '';
  const resolved = path.resolve(profileDir);
  if (!PROFILE_DIR_NAME_RE.test(path.basename(resolved))) return '';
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
  const launchPath =
    entry && typeof entry.launchPath === 'string' && entry.launchPath
      ? path.resolve(entry.launchPath)
      : dir && slug
        ? buildLaunchCommand(dir, slug, mode || 'direct')
        : '';
  const shortcutPath = entry && typeof entry.shortcutPath === 'string' ? entry.shortcutPath : '';
  const dirExists = safeExists(dir);
  return {
    dir,
    slug,
    modelId,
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
  const plan = createInstallPlan({
    modelId,
    apiKey,
    mode,
    masterKey,
    bypassPermissions: meta.bypassPermissions === true,
    cacheOptimizerSource: mode === 'proxy' ? cacheOptimizerSource : undefined,
  });
  if (meta.slug && meta.slug !== plan.slug) throw new Error('INVALID_PROFILE');
  const profileExists = (() => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  })();
  if (!profileExists) throw new Error('NOT_FOUND');

  let oldMasterKey = '';
  if (mode === 'proxy') {
    try {
      const oldEnv = parseEnvText(fs.readFileSync(path.join(dir, 'env'), 'utf8'));
      oldMasterKey = typeof oldEnv.LITELLM_MASTER_KEY === 'string' ? oldEnv.LITELLM_MASTER_KEY : '';
    } catch {
      oldMasterKey = '';
    }
  }

  const wanted = ['settings file', mode === 'proxy' ? 'env' : ''].filter(Boolean);
  const written = [];
  for (const file of plan.files) {
    const isSettings = file.name === `settings.${plan.slug}.json`;
    const isEnv = file.name === 'env';
    if (!isSettings && !isEnv) continue;
    if (isEnv && mode !== 'proxy') continue;
    const target = path.join(dir, file.name);
    atomicWrite(target, file.content);
    written.push(file.name);
  }
  if (wanted.length !== written.length) throw new Error('WRITE_FAILED');
  return {
    slug: plan.slug,
    displayName: plan.displayName,
    mode,
    port: plan.proxyPort || 0,
    masterKeyChanged: mode === 'proxy' ? oldMasterKey !== masterKey : false,
    files: written,
  };
}

function shortcutFileName(modelId, slug) {
  const safeName = friendlyName(modelId).replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || slug;
  return `Claude - ${safeName}.lnk`;
}

function buildShortcutPayload({ launchPath, dir, modelId, comSpec, execPath }) {
  if (typeof launchPath !== 'string' || !launchPath || launchPath.includes('"')) return null;
  if (typeof dir !== 'string' || !dir) return null;
  if (!isValidModelId(modelId)) return null;
  return {
    target: comSpec || 'cmd.exe',
    args: `/c "${path.resolve(launchPath)}"`,
    cwd: path.resolve(dir),
    description: `Claude Code — ${modelId} (TokenRouter Studio)`,
    icon: execPath || '',
    iconIndex: 0,
  };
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
    const latencyMs = Date.now() - started;
    let raw = '';
    if (typeof response.text === 'function') {
      try {
        raw = String(await response.text());
      } catch {
        raw = '';
      }
    }
    if (raw.length > 200000) raw = raw.slice(0, 200000);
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
function readCacheSummary(options = {}) {
  const { stateDir, env = process.env, homeDir = os.homedir(), readFileSync = fs.readFileSync } = options;
  const dir =
    typeof stateDir === 'string' && stateDir
      ? stateDir
      : env.LITELLM_CACHE_STATE_DIR || path.join(homeDir, CACHE_STATE_REL);
  let data;
  try {
    data = JSON.parse(String(readFileSync(path.join(path.resolve(dir), 'summary.json'), 'utf8')));
  } catch {
    return { available: false };
  }
  if (!data || typeof data !== 'object') return { available: false };
  const toCount = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  const calls = toCount(data.calls);
  const hit = toCount(data.hit);
  const miss = toCount(data.miss);
  let hitRate = Number.isFinite(data.hit_rate) ? data.hit_rate : calls > 0 ? hit / calls : 0;
  if (!Number.isFinite(hitRate) || hitRate < 0) hitRate = 0;
  if (hitRate > 1) hitRate = 1;
  return {
    available: true,
    calls,
    hit,
    miss,
    hitRate,
    updated: typeof data.updated === 'number' && Number.isFinite(data.updated) ? data.updated : null,
  };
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
  buildShortcutPayload,
  extractMessageText,
  testModelRequest,
  readCacheSummary,
  cacheStateDir,
};
