'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PROXY_PORT_MIN,
  PROXY_PORT_MAX,
  proxyPortFor,
  deriveMasterKey,
  friendlyName,
  sanitizeSlug,
  buildSettings,
  buildEnvFile,
  buildProxyConfig,
  buildDirectLaunchCmd,
  buildProxyLaunchCmd,
  createInstallPlan,
  writeInstall,
  fileMode,
  buildLaunchCommand,
  validateInputs,
} = require('../src/main/installer');

const MODEL = 'deepseek/deepseek-v4.1-flash-1214-free';
const KEY = 'sk-test-key-1234567890abcdef';
const MASTER = `sk-${'ab'.repeat(24)}`;

test('friendlyName produces readable names for catalog ids', () => {
  assert.equal(friendlyName(MODEL), 'DeepSeek V4.1 Flash 1214 (free)');
  assert.equal(friendlyName('openai/gpt-4o-mini'), 'Gpt 4o Mini');
  assert.equal(friendlyName('meta-llama/llama-3.1-8b-instruct'), 'Llama 3.1 8b Instruct');
  assert.equal(friendlyName(''), '');
});

test('sanitizeSlug keeps paths safe', () => {
  assert.equal(sanitizeSlug(MODEL), 'deepseek-deepseek-v4-1-flash-1214-free');
  assert.equal(sanitizeSlug('../../evil/thing'), 'evil-thing');
  assert.equal(sanitizeSlug('***'), 'model');
  assert.equal(sanitizeSlug('a'.repeat(80)).length <= 48, true);
});

test('direct settings point Claude Code at TokenRouter without bypassPermissions', () => {
  const raw = buildSettings({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
  const settings = JSON.parse(raw);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://api.tokenrouter.com');
  assert.equal(settings.env.ANTHROPIC_API_KEY, KEY);
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(settings.env.ANTHROPIC_MODEL, MODEL);
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, MODEL);
  assert.equal(settings.model, MODEL);
  assert.equal(raw.includes('bypassPermissions'), false);
  assert.equal(raw.includes('permissions'), false);
  assert.equal(raw.includes('"defaultMode"'), false);
});

test('proxy settings point at local LiteLLM and hold only the local master key', () => {
  const raw = buildSettings({ modelId: MODEL, apiKey: MASTER, mode: 'proxy' });
  const settings = JSON.parse(raw);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${proxyPortFor(MODEL)}`);
  assert.equal(settings.env.ANTHROPIC_API_KEY, MASTER);
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(raw.includes('bypassPermissions'), false);
});

test('each model gets its own stable proxy port away from the legacy 4001', () => {
  const other = 'deepseek/deepseek-v4.1-flash-1017-free';
  const portA = proxyPortFor(MODEL);
  const portB = proxyPortFor(other);
  for (const port of [portA, portB]) {
    assert.equal(Number.isInteger(port), true);
    assert.ok(port >= PROXY_PORT_MIN && port <= PROXY_PORT_MAX);
    assert.notEqual(port, 4001);
  }
  assert.notEqual(portA, portB);
  assert.equal(proxyPortFor(MODEL), portA);

  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
  assert.equal(plan.proxyPort, portA);
  const yaml = plan.files.find((f) => f.name === 'config.yaml').content;
  assert.ok(yaml.includes(`127.0.0.1:${portA}`));
  const proxyCmd = plan.files.find((f) => f.name === 'proxy.cmd').content;
  assert.ok(proxyCmd.includes(`--port ${portA} `));
  const launchCmd = plan.files.find((f) => f.name === `launch-${plan.slug}.cmd`).content;
  assert.ok(launchCmd.includes(`set "PORT=${portA}"`));
  assert.ok(launchCmd.includes('LITELLM_MASTER_KEY'));
  const launchSh = plan.files.find((f) => f.name === `launch-${plan.slug}.sh`).content;
  assert.ok(launchSh.includes(`127.0.0.1:${portA}`));
  const readme = plan.files.find((f) => f.name === 'README.txt').content;
  assert.ok(readme.includes(`127.0.0.1:${portA}`));
});

test('proxy launchers explain a missing or damaged LiteLLM installation', () => {
  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
  const launch = plan.files.find((f) => f.name === `launch-${plan.slug}.cmd`).content;
  assert.ok(launch.includes('set "LITELLM_CMD="'));
  assert.ok(launch.includes('if defined LITELLM_CMD if not exist "%LITELLM_CMD%" set "LITELLM_CMD="'));
  assert.ok(launch.includes('where litellm.exe 2^>nul'));
  assert.ok(launch.includes('if not exist "%LITELLM_CMD%" goto :no_litellm'));
  assert.ok(launch.includes('failed to locate pyvenv.cfg'));
  assert.ok(launch.includes('TypeError: NoneType takes no arguments'));
  assert.ok(launch.includes(':litellm_incomplete'));
  assert.ok(launch.includes('a2a-sdk'));
  assert.ok(launch.includes('Retry component installation'));
  assert.ok(launch.includes('start "tokenrouter-litellm" /min /d "%~dp0" cmd /d /c "proxy.cmd > proxy.log 2>&1"'));
  const proxy = plan.files.find((f) => f.name === 'proxy.cmd').content;
  assert.ok(proxy.includes('where litellm.exe 2^>nul'));
  assert.ok(proxy.includes('if not exist "%LITELLM_CMD%" ('));
  assert.ok(proxy.includes('LiteLLM was not found'));
});

test('deriveMasterKey is deterministic, model-specific and shaped like a master key', () => {
  const a = deriveMasterKey(KEY, MODEL);
  const b = deriveMasterKey(KEY, MODEL);
  const c = deriveMasterKey(KEY, 'deepseek/deepseek-v4.1-flash-1017-free');
  const d = deriveMasterKey('sk-test-key-ffffffffffffffff', MODEL);
  assert.equal(a, b);
  assert.match(a, /^sk-[a-f0-9]{24,128}$/);
  assert.notEqual(a, c);
  assert.notEqual(a, d);

  // Models whose sanitized slugs collide (punctuation/truncation) must still
  // get distinct master keys and proxy ports.
  const colliding = ['deepseek/deepseek-v4.1-flash-1214:free', 'deepseek/deepseek-v4-1-flash-1214-free'];
  assert.equal(sanitizeSlug(colliding[0]), sanitizeSlug(colliding[1]));
  assert.notEqual(deriveMasterKey(KEY, colliding[0]), deriveMasterKey(KEY, colliding[1]));
  assert.notEqual(proxyPortFor(colliding[0]), proxyPortFor(colliding[1]));
  const longA = `openrouter/meta-llama-llama-4-scout-17b-instruct-preview-0001-free`;
  const longB = `openrouter/meta-llama-llama-4-scout-17b-instruct-preview-0002-free`;
  assert.equal(sanitizeSlug(longA), sanitizeSlug(longB));
  assert.notEqual(deriveMasterKey(KEY, longA), deriveMasterKey(KEY, longB));
});

test('bypassPermissions adds permissions.defaultMode only when explicitly enabled', () => {
  for (const mode of ['direct', 'proxy']) {
    const raw = buildSettings({ modelId: MODEL, apiKey: KEY, mode, bypassPermissions: true });
    const settings = JSON.parse(raw);
    assert.deepEqual(settings.permissions, { defaultMode: 'bypassPermissions' });

    const off = JSON.parse(buildSettings({ modelId: MODEL, apiKey: KEY, mode, bypassPermissions: false }));
    assert.equal(off.permissions, undefined);
    const omitted = JSON.parse(buildSettings({ modelId: MODEL, apiKey: KEY, mode }));
    assert.equal(omitted.permissions, undefined);
    const truthy = JSON.parse(buildSettings({ modelId: MODEL, apiKey: KEY, mode, bypassPermissions: 'yes' }));
    assert.equal(truthy.permissions, undefined);
  }
});

test('createInstallPlan documents bypassPermissions and credits DaHoH666', () => {
  const on = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct', bypassPermissions: true });
  const onSettings = JSON.parse(on.files[0].content);
  assert.equal(onSettings.permissions.defaultMode, 'bypassPermissions');
  const onReadme = on.files.find((f) => f.name === 'README.txt').content;
  assert.ok(onReadme.includes('bypassPermissions'));
  assert.ok(onReadme.includes('обход подтверждений'));
  assert.ok(onReadme.includes('DaHoH666'));

  const off = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct', bypassPermissions: false });
  assert.equal(JSON.parse(off.files[0].content).permissions, undefined);
  const offReadme = off.files.find((f) => f.name === 'README.txt').content;
  assert.ok(offReadme.includes('не включает обход подтверждений'));
  assert.ok(offReadme.includes('DaHoH666'));
});

test('env file carries the TokenRouter key and the generated master key', () => {
  const env = buildEnvFile({ apiKey: KEY, masterKey: MASTER });
  assert.match(env, new RegExp(`^TOKENROUTER_API_KEY=${KEY}$`, 'm'));
  assert.match(env, new RegExp(`^LITELLM_MASTER_KEY=${MASTER}$`, 'm'));
});

test('proxy config uses hosted_vllm prefix and environment master key', () => {
  const yaml = buildProxyConfig(MODEL);
  assert.ok(yaml.includes(`model: "hosted_vllm/${MODEL}"`));
  assert.ok(yaml.includes('api_base: https://api.tokenrouter.com/v1'));
  assert.ok(yaml.includes('api_key: os.environ/TOKENROUTER_API_KEY'));
  assert.ok(yaml.includes('master_key: os.environ/LITELLM_MASTER_KEY'));
  assert.ok(yaml.includes('callbacks: cache_optimizer.deepseek_cache_optimizer_instance'));
  assert.ok(yaml.includes('reasoning_effort: max'));
  assert.equal(yaml.includes('chat_template_kwargs'), false);
  assert.equal(yaml.includes('thinking: true'), false);
  assert.equal(yaml.includes('extra_body'), false);
  assert.equal(yaml.includes(KEY), false);
  assert.equal(yaml.includes(MASTER), false);
});

test('proxy config skips DeepSeek-only tuning for other providers', () => {
  const yaml = buildProxyConfig('openai/gpt-4o-mini');
  assert.equal(yaml.includes('chat_template_kwargs'), false);
  assert.equal(yaml.includes('thinking: true'), false);
  assert.equal(yaml.includes('reasoning_effort: max'), false);
  assert.ok(yaml.includes('supports_vision: false'));
});

test('launchers clear inherited ANTHROPIC_/CLAUDE_CODE_ variables and never embed the key', () => {
  for (const content of [
    buildDirectLaunchCmd({ slug: 's', displayName: 'DeepSeek V4.1 Flash 1214 (free)' }),
    buildProxyLaunchCmd({ slug: 's', displayName: 'DeepSeek V4.1 Flash 1214 (free)' }),
  ]) {
    assert.ok(content.includes('set ANTHROPIC_'));
    assert.ok(content.includes('CLAUDE_CODE_SUBAGENT_MODEL='));
    assert.ok(content.includes('--settings "%PROFILE%"'));
    assert.equal(content.includes(KEY), false);
    assert.equal(content.includes('bypassPermissions'), false);
  }
});

test('validateInputs rejects invalid inputs with stable codes', () => {
  assert.throws(() => validateInputs({ modelId: '../x', apiKey: KEY, mode: 'direct' }), /INVALID_MODEL/);
  assert.throws(() => validateInputs({ modelId: MODEL, apiKey: 'bad key', mode: 'direct' }), /INVALID_KEY/);
  assert.throws(() => validateInputs({ modelId: MODEL, apiKey: KEY, mode: 'other' }), /INVALID_MODE/);
  assert.throws(
    () => validateInputs({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: 'sk-short' }),
    /INVALID_MASTER_KEY/,
  );
  assert.doesNotThrow(() => validateInputs({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER }));
});

test('createInstallPlan builds the expected direct profile', () => {
  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
  assert.equal(plan.slug, 'deepseek-deepseek-v4-1-flash-1214-free');
  assert.deepEqual(
    plan.files.map((f) => f.name),
    ['settings.deepseek-deepseek-v4-1-flash-1214-free.json', 'README.txt', 'launch-deepseek-deepseek-v4-1-flash-1214-free.cmd', 'launch-deepseek-deepseek-v4-1-flash-1214-free.sh', '.tr-profile.json'],
  );
  assert.equal(plan.files[0].sensitive, true);
  assert.equal(plan.files[1].sensitive, false);
  assert.ok(plan.files[0].content.includes(KEY));
});

test('createInstallPlan builds the expected proxy profile with optional cache optimizer', () => {
  const plan = createInstallPlan({
    modelId: MODEL,
    apiKey: KEY,
    mode: 'proxy',
    masterKey: MASTER,
    cacheOptimizerSource: '# optimizer',
  });
  const names = plan.files.map((f) => f.name);
  assert.deepEqual(names, [
    `settings.${plan.slug}.json`,
    'README.txt',
    'config.yaml',
    'env',
    'proxy.cmd',
    'proxy.sh',
    `launch-${plan.slug}.cmd`,
    `launch-${plan.slug}.sh`,
    'cache_optimizer.py',
    '.tr-profile.json',
  ]);
  const settings = plan.files[0].content;
  assert.equal(settings.includes(KEY), false);
  assert.ok(settings.includes(MASTER));
  const env = plan.files.find((f) => f.name === 'env');
  assert.equal(env.sensitive, true);
  assert.ok(env.content.includes(KEY));

  const withoutCache = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
  assert.equal(withoutCache.files.some((f) => f.name === 'cache_optimizer.py'), false);
});

test('writeInstall writes files under the profile folder and guards the root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-studio-'));
  try {
    const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
    const target = path.join(tmp, plan.slug);
    const result = writeInstall(target, plan, { allowedRoot: tmp });
    assert.equal(result.dir, path.resolve(target));
    for (const file of plan.files) {
      assert.equal(fs.existsSync(path.join(target, file.name)), true);
    }
    assert.deepEqual(
      fs.readdirSync(target).sort(),
      plan.files.map((f) => f.name).sort(),
    );

    assert.throws(
      () => writeInstall(path.join(tmp, '..', 'escape-dir'), plan, { allowedRoot: tmp }),
      /INVALID_DESTINATION/,
    );

    const evilPlan = { files: [{ name: '../evil.txt', content: 'x' }] };
    assert.throws(() => writeInstall(path.join(tmp, 'safe'), evilPlan, { allowedRoot: tmp }), /INVALID_FILE_NAME/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeInstall refuses to overwrite foreign folders or profiles of another model', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-studio-'));
  try {
    const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
    const profile = path.join(tmp, plan.slug);

    // Fresh install succeeds and a reinstall of the same verified profile is allowed.
    writeInstall(profile, plan, { allowedRoot: tmp });
    writeInstall(profile, plan, { allowedRoot: tmp });
    assert.equal(fs.existsSync(path.join(profile, 'README.txt')), true);

    // A verified profile for a different model is refused even if the plan is renamed to its folder.
    const otherModel = 'openai/gpt-4o-mini';
    const otherPlan = createInstallPlan({ modelId: otherModel, apiKey: KEY, mode: 'direct' });
    const otherDir = path.join(tmp, otherPlan.slug);
    writeInstall(otherDir, otherPlan, { allowedRoot: tmp });
    assert.throws(
      () => writeInstall(otherDir, { ...plan, slug: otherPlan.slug }, { allowedRoot: tmp }),
      /ALREADY_EXISTS/,
    );

    // A non-empty folder that is not a TokenRouter profile is refused.
    const foreign = path.join(tmp, 'custom');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'notes.txt'), 'keep me');
    assert.throws(() => writeInstall(foreign, plan, { allowedRoot: tmp }), /ALREADY_EXISTS/);
    assert.equal(fs.readFileSync(path.join(foreign, 'notes.txt'), 'utf8'), 'keep me');
    assert.equal(fs.existsSync(path.join(foreign, 'README.txt')), false);

    // An empty folder and a symlink/junction target are handled safely.
    const empty = path.join(tmp, 'empty-dir');
    fs.mkdirSync(empty);
    writeInstall(empty, plan, { allowedRoot: tmp });
    const realDir = path.join(tmp, 'real-target');
    fs.mkdirSync(realDir);
    const linkDir = path.join(tmp, 'link-profile');
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => writeInstall(linkDir, plan, { allowedRoot: tmp }), /INVALID_DESTINATION/);
    assert.deepEqual(fs.readdirSync(realDir), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildLaunchCommand picks the platform launcher', () => {
  assert.equal(
    buildLaunchCommand(path.join('C:', 'profiles', 'slug'), 'slug', 'direct', 'win32'),
    path.join('C:', 'profiles', 'slug', 'launch-slug.cmd'),
  );
  const unixDir = path.join(path.sep, 'home', 'user', 'profiles', 'slug');
  assert.equal(
    buildLaunchCommand(unixDir, 'slug', 'proxy', 'linux'),
    path.join(unixDir, 'launch-slug.sh'),
  );
});

test('createInstallPlan accepts an explicit free proxy port and rejects out-of-range ones', () => {
  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER, port: 4321 });
  assert.equal(plan.proxyPort, 4321);
  assert.ok(plan.files.find((f) => f.name === 'config.yaml').content.includes('127.0.0.1:4321'));
  assert.ok(plan.files.find((f) => f.name === 'proxy.cmd').content.includes('--port 4321 '));
  assert.ok(plan.files.find((f) => f.name === `launch-${plan.slug}.cmd`).content.includes('set "PORT=4321"'));
  assert.ok(plan.files.find((f) => f.name === 'README.txt').content.includes('127.0.0.1:4321'));
  for (const bad of [80, 4000, 5000, '4321', 4321.5, null]) {
    assert.throws(
      () => createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER, port: bad }),
      /INVALID_PORT/,
    );
  }
  const direct = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct', port: 4321 });
  assert.equal(direct.proxyPort, undefined);
});

test('Windows launchers resolve claude fully, quote profile paths and call .cmd shims', () => {
  const direct = buildDirectLaunchCmd({ slug: 's', displayName: 'Model & (test)' });
  assert.ok(direct.includes('set "CLAUDE="'));
  assert.ok(direct.includes('for /f "delims=" %%i in (\'where claude 2^>nul\') do if not defined CLAUDE if exist "%%i" set "CLAUDE=%%i"'));
  assert.ok(direct.includes('if defined CLAUDE goto :run'));
  assert.ok(direct.includes('echo [*] Profile: "%PROFILE%"'));
  assert.ok(direct.includes('echo [x] Profile not found: "%PROFILE%"'));
  assert.ok(direct.includes('if defined CLAUDE_SHIM goto :run_shim'));
  assert.ok(direct.includes('":run_shim"') === false);
  assert.ok(direct.includes(':run_shim\r\ncall "%CLAUDE%" --settings "%PROFILE%" %*'));
  assert.ok(direct.includes('"%CLAUDE%" --settings "%PROFILE%" %*\r\ngoto :after_run'));
  // Never echo an unquoted profile path.
  assert.equal(direct.includes('Profile: %PROFILE%'), false);
  assert.equal(direct.includes('Profile not found: %PROFILE%'), false);
});

test('proxy launchers verify the listener owner before sending the master key', () => {
  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
  const launchCmd = plan.files.find((f) => f.name === `launch-${plan.slug}.cmd`).content;
  assert.ok(launchCmd.includes('set "PROXY_CONFIG=%~dp0config.yaml"'));
  const psLine = launchCmd.split('\r\n').find((line) => line.startsWith('powershell.exe'));
  assert.ok(psLine);
  assert.ok(psLine.includes('Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort %PORT% -State Listen'));
  assert.ok(psLine.includes('Get-CimInstance Win32_Process'));
  assert.ok(psLine.includes('$env:PROXY_CONFIG'));
  assert.ok(psLine.includes('--port'));
  assert.ok(psLine.includes('>nul 2>&1'));
  const checkIdx = launchCmd.indexOf('powershell.exe -NoProfile');
  const keyIdx = launchCmd.indexOf('Authorization: Bearer %MASTERKEY%');
  const conflictIdx = launchCmd.indexOf('\r\n:port_conflict\r\n');
  assert.ok(checkIdx > 0 && keyIdx > checkIdx);
  assert.ok(launchCmd.includes('if errorlevel 1 goto :port_conflict'));
  assert.ok(conflictIdx > keyIdx);
  // The master key must also be cleared after use.
  assert.ok(launchCmd.includes(':proxy_ok\r\nset "MASTERKEY="'));

  const launchSh = plan.files.find((f) => f.name === `launch-${plan.slug}.sh`).content;
  assert.ok(launchSh.includes('proxy_is_ours() {'));
  assert.ok(launchSh.includes('lsof -nP -iTCP:' + plan.proxyPort + ' -sTCP:LISTEN -t'));
  assert.ok(launchSh.includes('ps -o args= -p "$pid"'));
  assert.ok(launchSh.includes('*--config\\ \\"$cfg\\"*)'));
  const oursCallIdx = launchSh.indexOf('if ! proxy_is_ours; then');
  const keyReadIdx = launchSh.indexOf('MASTER_KEY="$(sed');
  const curlKeyIdx = launchSh.indexOf('-H "Authorization: Bearer $MASTER_KEY"');
  assert.ok(oursCallIdx > 0 && keyReadIdx > oursCallIdx && curlKeyIdx > keyReadIdx);
});

test('writeInstall removes stale generated files when the mode or slug changes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-studio-'));
  try {
    const proxyPlan = createInstallPlan({
      modelId: MODEL,
      apiKey: KEY,
      mode: 'proxy',
      masterKey: MASTER,
      cacheOptimizerSource: '# optimizer',
    });
    const profile = path.join(tmp, proxyPlan.slug);
    writeInstall(profile, proxyPlan, { allowedRoot: tmp });
    assert.equal(fs.existsSync(path.join(profile, 'env')), true);
    assert.equal(fs.existsSync(path.join(profile, 'cache_optimizer.py')), true);

    // Direct rebuild in the same folder removes every proxy-only file.
    const directPlan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
    writeInstall(profile, directPlan, { allowedRoot: tmp });
    assert.deepEqual(
      fs.readdirSync(profile).sort(),
      directPlan.files.map((f) => f.name).sort(),
    );
    assert.equal(fs.existsSync(path.join(profile, 'env')), false);
    assert.equal(fs.existsSync(path.join(profile, 'config.yaml')), false);
    assert.equal(fs.existsSync(path.join(profile, 'cache_optimizer.py')), false);

    // No staging/backup folders are left next to the profile.
    assert.deepEqual(
      fs.readdirSync(tmp).filter((name) => name.startsWith('.tr-')),
      [],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeInstall rolls back to the previous profile when the swap fails', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-studio-'));
  try {
    const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
    const profile = path.join(tmp, plan.slug);
    writeInstall(profile, plan, { allowedRoot: tmp });
    const settingsPath = path.join(profile, `settings.${plan.slug}.json`);
    const before = fs.readFileSync(settingsPath, 'utf8');

    // Make one generated target impossible to replace: README.txt becomes a folder.
    fs.rmSync(path.join(profile, 'README.txt'));
    fs.mkdirSync(path.join(profile, 'README.txt'));

    const updated = createInstallPlan({
      modelId: MODEL,
      apiKey: 'sk-test-key-ffffffffffffffff',
      mode: 'direct',
      bypassPermissions: true,
    });
    assert.throws(() => writeInstall(profile, updated, { allowedRoot: tmp }), /INVALID_DESTINATION/);

    // The previously written settings file is restored and no temp dirs remain.
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before);
    assert.equal(fs.statSync(path.join(profile, 'README.txt')).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('.tr-')), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows direct launcher runs a .cmd claude shim in a folder with metacharacters', { skip: process.platform !== 'win32' }, () => {
  const { spawnSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr studio & test-'));
  try {
    const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'direct' });
    const profile = path.join(tmp, plan.slug);
    writeInstall(profile, plan, { allowedRoot: tmp });
    const shimDir = path.join(tmp, 'shim');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, 'claude.cmd'),
      '@echo off\r\necho SHIM %*\r\nexit /b 7\r\n',
      'utf8',
    );
    const launchPath = path.join(profile, `launch-${plan.slug}.cmd`);
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const env = { ...process.env, [pathKey]: `${shimDir};${process.env[pathKey] || ''}` };
    const result = spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `""${launchPath}" -p hi"`],
      {
        windowsVerbatimArguments: true,
        env,
        input: '\r\n\r\n',
        encoding: 'utf8',
        timeout: 20000,
      },
    );
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    assert.equal(result.status, 7, output);
    assert.ok(output.includes('SHIM --settings'), output);
    assert.ok(output.includes('Profile: "'), output);
    assert.ok(output.includes(`settings.${plan.slug}.json"`), output);
    assert.ok(output.includes('Claude Code exited with code 7'), output);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fileMode marks key files owner-only and launchers executable', () => {
  assert.equal(fileMode({ name: 'env', sensitive: true }), 0o600);
  assert.equal(fileMode({ name: 'settings.x.json', sensitive: true }), 0o600);
  assert.equal(fileMode({ name: 'proxy.sh', sensitive: false }), 0o700);
  assert.equal(fileMode({ name: 'launch-x.cmd', sensitive: false }), 0o700);
  assert.equal(fileMode({ name: 'config.yaml', sensitive: false }), 0o644);
  assert.equal(fileMode({ name: 'README.txt' }), 0o644);
  assert.equal(fileMode(null), 0o644);
});

test('an explicit proxy port is used consistently in every generated file', () => {
  const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER, port: 4567 });
  const byName = Object.fromEntries(plan.files.map((f) => [f.name, f.content]));
  const settings = JSON.parse(byName[`settings.${plan.slug}.json`]);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4567');
  for (const name of [
    `settings.${plan.slug}.json`,
    'README.txt',
    'config.yaml',
    'proxy.cmd',
    'proxy.sh',
    `launch-${plan.slug}.cmd`,
    `launch-${plan.slug}.sh`,
  ]) {
    assert.ok(byName[name].includes('4567'), `${name} must use the explicit port`);
    assert.equal(/\b4[1-8]\d\d\b/.test(byName[name].replace(/4567/g, '')), false, `${name} must not mention a different port`);
  }

  const defaultPlan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
  const expected = String(proxyPortFor(MODEL));
  assert.equal(String(defaultPlan.proxyPort), expected);
  const generated = Object.fromEntries(defaultPlan.files.map((f) => [f.name, f.content]));
  for (const name of [
    `settings.${defaultPlan.slug}.json`,
    'config.yaml',
    'proxy.cmd',
    'proxy.sh',
    `launch-${defaultPlan.slug}.cmd`,
    `launch-${defaultPlan.slug}.sh`,
  ]) {
    const other = generated[name].replace(new RegExp(`\\b${expected}\\b`, 'g'), '');
    assert.equal(/\b4[1-8]\d\d\b/.test(other), false, `${name} must use only the profile port`);
  }
});

test('writeInstall returns no cleanup warnings on success and leaves no temp folders', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-install-warn-'));
  try {
    const plan = createInstallPlan({ modelId: MODEL, apiKey: KEY, mode: 'proxy', masterKey: MASTER });
    const profile = path.join(tmp, plan.slug);
    const result = writeInstall(profile, plan, { allowedRoot: tmp });
    assert.deepEqual(result.warnings, []);
    const leftovers = fs.readdirSync(tmp).filter((name) => name.startsWith('.tr-stage-') || name.startsWith('.tr-backup-'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
