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
  assert.ok(launch.includes('proxy.cmd" > "%LOG%" 2>&1"'));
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
    ['settings.deepseek-deepseek-v4-1-flash-1214-free.json', 'README.txt', 'launch-deepseek-deepseek-v4-1-flash-1214-free.cmd', 'launch-deepseek-deepseek-v4-1-flash-1214-free.sh'],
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
