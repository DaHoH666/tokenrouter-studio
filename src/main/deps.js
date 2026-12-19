'use strict';

/**
 * Automatic installation of the tools a profile needs: Claude Code, uv and
 * LiteLLM. Commands are fixed constants (official installers) — nothing from
 * the renderer or the model catalog is ever interpolated into a command line.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const CLAUDE_INSTALL_URL = 'https://claude.ai/install.ps1';
const UV_INSTALL_URL = 'https://astral.sh/uv/install.ps1';
const LITELLM_PACKAGE = 'litellm[proxy]';
// litellm[proxy] (>=1.113) imports the A2A protocol helpers on proxy startup,
// but a2a-sdk is declared only in litellm's "extra-proxy" extra. Without it
// card_resolver.py fails at import time with "TypeError: NoneType takes no
// arguments" and the proxy never starts, so install it alongside the proxy.
const LITELLM_A2A_PACKAGE = 'a2a-sdk>=1.1.0,<2.0';
const LITELLM_PYTHON = '3.13';

const CLAUDE_INSTALL_SCRIPT =
  "$ErrorActionPreference = 'Stop'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " +
  `irm '${CLAUDE_INSTALL_URL}' | iex`;
const UV_INSTALL_SCRIPT =
  "$ErrorActionPreference = 'Stop'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " +
  `irm '${UV_INSTALL_URL}' | iex`;

// Before `uv tool install --force` replaces the LiteLLM tool environment, a
// proxy started by an earlier profile may still be running from that venv.
// On Windows the running Python keeps `...\uv\tools\litellm` locked, so uv
// fails with "failed to remove directory ...: Access is denied. (os error 5)"
// and leaves a half-removed environment behind. Stop only Python/LiteLLM
// processes whose executable lives inside this exact tool directory; unrelated
// processes that merely mention the path on their command line are left alone.
// The path travels via an environment variable, never through the command line.
const STOP_LITELLM_PROCESSES_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$toolDir = $env:TR_STOP_TOOL_DIR',
  'if (-not $toolDir) { exit 0 }',
  "$needle = $toolDir.TrimEnd('\\') + '\\'",
  '$self = $PID',
  "$toolImages = @('python.exe', 'pythonw.exe', 'litellm.exe', 'litellm-proxy.exe', 'uvicorn.exe')",
  'for ($attempt = 0; $attempt -lt 5; $attempt++) {',
  '  $procs = @(Get-CimInstance Win32_Process | Where-Object {',
  '    $_.ProcessId -ne $self -and $_.ExecutablePath -and',
  '    ($toolImages -contains ([string]$_.Name).ToLowerInvariant()) -and',
  '    $_.ExecutablePath.StartsWith($needle, [StringComparison]::OrdinalIgnoreCase)',
  '  })',
  '  if ($procs.Count -eq 0) { break }',
  '  foreach ($p in $procs) { & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null }',
  '  Start-Sleep -Milliseconds 400',
  '}',
  'exit 0',
].join('\n');

const TIMEOUTS = {
  claude: 10 * 60 * 1000,
  uv: 5 * 60 * 1000,
  litellm: 15 * 60 * 1000,
};

function defaultWhich(names) {
  if (process.platform === 'win32') {
    // Resolve on PATH in-process instead of parsing where.exe output: where.exe
    // prints in the OEM code page (CP866 on Russian Windows), which corrupts
    // non-ASCII paths when decoded as UTF-8, and it also searches the current
    // directory first. Only absolute PATH entries are considered.
    const rawPath = process.env.PATH || process.env.Path || '';
    const dirs = [];
    for (const entry of rawPath.split(path.delimiter)) {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!dir || !path.isAbsolute(dir) || /^[\\/]{2}[?.][\\/]/.test(dir)) continue;
      if (!dirs.includes(dir)) dirs.push(dir);
    }
    const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean);
    for (const name of names) {
      const hasExt = path.extname(name) !== '';
      for (const dir of dirs) {
        const candidates = [path.join(dir, name)];
        if (!hasExt) for (const ext of exts) candidates.push(path.join(dir, name + ext));
        for (const candidate of candidates) {
          try {
            if (fs.statSync(candidate).isFile()) return candidate;
          } catch {
            /* not here */
          }
        }
      }
    }
    return null;
  }
  for (const name of names) {
    try {
      const out = execFileSync('which', [name], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 3000,
      }).toString();
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (first) return first;
    } catch {
      /* not found */
    }
  }
  return null;
}

function firstExisting(candidates, exists) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (exists(candidate)) return path.resolve(candidate);
    } catch {
      /* ignore */
    }
  }
  return null;
}

// uv installs Windows tools as a small trampoline exe in ~/.local/bin that
// stores the absolute path to the tool venv's python.exe as a #! shebang.
const SHIM_PYTHON_RE = /#!([A-Za-z]:[\\/][^\r\n\0"]{0,1024}?python\.exe)/i;

function extractShimPythonPath(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const match = text.match(SHIM_PYTHON_RE);
  return match ? match[1] : '';
}

function readPyvenvHomeInfo(cfg) {
  const match = String(cfg || '').match(/^\s*home\s*=\s*(.+?)\s*$/mi);
  if (!match) return '';
  return match[1].replace(/^"|"$/g, '').trim();
}

function hasLitellmSitePackages(sitePackages, exists) {
  // `a2a` is the import package installed by a2a-sdk.
  return (
    exists(path.join(sitePackages, 'litellm')) &&
    exists(path.join(sitePackages, 'a2a'))
  );
}

function isLitellmVenvHealthy(venvDir, { exists, readFileSync }) {
  if (!venvDir) return false;
  try {
    const cfgPath = path.join(venvDir, 'pyvenv.cfg');
    if (!exists(cfgPath)) return false;
    const homeDir = readPyvenvHomeInfo(readFileSync(cfgPath));
    if (!homeDir) return false;
    if (!exists(path.join(homeDir, 'python.exe'))) return false;
    if (!exists(path.join(venvDir, 'Scripts', 'python.exe'))) return false;
    if (!hasLitellmSitePackages(path.join(venvDir, 'Lib', 'site-packages'), exists)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * A litellm.exe from an interrupted uninstall/install can survive without its
 * uv tool venv (or with a damaged venv missing pyvenv.cfg), and an older
 * install can lack a2a-sdk. Such a shim fails with "failed to locate
 * pyvenv.cfg" or "TypeError: NoneType takes no arguments" instead of starting
 * the proxy, so it must not be reported as an installed LiteLLM.
 */
function isLitellmCandidateHealthy(filePath, { exists, readFileSync, defaultVenvDir }) {
  if (!/\.exe$/i.test(filePath)) return true;
  let pythonPath = '';
  try {
    pythonPath = extractShimPythonPath(readFileSync(filePath));
  } catch {
    return false;
  }
  if (!pythonPath) {
    // Unknown exe layout: accept it only if the default uv tool venv is intact.
    return isLitellmVenvHealthy(defaultVenvDir, { exists, readFileSync });
  }
  const scriptsDir = path.dirname(pythonPath);
  if (path.basename(scriptsDir).toLowerCase() === 'scripts') {
    return isLitellmVenvHealthy(path.dirname(scriptsDir), { exists, readFileSync });
  }
  // Non-venv interpreter (for example a global pip install).
  try {
    return (
      exists(pythonPath) &&
      hasLitellmSitePackages(path.join(path.dirname(pythonPath), 'Lib', 'site-packages'), exists)
    );
  } catch {
    return false;
  }
}

function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Detects Claude Code, LiteLLM and uv without relying on the current process
 * PATH alone: the official Claude Code installer puts its binary into
 * `~/.local/bin`, which is not visible to an already running process.
 */
function detectDependencies(options = {}) {
  const {
    homeDir = os.homedir(),
    platform = process.platform,
    exists = fs.existsSync,
    readFileSync = fs.readFileSync,
    which = defaultWhich,
    env = process.env,
  } = options;
  const win = platform === 'win32';
  const localBin = path.join(homeDir, '.local', 'bin');
  const localAppData = win ? env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local') : '';
  const appData = win ? env.APPDATA || path.join(homeDir, 'AppData', 'Roaming') : '';
  const uvToolDir = env.UV_TOOL_DIR || (appData ? path.join(appData, 'uv', 'tools') : '');
  const defaultLitellmVenv = uvToolDir ? path.join(uvToolDir, 'litellm') : '';

  const claudePath = firstExisting(
    [
      win ? path.join(localBin, 'claude.exe') : path.join(localBin, 'claude'),
      which(win ? ['claude.cmd', 'claude.exe', 'claude'] : ['claude']),
    ],
    exists,
  );

  const litellmCandidates = [
    win ? path.join(localBin, 'litellm.exe') : path.join(localBin, 'litellm'),
    which(win ? ['litellm.exe', 'litellm.cmd', 'litellm'] : ['litellm']),
  ];
  const isHealthyCandidate = (candidate) =>
    !win ||
    isLitellmCandidateHealthy(candidate, { exists, readFileSync, defaultVenvDir: defaultLitellmVenv });
  let litellmPath = null;
  for (const candidate of litellmCandidates) {
    if (!candidate) continue;
    try {
      if (!exists(candidate)) continue;
    } catch {
      continue;
    }
    if (isHealthyCandidate(candidate)) {
      litellmPath = path.resolve(candidate);
      break;
    }
  }

  const uvCandidates = [win ? path.join(localBin, 'uv.exe') : path.join(localBin, 'uv')];
  if (win && localAppData) {
    uvCandidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'uv.exe'));
  }
  // .cmd/.bat wrappers cannot be spawned without a shell (Node rejects them
  // with EINVAL) and their contents contain cmd metacharacters, so only a real
  // uv.exe is accepted; the app then installs its own uv.exe instead of
  // reporting a unusable wrapper as present.
  uvCandidates.push(which(win ? ['uv.exe'] : ['uv']));
  const uvPath = firstExisting(uvCandidates, exists);

  return {
    claude: { found: Boolean(claudePath), path: claudePath || '' },
    litellm: { found: Boolean(litellmPath), path: litellmPath || '' },
    uv: { found: Boolean(uvPath), path: uvPath || '' },
  };
}

function planDependencySteps({ detection, mode, platform = process.platform, forceLitellm = false }) {
  const steps = [];
  if (!detection || !detection.claude || !detection.claude.found) {
    steps.push({ id: 'claude', message: 'Устанавливаю Claude Code…' });
  }
  if (mode === 'proxy') {
    const litellmFound = Boolean(detection && detection.litellm && detection.litellm.found);
    // forceLitellm: a present but damaged LiteLLM environment is reinstalled.
    if (!litellmFound || forceLitellm === true) {
      if (!detection || !detection.uv || !detection.uv.found) {
        steps.push({ id: 'uv', message: 'Устанавливаю uv…' });
      }
      steps.push({
        id: 'litellm',
        message: 'Устанавливаю или восстанавливаю LiteLLM — это может занять несколько минут…',
      });
    }
  }
  if (platform !== 'win32') {
    // The distributed build is Windows-only; keep detection usable elsewhere.
    return steps.map((step) => ({ ...step, unsupported: true }));
  }
  return steps;
}

function litellmToolDirFromEnvironment(options = {}) {
  const { env = process.env, homeDir = os.homedir() } = options;
  const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  const uvToolDir = env.UV_TOOL_DIR || path.join(appData, 'uv', 'tools');
  const dir = path.resolve(uvToolDir, 'litellm');
  try {
    // Running processes report long paths in CIM even when launched via an
    // 8.3 short path, so compare against the canonical path when possible.
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

function stopLitellmToolProcesses(toolDir, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    timeoutMs = 20000,
    killTree = terminateProcessTree,
  } = options;
  if (platform !== 'win32' || !toolDir) return Promise.resolve({ stopped: true });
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
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', STOP_LITELLM_PROCESSES_SCRIPT],
        {
          windowsHide: true,
          stdio: 'ignore',
          env: { ...env, TR_STOP_TOOL_DIR: toolDir },
        },
      );
    } catch {
      finish({ stopped: false });
      return;
    }
    timer = setTimeout(() => {
      let killing;
      try {
        killing = Promise.resolve(killTree(child, { env }));
      } catch {
        killing = Promise.reject(new Error('kill failed'));
      }
      killing
        .catch(() => {
          try {
            if (child && typeof child.kill === 'function') child.kill();
          } catch {
            /* ignore */
          }
        })
        .then(() => finish({ stopped: false }));
    }, timeoutMs);
    if (typeof child.on === 'function') {
      child.on('error', () => finish({ stopped: false }));
      child.on('close', (code) => finish({ stopped: code === 0 }));
    } else {
      finish({ stopped: true });
    }
  });
}

function buildStepCommand(stepId, detection, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const ps = powershellPath(env);
  if (stepId === 'claude') {
    return {
      command: ps,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', CLAUDE_INSTALL_SCRIPT],
      timeoutMs: TIMEOUTS.claude,
    };
  }
  if (stepId === 'uv') {
    return {
      command: ps,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', UV_INSTALL_SCRIPT],
      timeoutMs: TIMEOUTS.uv,
    };
  }
  if (stepId === 'litellm') {
    const uvPath = detection && detection.uv && detection.uv.found ? detection.uv.path : '';
    if (!uvPath || /\.(cmd|bat)$/i.test(uvPath)) return null;
    return {
      command: uvPath,
      // --force is required so a stale/broken uv tool environment is replaced
      // instead of being reported as already installed. --with pins the A2A
      // runtime dependency that litellm[proxy] forgets to declare.
      args: [
        'tool',
        'install',
        '--force',
        '--python',
        LITELLM_PYTHON,
        '--with',
        LITELLM_A2A_PACKAGE,
        LITELLM_PACKAGE,
      ],
      timeoutMs: TIMEOUTS.litellm,
    };
  }
  return null;
}

/**
 * Terminates a child process together with its descendants. On Windows
 * `child.kill()` only terminates the direct process, so an installer
 * (PowerShell, uv, pip, ...) can leave downloaders or build processes
 * running after a timeout. `taskkill /T /F` ends the whole tree; the returned
 * promise settles when taskkill finishes (or after a safety timeout), not
 * before, so callers do not resolve while the tree is still alive.
 */
function terminateProcessTree(child, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    timeoutMs = 8000,
    taskkillPath = path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'taskkill.exe'),
  } = options;
  return new Promise((resolve) => {
    let settled = false;
    let killer = null;
    let timer = null;
    const finish = (method) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(method);
    };
    const fallback = () => {
      try {
        if (child && typeof child.kill === 'function') child.kill();
      } catch {
        /* ignore */
      }
    };
    if (platform !== 'win32') {
      fallback();
      finish('kill');
      return;
    }
    const pid = child && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : 0;
    if (!pid) {
      // No live pid (already exited or a test double): direct kill is all we can do.
      fallback();
      finish('kill');
      return;
    }
    timer = setTimeout(() => {
      fallback();
      try {
        if (killer && typeof killer.kill === 'function') killer.kill();
      } catch {
        /* ignore */
      }
      finish('timeout');
    }, timeoutMs);
    try {
      killer = spawnFn(taskkillPath, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        env,
      });
    } catch {
      fallback();
      finish('error');
      return;
    }
    if (!killer || typeof killer.on !== 'function') {
      // Synchronous test double: no events to wait for.
      fallback();
      finish('spawned');
      return;
    }
    killer.on('error', () => {
      fallback();
      finish('error');
    });
    killer.on('close', (code) => {
      // taskkill exits non-zero when the process disappeared in the meantime;
      // make sure the direct child is gone in that case too.
      if (code !== 0) fallback();
      finish('taskkill');
    });
  });
}

function runCommandProcess(command, args, options = {}) {
  const {
    timeoutMs = 10 * 60 * 1000,
    spawnFn = spawn,
    env = process.env,
    killTree = terminateProcessTree,
    killWaitMs = 2000,
  } = options;
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    let timer = null;
    let killTimer = null;
    let timedOut = false;
    let child = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    try {
      child = spawnFn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch {
      resolve({ ok: false, code: 'SPAWN_FAILED', output: '' });
      return;
    }

    timer = setTimeout(() => {
      if (timedOut) return;
      timedOut = true;
      const complete = () => finish({ ok: false, code: 'TIMEOUT', output });
      let killing;
      try {
        killing = Promise.resolve(killTree(child, { env }));
      } catch {
        killing = Promise.reject(new Error('kill failed'));
      }
      killing
        .catch(() => {
          try {
            if (child && typeof child.kill === 'function') child.kill();
          } catch {
            /* ignore */
          }
        })
        .then(() => {
          if (settled) return;
          // Wait a little for the child to close so the remaining output is
          // collected, but never let a stuck handle block the installer.
          killTimer = setTimeout(complete, killWaitMs);
        });
    }, timeoutMs);

    const collect = (chunk) => {
      if (output.length < 8192) output += String(chunk);
    };
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', collect);
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', collect);
    if (typeof child.on === 'function') {
      child.on('error', () => finish({ ok: false, code: 'SPAWN_FAILED', output }));
      child.on('close', (code) => {
        if (timedOut) {
          finish({ ok: false, code: 'TIMEOUT', output });
          return;
        }
        finish({ ok: code === 0, code: code === 0 ? 'OK' : `EXIT_${code}`, output });
      });
    }
  });
}

const DONE_MESSAGES = {
  claude: 'Claude Code установлен.',
  uv: 'uv установлен.',
  litellm: 'LiteLLM установлен.',
};

const FAILED_MESSAGES = {
  claude: 'Не удалось установить Claude Code.',
  uv: 'Не удалось установить uv.',
  litellm: 'Не удалось установить LiteLLM.',
};

/**
 * Installs every missing component for the chosen mode. Never throws: each
 * step reports `installed` or `failed` with a stable code, and detection is
 * re-run after every step so the caller gets fresh tool paths.
 */
async function ensureDependencies(options = {}) {
  const {
    mode = 'direct',
    platform = process.platform,
    detectOptions = {},
    forceLitellm = false,
    runCommand = (command, args, runOptions) =>
      runCommandProcess(command, args, { timeoutMs: runOptions.timeoutMs }),
    stopLitellmProcesses = stopLitellmToolProcesses,
    onProgress = () => {},
  } = options;

  const detectOnce = () => detectDependencies({ platform, ...detectOptions });
  let detection = detectOnce();
  const results = {};
  for (const key of ['claude', 'litellm', 'uv']) {
    results[key] = { status: detection[key].found ? 'present' : 'skipped' };
  }

  const steps = planDependencySteps({ detection, mode, platform, forceLitellm });
  for (const step of steps) {
    const { id } = step;
    if (step.unsupported) {
      results[id] = { status: 'failed', code: 'UNSUPPORTED' };
      onProgress({ id, status: 'failed', message: FAILED_MESSAGES[id] });
      continue;
    }
    onProgress({ id, status: 'start', message: step.message });

    let outcome = null;
    if (id === 'litellm') detection = detectOnce();
    const command = buildStepCommand(id, detection, { platform });
    if (!command) {
      outcome = { ok: false, code: id === 'litellm' ? 'UV_NOT_AVAILABLE' : 'UNSUPPORTED' };
    } else {
      if (id === 'litellm' && platform === 'win32') {
        try {
          const toolDir = litellmToolDirFromEnvironment({
            env: detectOptions.env || process.env,
            homeDir: detectOptions.homeDir || os.homedir(),
          });
          await stopLitellmProcesses(toolDir, {
            platform,
            env: detectOptions.env || process.env,
          });
        } catch {
          /* best effort: the installer still runs and reports its own error */
        }
      }
      try {
        outcome = await runCommand(command.command, command.args, {
          timeoutMs: command.timeoutMs,
          step: id,
        });
      } catch {
        outcome = { ok: false, code: 'SPAWN_FAILED' };
      }
    }

    detection = detectOnce();
    const found = Boolean(detection[id] && detection[id].found);
    if (outcome && outcome.ok && found) {
      results[id] = { status: 'installed', path: detection[id].path };
      onProgress({ id, status: 'done', message: DONE_MESSAGES[id] });
    } else {
      const code = outcome && !outcome.ok ? outcome.code || 'INSTALL_FAILED' : 'NOT_DETECTED';
      results[id] = { status: 'failed', code };
      onProgress({ id, status: 'failed', message: FAILED_MESSAGES[id] });
    }
  }

  return {
    ok: steps.every((step) => results[step.id] && results[step.id].status === 'installed'),
    detection,
    results,
  };
}

/**
 * Запускает `<file> --version` и возвращает первую непустую строку (до 80
 * символов). .cmd/.bat-обёртки пропускаются: их нельзя запускать без shell.
 */
function readVersionOutput(filePath, options = {}) {
  const { platform = process.platform, runner = execFileSync, timeoutMs = 4000 } = options;
  if (typeof filePath !== 'string' || !filePath) return '';
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(filePath)) return '';
  const pick = (raw) =>
    String(raw || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      ?.slice(0, 80) || '';
  try {
    const out = runner(filePath, ['--version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    return pick(out);
  } catch (error) {
    if (error && error.stdout) return pick(error.stdout);
    return '';
  }
}

function defaultVenvDirFor({ homeDir, platform, env }) {
  if (platform === 'win32') return litellmToolDirFromEnvironment({ env, homeDir });
  const root = path.resolve(homeDir || os.homedir());
  return path.join(root, '.local', 'share', 'uv', 'tools', 'litellm');
}

/**
 * Подробная диагностика компонентов (B5): версии Claude Code и uv, целостность
 * окружения LiteLLM (pyvenv.cfg, интерпретатор, пакеты litellm и a2a).
 */
function diagnoseComponents(options = {}) {
  const {
    homeDir = os.homedir(),
    platform = process.platform,
    env = process.env,
    exists = fs.existsSync,
    readFileSync = fs.readFileSync,
    which = defaultWhich,
    runner = execFileSync,
  } = options;
  const detection = detectDependencies({ homeDir, platform, exists, readFileSync, which, env });
  const safeExists = (target) => {
    try {
      return Boolean(exists(target));
    } catch {
      return false;
    }
  };
  const safeRead = (target) => {
    try {
      return String(readFileSync(target));
    } catch {
      return '';
    }
  };
  const claude = {
    found: detection.claude.found,
    path: detection.claude.path,
    version: detection.claude.found ? readVersionOutput(detection.claude.path, { platform, runner }) : '',
  };
  const uv = {
    found: detection.uv.found,
    path: detection.uv.path,
    version: detection.uv.found ? readVersionOutput(detection.uv.path, { platform, runner }) : '',
  };

  const win = platform === 'win32';
  const venvDir = defaultVenvDirFor({ homeDir, platform, env });
  const checks = { pyvenv: false, homePython: false, python: false, litellm: false, a2a: false };
  const issues = [];
  if (!safeExists(venvDir)) {
    issues.push('venv_missing');
  } else {
    const cfgPath = path.join(venvDir, 'pyvenv.cfg');
    checks.pyvenv = safeExists(cfgPath);
    if (!checks.pyvenv) {
      issues.push('pyvenv_missing');
    } else {
      const homePath = readPyvenvHomeInfo(safeRead(cfgPath));
      checks.homePython = Boolean(homePath) && safeExists(path.join(homePath, win ? 'python.exe' : 'python3'));
      if (!checks.homePython) issues.push('home_python_missing');
    }
    const pythonExe = win ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
    checks.python = safeExists(pythonExe);
    if (!checks.python) issues.push('python_missing');
    const sitePackages = win
      ? path.join(venvDir, 'Lib', 'site-packages')
      : path.join(venvDir, 'lib', `python${LITELLM_PYTHON}`, 'site-packages');
    checks.litellm = safeExists(path.join(sitePackages, 'litellm'));
    checks.a2a = safeExists(path.join(sitePackages, 'a2a'));
    if (!checks.litellm) issues.push('litellm_missing');
    if (!checks.a2a) issues.push('a2a_missing');
  }
  const healthy = win
    ? checks.pyvenv && checks.homePython && checks.python && checks.litellm && checks.a2a
    : detection.litellm.found;
  const litellm = {
    found: detection.litellm.found,
    path: detection.litellm.path,
    healthy,
    venvDir,
    checks,
    issues,
  };
  const needsRepair = !claude.found || !litellm.found || !litellm.healthy;
  return { claude, uv, litellm, needsRepair };
}

module.exports = {
  CLAUDE_INSTALL_URL,
  UV_INSTALL_URL,
  LITELLM_PACKAGE,
  LITELLM_A2A_PACKAGE,
  LITELLM_PYTHON,
  CLAUDE_INSTALL_SCRIPT,
  UV_INSTALL_SCRIPT,
  STOP_LITELLM_PROCESSES_SCRIPT,
  defaultWhich,
  detectDependencies,
  planDependencySteps,
  litellmToolDirFromEnvironment,
  stopLitellmToolProcesses,
  buildStepCommand,
  terminateProcessTree,
  runCommandProcess,
  ensureDependencies,
  powershellPath,
  readPyvenvHomeInfo,
  readVersionOutput,
  diagnoseComponents,
};
