'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  PROXY_HOST,
  LOG_FILE,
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
} = require('../src/main/proxy');

const KEY = 'sk-test-key-1234567890abcdef';
const MASTER = `sk-${'cd'.repeat(24)}`;
const SECRET_MASTER = `sk-${'ef'.repeat(24)}`;

function tempDir(t, prefix = 'tr-proxy-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

function makeProfileDir(t, { envText, script = true } = {}) {
  const dir = path.join(tempDir(t), 'claude-profile');
  fs.mkdirSync(dir, { recursive: true });
  if (envText !== null) {
    fs.writeFileSync(path.join(dir, 'env'), envText === undefined ? `LITELLM_MASTER_KEY=${MASTER}\nTOKENROUTER_API_KEY=${KEY}\n` : envText);
  }
  if (script) fs.writeFileSync(path.join(dir, 'proxy.cmd'), '@echo off\r\n');
  return dir;
}

function fakeFetch(routes, calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    const pathname = new URL(url).pathname;
    const handler = routes[pathname];
    if (!handler) throw new Error(`unexpected request ${pathname}`);
    return handler(url, options);
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

test('assertPort and proxyBaseUrl accept only 1024..65535 on 127.0.0.1', () => {
  assert.equal(PROXY_HOST, '127.0.0.1');
  assert.equal(assertPort(1024), 1024);
  assert.equal(assertPort(65535), 65535);
  assert.equal(proxyBaseUrl(4001), 'http://127.0.0.1:4001');
  for (const bad of [0, 80, 1023, 65536, 70000, -1, 4001.5, '4001', null, undefined, NaN]) {
    assert.throws(() => assertPort(bad), /INVALID_PORT/);
  }
  assert.throws(() => proxyBaseUrl(80), /INVALID_PORT/);
});

test('parseEnvText reads KEY=VALUE lines without executing anything', () => {
  const parsed = parseEnvText(
    [
      '# comment TOKENROUTER_API_KEY=nope',
      '',
      'TOKENROUTER_API_KEY=sk-abc123',
      'LITELLM_MASTER_KEY="sk-quoted"',
      "DS_KEY='single'",
      'NO_EQUALS_LINE',
      '=novalue',
      '1BAD=x',
      'BAD KEY=x',
      '  SPACED  =  value with spaces  ',
      'EMPTY=',
    ].join('\r\n'),
  );
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(parsed.TOKENROUTER_API_KEY, 'sk-abc123');
  assert.equal(parsed.LITELLM_MASTER_KEY, 'sk-quoted');
  assert.equal(parsed.DS_KEY, "'single'");
  assert.equal(parsed.SPACED, 'value with spaces');
  assert.equal(parsed.EMPTY, '');
  assert.equal('NO_EQUALS_LINE' in parsed, false);
  assert.equal('1BAD' in parsed, false);
  assert.equal('BAD KEY' in parsed, false);
  assert.equal(Object.keys(parsed).length, 5);
  assert.deepEqual({ ...parseEnvText(null) }, {});
  assert.deepEqual({ ...parseEnvText(123) }, {});
});

test('readEnvFile reads the profile env file and returns null when missing', (t) => {
  const dir = tempDir(t);
  assert.equal(readEnvFile(dir), null);
  fs.writeFileSync(path.join(dir, 'env'), `TOKENROUTER_API_KEY=${KEY}\nLITELLM_MASTER_KEY=${MASTER}\n`);
  const env = readEnvFile(dir);
  assert.equal(env.TOKENROUTER_API_KEY, KEY);
  assert.equal(env.LITELLM_MASTER_KEY, MASTER);
  assert.equal(readEnvFile(dir, { readFileSync: () => { throw new Error('EACCES'); } }), null);
});

test('checkPortListening resolves true only when the local port accepts connections', async () => {
  const makeSocket = () => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    return socket;
  };

  let optionsSeen = null;
  const ok = await checkPortListening(4001, {
    connectImpl: (options) => {
      optionsSeen = options;
      const socket = makeSocket();
      setImmediate(() => socket.emit('connect'));
      return socket;
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(optionsSeen, { host: '127.0.0.1', port: 4001 });

  const refused = await checkPortListening(4001, {
    connectImpl: () => {
      const socket = makeSocket();
      setImmediate(() => socket.emit('error', new Error('ECONNREFUSED')));
      return socket;
    },
  });
  assert.equal(refused, false);

  const thrown = await checkPortListening(4001, {
    connectImpl: () => {
      throw new Error('boom');
    },
  });
  assert.equal(thrown, false);

  const silent = await checkPortListening(4001, { connectImpl: () => makeSocket(), timeoutMs: 20 });
  assert.equal(silent, false);

  let destroyed = false;
  const timed = await checkPortListening(4001, {
    connectImpl: () => {
      const socket = makeSocket();
      socket.destroy = () => {
        destroyed = true;
      };
      return socket;
    },
    timeoutMs: 10,
  });
  assert.equal(timed, false);
  assert.equal(destroyed, true);
});

test('probeProxy checks health and authorized /v1/models on 127.0.0.1 only', async () => {
  const calls = [];
  const fetchImpl = fakeFetch(
    {
      '/health/liveliness': () => jsonResponse(200, { status: 'healthy' }),
      '/v1/models': () => jsonResponse(200, { data: [{ id: 'a' }, { id: 'b' }] }),
    },
    calls,
  );
  const result = await probeProxy({ port: 4001, masterKey: MASTER, fetchImpl });
  assert.deepEqual(result, { healthOk: true, modelsOk: true, httpStatus: 200, modelCount: 2, code: 'OK' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'http://127.0.0.1:4001/health/liveliness');
  assert.equal(calls[1].url, 'http://127.0.0.1:4001/v1/models');
  for (const call of calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.credentials, 'omit');
  }
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.headers.Authorization, `Bearer ${MASTER}`);
});

test('probeProxy reports partial failures with precise codes', async () => {
  const healthOnly = await probeProxy({
    port: 4001,
    masterKey: '',
    fetchImpl: fakeFetch({ '/health/liveliness': () => jsonResponse(200, {}) }),
  });
  assert.equal(healthOnly.healthOk, true);
  assert.equal(healthOnly.modelsOk, false);
  assert.equal(healthOnly.code, 'NO_KEY');

  const mismatch = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({
      '/health/liveliness': () => jsonResponse(200, {}),
      '/v1/models': () => jsonResponse(401, { error: 'unauthorized' }),
    }),
  });
  assert.equal(mismatch.healthOk, true);
  assert.equal(mismatch.modelsOk, false);
  assert.equal(mismatch.code, 'MASTER_KEY_MISMATCH');
  assert.equal(mismatch.httpStatus, 401);

  const forbidden = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({
      '/health/liveliness': () => jsonResponse(200, {}),
      '/v1/models': () => jsonResponse(403, {}),
    }),
  });
  assert.equal(forbidden.code, 'MASTER_KEY_MISMATCH');

  const modelsError = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({
      '/health/liveliness': () => jsonResponse(200, {}),
      '/v1/models': () => jsonResponse(500, {}),
    }),
  });
  assert.equal(modelsError.healthOk, true);
  assert.equal(modelsError.code, 'HTTP_ERROR');
  assert.equal(modelsError.httpStatus, 500);

  const badShape = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({
      '/health/liveliness': () => jsonResponse(200, {}),
      '/v1/models': () => jsonResponse(200, { models: [] }),
    }),
  });
  assert.equal(badShape.code, 'BAD_RESPONSE');

  const healthError = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({ '/health/liveliness': () => jsonResponse(503, {}) }),
  });
  assert.equal(healthError.healthOk, false);
  assert.equal(healthError.code, 'HTTP_ERROR');
  assert.equal(healthError.httpStatus, 503);
});

test('probeProxy maps network errors and AbortError to NOT_RUNNING/TIMEOUT/NETWORK', async () => {
  const down = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(down.code, 'NOT_RUNNING');
  assert.equal(down.healthOk, false);

  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const timedOut = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: async () => {
      throw abort;
    },
  });
  assert.equal(timedOut.code, 'TIMEOUT');

  const modelsDown = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    fetchImpl: fakeFetch({
      '/health/liveliness': () => jsonResponse(200, {}),
      '/v1/models': async () => {
        throw new Error('socket hang up');
      },
    }),
  });
  assert.equal(modelsDown.healthOk, true);
  assert.equal(modelsDown.code, 'NETWORK');

  const noFetch = await probeProxy({ port: 4001, masterKey: MASTER, fetchImpl: null });
  assert.equal(noFetch.code, 'NETWORK');

  let seen = null;
  const viaProbe = await probeProxy({
    port: 4001,
    masterKey: MASTER,
    probeFn: async (args) => {
      seen = args;
      return { healthOk: true, modelsOk: true, code: 'OK', httpStatus: 200, modelCount: 1 };
    },
  });
  assert.equal(seen.port, 4001);
  assert.equal(seen.masterKey, MASTER);
  assert.equal(viaProbe.code, 'OK');

  await assert.rejects(() => probeProxy({ port: 80, masterKey: MASTER, fetchImpl: fakeFetch({}) }), /INVALID_PORT/);
});

test('diagnoseProxyStatus distinguishes running, mismatch, unhealthy, foreign and stopped', async () => {
  const base = { port: 4567, masterKey: MASTER };
  const running = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: true, modelsOk: true, code: 'OK', httpStatus: 200, modelCount: 3 }),
  });
  assert.equal(running.state, 'running');
  assert.equal(running.code, 'OK');
  assert.equal(running.port, 4567);
  assert.equal(running.modelCount, 3);

  const mismatch = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: true, modelsOk: false, code: 'MASTER_KEY_MISMATCH', httpStatus: 401 }),
  });
  assert.equal(mismatch.state, 'mismatch');
  assert.equal(mismatch.code, 'MASTER_KEY_MISMATCH');
  assert.equal(mismatch.healthOk, true);

  const unhealthy = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: true, modelsOk: false, code: 'BAD_RESPONSE', httpStatus: 200 }),
  });
  assert.equal(unhealthy.state, 'unhealthy');
  assert.equal(unhealthy.code, 'BAD_RESPONSE');

  const foreign = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING', httpStatus: 0 }),
    isPortListening: async () => true,
  });
  assert.equal(foreign.state, 'foreign');
  assert.equal(foreign.code, 'PORT_IN_USE');

  const stopped = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING', httpStatus: 0 }),
    isPortListening: async () => false,
  });
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.code, 'NOT_RUNNING');

  const listeningThrows = await diagnoseProxyStatus({
    ...base,
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING', httpStatus: 0 }),
    isPortListening: async () => {
      throw new Error('nope');
    },
  });
  assert.equal(listeningThrows.state, 'stopped');

  await assert.rejects(
    () =>
      diagnoseProxyStatus({
        port: 80,
        masterKey: MASTER,
        probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
      }),
    /INVALID_PORT/,
  );
});

test('tailLog masks secrets, strips ANSI and keeps only the last lines', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(tailLog(dir), { exists: false, text: '' });
  fs.writeFileSync(
    path.join(dir, LOG_FILE),
    ['start', '\u001b[31mError: bad key sk-abcdef1234567890\u001b[0m', `master Bearer ${MASTER}`, 'last line', ''].join('\r\n'),
  );
  const tail = tailLog(dir);
  assert.equal(tail.exists, true);
  assert.equal(tail.text.includes('\u001b'), false);
  assert.equal(tail.text.includes('sk-abcdef1234567890'), false);
  assert.equal(tail.text.includes(MASTER), false);
  assert.match(tail.text, /sk-••••/);
  assert.match(tail.text, /Bearer sk-••••/);
  assert.equal(tail.text.includes('abab'), false);
  assert.equal(tail.text.split('\n').pop(), 'last line');

  const many = [];
  for (let i = 0; i < 100; i++) many.push(`line ${i}`);
  fs.writeFileSync(path.join(dir, LOG_FILE), many.join('\n'));
  const lines = tailLog(dir, { maxLines: 5 }).text.split('\n');
  assert.deepEqual(lines, ['line 95', 'line 96', 'line 97', 'line 98', 'line 99']);
  assert.equal(tailLog(dir).text.split('\n').length, 40);
});

test('detectLogFailure recognises known LiteLLM startup failures', () => {
  assert.equal(detectLogFailure('failed to locate pyvenv.cfg in ...'), 'LITELLM_BROKEN');
  assert.equal(detectLogFailure('TypeError: NoneType takes no arguments'), 'LITELLM_INCOMPLETE');
  assert.equal(detectLogFailure('Error: LiteLLM was not found'), 'LITELLM_MISSING');
  assert.equal(detectLogFailure('INFO: Uvicorn running on http://127.0.0.1:4001'), '');
  assert.equal(detectLogFailure(''), '');
});

test('stopProfileProxyProcesses is Windows-only and targets only the profile path', async () => {
  const linux = await stopProfileProxyProcesses('C:\\Profiles\\p', { platform: 'linux' });
  assert.deepEqual(linux, { stopped: true, skipped: true });
  const empty = await stopProfileProxyProcesses('   ', { platform: 'win32' });
  assert.deepEqual(empty, { stopped: true, skipped: true });

  let spawned = null;
  const makeChild = () => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    return child;
  };

  const okChild = makeChild();
  const ok = await stopProfileProxyProcesses('C:\\Profiles\\p', {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    spawnFn: (cmd, args, options) => {
      spawned = { cmd, args, options };
      setImmediate(() => okChild.emit('close', 0));
      return okChild;
    },
  });
  assert.deepEqual(ok, { stopped: true });
  assert.equal(spawned.cmd, path.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  assert.equal(spawned.args[0], '-NoProfile');
  assert.equal(spawned.args.includes('-Command'), true);
  const script = spawned.args[spawned.args.length - 1];
  assert.match(script, /TR_STOP_PROFILE_DIR/);
  assert.match(script, /Get-CimInstance/);
  assert.match(script, /taskkill\.exe/);
  assert.equal(spawned.options.windowsHide, true);
  assert.equal(spawned.options.env.TR_STOP_PROFILE_DIR, path.resolve('C:\\Profiles\\p'));
  assert.equal(script.includes('C:\\Profiles\\p'), false, 'profile path must travel via env, not the command line');

  const failChild = makeChild();
  const failed = await stopProfileProxyProcesses('C:\\Profiles\\p', {
    platform: 'win32',
    env: {},
    spawnFn: () => {
      setImmediate(() => failChild.emit('close', 1));
      return failChild;
    },
  });
  assert.deepEqual(failed, { stopped: false });

  const errChild = makeChild();
  const errored = await stopProfileProxyProcesses('C:\\Profiles\\p', {
    platform: 'win32',
    env: {},
    spawnFn: () => {
      setImmediate(() => errChild.emit('error', new Error('ENOENT')));
      return errChild;
    },
  });
  assert.deepEqual(errored, { stopped: false });

  const threw = await stopProfileProxyProcesses('C:\\Profiles\\p', {
    platform: 'win32',
    env: {},
    spawnFn: () => {
      throw new Error('cannot spawn');
    },
  });
  assert.deepEqual(threw, { stopped: false });

  const hungChild = makeChild();
  const hung = await stopProfileProxyProcesses('C:\\Profiles\\p', {
    platform: 'win32',
    env: {},
    timeoutMs: 25,
    spawnFn: () => hungChild,
  });
  assert.deepEqual(hung, { stopped: false });
  assert.equal(hungChild.killed, true);
});

test('startProxy validates platform, profile and files before spawning', async (t) => {
  assert.deepEqual(await startProxy({ profileDir: 'C:\\Profiles\\p', port: 4001, platform: 'linux' }), {
    ok: false,
    code: 'UNSUPPORTED',
  });
  assert.deepEqual(await startProxy({ profileDir: '', port: 4001, platform: 'win32' }), {
    ok: false,
    code: 'INVALID_PROFILE',
  });
  assert.deepEqual(await startProxy({ profileDir: 'C:\\Profiles\\p', port: 80, platform: 'win32' }), {
    ok: false,
    code: 'INVALID_PORT',
  });

  const dirNoEnv = path.join(tempDir(t), 'x');
  fs.mkdirSync(dirNoEnv, { recursive: true });
  assert.deepEqual(await startProxy({ profileDir: dirNoEnv, port: 4001, platform: 'win32', env: {} }), {
    ok: false,
    code: 'KEY_MISSING',
  });
  const dirNoScript = path.join(tempDir(t), 'y');
  fs.mkdirSync(dirNoScript, { recursive: true });
  fs.writeFileSync(path.join(dirNoScript, 'env'), `LITELLM_MASTER_KEY=${MASTER}\n`);
  assert.deepEqual(await startProxy({ profileDir: dirNoScript, port: 4001, platform: 'win32', env: {} }), {
    ok: false,
    code: 'NOT_FOUND',
  });
});

test('startProxy spawns proxy.cmd hidden, detached and waits for readiness', async (t) => {
  const dir = makeProfileDir(t);
  let spawned = null;
  let opened = 0;
  let closed = 0;
  const result = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: (cmd, args, options) => {
      spawned = { cmd, args, options };
      return { on() {}, unref() {} };
    },
    probeFn: async () => ({ healthOk: true, modelsOk: true, code: 'OK', httpStatus: 200, modelCount: 1 }),
    openLog: () => {
      opened += 1;
      return 7;
    },
    closeLog: () => {
      closed += 1;
    },
    statSize: () => 0,
  });
  assert.deepEqual(result, { ok: true, port: 4001 });
  assert.equal(spawned.cmd, 'cmd.exe');
  assert.deepEqual(spawned.args, ['/d', '/c', 'proxy.cmd']);
  assert.equal(spawned.options.cwd, path.resolve(dir));
  assert.equal(spawned.options.detached, true);
  assert.equal(spawned.options.windowsHide, true);
  assert.deepEqual(spawned.options.stdio, ['ignore', 7, 7]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
});

test('startProxy reports PORT_IN_USE and spawn failures', async (t) => {
  const dir = makeProfileDir(t);
  const busy = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => ({ on() {}, unref() {} }),
    probeFn: async () => ({ healthOk: true, modelsOk: false, code: 'MASTER_KEY_MISMATCH', httpStatus: 401 }),
    openLog: () => 3,
    closeLog: () => {},
    statSize: () => 0,
  });
  assert.deepEqual(busy, { ok: false, code: 'PORT_IN_USE' });

  let closed = 0;
  const failed = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => {
      throw new Error('spawn failed');
    },
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
    openLog: () => 3,
    closeLog: () => {
      closed += 1;
    },
    statSize: () => 0,
  });
  assert.deepEqual(failed, { ok: false, code: 'SPAWN_FAILED' });
  assert.equal(closed, 1);
});

test('startProxy checks only log lines written by this run and detects startup failures', async (t) => {
  const dir = makeProfileDir(t);
  const offsets = [];
  let staleProbeCalls = 0;
  const staleIgnored = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => ({ on() {}, unref() {} }),
    probeFn: async () => {
      staleProbeCalls += 1;
      if (staleProbeCalls === 1) return { healthOk: false, modelsOk: false, code: 'NOT_RUNNING' };
      return { healthOk: true, modelsOk: true, code: 'OK', httpStatus: 200, modelCount: 1 };
    },
    readLog: (profileDir, offset) => {
      offsets.push(offset);
      return offset >= 120 ? '' : 'failed to locate pyvenv.cfg (old attempt)';
    },
    statSize: () => 120,
    sleepFn: async () => {},
    openLog: () => 3,
    closeLog: () => {},
  });
  assert.deepEqual(staleIgnored, { ok: true, port: 4001 });
  assert.equal(offsets[0], 120);
  assert.equal(staleProbeCalls, 2);

  const marker = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => ({ on() {}, unref() {} }),
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
    readLog: () => 'INFO starting\nfailed to locate pyvenv.cfg\n',
    statSize: () => 0,
    openLog: () => 3,
    closeLog: () => {},
  });
  assert.deepEqual(marker, { ok: false, code: 'LITELLM_BROKEN' });

  const incomplete = await startProxy({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => ({ on() {}, unref() {} }),
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
    readLog: () => 'TypeError: NoneType takes no arguments\n',
    statSize: () => 0,
    openLog: () => 3,
    closeLog: () => {},
  });
  assert.deepEqual(incomplete, { ok: false, code: 'LITELLM_INCOMPLETE' });

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => {
    now += 5000;
    return now;
  };
  try {
    const timedOut = await startProxy({
      profileDir: dir,
      port: 4001,
      platform: 'win32',
      env: {},
      spawnFn: () => ({ on() {}, unref() {} }),
      probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
      readLog: () => '',
      sleepFn: async () => {},
      waitTimeoutMs: 1000,
      statSize: () => 0,
      openLog: () => 3,
      closeLog: () => {},
    });
    assert.deepEqual(timedOut, { ok: false, code: 'TIMEOUT' });
  } finally {
    Date.now = realNow;
  }
});

test('stopProxy waits until the port stops answering or listening', async () => {
  const stopped = await stopProxy({
    port: 4001,
    probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
    isPortListening: async () => false,
  });
  assert.deepEqual(stopped, { ok: true, stopped: true });

  const invalid = await stopProxy({ port: 80, probeFn: async () => ({ healthOk: false }) });
  assert.deepEqual(invalid, { ok: false, code: 'INVALID_PORT' });

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => {
    now += 5000;
    return now;
  };
  try {
    const stillAlive = await stopProxy({
      port: 4001,
      probeFn: async () => ({ healthOk: true, modelsOk: false, code: 'NO_KEY' }),
      sleepFn: async () => {},
    });
    assert.deepEqual(stillAlive, { ok: true, stopped: false });

    const stillListening = await stopProxy({
      port: 4001,
      probeFn: async () => ({ healthOk: false, modelsOk: false, code: 'NOT_RUNNING' }),
      isPortListening: async () => true,
      sleepFn: async () => {},
    });
    assert.deepEqual(stillListening, { ok: true, stopped: false });
  } finally {
    Date.now = realNow;
  }
});

test('waitForProxyHealth stops the old process and starts the proxy again', async (t) => {
  const dir = makeProfileDir(t);
  let probeCalls = 0;
  const result = await waitForProxyHealth({
    profileDir: dir,
    port: 4001,
    platform: 'win32',
    env: {},
    spawnFn: () => ({ on() {}, unref() {} }),
    probeFn: async () => {
      probeCalls += 1;
      if (probeCalls === 1) return { healthOk: false, modelsOk: false, code: 'NOT_RUNNING' };
      return { healthOk: true, modelsOk: true, code: 'OK', httpStatus: 200, modelCount: 1 };
    },
    isPortListening: async () => false,
    openLog: () => 3,
    closeLog: () => {},
    statSize: () => 0,
  });
  assert.deepEqual(result, { ok: true, port: 4001 });
  assert.equal(probeCalls >= 2, true);
});
