'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createInstallPlan,
  deriveMasterKey,
  writeInstall,
  PROFILE_MANIFEST_NAME,
  PROFILE_TEMPLATE_VERSION,
} = require('../src/main/installer');
const { readProfileSettings, readProfileSecrets, resolveProfileDir, applyApiKeyUpdate } = require('../src/main/profiles');
const {
  inspectProfileTemplates,
  applyProfileTemplateUpdate,
  readProfileManifest,
} = require('../src/main/profileMaintenance');

const MODEL = 'deepseek/deepseek-v4.1-flash-1214-free';
const KEY = 'sk-test-0123456789abcdef0123456789abcdef';
const SLUG = 'deepseek-deepseek-v4-1-flash-1214-free';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-maint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function install(root, options = {}) {
  const mode = options.mode || 'proxy';
  const plan = createInstallPlan({
    modelId: MODEL,
    apiKey: KEY,
    mode,
    masterKey: mode === 'proxy' ? deriveMasterKey(KEY, MODEL) : undefined,
    port: mode === 'proxy' ? 4321 : undefined,
    slug: SLUG,
    bypassPermissions: true,
    cacheOptimizerSource: mode === 'proxy' ? options.optimizer || '# optimizer v1\n' : undefined,
    appVersion: options.appVersion || '1.3.0',
  });
  const dir = path.join(root, SLUG);
  writeInstall(dir, plan, { allowedRoot: root });
  return dir;
}

function inspect(dir, options = {}) {
  const disk = readProfileSettings(dir);
  const secrets = readProfileSecrets(dir, disk);
  const view = {
    dir,
    slug: SLUG,
    modelId: disk.modelId || MODEL,
    mode: disk.mode || options.mode || 'proxy',
    port: disk.port || (options.mode === 'direct' ? 0 : 4321),
    bypassPermissions: disk.bypassPermissions === true,
  };
  return inspectProfileTemplates({
    dir,
    view,
    secrets,
    cacheOptimizerSource: view.mode === 'proxy' ? options.optimizer || '# optimizer v2\n' : undefined,
    appVersion: options.appVersion || '1.4.0',
  });
}

test('fresh profile contains a versioned manifest and reports itself current', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, PROFILE_MANIFEST_NAME), 'utf8'));
  assert.equal(raw.formatVersion, 1);
  assert.equal(raw.templateVersion, PROFILE_TEMPLATE_VERSION);
  assert.equal(raw.appVersion, '1.3.0');
  assert.ok(raw.files[`settings.${SLUG}.json`]);
  assert.ok(raw.files.env);
  assert.equal(JSON.stringify(raw).includes(KEY), false);
  const report = inspect(dir, { optimizer: '# optimizer v1\n', appVersion: '1.3.0' });
  assert.equal(report.status, 'current');
  assert.equal(report.canUpdate, false);
  assert.equal(report.templateVersion, PROFILE_TEMPLATE_VERSION);
});

test('profile without a manifest is legacy and cannot be auto-updated', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  fs.rmSync(path.join(dir, PROFILE_MANIFEST_NAME));
  const report = inspect(dir);
  assert.equal(report.status, 'legacy');
  assert.equal(report.canUpdate, false);
  assert.equal(readProfileManifest(dir).status, 'missing');
});

test('unmodified generated files become outdated; modified files are detected separately', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  fs.appendFileSync(path.join(dir, 'cache_optimizer.py'), '\n# my local patch\n');
  fs.appendFileSync(path.join(dir, 'launch-' + SLUG + '.cmd'), '\r\nREM my customization\r\n');
  const report = inspect(dir, { optimizer: '# optimizer v2\n' });
  assert.equal(report.status, 'outdated');
  const byName = Object.fromEntries(report.files.map((f) => [f.name, f.state]));
  assert.equal(byName['cache_optimizer.py'], 'modified');
  assert.equal(byName[`launch-${SLUG}.cmd`], 'modified');
  assert.equal(byName['proxy.cmd'], 'current');
  assert.equal(report.canUpdate, true);
  assert.equal(report.requiresModifiedConsent, true);
});

test('template version bump marks untouched generated files as outdated', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  // Simulate a newer app whose proxy launch template changed.
  const report = inspect(dir, { optimizer: '# optimizer v1\n\n# changed in new app\n', appVersion: '1.4.0' });
  assert.equal(report.status, 'outdated');
  assert.equal(report.counts.outdated, 1);
  assert.equal(report.requiresModifiedConsent, false);
  assert.ok(report.revision);
});

test('safe update replaces outdated files, keeps key/port/bypass, and creates a fresh manifest', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  const before = readProfileSecrets(dir, readProfileSettings(dir));
  const optimizer = '# optimizer v2\n';
  const report = inspect(dir, { optimizer });
  assert.equal(report.canUpdate, true);
  const result = applyProfileTemplateUpdate({
    dir,
    revision: report.revision,
    secrets: before,
    view: { slug: SLUG, modelId: MODEL, mode: 'proxy', port: 4321, bypassPermissions: true },
    cacheOptimizerSource: optimizer,
    appVersion: '1.4.0',
    allowModified: false,
  });
  assert.deepEqual(result.changed, ['cache_optimizer.py', PROFILE_MANIFEST_NAME]);
  assert.equal(fs.readFileSync(path.join(dir, 'cache_optimizer.py'), 'utf8'), optimizer);
  assert.equal(result.backupDir, '');
  const after = readProfileSecrets(dir, readProfileSettings(dir));
  assert.deepEqual(after, before);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, PROFILE_MANIFEST_NAME), 'utf8'));
  assert.equal(manifest.templateVersion, PROFILE_TEMPLATE_VERSION);
  assert.equal(manifest.appVersion, '1.4.0');
  const next = inspect(dir, { optimizer, appVersion: '1.4.0' });
  assert.equal(next.status, 'current');
});

test('modified generated files require explicit consent and are backed up before replacement', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  const desktopDir = path.dirname(dir);
  const launcher = path.join(dir, `launch-${SLUG}.cmd`);
  const custom = fs.readFileSync(launcher, 'utf8') + '\r\nREM my customization\r\n';
  fs.writeFileSync(launcher, custom);
  const optimizer = '# optimizer v2\n';
  const report = inspect(dir, { optimizer });
  const secrets = readProfileSecrets(dir, readProfileSettings(dir));
  const common = {
    dir,
    revision: report.revision,
    secrets,
    view: { slug: SLUG, modelId: MODEL, mode: 'proxy', port: 4321, bypassPermissions: true },
    cacheOptimizerSource: optimizer,
    appVersion: '1.4.0',
  };
  assert.throws(() => applyProfileTemplateUpdate({ ...common, allowModified: false }), /MODIFIED_FILES/);
  assert.equal(fs.readFileSync(launcher, 'utf8'), custom, 'refusal must leave user edits untouched');
  assert.throws(
    () => applyProfileTemplateUpdate({ ...common, revision: 'stale', allowModified: true }),
    /PLAN_CHANGED/,
  );
  const result = applyProfileTemplateUpdate({ ...common, allowModified: true });
  assert.ok(result.changed.includes(`launch-${SLUG}.cmd`));
  assert.ok(result.backupDir);
  assert.ok(path.resolve(result.backupDir).startsWith(path.resolve(dir) + path.sep), 'backup stays inside the profile');
  assert.equal(fs.readFileSync(path.join(result.backupDir, `launch-${SLUG}.cmd`), 'utf8'), custom);
  assert.equal(fs.readFileSync(launcher, 'utf8').includes('REM my customization'), false);
  assert.deepEqual(fs.readdirSync(desktopDir).filter((n) => n.startsWith('.tr-update-')), []);
  assert.equal(inspect(dir, { optimizer, appVersion: '1.4.0' }).status, 'current');
});

test('symlinked generated file is never overwritten', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  const launcher = path.join(dir, `launch-${SLUG}.cmd`);
  fs.rmSync(launcher);
  fs.symlinkSync(path.join(root, 'outside.txt'), launcher);
  const report = inspect(dir);
  const state = report.files.find((f) => f.name === `launch-${SLUG}.cmd`).state;
  assert.equal(state, 'unsafe');
  assert.equal(report.canUpdate, false);
});
+
test('a failure while swapping generated files rolls back every replaced file', (t) => {
  const root = tempDir(t);
  const dir = install(root);
  const readme = path.join(dir, 'README.txt');
  const manifest = path.join(dir, PROFILE_MANIFEST_NAME);
  const oldReadme = '# README from the previous template\n';
  fs.writeFileSync(readme, oldReadme, 'utf8');
  const manifestData = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  manifestData.files['README.txt'] = require('node:crypto').createHash('sha256').update(oldReadme, 'utf8').digest('hex');
  manifestData.templateVersion = 1;
  fs.writeFileSync(manifest, JSON.stringify(manifestData, null, 2) + '\n', 'utf8');
  const oldManifestRaw = fs.readFileSync(manifest, 'utf8');
  const optimizer = '# optimizer v1\n';
  const report = inspect(dir, { optimizer });
  assert.equal(report.files.find((f) => f.name === 'README.txt').state, 'outdated');
  const originalRename = fs.renameSync;
  fs.renameSync = function patchedRename(from, to) {
    if (String(from).includes('.tr-update-') && String(to).toLowerCase() === manifest.toLowerCase()) {
      const error = new Error('simulated swap failure');
      error.code = 'EPERM';
      throw error;
    }
    return originalRename.call(fs, from, to);
  };
  try {
    assert.throws(
      () =>
        applyProfileTemplateUpdate({
          dir,
          revision: report.revision,
          secrets: readProfileSecrets(dir, readProfileSettings(dir)),
          view: { slug: SLUG, modelId: MODEL, mode: 'proxy', port: 4321, bypassPermissions: true },
          cacheOptimizerSource: optimizer,
          appVersion: '1.4.0',
          allowModified: false,
        }),
      /simulated swap failure/,
    );
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(readme, 'utf8'), oldReadme, 'an already replaced file is restored');
  assert.equal(fs.readFileSync(manifest, 'utf8'), oldManifestRaw, 'the manifest is restored too');
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('.tr-update-')), []);
  assert.equal(fs.existsSync(path.join(dir, '.tr-backups')), false, 'rollback removes its temporary backup');
  assert.equal(inspect(dir, { optimizer }).files.find((f) => f.name === 'README.txt').state, 'outdated');
});

test('rotating the API key keeps an existing manifest in sync', (t) => {
  const root = tempDir(t);
  const dir = install(root, { optimizer: '# optimizer v1\n' });
  const nextKey = 'sk-rotated-abcdef0123456789abcdef0123456789';
  const updated = applyApiKeyUpdate({
    profileDir: dir,
    apiKey: nextKey,
    meta: { modelId: MODEL, mode: 'proxy', slug: SLUG, port: 4321, bypassPermissions: true, appVersion: '1.3.0' },
    cacheOptimizerSource: '# optimizer v1\n',
  });
  assert.equal(updated.masterKeyChanged, true);
  assert.equal(updated.files.includes(PROFILE_MANIFEST_NAME), false, 'internal manifest stays out of the user-facing file list');
  assert.equal(readProfileSecrets(dir, readProfileSettings(dir)).apiKey, nextKey);
  const report = inspect(dir, { optimizer: '# optimizer v1\n', appVersion: '1.3.0' });
  assert.equal(report.status, 'current');
  assert.equal(report.counts.outdated, 0);
  assert.equal(report.counts.modified, 0);
  const stale = inspect(dir, { optimizer: '# optimizer v2\n', appVersion: '1.4.0' });
  assert.equal(stale.files.find((f) => f.name === 'cache_optimizer.py').state, 'outdated', 'untouched files still compare against the recorded hashes');
});
