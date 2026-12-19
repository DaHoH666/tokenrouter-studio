'use strict';

/**
 * Управление локальным LiteLLM-прокси профиля (B2): проверка состояния через
 * 127.0.0.1, запуск/остановка только процессов этого профиля (совпадает путь к
 * его config.yaml), хвост proxy.log с маскировкой секретов.
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { maskSecrets, maskHome } = require('./about');
const { powershellPath } = require('./deps');

const PROXY_HOST = '127.0.0.1';
const LOG_FILE = 'proxy.log';
// Максимальный размер тела ответа /v1/models (5 МиБ): защита от вредоносного
// или сломанного слушателя на локальном порту.
const MAX_PROBE_BYTES = 5 * 1024 * 1024;
// Сколько байт нового хвоста proxy.log читать на каждом опросе startProxy.
const MAX_START_LOG_BYTES = 65536;
const OWNER_CHECK_TIMEOUT_MS = 6000;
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

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Единый дедлайн на запрос: таймер держит AbortController до конца чтения тела
 * ответа (а не только до получения заголовков) и отклоняет aborted при
 * истечении времени, даже если fetch/поток игнорируют signal.
 */
function makeDeadline(timeoutMs) {
  const controller = new AbortController();
  const ms = Math.max(1, Number(timeoutMs) > 0 ? Number(timeoutMs) : 3000);
  let expired = false;
  let rejectAbort = null;
  const aborted = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  aborted.catch(() => {});
  const timer = setTimeout(() => {
    expired = true;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    rejectAbort(abortError());
  }, ms);
  return {
    signal: controller.signal,
    aborted,
    get expired() {
      return expired;
    },
    cancel() {
      clearTimeout(timer);
    },
  };
}

function discardResponseBody(response) {
  try {
    const body = response && response.body;
    if (!body) return;
    if (typeof body.cancel === 'function') {
      const pending = body.cancel();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

function readContentLength(response) {
  try {
    const headers = response && response.headers;
    if (!headers || typeof headers.get !== 'function') return null;
    const raw = headers.get('content-length');
    if (raw === null || raw === undefined || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Читает тело ответа с жёстким лимитом байт и под тем же дедлайном, что и
 * запрос. Возвращает { ok, tooLarge, text } либо { ok, tooLarge, payload } для
 * заглушек без потока. Бросает AbortError по таймауту.
 */
async function readBodyCapped(response, deadline, maxBytes) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : MAX_PROBE_BYTES;
  const declared = readContentLength(response);
  if (declared !== null && declared > limit) {
    discardResponseBody(response);
    return { ok: false, tooLarge: true, text: '' };
  }
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    const cancelReader = () => {
      try {
        Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        /* ignore */
      }
    };
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), deadline.aborted]);
        if (done) break;
        const chunk = Buffer.from(value instanceof Uint8Array ? value : Buffer.from(value || []));
        total += chunk.length;
        if (total > limit) {
          cancelReader();
          return { ok: false, tooLarge: true, text: '' };
        }
        chunks.push(chunk);
      }
    } catch (error) {
      cancelReader();
      throw error;
    }
    return { ok: true, tooLarge: false, text: Buffer.concat(chunks).toString('utf8') };
  }
  if (response && typeof response.text === 'function') {
    const pending = Promise.resolve().then(() => response.text());
    pending.catch(() => {});
    const raw = await Promise.race([pending, deadline.aborted]);
    const text = typeof raw === 'string' ? raw : '';
    if (Buffer.byteLength(text, 'utf8') > limit) return { ok: false, tooLarge: true, text: '' };
    return { ok: true, tooLarge: false, text };
  }
  if (response && typeof response.json === 'function') {
    const pending = Promise.resolve().then(() => response.json());
    pending.catch(() => {});
    const payload = await Promise.race([pending, deadline.aborted]);
    return { ok: true, tooLarge: false, payload };
  }
  return { ok: true, tooLarge: false, text: '' };
}

// Проверяет, что слушающий 127.0.0.1:<port> процесс — это LiteLLM-прокси
// именно этого профиля (python/uvicorn/litellm с --config "<profile>\config.yaml").
// Возвращает 'OK' | 'FOREIGN' | 'NONE' | 'UNKNOWN' | 'UNSUPPORTED'.
const OWNER_CHECK_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$port = 0',
  '[void][int]::TryParse($env:TR_PROXY_PORT, [ref]$port)',
  '$profileDir = $env:TR_PROXY_PROFILE_DIR',
  "if ($port -le 0 -or -not $profileDir) { 'UNKNOWN'; exit 0 }",
  "$needle = $profileDir.TrimEnd('\\') + '\\'",
  "$configRegex = '(?i)--config(?:=|\\s+)\"?' + [regex]::Escape($needle + 'config.yaml') + '\"?(?=\\s|$)'",
  "$proxyImages = @('python.exe', 'pythonw.exe', 'litellm.exe', 'litellm-proxy.exe', 'uvicorn.exe', 'uv.exe')",
  "$conns = @(Get-NetTCPConnection -LocalPort $port -State Listen | Where-Object { @('127.0.0.1', '0.0.0.0', '::1', '::') -contains [string]$_.LocalAddress })",
  '$pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)',
  "if ($pids.Count -eq 0) { 'NONE'; exit 0 }",
  'foreach ($procId in $pids) {',
  '  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue',
  "  if (-not $p -or -not ($proxyImages -contains ([string]$p.Name).ToLowerInvariant()) -or -not $p.CommandLine -or -not [regex]::IsMatch($p.CommandLine, $configRegex)) { 'FOREIGN'; exit 0 }",
  '}',
  "'OK'",
  'exit 0',
].join('\n');

function verifyProfileProxyOwner(port, profileDir, options = {}) {
  const { platform = process.platform, env = process.env, spawnFn = spawn, timeoutMs = OWNER_CHECK_TIMEOUT_MS } = options;
  let safePort;
  try {
    safePort = assertPort(port);
  } catch {
    return Promise.resolve('UNKNOWN');
  }
  const dir = typeof profileDir === 'string' && profileDir.trim() ? path.resolve(profileDir) : '';
  if (!dir || dir === path.parse(dir).root) return Promise.resolve('UNKNOWN');
  if (platform !== 'win32') return Promise.resolve('UNSUPPORTED');
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let timer = null;
    let output = '';
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(verdict);
    };
    try {
      child = spawnFn(
        powershellPath(env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', OWNER_CHECK_SCRIPT],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...env, TR_PROXY_PORT: String(safePort), TR_PROXY_PROFILE_DIR: dir },
        },
      );
    } catch {
      finish('UNKNOWN');
      return;
    }
    if (child && child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        if (output.length < 256) output += String(chunk || '');
      });
    }
    timer = setTimeout(() => {
      try {
        if (child && typeof child.kill === 'function') child.kill();
      } catch {
        /* ignore */
      }
      finish('UNKNOWN');
    }, timeoutMs);
    if (child && typeof child.on === 'function') {
      child.on('error', () => finish('UNKNOWN'));
      child.on('close', () => {
        const verdict = output.trim().toUpperCase();
        if (verdict === 'OK' || verdict === 'FOREIGN' || verdict === 'NONE') finish(verdict);
        else finish('UNKNOWN');
      });
    } else {
      finish('UNKNOWN');
    }
  });
}

/**
 * Проверяет /health/liveliness и (если задан masterKey) /v1/models с
 * Authorization: Bearer <masterKey>. Только 127.0.0.1, без редиректов.
 * Если задан profileDir, перед отправкой мастер-ключа проверяется, что
 * слушающий порт процесс — собственный прокси этого профиля
 * (verifyProfileProxyOwner); иначе ключ не отправляется и код FOREIGN_LISTENER.
 * Тело ответа читается с лимитом maxBytes и под тем же дедлайном, что и запрос.
 */
async function probeProxy({
  port,
  masterKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
  probeFn,
  profileDir,
  verifyOwner,
  maxBytes = MAX_PROBE_BYTES,
} = {}) {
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

  const healthDeadline = makeDeadline(timeoutMs);
  try {
    const pending = Promise.resolve().then(() =>
      fetchImpl(`${base}/health/liveliness`, { ...common, signal: healthDeadline.signal }),
    );
    pending.catch(() => {});
    const health = await Promise.race([pending, healthDeadline.aborted]);
    result.httpStatus = health.status;
    discardResponseBody(health);
    if (!health.ok) {
      result.code = 'HTTP_ERROR';
      return result;
    }
    result.healthOk = true;
  } catch (error) {
    result.code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NOT_RUNNING';
    return result;
  } finally {
    healthDeadline.cancel();
  }

  if (typeof masterKey !== 'string' || masterKey.length === 0) {
    result.code = 'NO_KEY';
    return result;
  }

  if (profileDir) {
    const checkOwner = typeof verifyOwner === 'function' ? verifyOwner : verifyProfileProxyOwner;
    let owner = 'UNKNOWN';
    try {
      const verdict = await checkOwner(port, profileDir);
      owner = typeof verdict === 'string' ? verdict.trim().toUpperCase() : 'UNKNOWN';
    } catch {
      owner = 'UNKNOWN';
    }
    if (owner !== 'OK') {
      result.code = 'FOREIGN_LISTENER';
      return result;
    }
  }

  const modelsDeadline = makeDeadline(timeoutMs);
  try {
    const pending = Promise.resolve().then(() =>
      fetchImpl(`${base}/v1/models`, {
        ...common,
        headers: { Accept: 'application/json', Authorization: `Bearer ${masterKey}` },
        signal: modelsDeadline.signal,
      }),
    );
    pending.catch(() => {});
    const models = await Promise.race([pending, modelsDeadline.aborted]);
    result.httpStatus = models.status;
    if (models.status === 401 || models.status === 403) {
      discardResponseBody(models);
      result.code = 'MASTER_KEY_MISMATCH';
      return result;
    }
    if (!models.ok) {
      discardResponseBody(models);
      result.code = 'HTTP_ERROR';
      return result;
    }
    let read;
    try {
      read = await readBodyCapped(models, modelsDeadline, maxBytes);
    } catch (error) {
      result.code = error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
      return result;
    }
    if (!read.ok) {
      result.code = 'BAD_RESPONSE';
      return result;
    }
    let payload = null;
    if (Object.prototype.hasOwnProperty.call(read, 'payload')) {
      payload = read.payload;
    } else {
      try {
        payload = JSON.parse(read.text);
      } catch {
        payload = null;
      }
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
  } finally {
    modelsDeadline.cancel();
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
  profileDir,
  verifyOwner,
  fetchImpl,
  timeoutMs = 3000,
  isPortListening = checkPortListening,
  probeFn,
} = {}) {
  assertPort(port);
  const probe = await probeProxy({ port, masterKey, profileDir, verifyOwner, fetchImpl, timeoutMs, probeFn });
  if (probe.healthOk && probe.code === 'FOREIGN_LISTENER') {
    return { ...probe, state: 'foreign', code: 'FOREIGN_LISTENER', port };
  }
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

function readTailBytes(file, maxBytes, readFileSync = fs.readFileSync) {
  let size = null;
  try {
    size = fs.statSync(file).size;
  } catch {
    size = null;
  }
  if (size !== null && size > maxBytes) {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, size - maxBytes);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  const buffer = readFileSync(file);
  return Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
}

function tailLog(profileDir, { maxLines = 40, maxBytes = 65536, readFileSync = fs.readFileSync } = {}) {
  let raw = '';
  try {
    const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 65536;
    raw = readTailBytes(path.join(path.resolve(profileDir), LOG_FILE), limit, readFileSync);
  } catch {
    return { exists: false, text: '' };
  }
  const lines = raw.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const tail = lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
  return { exists: true, text: maskSecrets(maskHome(tail, os.homedir())) };
}

// Останавливает только процессы LiteLLM-прокси этого профиля: прокси
// запускается с `--config "<профиль>\config.yaml"`. Claude Code с
// `--settings "<профиль>\settings.<slug>.json"`, терминалы и любые другие
// процессы, лишь упоминающие папку профиля, не затрагиваются.
const STOP_PROFILE_PROXY_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$profileDir = $env:TR_STOP_PROFILE_DIR',
  'if (-not $profileDir) { exit 0 }',
  "$needle = $profileDir.TrimEnd('\\') + '\\'",
  "$configRegex = '(?i)--config(?:=|\\s+)\"?' + [regex]::Escape($needle + 'config.yaml') + '\"?(?=\\s|$)'",
  "$proxyImages = @('python.exe', 'pythonw.exe', 'litellm.exe', 'litellm-proxy.exe', 'uvicorn.exe', 'uv.exe')",
  '$self = $PID',
  'for ($attempt = 0; $attempt -lt 5; $attempt++) {',
  '  $procs = @(Get-CimInstance Win32_Process | Where-Object {',
  '    $_.ProcessId -ne $self -and $_.CommandLine -and',
  "    ($proxyImages -contains ([string]$_.Name).ToLowerInvariant()) -and",
  '    [regex]::IsMatch($_.CommandLine, $configRegex)',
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
  // Never scan/kill processes for a drive root or filesystem root.
  if (dir === path.parse(dir).root) return Promise.resolve({ stopped: true, skipped: true });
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
    verifyOwner,
    // offset — размер proxy.log в байтах на момент старта: возвращаем только
    // байты, дописанные запуском (не разрезая многобайтовые символы UTF-8).
    // Читается ограниченный хвост нового участка (MAX_START_LOG_BYTES), а не
    // весь файл целиком на каждом опросе.
    readLog = (dir, offset) => {
      let fd = null;
      try {
        fd = fs.openSync(path.join(dir, LOG_FILE), 'r');
        const size = fs.fstatSync(fd).size;
        const from = offset > 0 && offset <= size ? offset : 0;
        const start = Math.max(from, size - MAX_START_LOG_BYTES);
        const length = size - start;
        if (length <= 0) return '';
        const buffer = Buffer.alloc(length);
        const bytesRead = fs.readSync(fd, buffer, 0, length, start);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } catch {
        return '';
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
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
    const probe = await probeProxy({ port: base, masterKey, profileDir: dir, verifyOwner, fetchImpl, probeFn, timeoutMs: 1500 });
    if (probe.healthOk && probe.modelsOk) return { ok: true, port: base };
    if (probe.healthOk && probe.code === 'MASTER_KEY_MISMATCH') return { ok: false, code: 'PORT_IN_USE' };
    // Someone else is answering on this port: the master key was not sent and
    // starting our own proxy on the same port cannot succeed.
    if (probe.healthOk && probe.code === 'FOREIGN_LISTENER') return { ok: false, code: 'PORT_IN_USE' };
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
  MAX_PROBE_BYTES,
  STOP_PROFILE_PROXY_SCRIPT,
  OWNER_CHECK_SCRIPT,
  assertPort,
  proxyBaseUrl,
  parseEnvText,
  readEnvFile,
  checkPortListening,
  probeProxy,
  diagnoseProxyStatus,
  verifyProfileProxyOwner,
  tailLog,
  detectLogFailure,
  stopProfileProxyProcesses,
  startProxy,
  stopProxy,
  waitForProxyHealth,
};
