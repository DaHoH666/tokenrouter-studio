'use strict';

/**
 * Управление локальным LiteLLM-прокси профиля (B2): проверка состояния через
 * 127.0.0.1, запуск/остановка только процессов этого профиля (совпадает путь к
 * его config.yaml), хвост proxy.log с маскировкой секретов.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { maskSecrets } = require('./about');
const { powershellPath } = require('./deps');

const PROXY_HOST = '127.0.0.1';
const LOG_FILE = 'proxy.log';
const LOG_MARKERS = [
  { needle: 'failed to locate pyvenv.cfg', code: 'LITELLM_BROKEN' },
  { needle: 'TypeError: NoneType takes no arguments', code: 'LITELLM_INCOMPLETE' },
  { needle: 'LiteLLM was not found', code: 'LITELLM_MISSING' },
];
const ANSI_RE = new RegExp('\\u001b\\[[0-9;?]*[ -/]*[@-~]', 'g');

function assertPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    const error = new Error('INVALID_PORT');
    throw error;
  }
  return port;
}

function proxyBaseUrl(port) {
  return `http://${PROXY_HOST}:${assertPort(port)}`;
}

/**
 * Разбирает env-файл профиля (KEY=VALUE, строки с # — комментарии).
 * Возвращает объект без прототипа; ничего не выполняет и не логирует.
 */
function parseEnvText(text) {
  const result = Object.create(null);
  if (typeof text !== 'string') return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    result[key] = value;
  }
  return result;
}

function readEnvFile(profileDir, { readFileSync = fs.readFileSync } = {}) {
  try {
    return parseEnvText(String(readFileSync(path.join(path.resolve(profileDir), 'env'), 'utf8')));
  } catch {
    return null;
  }
}

function checkPortListening(port, { connectImpl = (options) => net.createConnection(options), timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        if (socket && typeof socket.destroy === 'function') socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    try {
      socket = connectImpl({ host: PROXY_HOST, port: assertPort(port) });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (!socket || typeof socket.on !== 'function') {
      clearTimeout(timer);
      finish(false);
      return;
    }
    socket.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Проверяет /health/liveliness и (если задан masterKey) /v1/models с
 * Authorization: Bearer <masterKey>. Только 127.0.0.1, без редиректов.
 */
async function probeProxy({ port, masterKey, fetchImpl = globalThis.fetch, timeoutMs = 3000, probeFn } = {}) {
  if (typeof probeFn === 'function') {
    return probeFn({ port, masterKey, timeoutMs });
  }
  const base = proxyBaseUrl(port);
  const result = { healthOk: false, modelsOk: false, httpStatus: 0, modelCount: 0, code: 'NOT_RUNNING' };
  if (typeof fetchImpl !== 'function') {
    result.code = 'NETWORK';
    return result;
  }
  const common = { method: 'GET', redirect: 'error', credentials: 'omit', headers: { Accept: 'application/json' } };
  try {
    const health = await fetchWithTimeout(fetchImpl, `${base}/health/liveliness`, common, timeoutMs);
    result.httpStatus = health.status;
    if (!health.ok) {
      result.code = 'HTTP_ERROR';
      return result;
    }
    result.healthOk = true;
  } catch (error) {
    result.code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NOT_RUNNING';
    return result;
  }
  if (typeof masterKey !== 'string' || masterKey.length === 0) {
    result.code = 'NO_KEY';
    return result;
  }
  try {
    const models = await fetchWithTimeout(
      fetchImpl,
      `${base}/v1/models`,
      { ...common, headers: { Accept: 'application/json', Authorization: `Bearer ${masterKey}` } },
      timeoutMs,
    );
    result.httpStatus = models.status;
    if (models.status === 401 || models.status === 403) {
      result.code = 'MASTER_KEY_MISMATCH';
      return result;
    }
    if (!models.ok) {
      result.code = 'HTTP_ERROR';
      return result;
    }
    let payload = null;
    try {
      payload = await models.json();
    } catch {
      payload = null;
    }
    if (!payload || !Array.isArray(payload.data)) {
      result.code = 'BAD_RESPONSE';
      return result;
    }
    result.modelsOk = true;
    result.modelCount = payload.data.length;
    result.code = 'OK';
    return result;
  } catch (error) {
    result.code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
    return result;
  }
}

/**
 * Определяет состояние прокси профиля:
 *   running   — health + /v1/models с мастер-ключом профиля отвечают;
 *   mismatch  — health отвечает, но мастер-ключ не подходит (старый профиль/порт);
 *   foreign   — порт слушает кто-то другой (health не отвечает);
 *   unhealthy — health отвечает, но /v1/models падает;
 *   stopped   — порт свободен.
 */
async function diagnoseProxyStatus({
  port,
  masterKey,
  fetchImpl,
  timeoutMs = 3000,
  isPortListening = checkPortListening,
  probeFn,
} = {}) {
  assertPort(port);
  const probe = await probeProxy({ port, masterKey, fetchImpl, timeoutMs, probeFn });
  if (probe.healthOk && probe.modelsOk) {
    return { ...probe, state: 'running', code: 'OK', port };
  }
  if (probe.healthOk) {
    if (probe.code === 'MASTER_KEY_MISMATCH') return { ...probe, state: 'mismatch', code: 'MASTER_KEY_MISMATCH', port };
    return { ...probe, state: 'unhealthy', code: probe.code || 'UNHEALTHY', port };
  }
  let listening = false;
  try {
    listening = Boolean(await isPortListening(port));
  } catch {
    listening = false;
  }
  if (listening) return { ...probe, state: 'foreign', code: 'PORT_IN_USE', port };
  return { ...probe, state: 'stopped', code: 'NOT_RUNNING', port };
}

function tailLog(profileDir, { maxLines = 40, maxBytes = 65536, readFileSync = fs.readFileSync } = {}) {
  let raw = '';
  try {
    const buffer = readFileSync(path.join(path.resolve(profileDir), LOG_FILE));
    const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
    raw = text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
  } catch {
    return { exists: false, text: '' };
  }
  const lines = raw.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const tail = lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
  return { exists: true, text: maskSecrets(tail) };
}

// Останавливает только процессы этого профиля: python запускается с
// `--config "<профиль>\config.yaml"`, поэтому в командной строке есть путь к
// папке профиля. Остальные LiteLLM-прокси (другие профили) не затрагиваются.
const STOP_PROFILE_PROXY_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$profileDir = $env:TR_STOP_PROFILE_DIR',
  'if (-not $profileDir) { exit 0 }',
  "$needle = $profileDir.TrimEnd('\\') + '\\'",
  '$self = $PID',
  'for ($attempt = 0; $attempt -lt 5; $attempt++) {',
  '  $procs = @(Get-CimInstance Win32_Process | Where-Object {',
  '    $_.ProcessId -ne $self -and (',
  '      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($needle, [StringComparison]::OrdinalIgnoreCase)) -or',
  '      ($_.CommandLine -and $_.CommandLine.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
  '    )',
  '  })',
  '  if ($procs.Count -eq 0) { break }',
  '  foreach ($p in $procs) { & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null }',
  '  Start-Sleep -Milliseconds 400',
  '}',
  'exit 0',
].join('\n');

function stopProfileProxyProcesses(profileDir, options = {}) {
  const { platform = process.platform, env = process.env, spawnFn = spawn, timeoutMs = 20000 } = options;
  const dir = typeof profileDir === 'string' && profileDir.trim() ? path.resolve(profileDir) : '';
  if (platform !== 'win32' || !dir) return Promise.resolve({ stopped: true, skipped: true });
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawnFn(
        powershellPath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', STOP_PROFILE_PROXY_SCRIPT],
        {
          windowsHide: true,
          stdio: 'ignore',
          env: { ...env, TR_STOP_PROFILE_DIR: dir },
        },
      );
    } catch {
      finish({ stopped: false });
      return;
    }
    timer = setTimeout(() => {
      try {
        if (child && typeof child.kill === 'function') child.kill();
      } catch {
        /* ignore */
      }
      finish({ stopped: false });
    }, timeoutMs);
    if (child && typeof child.on === 'function') {
      child.on('error', () => finish({ stopped: false }));
      child.on('close', (code) => finish({ stopped: code === 0 }));
    } else {
      finish({ stopped: true });
    }
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectLogFailure(logText) {
  for (const marker of LOG_MARKERS) {
    if (logText.includes(marker.needle)) return marker.code;
  }
  return '';
}

/**
 * Запускает proxy.cmd профиля скрыто (detached), вывод дописывается в
 * proxy.log, и ждёт готовности прокси (health + /v1/models).
 */
async function startProxy(options = {}) {
  const {
    profileDir,
    port,
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    fetchImpl = globalThis.fetch,
    probeFn,
    readLog = (dir, offset) => {
      try {
        const buffer = readFileSync(path.join(dir, LOG_FILE));
        const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
        return offset > 0 && offset <= text.length ? text.slice(offset) : offset > 0 ? '' : text;
      } catch {
        return '';
      }
    },
    sleepFn = defaultSleep,
    waitTimeoutMs = 60000,
    pollMs = 1000,
    openLog = (file) => fs.openSync(file, 'a'),
    closeLog = (fd) => fs.closeSync(fd),
    statSize = (file) => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    },
  } = options;
  if (platform !== 'win32') return { ok: false, code: 'UNSUPPORTED' };
  if (typeof profileDir !== 'string' || !profileDir.trim()) return { ok: false, code: 'INVALID_PROFILE' };
  let base;
  try {
    base = assertPort(port);
  } catch {
    return { ok: false, code: 'INVALID_PORT' };
  }
  const dir = path.resolve(profileDir);
  const envValues = readEnvFile(dir);
  const masterKey = envValues && envValues.LITELLM_MASTER_KEY ? envValues.LITELLM_MASTER_KEY : '';
  if (!masterKey) return { ok: false, code: 'KEY_MISSING' };
  const script = path.join(dir, 'proxy.cmd');
  if (!fs.existsSync(script)) return { ok: false, code: 'NOT_FOUND' };
  // Only lines written by this run are checked for startup errors, so a marker
  // left in proxy.log by an older broken attempt does not fail a good start.
  let logOffset = 0;
  try {
    logOffset = Math.max(0, Number(statSize(path.join(dir, LOG_FILE))) || 0);
  } catch {
    logOffset = 0;
  }

  let logFd = null;
  try {
    logFd = openLog(path.join(dir, LOG_FILE));
  } catch {
    logFd = null;
  }
  let child;
  try {
    const stdio = logFd === null ? 'ignore' : ['ignore', logFd, logFd];
    child = spawnFn(env.ComSpec || env.COMSPEC || 'cmd.exe', ['/d', '/c', 'proxy.cmd'], {
      cwd: dir,
      detached: true,
      stdio,
      windowsHide: true,
      env,
    });
  } catch {
    if (logFd !== null) {
      try {
        closeLog(logFd);
      } catch {
        /* ignore */
      }
    }
    return { ok: false, code: 'SPAWN_FAILED' };
  } finally {
    // The child keeps its own duplicated handle; the parent copy is not needed.
  }
  if (logFd !== null) {
    try {
      closeLog(logFd);
    } catch {
      /* ignore */
    }
  }
  let spawnFailed = false;
  if (child && typeof child.on === 'function') {
    child.on('error', () => {
      spawnFailed = true;
    });
  }
  if (child && typeof child.unref === 'function') child.unref();
  if (spawnFailed) return { ok: false, code: 'SPAWN_FAILED' };

  const deadline = Date.now() + Math.max(1000, Number(waitTimeoutMs) || 60000);
  for (;;) {
    const probe = await probeProxy({ port: base, masterKey, fetchImpl, probeFn, timeoutMs: 1500 });
    if (probe.healthOk && probe.modelsOk) return { ok: true, port: base };
    if (probe.healthOk && probe.code === 'MASTER_KEY_MISMATCH') return { ok: false, code: 'PORT_IN_USE' };
    let logText = '';
    try {
      const tail = readLog(dir, logOffset);
      logText = typeof tail === 'string' ? tail : tail && typeof tail.text === 'string' ? tail.text : '';
    } catch {
      logText = '';
    }
    const failure = detectLogFailure(logText);
    if (failure) return { ok: false, code: failure };
    if (spawnFailed) return { ok: false, code: 'SPAWN_FAILED' };
    if (Date.now() >= deadline) return { ok: false, code: 'TIMEOUT' };
    await sleepFn(Math.max(100, Number(pollMs) || 1000));
  }
}

/**
 * Ждёт, пока прокси профиля перестанет отвечать на health (после остановки
 * процессов). Возвращает { ok, stopped }.
 */
async function stopProxy(options = {}) {
  const {
    port,
    fetchImpl = globalThis.fetch,
    probeFn,
    isPortListening = checkPortListening,
    sleepFn = defaultSleep,
    timeoutMs = 6000,
    pollMs = 400,
  } = options;
  let base;
  try {
    base = assertPort(port);
  } catch {
    return { ok: false, code: 'INVALID_PORT' };
  }
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 6000);
  for (;;) {
    const probe = await probeProxy({ port: base, masterKey: '', fetchImpl, probeFn, timeoutMs: 1000 });
    if (!probe.healthOk) {
      const listening = await isPortListening(base).catch(() => false);
      if (!listening) return { ok: true, stopped: true };
    }
    if (Date.now() >= deadline) return { ok: true, stopped: false };
    await sleepFn(Math.max(100, Number(pollMs) || 400));
  }
}

function waitForProxyHealth(options = {}) {
  return stopProxy(options).then(() => startProxy(options));
}

module.exports = {
  PROXY_HOST,
  LOG_FILE,
  LOG_MARKERS,
  STOP_PROFILE_PROXY_SCRIPT,
  assertPort,
  proxyBaseUrl,
  parseEnvText,
  readEnvFile,
  checkPortListening,
  probeProxy,
  diagnoseProxyStatus,
  tailLog,
  detectLogFailure,
  stopProfileProxyProcesses,
  startProxy,
  stopProxy,
  waitForProxyHealth,
};
