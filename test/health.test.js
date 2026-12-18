'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  STOP_LITELLM_PROCESSES_SCRIPT,
  readPyvenvHomeInfo,
  readVersionOutput,
  diagnoseComponents,
} = require('../src/main/deps');

const HOME = path.resolve('C:\\Users\\Test');
const UV_TOOLS = path.resolve('C:\\uvtools');
const VENV = path.join(UV_TOOLS, 'litellm');
const LOCAL_BIN = path.join(HOME, '.local', 'bin');
const CLAUDE_EXE = path.join(LOCAL_BIN, 'claude.exe');
const UV_EXE = path.join(LOCAL_BIN, 'uv.exe');
const LITELLM_EXE = path.join(LOCAL_BIN, 'litellm.exe');
const PY_HOME = path.resolve('C:\\Python313');

function fakeFs(files) {
  const normalized = new Map();
  for (const [key, value] of Object.entries(files)) {
    normalized.set(path.resolve(key), value);
  }
  return {
    exists: (target) => {
      const resolved = path.resolve(target);
      if (normalized.has(resolved)) return true;
      // A directory exists as soon as anything inside it exists.
      const prefix = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
      for (const key of normalized.keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
    readFileSync: (target) => {
      const value = normalized.get(path.resolve(target));
      if (value === undefined) throw new Error('ENOENT ' + target);
      return value;
    },
  };
}

function healthyFiles() {
  const files = {};
  files[CLAUDE_EXE] = 'MZ fake';
  files[UV_EXE] = 'MZ fake';
  files[LITELLM_EXE] = `#!${path.join(VENV, 'Scripts', 'python.exe')}\r\nMZ fake`;
  files[path.join(VENV, 'pyvenv.cfg')] = `home = ${PY_HOME}\nversion = 3.13.0\n`;
  files[path.join(PY_HOME, 'python.exe')] = 'MZ';
  files[path.join(VENV, 'Scripts', 'python.exe')] = 'MZ';
  files[path.join(VENV, 'Lib', 'site-packages', 'litellm')] = '';
  files[path.join(VENV, 'Lib', 'site-packages', 'a2a')] = '';
  return files;
}

function diagnoseWith(files, overrides = {}) {
  const fs = fakeFs(files);
  const runnerCalls = [];
  const result = diagnoseComponents({
    homeDir: HOME,
    platform: 'win32',
    env: { UV_TOOL_DIR: UV_TOOLS, APPDATA: path.resolve('C:\\AppData'), LOCALAPPDATA: path.resolve('C:\\LocalAppData') },
    exists: fs.exists,
    readFileSync: fs.readFileSync,
    which: () => null,
    runner: (file, args) => {
      runnerCalls.push({ file, args });
      if (file === CLAUDE_EXE) return '2.1.352 (Claude Code)\r\nsecond line\r\n';
      if (file === UV_EXE) return 'uv 0.9.14\n';
      throw new Error('unexpected runner call ' + file);
    },
    ...overrides,
  });
  return { result, runnerCalls };
}

test('readPyvenvHomeInfo extracts the home path from pyvenv.cfg', () => {
  assert.equal(readPyvenvHomeInfo(`home = ${PY_HOME}\nversion = 3.13.0\n`), PY_HOME);
  assert.equal(readPyvenvHomeInfo('HOME="C:\\Py"  \r\n'), 'C:\\Py');
  assert.equal(readPyvenvHomeInfo('version = 3.13.0'), '');
  assert.equal(readPyvenvHomeInfo(''), '');
  assert.equal(readPyvenvHomeInfo(null), '');
});

test('readVersionOutput returns one short line and never runs .cmd wrappers via shell', () => {
  const calls = [];
  const runner = (file, args, options) => {
    calls.push({ file, args, options });
    return '\r\n  claude 2.1.0  \r\nsecond\r\n';
  };
  assert.equal(readVersionOutput(CLAUDE_EXE, { platform: 'win32', runner }), 'claude 2.1.0');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.timeout, 4000);

  let wrappedCalled = false;
  assert.equal(
    readVersionOutput('C:\\bin\\claude.cmd', {
      platform: 'win32',
      runner: () => {
        wrappedCalled = true;
        return 'claude 1.0';
      },
    }),
    '',
  );
  assert.equal(
    readVersionOutput('C:\\bin\\claude.BAT', {
      platform: 'win32',
      runner: () => {
        wrappedCalled = true;
        return 'claude 1.0';
      },
    }),
    '',
  );
  assert.equal(wrappedCalled, false);
  assert.equal(readVersionOutput('', { platform: 'win32', runner }), '');
  assert.equal(readVersionOutput(null, { platform: 'win32', runner }), '');

  const long = readVersionOutput(CLAUDE_EXE, { platform: 'win32', runner: () => 'v'.repeat(200) });
  assert.equal(long.length, 80);

  const exitWithStdout = Object.assign(new Error('exit 1'), { stdout: 'uv 0.8.0\n' });
  assert.equal(
    readVersionOutput(UV_EXE, {
      platform: 'win32',
      runner: () => {
        throw exitWithStdout;
      },
    }),
    'uv 0.8.0',
  );
  assert.equal(
    readVersionOutput(UV_EXE, {
      platform: 'win32',
      runner: () => {
        throw new Error('ENOENT');
      },
    }),
    '',
  );
});

test('diagnoseComponents reports a healthy environment without needing repair', () => {
  const { result, runnerCalls } = diagnoseWith(healthyFiles());
  assert.equal(result.claude.found, true);
  assert.equal(result.claude.path, CLAUDE_EXE);
  assert.equal(result.claude.version, '2.1.352 (Claude Code)');
  assert.equal(result.uv.found, true);
  assert.equal(result.uv.path, UV_EXE);
  assert.equal(result.uv.version, 'uv 0.9.14');
  assert.equal(result.litellm.found, true);
  assert.equal(result.litellm.path, LITELLM_EXE);
  assert.equal(result.litellm.healthy, true);
  assert.equal(result.litellm.venvDir, VENV);
  assert.deepEqual(result.litellm.checks, { pyvenv: true, homePython: true, python: true, litellm: true, a2a: true });
  assert.deepEqual(result.litellm.issues, []);
  assert.equal(result.needsRepair, false);
  assert.deepEqual(
    runnerCalls.map((c) => c.file),
    [CLAUDE_EXE, UV_EXE],
  );
});

test('diagnoseComponents explains a missing venv directory', () => {
  const files = healthyFiles();
  delete files[path.join(VENV, 'pyvenv.cfg')];
  delete files[path.join(VENV, 'Scripts', 'python.exe')];
  delete files[path.join(PY_HOME, 'python.exe')];
  delete files[path.join(VENV, 'Lib', 'site-packages', 'litellm')];
  delete files[path.join(VENV, 'Lib', 'site-packages', 'a2a')];
  // Even the shim stays on disk, but without its venv it must not count as LiteLLM.
  const { result } = diagnoseWith(files);
  assert.equal(result.litellm.found, false);
  assert.equal(result.litellm.healthy, false);
  assert.equal(result.litellm.venvDir, VENV);
  assert.deepEqual(result.litellm.issues, ['venv_missing']);
  assert.deepEqual(result.litellm.checks, { pyvenv: false, homePython: false, python: false, litellm: false, a2a: false });
  assert.equal(result.needsRepair, true);
});

test('diagnoseComponents pinpoints broken pieces of the LiteLLM venv', () => {
  const files = healthyFiles();
  delete files[path.join(VENV, 'pyvenv.cfg')];
  const noCfg = diagnoseWith(files).result;
  assert.equal(noCfg.litellm.healthy, false);
  assert.equal(noCfg.litellm.issues.includes('pyvenv_missing'), true);
  assert.equal(noCfg.litellm.checks.pyvenv, false);
  assert.equal(noCfg.litellm.checks.homePython, false);
  assert.equal(noCfg.needsRepair, true);

  const noHomePython = healthyFiles();
  delete noHomePython[path.join(PY_HOME, 'python.exe')];
  const homeMissing = diagnoseWith(noHomePython).result;
  assert.equal(homeMissing.litellm.issues.includes('home_python_missing'), true);
  assert.equal(homeMissing.litellm.checks.pyvenv, true);
  assert.equal(homeMissing.litellm.checks.homePython, false);
  assert.equal(homeMissing.litellm.healthy, false);

  const noPython = healthyFiles();
  delete noPython[path.join(VENV, 'Scripts', 'python.exe')];
  const pythonMissing = diagnoseWith(noPython).result;
  assert.deepEqual(pythonMissing.litellm.issues, ['python_missing']);
  assert.equal(pythonMissing.litellm.healthy, false);

  const noA2a = healthyFiles();
  delete noA2a[path.join(VENV, 'Lib', 'site-packages', 'a2a')];
  const a2aMissing = diagnoseWith(noA2a).result;
  assert.equal(a2aMissing.litellm.found, false);
  assert.deepEqual(a2aMissing.litellm.issues, ['a2a_missing']);
  assert.equal(a2aMissing.litellm.checks.litellm, true);
  assert.equal(a2aMissing.litellm.checks.a2a, false);
  assert.equal(a2aMissing.needsRepair, true);

  const noLitellmPkg = healthyFiles();
  delete noLitellmPkg[path.join(VENV, 'Lib', 'site-packages', 'litellm')];
  const pkgMissing = diagnoseWith(noLitellmPkg).result;
  assert.equal(pkgMissing.litellm.issues.includes('litellm_missing'), true);
  assert.equal(pkgMissing.litellm.checks.a2a, true);
});

test('diagnoseComponents flags missing Claude Code or uv and tolerates runner failures', () => {
  const files = healthyFiles();
  delete files[CLAUDE_EXE];
  delete files[UV_EXE];
  const { result, runnerCalls } = diagnoseWith(files);
  assert.equal(result.claude.found, false);
  assert.equal(result.claude.version, '');
  assert.equal(result.uv.found, false);
  assert.equal(result.uv.version, '');
  assert.equal(runnerCalls.length, 0);
  assert.equal(result.litellm.healthy, true);
  assert.equal(result.needsRepair, true);

  const failingRunner = diagnoseWith(healthyFiles(), {
    runner: () => {
      throw new Error('access denied');
    },
  }).result;
  assert.equal(failingRunner.claude.found, true);
  assert.equal(failingRunner.claude.version, '');
  assert.equal(failingRunner.needsRepair, false);
});

test('diagnoseComponents delegates to detection on non-Windows platforms', () => {
  const files = {};
  const home = path.resolve('C:\\Users\\Test');
  const localBin = path.join(home, '.local', 'bin');
  const venv = path.join(home, '.local', 'share', 'uv', 'tools', 'litellm');
  files[path.join(localBin, 'claude')] = '';
  files[path.join(localBin, 'litellm')] = '';
  files[path.join(venv, 'pyvenv.cfg')] = 'home = /usr/bin\n';
  files[path.join(venv, 'bin', 'python')] = '';
  files['C:\\usr\\bin\\python3'] = '';
  files[path.join(venv, 'lib', 'python3.13', 'site-packages', 'litellm')] = '';
  files[path.join(venv, 'lib', 'python3.13', 'site-packages', 'a2a')] = '';
  const fs = fakeFs(files);
  const result = diagnoseComponents({
    homeDir: home,
    platform: 'linux',
    env: {},
    exists: fs.exists,
    readFileSync: fs.readFileSync,
    which: () => null,
    runner: () => {
      throw new Error('no runner');
    },
  });
  assert.equal(result.claude.found, true);
  assert.equal(result.litellm.found, true);
  assert.equal(result.litellm.healthy, true);
  assert.equal(result.litellm.venvDir, venv);
  assert.equal(result.uv.found, false);
  assert.equal(result.needsRepair, false);
});

test('STOP_LITELLM_PROCESSES_SCRIPT keeps the tool path out of the command line', () => {
  assert.match(STOP_LITELLM_PROCESSES_SCRIPT, /TR_STOP_TOOL_DIR/);
  assert.match(STOP_LITELLM_PROCESSES_SCRIPT, /Get-CimInstance/);
  assert.match(STOP_LITELLM_PROCESSES_SCRIPT, /taskkill\.exe/);
  assert.equal(STOP_LITELLM_PROCESSES_SCRIPT.includes('C:\\Users'), false);
});
