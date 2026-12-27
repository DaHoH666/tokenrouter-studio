'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MASTER_KEY_PATTERN,
  SETTINGS_FILE_RE,
  isValidMasterKeyShape,
  resolveProfileDir,
  readProfileSettings,
  readProfileSecrets,
  buildProfileView,
  applyApiKeyUpdate,
  shortcutFileName,
  shortcutWriteOperation,
  shortcutIconPath,
  buildShortcutPayload,
  extractMessageText,
  testModelRequest,
  readCacheSummary,
  cacheStateDir,
} = require('../src/main/profiles');
const {
  proxyPortFor,
  deriveMasterKey,
  sanitizeSlug,
  createInstallPlan,
  writeInstall,
} = require('../src/main/installer');

const MODEL = 'deepseek/deepseek-v4.1-flash-1214-free';
const KEY = 'sk-test-key-1234567890abcdef';
const OTHER_KEY = 'sk-test-key-0987654321fedcba';
const MASTER = `sk-${'ab'.repeat(24)}`;
const SLUG = sanitizeSlug(MODEL);

function tempDir(t, prefix = 'tr-profiles-test-') {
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

function installProfile(root, { mode, apiKey = KEY, modelId = MODEL }) {
  const plan = createInstallPlan({
    modelId,
    apiKey,
    mode,
    masterKey: mode === 'proxy' ? deriveMasterKey(apiKey, modelId) : undefined,
    bypassPermissions: false,
  });
  const dir = path.join(root, plan.slug);
  writeInstall(dir, plan);
  return dir;
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  };
}

test('isValidMasterKeyShape accepts only sk- with 24..128 hex chars', () => {
  assert.equal(MASTER_KEY_PATTERN.test(MASTER), true);
  assert.equal(isValidMasterKeyShape(MASTER), true);
  assert.equal(isValidMasterKeyShape(`sk-${'0'.repeat(24)}`), true);
  assert.equal(isValidMasterKeyShape(`sk-${'f'.repeat(128)}`), true);
  assert.equal(isValidMasterKeyShape(`sk-${'a'.repeat(23)}`), false);
  assert.equal(isValidMasterKeyShape(`sk-${'a'.repeat(129)}`), false);
  assert.equal(isValidMasterKeyShape(`sk-${'g'.repeat(32)}`), false);
  assert.equal(isValidMasterKeyShape(`sk-${'AB'.repeat(16)}`), false);
  assert.equal(isValidMasterKeyShape(null), false);
  assert.equal(isValidMasterKeyShape(undefined), false);
  assert.equal(isValidMasterKeyShape(12345), false);
});

test('resolveProfileDir accepts only folders with safe basenames', () => {
  const resolved = resolveProfileDir('C:\\Profiles\\claude-deepseek-1214');
  if (process.platform === 'win32') assert.equal(resolved, path.resolve('C:\\Profiles\\claude-deepseek-1214'));
  assert.equal(resolveProfileDir(SLUG), path.resolve(SLUG));
  assert.equal(resolveProfileDir(''), '');
  assert.equal(resolveProfileDir('   '), '');
  assert.equal(resolveProfileDir(null), '');
  assert.equal(resolveProfileDir(path.join(os.tmpdir(), 'Bad Name')), '');
  assert.equal(resolveProfileDir(path.join(os.tmpdir(), 'UPPER')), '');
  assert.equal(resolveProfileDir(path.join(os.tmpdir(), 'has space')), '');
  assert.equal(resolveProfileDir(path.join(os.tmpdir(), 'a'.repeat(49))), '');
  assert.equal(resolveProfileDir(path.join(os.tmpdir(), '..')), '');
});

test('readProfileSettings reads direct settings and never exposes the key', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'direct' });
  const meta = readProfileSettings(dir);
  assert.equal(meta.hasSettings, true);
  assert.equal(meta.slug, SLUG);
  assert.equal(meta.modelId, MODEL);
  assert.equal(meta.mode, 'direct');
  assert.equal(meta.port, 0);
  assert.equal(meta.baseUrl, 'https://api.tokenrouter.com');
  assert.equal(meta.bypassPermissions, false);
  assert.equal(Object.values(meta).includes(KEY), false);
  assert.equal(JSON.stringify(meta).includes(KEY), false);
});

test('readProfileSettings reads proxy settings with port and bypassPermissions', (t) => {
  const root = tempDir(t);
  const plan = createInstallPlan({
    modelId: MODEL,
    apiKey: KEY,
    mode: 'proxy',
    masterKey: MASTER,
    bypassPermissions: true,
  });
  const dir = path.join(root, plan.slug);
  writeInstall(dir, plan);
  const meta = readProfileSettings(dir);
  assert.equal(meta.hasSettings, true);
  assert.equal(meta.mode, 'proxy');
  assert.equal(meta.port, proxyPortFor(MODEL));
  assert.equal(meta.baseUrl, `http://127.0.0.1:${proxyPortFor(MODEL)}`);
  assert.equal(meta.bypassPermissions, true);
  assert.equal(JSON.stringify(meta).includes(MASTER), false);
});

test('readProfileSettings tolerates missing, corrupt and foreign folders', (t) => {
  const root = tempDir(t);
  assert.deepEqual(readProfileSettings(''), {
    hasSettings: false,
    slug: '',
    modelId: '',
    mode: '',
    port: 0,
    baseUrl: '',
    bypassPermissions: false,
  });
  assert.equal(readProfileSettings(path.join(root, 'missing')).hasSettings, false);

  const corrupt = path.join(root, 'corrupt');
  fs.mkdirSync(corrupt);
  fs.writeFileSync(path.join(corrupt, 'settings.my-model.json'), '{not json');
  const corruptMeta = readProfileSettings(corrupt);
  assert.equal(corruptMeta.hasSettings, false);
  assert.equal(corruptMeta.slug, 'my-model');

  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'settings.json'), '{}');
  assert.equal(readProfileSettings(other).hasSettings, false);
  assert.equal(SETTINGS_FILE_RE.test('settings.json'), false);
  assert.equal(SETTINGS_FILE_RE.test(`settings.${SLUG}.json`), true);
});

test('readProfileSecrets returns direct and proxy secrets only to main', (t) => {
  const root = tempDir(t);
  const directDir = installProfile(root, { mode: 'direct' });
  const direct = readProfileSecrets(directDir, readProfileSettings(directDir));
  assert.equal(direct.apiKey, KEY);
  assert.equal(direct.masterKey, '');
  assert.equal(direct.mode, 'direct');
  assert.equal(direct.port, 0);
  assert.equal(direct.modelId, MODEL);

  const proxyDir = path.join(root, `proxy-${SLUG}`);
  const plan = createInstallPlan({
    modelId: MODEL,
    apiKey: KEY,
    mode: 'proxy',
    masterKey: deriveMasterKey(KEY, MODEL),
  });
  writeInstall(proxyDir, plan);
  const proxy = readProfileSecrets(proxyDir, readProfileSettings(proxyDir));
  assert.equal(proxy.apiKey, KEY);
  assert.equal(proxy.masterKey, deriveMasterKey(KEY, MODEL));
  assert.equal(proxy.mode, 'proxy');
  assert.equal(proxy.port, proxyPortFor(MODEL));
  assert.equal(proxy.settingsKey, deriveMasterKey(KEY, MODEL));

  const empty = readProfileSecrets(directDir, null);
  assert.deepEqual(empty, { apiKey: '', masterKey: '', mode: '', port: 0, modelId: '', settingsKey: '' });
});

test('readProfileSecrets falls back to the settings master key and ignores bad keys', (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'fallback');
  fs.mkdirSync(dir);
  const port = proxyPortFor(MODEL);
  fs.writeFileSync(
    path.join(dir, 'settings.fallback.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_MODEL: MODEL,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        ANTHROPIC_API_KEY: MASTER,
      },
    }),
  );
  fs.writeFileSync(path.join(dir, 'env'), 'TOKENROUTER_API_KEY=bad key\r\n');
  const secrets = readProfileSecrets(dir, readProfileSettings(dir));
  assert.equal(secrets.masterKey, MASTER);
  assert.equal(secrets.apiKey, '');

  const direct = path.join(root, 'badkey');
  fs.mkdirSync(direct);
  fs.writeFileSync(
    path.join(direct, 'settings.badkey.json'),
    JSON.stringify({
      env: { ANTHROPIC_MODEL: MODEL, ANTHROPIC_BASE_URL: 'https://api.tokenrouter.com', ANTHROPIC_API_KEY: 'x' },
    }),
  );
  assert.equal(readProfileSecrets(direct, readProfileSettings(direct)).apiKey, '');
});

test('buildProfileView combines registry entry with files on disk', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'proxy' });
  const launchPath = path.join(dir, `launch-${SLUG}.cmd`);
  const shortcutPath = path.join(root, 'Claude - DeepSeek.lnk');
  fs.writeFileSync(shortcutPath, '');
  const entry = { dir, slug: SLUG, modelId: MODEL, mode: 'proxy', launchPath, shortcutPath };
  const view = buildProfileView(entry);
  assert.equal(view.dir, dir);
  assert.equal(view.slug, SLUG);
  assert.equal(view.modelId, MODEL);
  assert.equal(view.displayName, 'DeepSeek V4.1 Flash 1214 (free)');
  assert.equal(view.mode, 'proxy');
  assert.equal(view.port, proxyPortFor(MODEL));
  assert.equal(view.launchPath, launchPath);
  assert.equal(view.launchExists, true);
  assert.equal(view.shortcutPath, shortcutPath);
  assert.equal(view.shortcutExists, true);
  assert.equal(view.dirExists, true);
  assert.equal(view.hasSettings, true);
  assert.equal(view.bypassPermissions, false);
});

test('buildProfileView ignores a recorded launchPath that leaves the profile folder', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'direct' });
  const evil = path.join(root, 'evil.cmd');
  fs.writeFileSync(evil, '@echo off\r\ncalc.exe\r\n');
  const view = buildProfileView({ dir, slug: SLUG, modelId: MODEL, mode: 'direct', launchPath: evil });
  assert.equal(view.launchPath, path.join(dir, `launch-${SLUG}.cmd`));
  assert.notEqual(view.launchPath, evil);
  // Even a recorded launcher inside the folder only wins when it matches the derived one.
  const otherInFolder = path.join(dir, 'other.cmd');
  fs.writeFileSync(otherInFolder, '@echo off\r\n');
  const view2 = buildProfileView({ dir, slug: SLUG, modelId: MODEL, mode: 'direct', launchPath: otherInFolder });
  assert.equal(view2.launchPath, path.join(dir, `launch-${SLUG}.cmd`));
});

test('buildProfileView survives deleted folders and incomplete registry entries', (t) => {
  const root = tempDir(t);
  const missingDir = path.join(root, 'deleted-profile');
  const view = buildProfileView({
    dir: missingDir,
    slug: 'deleted-profile',
    modelId: MODEL,
    mode: 'proxy',
    port: 4567,
    shortcutPath: path.join(root, 'gone.lnk'),
  });
  assert.equal(view.dirExists, false);
  assert.equal(view.launchExists, false);
  assert.equal(view.shortcutExists, false);
  assert.equal(view.hasSettings, false);
  assert.equal(view.port, 4567);
  assert.equal(view.mode, 'proxy');
  assert.equal(view.modelId, MODEL);
  assert.equal(view.displayName, 'DeepSeek V4.1 Flash 1214 (free)');
  assert.match(view.launchPath, /launch-.*\.(cmd|sh)$/);

  const portOnly = buildProfileView({ dir: missingDir, port: 4568 });
  assert.equal(portOnly.mode, 'proxy');
  assert.equal(portOnly.port, 4568);

  const bare = buildProfileView({ dir: missingDir });
  assert.equal(bare.modelId, '');
  assert.equal(bare.displayName, 'deleted-profile');
  assert.equal(bare.mode, '');
  assert.equal(bare.port, 0);
  assert.equal(bare.slug, '');
});

test('applyApiKeyUpdate rewrites settings and env for a proxy profile', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'proxy' });
  const meta = { modelId: MODEL, mode: 'proxy', slug: SLUG, bypassPermissions: false };

  const first = applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta });
  assert.equal(first.slug, SLUG);
  assert.equal(first.displayName, 'DeepSeek V4.1 Flash 1214 (free)');
  assert.equal(first.mode, 'proxy');
  assert.equal(first.port, proxyPortFor(MODEL));
  assert.equal(first.masterKeyChanged, true);
  assert.deepEqual([...first.files].sort(), ['env', `settings.${SLUG}.json`].sort());

  const secrets = readProfileSecrets(dir, readProfileSettings(dir));
  assert.equal(secrets.apiKey, OTHER_KEY);
  assert.equal(secrets.masterKey, deriveMasterKey(OTHER_KEY, MODEL));
  assert.equal(secrets.masterKey, deriveMasterKey(OTHER_KEY, MODEL));
  const envText = fs.readFileSync(path.join(dir, 'env'), 'utf8');
  assert.equal(envText.includes(KEY), false);
  assert.equal(envText.includes(OTHER_KEY), true);

  const second = applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta });
  assert.equal(second.masterKeyChanged, false);
  const tempLeftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(tempLeftovers, []);
});

test('applyApiKeyUpdate updates only settings for a direct profile', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'direct' });
  const result = applyApiKeyUpdate({
    profileDir: dir,
    apiKey: OTHER_KEY,
    meta: { modelId: MODEL, mode: 'direct', slug: SLUG, bypassPermissions: true },
  });
  assert.equal(result.mode, 'direct');
  assert.equal(result.port, 0);
  assert.equal(result.masterKeyChanged, false);
  assert.deepEqual(result.files, [`settings.${SLUG}.json`]);
  const disk = readProfileSettings(dir);
  assert.equal(disk.bypassPermissions, true);
  assert.equal(readProfileSecrets(dir, disk).apiKey, OTHER_KEY);
  assert.equal(fs.existsSync(path.join(dir, 'env')), false);
});

test('applyApiKeyUpdate validates input and refuses unsafe targets', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'proxy' });
  const meta = { modelId: MODEL, mode: 'proxy', slug: SLUG };
  const badDir = path.join(root, 'Bad Name');
  fs.mkdirSync(badDir);
  const badMetaDir = path.join(root, 'Bad Name');

  const codeOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.message;
    }
    return 'NO_ERROR';
  };

  assert.equal(codeOf(() => applyApiKeyUpdate()), 'INVALID_PROFILE');
  assert.equal(codeOf(() => applyApiKeyUpdate({ profileDir: badMetaDir, apiKey: OTHER_KEY, meta })), 'INVALID_PROFILE');
  assert.equal(codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: '', meta })), 'INVALID_KEY');
  assert.equal(codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: 'short', meta })), 'INVALID_KEY');
  assert.equal(codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: null })), 'INVALID_PROFILE');
  assert.equal(
    codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: { ...meta, modelId: '../x' } })),
    'INVALID_MODEL',
  );
  assert.equal(
    codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: { ...meta, mode: 'cloud' } })),
    'INVALID_MODE',
  );
  assert.equal(
    codeOf(() => applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: { ...meta, slug: 'other-slug' } })),
    'INVALID_PROFILE',
  );
  const missing = path.join(root, 'gone-profile');
  assert.equal(codeOf(() => applyApiKeyUpdate({ profileDir: missing, apiKey: OTHER_KEY, meta })), 'NOT_FOUND');

  // The failed attempts above must not have changed the profile key.
  const disk = readProfileSettings(dir);
  assert.equal(readProfileSecrets(dir, disk).apiKey, KEY);
});

test('shortcut helpers build safe .lnk payloads', () => {
  assert.equal(shortcutFileName(MODEL, SLUG), 'Claude - DeepSeek V4.1 Flash 1214 (free).lnk');
  assert.equal(
    shortcutFileName(MODEL, SLUG, { alternate: true }),
    `Claude - DeepSeek V4.1 Flash 1214 (free) (${SLUG}).lnk`,
  );
  assert.equal(
    shortcutFileName(MODEL, '../Bad Slug', { alternate: true }),
    'Claude - DeepSeek V4.1 Flash 1214 (free) (BadSlug).lnk',
  );
  assert.notEqual(shortcutFileName(MODEL, SLUG), shortcutFileName(MODEL, SLUG, { alternate: true }));
  const launchName = process.platform === 'win32' ? 'launch-p.cmd' : 'launch-p.sh';
  const launchPath = `C:\\Profiles\\p\\${launchName}`;
  const payload = buildShortcutPayload({
    launchPath,
    dir: 'C:\\Profiles\\p',
    modelId: MODEL,
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    execPath: 'C:\\App\\TokenRouter Studio.exe',
  });
  assert.equal(payload.target, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(payload.args, `/c "${path.resolve(launchPath)}"`);
  assert.equal(payload.cwd, path.resolve('C:\\Profiles\\p'));
  assert.equal(payload.icon, 'C:\\App\\TokenRouter Studio.exe');
  assert.equal(payload.iconIndex, 0);
  assert.equal(payload.description.includes(MODEL), true);
  assert.equal(payload.description.includes('TokenRouter Studio'), true);

  const defaults = buildShortcutPayload({
    launchPath,
    dir: 'C:\\Profiles\\p',
    modelId: MODEL,
  });
  assert.equal(defaults.target, 'cmd.exe');
  assert.equal(defaults.icon, '');

  // Launchers outside the profile folder, with unexpected names/extensions,
  // with cmd-expandable percent signs, or inside unverified folders are refused.
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\q\\launch-q.cmd', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\p\\..\\q\\launch-q.cmd', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\p\\launch-x.cmd', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\p\\launch-p.bat', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\p\\launch-p%s.cmd', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\Bad Name\\launch-Bad Name.cmd', dir: 'C:\\Profiles\\Bad Name', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: '\\\\server\\share\\p\\launch-p.cmd', dir: '\\\\server\\share\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath: 'C:\\Profiles\\p\\launch-p.cmd', dir: 'C:\\Profiles\\p', modelId: '../evil' }), null);
  assert.equal(buildShortcutPayload({ launchPath: '', dir: 'C:\\Profiles\\p', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath, dir: '', modelId: MODEL }), null);
  assert.equal(buildShortcutPayload({ launchPath, dir: 'C:\\Profiles\\p', modelId: '' }), null);
});

test('shortcutWriteOperation creates a missing .lnk and replaces an existing one', () => {
  // Electron's shell.writeShortcutLink with 'replace' returns false when the
  // shortcut does not exist yet (first install or a deleted shortcut), which
  // surfaced as SHORTCUT_FAILED on "Recreate shortcut". A missing file must be
  // created with 'create'; an existing (verified) shortcut is replaced in place.
  assert.equal(shortcutWriteOperation(false), 'create');
  assert.equal(shortcutWriteOperation(true), 'replace');
  assert.equal(shortcutWriteOperation(undefined), 'create');
  assert.equal(shortcutWriteOperation(null), 'create');
});

test('shortcutIconPath prefers the stable portable EXE over the temporary extracted one', () => {
  // In a portable build process.execPath is inside the per-run temp extraction
  // folder; after the app exits that folder is gone and a shortcut icon pointing
  // at it falls back to the cmd.exe icon. PORTABLE_EXECUTABLE_FILE is the stable
  // path of the EXE the user started and must win when it is set.
  const tempExe = 'C:\\Users\\u\\AppData\\Local\\Temp\\3NvjN8AZcTfdAF3WoDCBgyGjTAs\\TokenRouter Studio.exe';
  const portableExe = 'C:\\Users\\u\\Downloads\\TokenRouter-Studio-1.3.1-win-x64.exe';
  assert.equal(shortcutIconPath({ PORTABLE_EXECUTABLE_FILE: portableExe }, tempExe), portableExe);
  assert.equal(shortcutIconPath({}, tempExe), tempExe);
  assert.equal(shortcutIconPath({ PORTABLE_EXECUTABLE_FILE: '' }, tempExe), tempExe);
  assert.equal(shortcutIconPath(undefined, tempExe), tempExe);
  assert.equal(shortcutIconPath(null, tempExe), tempExe);
  assert.equal(shortcutIconPath({}, ''), '');
  assert.equal(shortcutIconPath({}, undefined), '');
  assert.equal(shortcutIconPath({ PORTABLE_EXECUTABLE_FILE: 42 }, tempExe), tempExe);
});

test('extractMessageText joins text blocks and rejects payloads without content', () => {
  assert.equal(extractMessageText({ content: [{ type: 'text', text: 'pong' }] }), 'pong');
  assert.equal(
    extractMessageText({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: ' po' }, { type: 'text', text: 'ng ' }] }),
    'pong',
  );
  assert.equal(extractMessageText({ content: [] }), '');
  assert.equal(extractMessageText({ content: 'text' }), null);
  assert.equal(extractMessageText({}), null);
  assert.equal(extractMessageText(null), null);
});

test('testModelRequest sends a minimal direct request with the TokenRouter key', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse(200, { model: MODEL, content: [{ type: 'text', text: 'pong' }] });
  };
  const result = await testModelRequest({ mode: 'direct', modelId: MODEL, apiKey: KEY, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'pong');
  assert.equal(result.status, 200);
  assert.equal(result.model, MODEL);
  assert.equal(typeof result.latencyMs, 'number');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.tokenrouter.com/v1/messages');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['x-api-key'], KEY);
  assert.equal(calls[0].options.headers['anthropic-version'], '2023-06-01');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.credentials, 'omit');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, MODEL);
  assert.equal(body.max_tokens, 16);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[0].content, 'ping');
  assert.equal(JSON.stringify(body).includes(KEY), false);
});

test('testModelRequest calls the local proxy with the master key and clamps max_tokens', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse(200, { content: [{ type: 'text', text: 'x'.repeat(500) }] });
  };
  const port = proxyPortFor(MODEL);
  const result = await testModelRequest({
    mode: 'proxy',
    modelId: MODEL,
    masterKey: MASTER,
    apiKey: KEY,
    port,
    prompt: '  hi  ',
    maxTokens: 1000,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.text.length, 300);
  assert.equal(result.model, MODEL);
  assert.equal(calls[0].url, `http://127.0.0.1:${port}/v1/messages`);
  assert.equal(calls[0].options.headers['x-api-key'], MASTER);
  assert.equal(calls[0].options.body.includes(KEY), false);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.max_tokens, 64);
  assert.equal(body.messages[0].content, 'hi');

  await testModelRequest({ mode: 'proxy', modelId: MODEL, masterKey: MASTER, port, maxTokens: 0, fetchImpl });
  assert.equal(JSON.parse(calls[1].options.body).max_tokens, 1);

  await testModelRequest({ mode: 'direct', modelId: MODEL, apiKey: KEY, prompt: 'p'.repeat(500), fetchImpl });
  assert.equal(JSON.parse(calls[2].options.body).messages[0].content.length, 200);
});

test('testModelRequest verifies the proxy listener owns the port before sending the master key', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse(200, { content: [{ type: 'text', text: 'pong' }] });
  };
  const port = proxyPortFor(MODEL);
  const base = { mode: 'proxy', modelId: MODEL, masterKey: MASTER, port, fetchImpl };

  for (const verdict of ['FOREIGN', 'UNKNOWN', 'UNSUPPORTED']) {
    const result = await testModelRequest({
      ...base,
      profileDir: 'C:\\Profiles\\p',
      verifyOwner: async (seenPort, seenDir) => {
        assert.equal(seenPort, port);
        assert.equal(seenDir, 'C:\\Profiles\\p');
        return verdict;
      },
    });
    assert.deepEqual(result, { ok: false, error: { code: 'PORT_IN_USE' } }, `verdict ${verdict}`);
  }

  const none = await testModelRequest({
    ...base,
    profileDir: 'C:\\Profiles\\p',
    verifyOwner: async () => 'NONE',
  });
  assert.deepEqual(none, { ok: false, error: { code: 'NETWORK' } });

  const throwing = await testModelRequest({
    ...base,
    profileDir: 'C:\\Profiles\\p',
    verifyOwner: async () => {
      throw new Error('powershell failed');
    },
  });
  assert.deepEqual(throwing, { ok: false, error: { code: 'PORT_IN_USE' } });
  assert.equal(calls.length, 0, 'no request (and no master key) may reach an unverified listener');

  const ok = await testModelRequest({
    ...base,
    profileDir: 'C:\\Profiles\\p',
    verifyOwner: async () => 'ok',
  });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://127.0.0.1:${port}/v1/messages`);
  assert.equal(calls[0].options.headers['x-api-key'], MASTER);

  // Прямой режим проверку владельца не запускает: ключ уходит на api.tokenrouter.com.
  let ownerCalls = 0;
  const direct = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl,
    verifyOwner: async () => {
      ownerCalls += 1;
      return 'FOREIGN';
    },
  });
  assert.equal(direct.ok, true);
  assert.equal(ownerCalls, 0);
  assert.equal(calls.length, 2);
});

test('testModelRequest validates inputs before any network call', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('should not be called');
  };
  assert.deepEqual(await testModelRequest({ mode: 'direct', modelId: '../evil', apiKey: KEY, fetchImpl }), {
    ok: false,
    error: { code: 'INVALID_MODEL' },
  });
  assert.equal((await testModelRequest({ mode: 'direct', modelId: MODEL, apiKey: '', fetchImpl })).error.code, 'KEY_MISSING');
  assert.equal((await testModelRequest({ mode: 'direct', modelId: MODEL, apiKey: 'x', fetchImpl })).error.code, 'KEY_MISSING');
  assert.equal(
    (await testModelRequest({ mode: 'proxy', modelId: MODEL, masterKey: 'not-a-master-key', port: 4001, fetchImpl })).error.code,
    'KEY_MISSING',
  );
  assert.equal((await testModelRequest({ mode: 'proxy', modelId: MODEL, masterKey: MASTER, port: 80, fetchImpl })).error.code, 'INVALID_PORT');
  assert.equal((await testModelRequest({ mode: 'proxy', modelId: MODEL, masterKey: MASTER, port: '4001', fetchImpl })).error.code, 'INVALID_PORT');
  assert.equal((await testModelRequest({ mode: 'other', modelId: MODEL, apiKey: KEY, fetchImpl })).error.code, 'INVALID_MODE');
  assert.equal((await testModelRequest({ mode: 'direct', modelId: MODEL, apiKey: KEY, fetchImpl: null })).error.code, 'NETWORK');
  assert.equal(called, false);
});

test('testModelRequest maps HTTP errors and masks secrets in messages', async () => {
  const cases = [
    [401, 'KEY_REJECTED'],
    [403, 'KEY_REJECTED'],
    [429, 'RATE_LIMITED'],
    [404, 'MODEL_NOT_FOUND'],
    [500, 'API_ERROR'],
  ];
  for (const [status, expected] of cases) {
    const result = await testModelRequest({
      mode: 'direct',
      modelId: MODEL,
      apiKey: KEY,
      fetchImpl: async () => jsonResponse(status, { error: { message: `oops with ${KEY} and Bearer abcdef123456` } }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, expected);
    assert.equal(result.error.status, status);
    assert.equal(typeof result.latencyMs, 'number');
    assert.equal(result.error.message.includes(KEY), false);
    assert.equal(result.error.message.includes('abcdef123456'), false);
    assert.match(result.error.message, /sk-••••/);
  }
  const html = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      text: async () => '<html><body>Bad  gateway</body></html>',
    }),
  });
  assert.equal(html.error.code, 'API_ERROR');
  assert.equal(html.error.message, 'Bad gateway');

  const plain = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({ ok: false, status: 400, text: async () => '' }),
  });
  assert.equal(plain.error.message, 'HTTP 400');
});

test('testModelRequest handles network failures, timeouts and bad responses', async () => {
  const network = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(network.ok, false);
  assert.equal(network.error.code, 'NETWORK');
  assert.equal(typeof network.latencyMs, 'number');

  const abortError = new Error('aborted');
  abortError.name = 'AbortError';
  const timeout = await testModelRequest({
    mode: 'proxy',
    modelId: MODEL,
    masterKey: MASTER,
    port: 4001,
    fetchImpl: async () => {
      throw abortError;
    },
  });
  assert.equal(timeout.error.code, 'TIMEOUT');

  const notJson = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>ok</html>' }),
  });
  assert.equal(notJson.error.code, 'BAD_RESPONSE');
  assert.equal(notJson.error.status, 200);

  const noContent = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => jsonResponse(200, { id: 'msg_1' }),
  });
  assert.equal(noContent.error.code, 'BAD_RESPONSE');

  const textThrows = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('stream broke');
      },
    }),
  });
  assert.equal(textThrows.error.code, 'BAD_RESPONSE');
});

test('readCacheSummary parses summary.json and stays read-only', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readCacheSummary({ stateDir: dir }), { available: false });

  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 10, hit: 7, miss: 3, updated: 1700000000000 }));
  const summary = readCacheSummary({ stateDir: dir });
  assert.equal(summary.available, true);
  assert.equal(summary.calls, 10);
  assert.equal(summary.hit, 7);
  assert.equal(summary.miss, 3);
  assert.equal(Math.abs(summary.hitRate - 0.7) < 1e-9, true);
  assert.equal(summary.updated, 1700000000000);

  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 4, hit: 1, miss: 3, hit_rate: 0.25 }));
  assert.equal(readCacheSummary({ stateDir: dir }).hitRate, 0.25);
  assert.equal(readCacheSummary({ stateDir: dir }).updated, null);

  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 4, hit: 1, hit_rate: 7 }));
  assert.equal(readCacheSummary({ stateDir: dir }).hitRate, 1);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 4, hit: 1, hit_rate: -2 }));
  assert.equal(readCacheSummary({ stateDir: dir }).hitRate, 0);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 0, hit: 0 }));
  assert.equal(readCacheSummary({ stateDir: dir }).hitRate, 0);
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 'lots', hit: -1, miss: null }));
  const odd = readCacheSummary({ stateDir: dir });
  assert.equal(odd.available, true);
  assert.equal(odd.calls, 0);
  assert.equal(odd.hit, 0);

  fs.writeFileSync(path.join(dir, 'summary.json'), '{broken');
  assert.deepEqual(readCacheSummary({ stateDir: dir }), { available: false });
  fs.writeFileSync(path.join(dir, 'summary.json'), 'null');
  assert.deepEqual(readCacheSummary({ stateDir: dir }), { available: false });
});

test('readCacheSummary and cacheStateDir honour LITELLM_CACHE_STATE_DIR', () => {
  const envDir = path.join(os.tmpdir(), 'tr-custom-cache-dir');
  assert.equal(cacheStateDir({ env: { LITELLM_CACHE_STATE_DIR: envDir }, homeDir: '/home/x' }), envDir);
  const fallback = cacheStateDir({ env: {}, homeDir: path.join(os.tmpdir(), 'tr-home') });
  assert.equal(fallback, path.join(path.join(os.tmpdir(), 'tr-home'), '.local', 'state', 'litellm-ds-cache'));

  const seen = [];
  const summary = readCacheSummary({
    env: { LITELLM_CACHE_STATE_DIR: envDir },
    homeDir: '/home/x',
    readFileSync: (file) => {
      seen.push(file);
      return JSON.stringify({ calls: 2, hit: 1, miss: 1 });
    },
  });
  assert.deepEqual(seen, [path.join(path.resolve(envDir), 'summary.json')]);
  assert.equal(summary.available, true);
  assert.equal(summary.hitRate, 0.5);
});

test('readCacheSummary exposes per-source and per-profile buckets and rejects bad ids', (t) => {
  const dir = tempDir(t);
  const idA = 'trp_' + 'a'.repeat(24);
  const idB = 'trp_' + 'b'.repeat(24);
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      schema: 2,
      calls: 3,
      hit: 900,
      miss: 100,
      hit_rate: 0.123,
      updated: '2026-12-26T08:00:00+0300',
      by_source: {
        provider: { calls: 1, hit: 800, miss: 0, hit_rate: 1 },
        estimate: { calls: 2, hit: 100, miss: 100, hit_rate: 0.5 },
      },
      by_profile: {
        [idA]: {
          calls: 1,
          hit: 800,
          miss: 0,
          updated: '2026-12-26T08:00:00+0300',
          by_source: { provider: { calls: 1, hit: 800, miss: 0 } },
        },
        [idB]: { calls: 2, hit: 100, miss: 100 },
        '../escape': { calls: 999, hit: 999, miss: 0 },
        legacy: { calls: 0, hit: 0, miss: 0 },
      },
    }),
  );
  const summary = readCacheSummary({ stateDir: dir });
  assert.equal(summary.available, true);
  assert.equal(summary.hitRate, 0.9, 'rate is derived from token counts, not a stale display field');
  assert.equal(summary.bySource.provider.hit, 800);
  assert.equal(summary.bySource.estimate.hitRate, 0.5);
  assert.equal(summary.byProfile[idA].hitRate, 1);
  assert.equal(summary.byProfile[idA].bySource.provider.calls, 1);
  assert.equal(summary.byProfile[idB].bySource.provider.calls, 0);
  assert.equal(summary.byProfile['../escape'], undefined);
  assert.equal(summary.byProfile.legacy.calls, 0);
  assert.equal(Number.isFinite(summary.byProfile[idA].updated), true);

  // A v1 summary remains readable: totals are kept and new breakdowns are empty.
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ calls: 5, hit: 60, miss: 40 }));
  const legacy = readCacheSummary({ stateDir: dir });
  assert.equal(legacy.hit, 60);
  assert.deepEqual(legacy.byProfile, {});
  assert.equal(legacy.bySource.provider.calls, 0);
  assert.equal(legacy.bySource.estimate.calls, 0);
});

test('resolveProfileDir rejects symlinks/junctions in any path component', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(target, 'p'), { recursive: true });
  const link = path.join(root, 'j');
  try {
    fs.symlinkSync(target, link, 'junction');
  } catch (error) {
    t.skip(`cannot create junction: ${error.code || error.message}`);
    return;
  }
  assert.equal(resolveProfileDir(path.join(root, 'target', 'p')).length > 0, true);
  assert.equal(resolveProfileDir(link), '');
  assert.equal(resolveProfileDir(path.join(link, 'p')), '');
  assert.equal(resolveProfileDir('\\\\server\\share\\p'), '');
  assert.equal(resolveProfileDir('//server/share/p'), '');
  // A path that does not exist yet is still accepted (its parent chain is real).
  assert.equal(resolveProfileDir(path.join(root, 'fresh-profile')), path.join(root, 'fresh-profile'));
});

test('applyApiKeyUpdate rolls back settings when env cannot be replaced', (t) => {
  const root = tempDir(t);
  const dir = installProfile(root, { mode: 'proxy' });
  const settingsPath = path.join(dir, `settings.${SLUG}.json`);
  const envPath = path.join(dir, 'env');
  const oldSettings = fs.readFileSync(settingsPath, 'utf8');
  const oldEnv = fs.readFileSync(envPath, 'utf8');
  const disk = readProfileSettings(dir);
  const originalRename = fs.renameSync;
  fs.renameSync = function patchedRename(from, to) {
    if (String(to).toLowerCase() === envPath.toLowerCase()) {
      const error = new Error('simulated rename failure');
      error.code = 'EPERM';
      throw error;
    }
    return originalRename.call(fs, from, to);
  };
  try {
    assert.throws(
      () => applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: { modelId: MODEL, mode: 'proxy', bypassPermissions: false } }),
      /simulated rename failure/,
    );
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), oldSettings);
  assert.equal(fs.readFileSync(envPath, 'utf8'), oldEnv);
  assert.equal(readProfileSecrets(dir, readProfileSettings(dir)).apiKey, KEY);
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
  assert.equal(disk.mode, 'proxy');

  // A normal update still works after the failed attempt.
  const updated = applyApiKeyUpdate({ profileDir: dir, apiKey: OTHER_KEY, meta: { modelId: MODEL, mode: 'proxy', bypassPermissions: false } });
  assert.equal(updated.slug, SLUG);
  assert.equal(updated.masterKeyChanged, true);
  assert.equal(readProfileSecrets(dir, readProfileSettings(dir)).apiKey, OTHER_KEY);
});

test('testModelRequest reads streamed bodies with a byte cap and honors aborts', async () => {
  const encoder = new TextEncoder();

  // Successful response delivered in small streamed chunks.
  const payload = JSON.stringify({ model: MODEL, content: [{ type: 'text', text: 'pong' }] });
  const bytes = encoder.encode(payload);
  let offset = 0;
  const okStream = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.length, offset + 7);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
  const okResult = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({ ok: true, status: 200, body: okStream, text: async () => { throw new Error('text() must not be used'); } }),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.text, 'pong');

  // oversized error body: the stream must be cancelled near the cap.
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const bigStream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const bigResult = await testModelRequest({
    mode: 'direct',
    modelId: MODEL,
    apiKey: KEY,
    fetchImpl: async () => ({ ok: false, status: 502, body: bigStream }),
  });
  assert.equal(bigResult.ok, false);
  assert.equal(bigResult.error.code, 'API_ERROR');
  assert.equal(bigResult.error.status, 502);
  assert.equal(cancelled, true);
  assert.equal(pulled <= 5, true);

  // a body that never ends must be cut off by the request timeout.
  const hangingStream = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
  });
  const started = Date.now();
  const timedOut = await testModelRequest({
    mode: 'proxy',
    modelId: MODEL,
    masterKey: MASTER,
    port: 4321,
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: true, status: 200, body: hangingStream }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'TIMEOUT');
  assert.equal(Date.now() - started >= 900, true);
});

test('readCacheSummary rejects oversized summaries and parses string timestamps', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'summary.json');
  fs.writeFileSync(file, JSON.stringify({ calls: 1, hit: 1, updated: '2026-12-19T10:00:00.000Z' }));
  assert.equal(readCacheSummary({ stateDir: dir }).updated, Date.parse('2026-12-19T10:00:00.000Z'));
  fs.writeFileSync(file, JSON.stringify({ calls: 1, hit: 1, updated: '1700000000' }));
  assert.equal(readCacheSummary({ stateDir: dir }).updated, 1700000000);
  fs.writeFileSync(file, JSON.stringify({ calls: 1, hit: 1, updated: '2026-12-19 10:00:00' }));
  assert.equal(Number.isFinite(readCacheSummary({ stateDir: dir }).updated), true);
  fs.writeFileSync(file, JSON.stringify({ calls: 1, hit: 1, updated: 'not a date' }));
  assert.equal(readCacheSummary({ stateDir: dir }).updated, null);
  fs.writeFileSync(file, '{"calls":1,"pad":"' + 'x'.repeat(300 * 1024) + '"}');
  assert.deepEqual(readCacheSummary({ stateDir: dir }), { available: false });
  // Injected readers are capped by content length as well.
  assert.deepEqual(
    readCacheSummary({ stateDir: dir, readFileSync: () => JSON.stringify({ calls: 1, pad: 'y'.repeat(300 * 1024) }) }),
    { available: false },
  );
});
