'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const {
  CLAUDE_INSTALL_SCRIPT,
  UV_INSTALL_SCRIPT,
  STOP_LITELLM_PROCESSES_SCRIPT,
  LITELLM_A2A_PACKAGE,
  detectDependencies,
  planDependencySteps,
  litellmToolDirFromEnvironment,
  stopLitellmToolProcesses,
  buildStepCommand,
  runCommandProcess,
  ensureDependencies,
} = require('../src/main/deps');

const HOME = 'C:\\Users\\Alice';
const LOCAL = 'C:\\Users\\Alice\\AppData\\Local';
const ENV = { SystemRoot: 'C:\\Windows', LOCALAPPDATA: LOCAL, APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' };
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const UV_VENV = path.join(ENV.APPDATA, 'uv', 'tools', 'litellm');
const UV_PY_HOME = path.join(ENV.APPDATA, 'uv', 'python', 'cpython-3.13.18-windows-x86_64-none');
const SHIM_BYTES = Buffer.from(
  `junk#!${path.join(UV_VENV, 'Scripts', 'python.exe')}\0rest`,
  'utf8',
);
const LITELLM_ARGS = [
  'tool',
  'install',
  '--force',
  '--python',
  '3.13',
  '--with',
  LITELLM_A2A_PACKAGE,
  'litellm[proxy]',
];

function createFakeLitellmFs(baseExists, { broken = false, missingA2a = false } = {}) {
  const venvPaths = new Set([
    path.join(UV_VENV, 'pyvenv.cfg'),
    path.join(UV_VENV, 'Scripts', 'python.exe'),
    path.join(UV_VENV, 'Lib', 'site-packages', 'litellm'),
    path.join(UV_VENV, 'Lib', 'site-packages', 'a2a'),
    path.join(UV_PY_HOME, 'python.exe'),
  ]);
  if (broken) venvPaths.delete(path.join(UV_VENV, 'pyvenv.cfg'));
  if (missingA2a) venvPaths.delete(path.join(UV_VENV, 'Lib', 'site-packages', 'a2a'));
  return {
    exists: (p) => {
      try {
        return baseExists(p) || venvPaths.has(p);
      } catch {
        return venvPaths.has(p);
      }
    },
    readFileSync: (p) => {
      const name = String(p).toLowerCase();
      if (name.endsWith('litellm.exe')) return SHIM_BYTES;
      if (p === path.join(UV_VENV, 'pyvenv.cfg')) {
        return `home = ${UV_PY_HOME}\r\nversion_info = 3.13.18\r\n`;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

test('detectDependencies finds tools in ~/.local/bin without PATH', () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const present = new Set([
    path.join(localBin, 'claude.exe'),
    path.join(localBin, 'litellm.exe'),
    path.join(localBin, 'uv.exe'),
  ]);
  const fakeFs = createFakeLitellmFs((p) => present.has(p));
  let whichCalls = 0;
  const result = detectDependencies({
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: fakeFs.exists,
    readFileSync: fakeFs.readFileSync,
    which: () => {
      whichCalls += 1;
      return null;
    },
  });
  assert.deepEqual(result, {
    claude: { found: true, path: path.join(localBin, 'claude.exe') },
    litellm: { found: true, path: path.join(localBin, 'litellm.exe') },
    uv: { found: true, path: path.join(localBin, 'uv.exe') },
  });
  assert.equal(whichCalls, 3);
});

test('detectDependencies rejects a stale litellm.exe whose venv lost pyvenv.cfg', () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const shim = path.join(localBin, 'litellm.exe');
  const fakeFs = createFakeLitellmFs((p) => p === shim, { broken: true });
  const result = detectDependencies({
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: fakeFs.exists,
    readFileSync: fakeFs.readFileSync,
    which: () => null,
  });
  assert.equal(result.litellm.found, false);
  assert.equal(result.litellm.path, '');
});

test('detectDependencies rejects a LiteLLM environment without a2a-sdk', () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const shim = path.join(localBin, 'litellm.exe');
  const fakeFs = createFakeLitellmFs((p) => p === shim, { missingA2a: true });
  const result = detectDependencies({
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: fakeFs.exists,
    readFileSync: fakeFs.readFileSync,
    which: () => null,
  });
  assert.equal(result.litellm.found, false);
  assert.equal(result.litellm.path, '');
});

test('detectDependencies falls back to PATH and WinGet uv and reports missing tools', () => {
  const whichResult = {
    'claude.cmd': 'C:\\Tools\\claude.cmd',
    'uv.exe': 'C:\\Other\\uv.exe',
  };
  const result = detectDependencies({
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: (p) =>
      p === whichResult['claude.cmd'] || p === whichResult['uv.exe'] || p === LOCAL + '\\Microsoft\\WinGet\\Links\\uv.exe',
    which: (names) => {
      for (const name of names) if (whichResult[name]) return whichResult[name];
      return null;
    },
  });
  assert.equal(result.claude.found, true);
  assert.equal(result.claude.path, 'C:\\Tools\\claude.cmd');
  assert.equal(result.litellm.found, false);
  assert.equal(result.litellm.path, '');
  assert.equal(result.uv.found, true);
  assert.equal(result.uv.path, path.join(LOCAL, 'Microsoft', 'WinGet', 'Links', 'uv.exe'));
});

test('detectDependencies reports everything missing', () => {
  const result = detectDependencies({
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: () => false,
    which: () => null,
  });
  assert.equal(result.claude.found, false);
  assert.equal(result.litellm.found, false);
  assert.equal(result.uv.found, false);
});

const missing = {
  claude: { found: false, path: '' },
  litellm: { found: false, path: '' },
  uv: { found: false, path: '' },
};
const allPresent = {
  claude: { found: true, path: 'c' },
  litellm: { found: true, path: 'l' },
  uv: { found: true, path: 'u' },
};

test('planDependencySteps installs Claude always and LiteLLM only in proxy mode', () => {
  const direct = planDependencySteps({ detection: missing, mode: 'direct', platform: 'win32' });
  assert.deepEqual(direct.map((s) => s.id), ['claude']);

  const proxy = planDependencySteps({ detection: missing, mode: 'proxy', platform: 'win32' });
  assert.deepEqual(proxy.map((s) => s.id), ['claude', 'uv', 'litellm']);

  const proxyWithUv = planDependencySteps({
    detection: { ...missing, uv: { found: true, path: 'u' } },
    mode: 'proxy',
    platform: 'win32',
  });
  assert.deepEqual(proxyWithUv.map((s) => s.id), ['claude', 'litellm']);

  const allReady = planDependencySteps({ detection: allPresent, mode: 'proxy', platform: 'win32' });
  assert.deepEqual(allReady, []);

  const noClaude = planDependencySteps({
    detection: { ...allPresent, claude: { found: false, path: '' } },
    mode: 'proxy',
    platform: 'win32',
  });
  assert.deepEqual(noClaude.map((s) => s.id), ['claude']);
});

test('planDependencySteps marks steps unsupported on non-Windows', () => {
  const steps = planDependencySteps({ detection: missing, mode: 'proxy', platform: 'linux' });
  assert.equal(steps.length, 3);
  assert.ok(steps.every((s) => s.unsupported === true));
});

test('buildStepCommand returns fixed official commands only', () => {
  const claude = buildStepCommand('claude', missing, { platform: 'win32', env: ENV });
  assert.equal(claude.command, PS);
  assert.deepEqual(claude.args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
  ]);
  assert.equal(claude.args[5], CLAUDE_INSTALL_SCRIPT);
  assert.equal(claude.timeoutMs, 600000);

  const uv = buildStepCommand('uv', missing, { platform: 'win32', env: ENV });
  assert.equal(uv.args[5], UV_INSTALL_SCRIPT);
  assert.equal(uv.timeoutMs, 300000);

  const litellm = buildStepCommand('litellm', { ...missing, uv: { found: true, path: 'C:\\bin\\uv.exe' } }, {
    platform: 'win32',
    env: ENV,
  });
  assert.equal(litellm.command, 'C:\\bin\\uv.exe');
  assert.deepEqual(litellm.args, LITELLM_ARGS);
  assert.equal(litellm.timeoutMs, 900000);

  assert.equal(buildStepCommand('litellm', missing, { platform: 'win32', env: ENV }), null);
  assert.equal(buildStepCommand('claude', missing, { platform: 'linux', env: ENV }), null);
  assert.equal(buildStepCommand('unknown', missing, { platform: 'win32', env: ENV }), null);
});

test('stop script only targets processes inside the LiteLLM uv tool directory', () => {
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('TR_STOP_TOOL_DIR'));
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('Win32_Process'));
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('ExecutablePath.StartsWith($needle'));
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('CommandLine.IndexOf($needle'));
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('taskkill.exe /PID'));
  assert.ok(STOP_LITELLM_PROCESSES_SCRIPT.includes('$_.ProcessId -ne $self'));
  assert.equal(STOP_LITELLM_PROCESSES_SCRIPT.includes(UV_VENV), false);
});

test('litellmToolDirFromEnvironment resolves the uv tool environment path', () => {
  assert.equal(
    litellmToolDirFromEnvironment({ homeDir: HOME, env: ENV }),
    UV_VENV,
  );
  assert.equal(
    litellmToolDirFromEnvironment({
      homeDir: HOME,
      env: { ...ENV, UV_TOOL_DIR: 'D:\\uv-tools' },
    }),
    path.resolve('D:\\uv-tools', 'litellm'),
  );
});

function fakeStopChild() {
  return fakeChild();
}

test('stopLitellmToolProcesses runs the cleanup script with the tool dir in env', async () => {
  const calls = [];
  const child = fakeStopChild();
  const promise = stopLitellmToolProcesses(UV_VENV, {
    platform: 'win32',
    env: ENV,
    spawnFn: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    },
  });
  child.emit('close', 0);
  const result = await promise;
  assert.equal(result.stopped, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, PS);
  assert.deepEqual(calls[0].args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
  ]);
  assert.equal(calls[0].args[5], STOP_LITELLM_PROCESSES_SCRIPT);
  assert.equal(calls[0].options.env.TR_STOP_TOOL_DIR, UV_VENV);
  assert.equal(calls[0].options.windowsHide, true);
});

test('stopLitellmToolProcesses is a no-op off Windows and tolerates failures', async () => {
  let spawned = 0;
  const skipped = await stopLitellmToolProcesses(UV_VENV, {
    platform: 'linux',
    env: ENV,
    spawnFn: () => {
      spawned += 1;
      return fakeStopChild();
    },
  });
  assert.equal(skipped.stopped, true);
  assert.equal(spawned, 0);

  const empty = await stopLitellmToolProcesses('', {
    platform: 'win32',
    env: ENV,
    spawnFn: () => {
      spawned += 1;
      return fakeStopChild();
    },
  });
  assert.equal(empty.stopped, true);
  assert.equal(spawned, 0);

  const errorChild = fakeStopChild();
  const errored = stopLitellmToolProcesses(UV_VENV, {
    platform: 'win32',
    env: ENV,
    spawnFn: () => errorChild,
  });
  errorChild.emit('error', new Error('nope'));
  assert.equal((await errored).stopped, false);

  const failedChild = fakeStopChild();
  const failed = stopLitellmToolProcesses(UV_VENV, {
    platform: 'win32',
    env: ENV,
    spawnFn: () => failedChild,
  });
  failedChild.emit('close', 1);
  assert.equal((await failed).stopped, false);

  const thrown = await stopLitellmToolProcesses(UV_VENV, {
    platform: 'win32',
    env: ENV,
    spawnFn: () => {
      throw new Error('boom');
    },
  });
  assert.equal(thrown.stopped, false);
});

test('runCommandProcess resolves OK on exit 0 and collects output', async () => {
  const child = fakeChild();
  const promise = runCommandProcess('cmd', ['a'], { spawnFn: () => child, timeoutMs: 1000 });
  child.stdout.emit('data', 'hello ');
  child.stderr.emit('data', 'world');
  child.emit('close', 0);
  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.output, 'hello world');
});

test('runCommandProcess resolves EXIT_n on non-zero exit', async () => {
  const child = fakeChild();
  const promise = runCommandProcess('cmd', [], { spawnFn: () => child, timeoutMs: 1000 });
  child.emit('close', 3);
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXIT_3');
});

test('runCommandProcess reports SPAWN_FAILED on error event and sync throw', async () => {
  const child = fakeChild();
  const promise = runCommandProcess('cmd', [], { spawnFn: () => child, timeoutMs: 1000 });
  child.emit('error', new Error('nope'));
  assert.equal((await promise).code, 'SPAWN_FAILED');

  const thrown = await runCommandProcess('cmd', [], {
    spawnFn: () => {
      throw new Error('boom');
    },
    timeoutMs: 1000,
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, 'SPAWN_FAILED');
});

test('runCommandProcess kills the process on timeout', async () => {
  const child = fakeChild();
  const result = await runCommandProcess('cmd', [], { spawnFn: () => child, timeoutMs: 15 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(child.killed, true);
});

test('ensureDependencies installs uv before litellm and reports progress', async () => {
  let installed = false;
  const calls = [];
  const events = [];
  const fakeFs = createFakeLitellmFs(
    (p) => installed && (p.endsWith('claude.exe') || p.endsWith('litellm.exe') || p.endsWith('uv.exe')),
  );
  const detectOptions = {
    homeDir: HOME,
    platform: 'win32',
    env: ENV,
    exists: fakeFs.exists,
    readFileSync: fakeFs.readFileSync,
    which: () => null,
  };
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions,
    stopLitellmProcesses: async () => {},
    runCommand: async (command, args, opts) => {
      calls.push({ command, args, step: opts.step });
      installed = true;
      return { ok: true, code: 'OK' };
    },
    onProgress: (event) => events.push(event),
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(
    calls.map((c) => c.step),
    ['claude', 'uv', 'litellm'],
  );
  assert.deepEqual(calls[2].args, LITELLM_ARGS);
  assert.equal(outcome.results.claude.status, 'installed');
  assert.equal(outcome.results.uv.status, 'installed');
  assert.equal(outcome.results.litellm.status, 'installed');
  assert.ok(outcome.results.claude.path.endsWith('claude.exe'));
  assert.ok(outcome.results.litellm.path.endsWith('litellm.exe'));
  assert.deepEqual(
    events.map((e) => `${e.id}:${e.status}`),
    ['claude:start', 'claude:done', 'uv:start', 'uv:done', 'litellm:start', 'litellm:done'],
  );
});

test('ensureDependencies marks already installed tools as present and skips work', async () => {
  let calls = 0;
  const fakeFs = createFakeLitellmFs((p) => /claude\.exe$|litellm\.exe$|uv\.exe$/.test(p));
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: fakeFs.exists,
      readFileSync: fakeFs.readFileSync,
      which: () => null,
    },
    stopLitellmProcesses: async () => {},
    runCommand: async () => {
      calls += 1;
      return { ok: true, code: 'OK' };
    },
  });
  assert.equal(calls, 0);
  assert.deepEqual(outcome.results, {
    claude: { status: 'present' },
    litellm: { status: 'present' },
    uv: { status: 'present' },
  });
});

test('ensureDependencies reinstalls LiteLLM when its shim exists but venv is damaged', async () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const calls = [];
  let repaired = false;
  const baseExists = (p) =>
    p === path.join(localBin, 'claude.exe') ||
    p === path.join(localBin, 'uv.exe') ||
    p === path.join(localBin, 'litellm.exe');
  const brokenFs = createFakeLitellmFs(baseExists, { broken: true });
  const healthyFs = createFakeLitellmFs(baseExists);
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: (p) => (repaired ? healthyFs.exists(p) : brokenFs.exists(p)),
      readFileSync: (p) => (repaired ? healthyFs.readFileSync(p) : brokenFs.readFileSync(p)),
      which: () => null,
    },
    stopLitellmProcesses: async () => {},
    runCommand: async (command, args, opts) => {
      calls.push({ command, args, step: opts.step });
      if (opts.step === 'litellm') repaired = true;
      return { ok: true, code: 'OK' };
    },
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(
    calls.map((c) => c.step),
    ['litellm'],
  );
  assert.deepEqual(calls[0].args, LITELLM_ARGS);
  assert.equal(outcome.results.claude.status, 'present');
  assert.equal(outcome.results.uv.status, 'present');
  assert.equal(outcome.results.litellm.status, 'installed');
  assert.ok(outcome.results.litellm.path.endsWith('litellm.exe'));
});

test('ensureDependencies reinstalls LiteLLM when a2a-sdk is missing from its venv', async () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const calls = [];
  let repaired = false;
  const baseExists = (p) =>
    p === path.join(localBin, 'claude.exe') ||
    p === path.join(localBin, 'uv.exe') ||
    p === path.join(localBin, 'litellm.exe');
  const brokenFs = createFakeLitellmFs(baseExists, { missingA2a: true });
  const healthyFs = createFakeLitellmFs(baseExists);
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: (p) => (repaired ? healthyFs.exists(p) : brokenFs.exists(p)),
      readFileSync: (p) => (repaired ? healthyFs.readFileSync(p) : brokenFs.readFileSync(p)),
      which: () => null,
    },
    stopLitellmProcesses: async () => {},
    runCommand: async (command, args, opts) => {
      calls.push({ command, args, step: opts.step });
      if (opts.step === 'litellm') repaired = true;
      return { ok: true, code: 'OK' };
    },
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(
    calls.map((c) => c.step),
    ['litellm'],
  );
  assert.deepEqual(calls[0].args, LITELLM_ARGS);
  assert.equal(outcome.results.claude.status, 'present');
  assert.equal(outcome.results.uv.status, 'present');
  assert.equal(outcome.results.litellm.status, 'installed');
});

test('ensureDependencies reports NOT_DETECTED when installer succeeds but tool is missing', async () => {
  const events = [];
  const outcome = await ensureDependencies({
    mode: 'direct',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: () => false,
      which: () => null,
    },
    runCommand: async () => ({ ok: true, code: 'OK' }),
    onProgress: (e) => events.push(e),
  });
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.results.claude, { status: 'failed', code: 'NOT_DETECTED' });
  assert.deepEqual(outcome.results.litellm, { status: 'skipped' });
  assert.deepEqual(outcome.results.uv, { status: 'skipped' });
  assert.ok(events.some((e) => e.id === 'claude' && e.status === 'failed'));
});

test('ensureDependencies propagates command failure codes and continues to next step', async () => {
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: () => false,
      which: () => null,
    },
    stopLitellmProcesses: async () => {},
    runCommand: async (command, args, opts) => {
      if (opts.step === 'claude') return { ok: false, code: 'TIMEOUT' };
      if (opts.step === 'uv') throw new Error('crash');
      return { ok: true, code: 'OK' };
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.results.claude.code, 'TIMEOUT');
  assert.equal(outcome.results.uv.code, 'SPAWN_FAILED');
  // uv was never detected, so litellm cannot run even if uv installer "succeeded" logically
  assert.equal(outcome.results.litellm.code, 'UV_NOT_AVAILABLE');
});

test('ensureDependencies stops running LiteLLM processes before replacing the tool env', async () => {
  const localBin = path.join(HOME, '.local', 'bin');
  const order = [];
  const stopCalls = [];
  let repaired = false;
  const baseExists = (p) =>
    p === path.join(localBin, 'claude.exe') ||
    p === path.join(localBin, 'uv.exe') ||
    p === path.join(localBin, 'litellm.exe');
  const brokenFs = createFakeLitellmFs(baseExists, { missingA2a: true });
  const healthyFs = createFakeLitellmFs(baseExists);
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: (p) => (repaired ? healthyFs.exists(p) : brokenFs.exists(p)),
      readFileSync: (p) => (repaired ? healthyFs.readFileSync(p) : brokenFs.readFileSync(p)),
      which: () => null,
    },
    stopLitellmProcesses: async (toolDir, opts) => {
      stopCalls.push({ toolDir, opts });
      order.push('stop');
      throw new Error('stop failure must not block installation');
    },
    runCommand: async (command, args, opts) => {
      order.push(`run:${opts.step}`);
      if (opts.step === 'litellm') repaired = true;
      return { ok: true, code: 'OK' };
    },
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(order, ['stop', 'run:litellm']);
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].toolDir, UV_VENV);
  assert.equal(stopCalls[0].opts.platform, 'win32');
  assert.equal(outcome.results.litellm.status, 'installed');
});

test('ensureDependencies does not stop anything when no LiteLLM step is needed', async () => {
  const fakeFs = createFakeLitellmFs((p) => /claude\.exe$|litellm\.exe$|uv\.exe$/.test(p));
  let stopCalls = 0;
  const outcome = await ensureDependencies({
    mode: 'proxy',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: fakeFs.exists,
      readFileSync: fakeFs.readFileSync,
      which: () => null,
    },
    stopLitellmProcesses: async () => {
      stopCalls += 1;
    },
    runCommand: async () => ({ ok: true, code: 'OK' }),
  });
  assert.equal(outcome.ok, true);
  assert.equal(stopCalls, 0);

  let directStops = 0;
  await ensureDependencies({
    mode: 'direct',
    platform: 'win32',
    detectOptions: {
      homeDir: HOME,
      platform: 'win32',
      env: ENV,
      exists: () => false,
      which: () => null,
    },
    stopLitellmProcesses: async () => {
      directStops += 1;
    },
    runCommand: async () => ({ ok: true, code: 'OK' }),
  });
  assert.equal(directStops, 0);
});

test('ensureDependencies marks non-Windows steps as UNSUPPORTED', async () => {
  const outcome = await ensureDependencies({
    mode: 'direct',
    platform: 'linux',
    detectOptions: {
      homeDir: '/home/alice',
      platform: 'linux',
      env: ENV,
      exists: () => false,
      which: () => null,
    },
    runCommand: async () => {
      throw new Error('must not run');
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.results.claude.status, 'failed');
  assert.equal(outcome.results.claude.code, 'UNSUPPORTED');
});
