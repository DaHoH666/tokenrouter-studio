'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SHORTCUT_MARKER,
  REGISTRY_FILE,
  isSameOrInside,
  isSafeRemovalTarget,
  createInstallRegistry,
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
} = require('../src/main/uninstaller');

const PLATFORM = process.platform;
const HOME = path.join(os.tmpdir(), 'tr-uninstall-home');

test('isSameOrInside compares paths and respects boundaries', () => {
  assert.equal(isSameOrInside(HOME, HOME, PLATFORM), true);
  assert.equal(isSameOrInside(HOME, path.join(HOME, 'sub'), PLATFORM), true);
  assert.equal(isSameOrInside(HOME, `${HOME}-other`, PLATFORM), false);
  if (PLATFORM === 'win32') {
    assert.equal(isSameOrInside('C:\\Users\\Alice', 'c:\\users\\alice\\profile', 'win32'), true);
  }
});

test('isSafeRemovalTarget rejects dangerous targets', () => {
  const protectedPaths = [path.join(HOME, '.claude'), path.join(HOME, '.local')];
  const opts = { homeDir: HOME, platform: PLATFORM, protectedPaths };

  assert.equal(isSafeRemovalTarget('', opts), false);
  assert.equal(isSafeRemovalTarget('   ', opts), false);
  assert.equal(isSafeRemovalTarget(path.parse(HOME).root, opts), false);
  assert.equal(isSafeRemovalTarget(HOME, opts), false);
  assert.equal(isSafeRemovalTarget(path.dirname(HOME), opts), false);
  assert.equal(isSafeRemovalTarget(path.join(HOME, '.claude'), opts), false);
  assert.equal(isSafeRemovalTarget(HOME, opts), false);
  assert.equal(isSafeRemovalTarget(`${HOME}\u0000evil`, opts), false);
  // A parent of a protected path is unsafe too.
  assert.equal(isSafeRemovalTarget(path.join(HOME, '.claude'), { ...opts, protectedPaths: [path.join(HOME, '.claude', 'x')] }), false);

  assert.equal(isSafeRemovalTarget(path.join(HOME, '.tokenrouter'), opts), true);
  assert.equal(isSafeRemovalTarget(path.join(HOME, 'projects', 'claude-profile'), opts), true);
  assert.equal(isSafeRemovalTarget(path.join(HOME, 'file.exe'), { ...opts, minDepth: 1 }), true);
});

test('install registry persists, dedupes and tolerates corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-registry-'));
  try {
    const registry = createInstallRegistry({ userDataDir: dir });
    assert.equal(registry.file, path.join(dir, REGISTRY_FILE));
    assert.deepEqual(registry.listInstalls(), []);

    assert.equal(
      registry.addInstall({
        dir: path.join(dir, 'profiles', 'a'),
        launchPath: path.join(dir, 'profiles', 'a', 'launch.cmd'),
        modelId: 'deepseek/model',
        shortcutPath: path.join(dir, 'Desktop', 'a.lnk'),
      }),
      true,
    );
    assert.equal(registry.addInstall({ dir: '' }), false);
    assert.equal(registry.addInstall(null), false);
    // Same directory replaces the previous entry.
    assert.equal(registry.addInstall({ dir: path.join(dir, 'profiles', 'a'), modelId: 'other/model' }), true);
    assert.equal(registry.addInstall({ dir: path.join(dir, 'profiles', 'b') }), true);
    const installs = registry.listInstalls();
    assert.equal(installs.length, 2);
    assert.equal(installs[0].modelId, 'other/model');
    assert.equal(installs[1].dir, path.join(dir, 'profiles', 'b'));

    fs.writeFileSync(registry.file, '{not json');
    assert.deepEqual(registry.listInstalls(), []);
    fs.writeFileSync(
      registry.file,
      JSON.stringify({ installs: [null, { dir: '' }, { dir: 'C:\\x', shortcutPath: 5 }] }),
    );
    assert.deepEqual(registry.listInstalls(), [
      { dir: 'C:\\x', launchPath: '', modelId: '', shortcutPath: '', mode: '', port: 0, slug: '' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install registry stores validated mode, port and slug for profiles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-registry-meta-'));
  try {
    const registry = createInstallRegistry({ userDataDir: dir });
    const profile = path.join(dir, 'profiles', 'proxy-one');
    assert.equal(
      registry.addInstall({ dir: profile, modelId: 'deepseek/model', mode: 'proxy', port: 4011, slug: 'deepseek-model' }),
      true,
    );
    assert.equal(
      registry.addInstall({ dir: profile, modelId: 'deepseek/model', mode: 'direct', port: 4096, slug: 'other-slug' }),
      true,
    );
    assert.equal(registry.listInstalls().length, 1);
    assert.deepEqual(
      { mode: registry.listInstalls()[0].mode, port: registry.listInstalls()[0].port, slug: registry.listInstalls()[0].slug },
      { mode: 'direct', port: 4096, slug: 'other-slug' },
    );

    // Corrupt meta read back from disk is dropped, not trusted.
    fs.writeFileSync(
      registry.file,
      JSON.stringify({
        installs: [{ dir: profile, mode: 'proxy', port: 4011, slug: 'ok-slug' }],
      }),
    );
    const loaded = registry.listInstalls()[0];
    assert.deepEqual({ mode: loaded.mode, port: loaded.port, slug: loaded.slug }, { mode: 'proxy', port: 4011, slug: 'ok-slug' });

    fs.writeFileSync(
      registry.file,
      JSON.stringify({
        installs: [{ dir: profile, mode: 'bogus', port: 99999, slug: '../evil' }],
      }),
    );
    const sanitized = registry.listInstalls()[0];
    assert.deepEqual({ mode: sanitized.mode, port: sanitized.port, slug: sanitized.slug }, { mode: '', port: 0, slug: '' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLaunchDirFromShortcut extracts profile folder from cmd arguments', () => {
  const profile = path.join(HOME, 'profiles', 'deepseek');
  const shortcut = { args: ` /c ""${profile}\\launch.cmd" "` };
  assert.equal(parseLaunchDirFromShortcut(shortcut, PLATFORM), profile);
  assert.equal(parseLaunchDirFromShortcut({ args: '/c C:\\Tools\\p\\launch.bat' }, 'win32'), 'C:\\Tools\\p');
  assert.equal(parseLaunchDirFromShortcut({ args: '/c "C:\\Program Files\\x.cmd"' }, 'win32'), 'C:\\Program Files');
  assert.equal(parseLaunchDirFromShortcut({ args: '' }, 'win32'), '');
  assert.equal(parseLaunchDirFromShortcut({}, 'win32'), '');
  assert.equal(parseLaunchDirFromShortcut(null, 'win32'), '');
});

test('findManagedShortcuts only returns shortcuts with the app marker', () => {
  const desktop = path.join(HOME, 'Desktop');
  const shortcuts = {
    [path.join(desktop, 'mine.lnk')]: {
      description: `Запустить Claude Code ${SHORTCUT_MARKER}`,
      args: `/c "${path.join(HOME, '.tokenrouter', 'launch.cmd')}"`,
    },
    [path.join(desktop, 'foreign.lnk')]: {
      description: 'Some other shortcut',
      args: `/c "${path.join(HOME, 'other', 'launch.cmd')}"`,
    },
    [path.join(desktop, 'broken.lnk')]: null,
  };
  const found = findManagedShortcuts({
    desktopDir: desktop,
    platform: 'win32',
    listFiles: () => ['mine.lnk', 'foreign.lnk', 'broken.lnk', 'notes.txt'],
    readShortcut: (p) => {
      const value = shortcuts[p];
      if (!value) throw new Error('bad lnk');
      return value;
    },
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].path, path.win32.join(desktop, 'mine.lnk'));
  assert.equal(found[0].launchDir, path.resolve(path.join(HOME, '.tokenrouter')));

  assert.deepEqual(
    findManagedShortcuts({ desktopDir: desktop, platform: 'linux', listFiles: () => ['mine.lnk'], readShortcut: () => shortcuts[path.join(desktop, 'mine.lnk')] }),
    [],
  );
});

test('collectUninstallPlan gathers profiles, shortcuts, userData and executable', () => {
  const home = path.join(HOME, 'home');
  const userData = path.join(home, 'AppData', 'Roaming', 'TokenRouter Studio');
  const desktop = path.join(home, 'Desktop');
  const defaultDir = path.join(home, '.tokenrouter');
  const customDir = path.join(home, 'ClaudeProfiles', 'custom');
  const secondDir = path.join(home, 'ClaudeProfiles', 'second');
  const managedShortcut = path.join(desktop, 'Claude Code — Custom.lnk');
  const exe = path.join(home, 'Downloads', 'TokenRouter-Studio-1.0.0-win-x64.exe');

  const existing = new Set([defaultDir, path.join(defaultDir, 'launch.cmd'), customDir, secondDir, userData, managedShortcut, exe, home, path.join(home, '.claude'), path.join(home, '.local')]);
  const shortcutData = {
    [managedShortcut]: {
      description: `Запустить Claude Code ${SHORTCUT_MARKER}`,
      args: `/c "${path.join(customDir, 'launch.cmd')}"`,
    },
  };
  const baseOptions = {
    homeDir: home,
    platform: 'win32',
    userDataDir: userData,
    defaultDataDir: defaultDir,
    desktopDir: desktop,
    installs: [
      { dir: customDir },
      { dir: secondDir },
      // Malicious / stale entries must be ignored.
      { dir: path.join(home, '.claude', 'projects') },
      { dir: home },
      { dir: path.join(home, 'ClaudeProfiles', 'missing') },
      { dir: customDir, shortcutPath: path.join(desktop, 'evil.lnk') },
    ],
    portableExe: exe,
    readShortcut: (p) => shortcutData[p],
    listFiles: () => ['Claude Code — Custom.lnk', 'not-ours.lnk'],
    exists: (p) => existing.has(path.resolve(p)),
  };

  const devPlan = collectUninstallPlan({ ...baseOptions, isPackaged: false });
  const resolvedCustom = path.resolve(customDir);
  const resolvedSecond = path.resolve(secondDir);
  const resolvedDefault = path.resolve(defaultDir);
  assert.deepEqual(new Set(devPlan.profileDirs), new Set([resolvedDefault, resolvedCustom, resolvedSecond]));
  assert.equal(devPlan.profileDirs.length, 3);
  assert.deepEqual(devPlan.shortcuts, [path.resolve(managedShortcut)]);
  assert.equal(devPlan.userDataDir, '');
  assert.equal(devPlan.executable, '');
  assert.equal(devPlan.willExit, false);

  const packagedPlan = collectUninstallPlan({ ...baseOptions, isPackaged: true });
  assert.equal(packagedPlan.userDataDir, path.resolve(userData));
  assert.equal(packagedPlan.executable, path.resolve(exe));
  assert.equal(packagedPlan.willExit, true);

  // Claude Code data is collected as a tool target, never as a profile folder.
  assert.ok(devPlan.claudePaths.includes(path.resolve(path.join(home, '.claude'))));
  assert.ok(devPlan.litellmPaths.every((item) => item.startsWith(home)));
  assert.ok(devPlan.pruneDirs.includes(path.resolve(path.join(home, '.local'))));
  assert.equal(devPlan.localBinDir, path.resolve(path.join(home, '.local', 'bin')));
});

test('collectUninstallPlan ignores non-exe portable paths and forbidden targets', () => {
  const home = path.join(HOME, 'home2');
  const userData = path.join(home, 'AppData', 'Roaming', 'TokenRouter Studio');
  const plan = collectUninstallPlan({
    homeDir: home,
    platform: 'win32',
    userDataDir: path.join(home, '.claude'), // someone pointed userData at Claude Code
    defaultDataDir: path.join(home, '.claude'),
    installs: [{ dir: path.join(home, 'profile') }, { dir: path.join(home, '.local', 'share') }],
    isPackaged: true,
    portableExe: path.join(home, 'Downloads', 'notes.txt'),
    readShortcut: () => null,
    listFiles: () => [],
    exists: () => true,
  });
  assert.deepEqual(plan.profileDirs, [path.resolve(path.join(home, 'profile'))]);
  assert.deepEqual(plan.shortcuts, []);
  assert.equal(plan.userDataDir, '');
  assert.equal(plan.executable, '');
  assert.equal(plan.willExit, false);
  // Tool targets are generated internally and still honor the safety filters.
  assert.ok(plan.claudePaths.includes(path.resolve(path.join(home, '.claude'))));
  assert.ok(plan.litellmPaths.every((item) => item && item !== path.resolve(home)));
  assert.equal(plan.claudePaths.includes(path.resolve(home)), false);
  assert.equal(plan.litellmPaths.includes(path.resolve(home)), false);
  assert.equal(userData.length > 0, true);
});

test('uvLayoutIsOnlyOurs recognises our LiteLLM/uv layout and rejects foreign tools', () => {
  const base = 'C:\\Users\\Alice\\AppData\\Roaming\\uv';
  const layout = {
    [base]: ['tools', 'python', '.gitignore', '.lock'],
    [`${base}\\tools`]: ['litellm', '.gitignore', '.lock'],
    [`${base}\\python`]: ['cpython-3.13.18-windows-x86_64-none', 'cpython-3.13-windows-x86_64-none', '.gitignore', '.lock'],
  };
  const listFrom = (map) => (dir) => {
    if (!(dir in map)) throw new Error('missing');
    return map[dir];
  };
  const dirs = { uvDir: base, toolsDir: `${base}\\tools`, pythonDir: `${base}\\python` };

  assert.equal(uvLayoutIsOnlyOurs({ ...dirs, listFiles: listFrom(layout) }), true);
  assert.equal(
    uvLayoutIsOnlyOurs({
      ...dirs,
      listFiles: listFrom({ ...layout, [`${base}\\tools`]: ['litellm', 'other-tool'] }),
    }),
    false,
  );
  assert.equal(
    uvLayoutIsOnlyOurs({
      ...dirs,
      listFiles: listFrom({ ...layout, [`${base}\\python`]: ['cpython-3.12.1-windows-x86_64-none'] }),
    }),
    false,
  );
  assert.equal(
    uvLayoutIsOnlyOurs({
      ...dirs,
      listFiles: listFrom({ ...layout, [base]: ['tools', 'python', 'cache'] }),
    }),
    false,
  );
  assert.equal(
    uvLayoutIsOnlyOurs({
      ...dirs,
      listFiles: listFrom({ ...layout, [`${base}\\python`]: ['cpython-3.13.5-windows-x86_64-none'] }),
    }),
    true,
  );
  // Unreadable directories are never treated as ours.
  assert.equal(uvLayoutIsOnlyOurs({ ...dirs, listFiles: () => { throw new Error('denied'); } }), false);
});

test('collectUninstallPlan removes Claude Code and LiteLLM but keeps foreign tooling', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-tools-'));
  try {
    const home = path.join(root, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    const localAppData = path.join(home, 'AppData', 'Local');
    const touch = (target) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'x');
    };

    // Claude Code + LiteLLM layout produced by the app's auto-install.
    touch(path.join(home, '.claude', 'settings.json'));
    touch(path.join(home, '.claude.json'));
    touch(path.join(home, '.local', 'bin', 'claude.exe'));
    touch(path.join(home, '.local', 'bin', 'litellm.exe'));
    touch(path.join(home, '.local', 'bin', 'litellm-proxy.exe'));
    touch(path.join(home, '.local', 'bin', 'lite.exe'));
    touch(path.join(home, '.local', 'bin', 'uv.exe'));
    touch(path.join(home, '.local', 'bin', 'uvx.exe'));
    touch(path.join(home, '.local', 'bin', 'other-tool.exe'));
    touch(path.join(home, '.local', 'share', 'claude', 'versions', '2.1.348', 'claude.exe'));
    touch(path.join(home, '.local', 'state', 'claude', 'locks', 'lock'));
    touch(path.join(home, '.local', 'state', 'litellm-ds-cache', 'summary.json'));
    touch(path.join(home, '.cache', 'claude', 'staging', 'file'));
    touch(path.join(localAppData, 'claude-cli-nodejs', 'cache.json'));
    touch(path.join(localAppData, 'tech.claudexia.desktop', 'keep.txt'));
    touch(path.join(localAppData, 'uv', 'cache', 'archive', 'file'));
    touch(path.join(appData, 'uv', 'tools', 'litellm', 'bin', 'litellm.exe'));
    touch(path.join(appData, 'uv', 'tools', '.gitignore'));
    touch(path.join(appData, 'uv', 'python', 'cpython-3.13.18-windows-x86_64-none', 'python.exe'));
    touch(path.join(localAppData, 'tech.claudexia.desktop', 'keep2.txt'));

    const plan = collectUninstallPlan({
      homeDir: home,
      appDataDir: appData,
      localAppDataDir: localAppData,
      platform: 'win32',
      readShortcut: () => null,
      listFiles: (dir) => fs.readdirSync(dir),
      exists: (target) => fs.existsSync(target),
    });

    const claude = new Set(plan.claudePaths);
    assert.ok(claude.has(path.resolve(home, '.claude')));
    assert.ok(claude.has(path.resolve(home, '.claude.json')));
    assert.ok(claude.has(path.resolve(home, '.local', 'bin', 'claude.exe')));
    assert.ok(claude.has(path.resolve(home, '.local', 'share', 'claude')));
    assert.ok(claude.has(path.resolve(home, '.local', 'state', 'claude')));
    assert.ok(claude.has(path.resolve(home, '.cache', 'claude')));
    assert.ok(claude.has(path.resolve(localAppData, 'claude-cli-nodejs')));

    const litellm = new Set(plan.litellmPaths);
    for (const name of ['litellm.exe', 'litellm-proxy.exe', 'lite.exe', 'uv.exe', 'uvx.exe']) {
      assert.ok(litellm.has(path.resolve(home, '.local', 'bin', name)), name);
    }
    assert.ok(litellm.has(path.resolve(home, '.local', 'state', 'litellm-ds-cache')));
    // Only our tools live in %APPDATA%\uv, so the whole folder is targeted.
    assert.ok(litellm.has(path.resolve(appData, 'uv')));
    assert.ok(litellm.has(path.resolve(localAppData, 'uv', 'cache')));
    assert.equal(litellm.has(path.resolve(home, '.local', 'bin', 'other-tool.exe')), false);
    assert.equal(Array.from(litellm).some((item) => item.includes('claudexia')), false);

    const prune = new Set(plan.pruneDirs);
    assert.ok(prune.has(path.resolve(home, '.local', 'bin')));
    assert.ok(prune.has(path.resolve(home, '.local', 'share')));
    assert.ok(prune.has(path.resolve(home, '.local', 'state')));
    assert.ok(prune.has(path.resolve(home, '.local')));
    assert.ok(prune.has(path.resolve(home, '.cache')));
    assert.ok(prune.has(path.resolve(localAppData, 'uv')));

    removePaths(plan.claudePaths);
    removePaths(plan.litellmPaths);
    const pruned = pruneEmptyDirs(plan.pruneDirs);

    assert.equal(fs.existsSync(path.join(home, '.claude')), false);
    assert.equal(fs.existsSync(path.join(home, '.claude.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.local', 'share')), false);
    assert.equal(fs.existsSync(path.join(home, '.local', 'state')), false);
    assert.equal(fs.existsSync(path.join(home, '.cache')), false);
    assert.equal(fs.existsSync(path.join(appData, 'uv')), false);
    assert.equal(fs.existsSync(path.join(localAppData, 'uv')), false);
    assert.equal(fs.existsSync(path.join(localAppData, 'claude-cli-nodejs')), false);
    // Foreign files survive and keep their parent folders.
    assert.equal(fs.existsSync(path.join(home, '.local', 'bin', 'other-tool.exe')), true);
    assert.equal(fs.existsSync(path.join(home, '.local', 'bin')), true);
    assert.equal(pruned.includes(path.resolve(home, '.local')), false);
    assert.equal(fs.existsSync(path.join(localAppData, 'tech.claudexia.desktop', 'keep.txt')), true);
    assert.equal(fs.existsSync(path.join(localAppData, 'tech.claudexia.desktop', 'keep2.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collectUninstallPlan keeps foreign uv tools when %APPDATA%\\uv is shared', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-uv-shared-'));
  try {
    const home = path.join(root, 'home');
    const appData = path.join(home, 'AppData', 'Roaming');
    const localAppData = path.join(home, 'AppData', 'Local');
    const touch = (target) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'x');
    };
    touch(path.join(appData, 'uv', 'tools', 'litellm', 'bin', 'litellm.exe'));
    touch(path.join(appData, 'uv', 'tools', 'other', 'bin', 'other.exe'));
    touch(path.join(appData, 'uv', 'python', 'cpython-3.13.18-windows-x86_64-none', 'python.exe'));
    touch(path.join(appData, 'uv', 'python', 'cpython-3.12.0-windows-x86_64-none', 'python.exe'));

    const plan = collectUninstallPlan({
      homeDir: home,
      appDataDir: appData,
      localAppDataDir: localAppData,
      platform: 'win32',
      readShortcut: () => null,
      listFiles: (dir) => fs.readdirSync(dir),
      exists: (target) => fs.existsSync(target),
    });

    const litellm = new Set(plan.litellmPaths);
    assert.equal(litellm.has(path.resolve(appData, 'uv')), false);
    assert.ok(litellm.has(path.resolve(appData, 'uv', 'tools', 'litellm')));
    assert.ok(litellm.has(path.resolve(appData, 'uv', 'python', 'cpython-3.13.18-windows-x86_64-none')));
    assert.equal(litellm.has(path.resolve(appData, 'uv', 'tools', 'other')), false);
    assert.equal(litellm.has(path.resolve(appData, 'uv', 'python', 'cpython-3.12.0-windows-x86_64-none')), false);

    removePaths(plan.litellmPaths);
    assert.equal(fs.existsSync(path.join(appData, 'uv', 'tools', 'other', 'bin', 'other.exe')), true);
    assert.equal(fs.existsSync(path.join(appData, 'uv', 'python', 'cpython-3.12.0-windows-x86_64-none', 'python.exe')), true);
    assert.equal(fs.existsSync(path.join(appData, 'uv', 'tools', 'litellm')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collectToolPaths lists expected candidates for both platforms', () => {
  const home = path.join(HOME, 'home4');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const win = collectToolPaths({
    homeDir: home,
    platform: 'win32',
    appDataDir: appData,
    localAppDataDir: localAppData,
    listFiles: () => [],
  });
  assert.ok(win.claude.includes(path.resolve(localAppData, 'claude-cli-nodejs')));
  assert.ok(win.claude.includes(path.resolve(home, '.local', 'bin', 'claude.exe')));
  assert.ok(win.litellm.includes(path.resolve(home, '.local', 'bin', 'litellm.exe')));
  assert.ok(win.litellm.includes(path.resolve(appData, 'uv')));
  assert.ok(win.litellm.includes(path.resolve(localAppData, 'uv', 'cache')));

  const posix = collectToolPaths({ homeDir: home, platform: 'linux' });
  assert.ok(posix.claude.includes(path.resolve(home, '.local', 'bin', 'claude')));
  assert.ok(posix.litellm.includes(path.resolve(home, '.cache', 'uv')));
  assert.ok(posix.litellm.includes(path.resolve(home, '.local', 'share', 'uv', 'tools', 'litellm')));
  assert.deepEqual(collectToolPaths({ homeDir: '', platform: 'linux' }), { claude: [], litellm: [] });
});

test('pruneEmptyDirs removes only empty directories, deepest first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-prune-'));
  try {
    const emptyParent = path.join(root, 'empty', 'nested');
    const nonEmpty = path.join(root, 'keep');
    fs.mkdirSync(emptyParent, { recursive: true });
    fs.mkdirSync(nonEmpty, { recursive: true });
    fs.writeFileSync(path.join(nonEmpty, 'file.txt'), 'x');

    const removed = pruneEmptyDirs([path.join(root, 'empty'), emptyParent, nonEmpty, path.join(root, 'missing')]);
    assert.equal(fs.existsSync(emptyParent), false);
    assert.equal(fs.existsSync(path.join(root, 'empty')), false);
    assert.equal(fs.existsSync(nonEmpty), true);
    assert.ok(removed.includes(path.resolve(emptyParent)));
    assert.ok(removed.includes(path.resolve(path.join(root, 'empty'))));

    // Read errors do not crash the cleanup.
    fs.mkdirSync(path.join(root, 'locked'));
    const blocked = pruneEmptyDirs([path.join(root, 'locked')], {
      readdir: () => {
        throw new Error('locked');
      },
    });
    assert.deepEqual(blocked, []);
    assert.deepEqual(pruneEmptyDirs(null), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('removePaths reports removed and failed targets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-remove-'));
  try {
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    const stuck = new Set();
    const result = removePaths([a, b, path.join(dir, 'missing')], {
      rm: (target) => {
        if (target === b) throw new Error('locked');
        fs.rmSync(target, { force: true });
      },
      exists: (target) => fs.existsSync(target) || stuck.has(target),
    });
    assert.deepEqual(result.removed, [a]);
    assert.deepEqual(result.failed, [b]);

    const leftover = path.join(dir, 'left.txt');
    fs.writeFileSync(leftover, 'x');
    const second = removePaths([leftover], { rm: () => {}, exists: () => true });
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.failed, [leftover]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildWindowsCleanupScript waits for pids and retries removal', () => {
  const script = buildWindowsCleanupScript({
    targets: ["C:\\Users\\O'Brien\\AppData\\Roaming\\TokenRouter Studio", 'C:\\Temp\\app.exe'],
    waitPids: [1234, process.pid, -1, 'nope', 0],
    waitMs: 5000,
    retries: 10,
    retryDelayMs: 100,
  });
  assert.ok(script.includes('$waitIds = @(1234, ' + process.pid + ')'));
  assert.ok(script.includes('AddMilliseconds(5000)'));
  assert.ok(script.includes("'C:\\Users\\O''Brien\\AppData\\Roaming\\TokenRouter Studio'"));
  assert.ok(script.includes("'C:\\Temp\\app.exe'"));
  assert.ok(script.includes('[System.IO.File]::Delete($target)'));
  assert.ok(script.includes('[System.IO.Directory]::Delete($target, $true)'));
  assert.ok(script.includes('Remove-Item -LiteralPath $target -Recurse -Force'));
  assert.ok(script.includes('$retries = 10'));
  assert.ok(script.includes('Start-Sleep -Milliseconds 100'));
  assert.ok(script.includes('\r\n'));
  assert.equal(script.includes('Win32_Process'), false);
  assert.equal(script.includes('$pruneDirs'), false);
  assert.equal(script.includes('SetEnvironmentVariable'), false);

  const withoutPids = buildWindowsCleanupScript({ targets: ['C:\\x'] });
  assert.ok(withoutPids.includes('$waitIds = @()'));
  assert.equal(withoutPids.includes('AddMilliseconds'), false);
  assert.equal(quotePowerShell("a'b"), "'a''b'");
});

test('buildWindowsCleanupScript stops tool processes, prunes folders and cleans PATH', () => {
  const script = buildWindowsCleanupScript({
    targets: ['C:\\Temp\\claude.exe', 'C:\\Temp\\studio.exe'],
    waitPids: [77],
    stopProcesses: true,
    pruneDirs: ['C:\\Users\\Alice\\.local\\bin', 'C:\\Users\\Alice\\.local'],
    localBinDir: 'C:\\Users\\Alice\\.local\\bin',
  });
  assert.ok(script.includes('Get-CimInstance Win32_Process'));
  assert.ok(script.includes('$stopTargets = @($targets | ForEach-Object { $_.TrimEnd(\'\\\').ToLowerInvariant() })'));
  assert.ok(script.includes("if ($exeLower -eq $stopTarget -or $exeLower.StartsWith($stopTarget + '\\')) {"));
  assert.ok(script.includes('if ($_.ProcessId -eq $PID -or $waitIds -contains $_.ProcessId) { return }'));
  assert.ok(script.includes('Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue'));
  assert.ok(script.includes('$pruneDirs = @('));
  assert.ok(script.includes("  'C:\\Users\\Alice\\.local\\bin'\r\n"));
  assert.ok(script.includes("  'C:\\Users\\Alice\\.local'\r\n"));
  assert.ok(script.includes('if ($children.Count -eq 0) {'));
  assert.ok(script.includes('[System.IO.Directory]::Delete($dir, $false)'));
  assert.ok(script.includes("$localBin = 'C:\\Users\\Alice\\.local\\bin'"));
  assert.ok(script.includes("$needle = $localBin.TrimEnd('\\').ToLowerInvariant()"));
  assert.ok(script.includes("if ($kept.Count -lt $segments.Count) {"));
  assert.ok(script.includes("[Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')"));
});

test('buildWindowsCleanupScript output parses as valid PowerShell', () => {
  if (process.platform !== 'win32') return;
  const { spawnSync } = require('node:child_process');
  const script = buildWindowsCleanupScript({
    targets: ["C:\\Temp\\O'Brien\\claude.exe", 'C:\\Temp\\app.exe'],
    waitPids: [process.pid],
    stopProcesses: true,
    pruneDirs: ['C:\\Temp\\prune'],
    localBinDir: 'C:\\Temp\\prune',
  });
  const encoded = encodePowerShellCommand(
    "$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseInput(" +
      "'" + script.replace(/'/g, "''") + "', [ref]$null, [ref]$errors); " +
      "if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }",
  );
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
  assert.equal(result.status, 0, result.stdout || result.stderr || 'parser failed');
});

test('encodePowerShellCommand produces UTF-16LE base64', () => {
  const encoded = encodePowerShellCommand("Write-Output 'ok'");
  assert.equal(encoded, Buffer.from("Write-Output 'ok'", 'utf16le').toString('base64'));
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), "Write-Output 'ok'");
});

test('spawnWindowsCleanup runs hidden detached PowerShell from a script file and unrefs it', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const calls = [];
  const child = { unrefCalled: false, unref() { this.unrefCalled = true; } };
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return child;
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-cleanup-test-'));
  const target = 'C:\\Temp\\app.exe';
  let scriptPath;
  try {
    const result = spawnWindowsCleanup({ targets: [target], waitPids: [42], spawn, tempDir });
    assert.equal(result, child);
    assert.equal(child.unrefCalled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.env.ComSpec || 'cmd.exe');
    assert.deepEqual(calls[0].options, {
      cwd: process.env.SystemRoot || 'C:\\Windows',
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.deepEqual(calls[0].args.slice(0, 13), [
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
    ]);
    assert.equal(calls[0].args[13], '-File');
    scriptPath = calls[0].args[14];
    assert.equal(path.dirname(scriptPath), tempDir);
    assert.match(path.basename(scriptPath), /\.ps1$/);
    const raw = fs.readFileSync(scriptPath);
    // UTF-16LE with BOM so Windows PowerShell reads non-ASCII paths correctly.
    assert.deepEqual([...raw.subarray(0, 2)], [0xff, 0xfe]);
    const decoded = raw.subarray(2).toString('utf16le');
    assert.ok(decoded.includes("'C:\\Temp\\app.exe'"));
    assert.ok(decoded.includes('@(42)'));
    // The script removes its own helper file when the cleanup is finished.
    const escaped = scriptPath.replace(/'/g, "''");
    assert.ok(decoded.includes(`Remove-Item -LiteralPath '${escaped}' -Force -ErrorAction SilentlyContinue`));
  } finally {
    if (scriptPath) {
      try { fs.unlinkSync(scriptPath); } catch { /* ignore */ }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(spawnWindowsCleanup({ targets: [], spawn }), null);
  assert.equal(calls.length, 1);
  assert.throws(() => spawnWindowsCleanup({ targets: [target] }), /SPAWN_REQUIRED/);
});

test('spawnWindowsCleanup creates the helper script exclusively with owner-only permissions', () => {
  const originalWrite = fs.writeFileSync;
  const captured = [];
  fs.writeFileSync = (filePath, data, options) => {
    captured.push({ filePath, options });
  };
  try {
    spawnWindowsCleanup({
      targets: ['C:\\Temp\\app.exe'],
      spawn: () => ({ unref() {} }),
      tempDir: os.tmpdir(),
    });
  } finally {
    fs.writeFileSync = originalWrite;
  }
  assert.equal(captured.length, 1);
  assert.equal(captured[0].options.mode, 0o600);
  assert.equal(captured[0].options.flag, 'wx');
});

test('spawnWindowsCleanup keeps the command line short even with many long targets', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { unref() {} };
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-cleanup-test-'));
  const targets = Array.from({ length: 40 }, (_, i) => `C:\\Users\\Someone\\AppData\\Local\\Temp\\tr-smoke-1214\\very-long-folder-name-${i}\\file-${i}.exe`);
  let scriptPath;
  try {
    spawnWindowsCleanup({
      targets,
      waitPids: [1, 2],
      stopProcesses: true,
      pruneDirs: ['C:\\Users\\Someone\\.local\\bin', 'C:\\Users\\Someone\\.local'],
      localBinDir: 'C:\\Users\\Someone\\.local\\bin',
      spawn,
      tempDir,
    });
    const commandLine = calls[0].args.join(' ');
    assert.ok(commandLine.length < 400, `command line too long: ${commandLine.length}`);
    scriptPath = calls[0].args[14];
    const decoded = fs.readFileSync(scriptPath).subarray(2).toString('utf16le');
    for (const target of targets) assert.ok(decoded.includes(`'${target}'`));
  } finally {
    if (scriptPath) {
      try { fs.unlinkSync(scriptPath); } catch { /* ignore */ }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
