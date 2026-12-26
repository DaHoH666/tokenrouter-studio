'use strict';

/**
 * Versioned profile maintenance. Generated files are upgraded in place without
 * rebuilding the profile or rotating its API key. Files edited by the user are
 * replaced only with explicit consent and are kept in a backup inside the
 * profile folder (which full uninstall/rebuild already remove).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInstallPlan, deriveMasterKey, fileMode } = require('./installer');
const {
  PROFILE_MANIFEST_NAME,
  MAX_MANIFEST_BYTES,
  sha256Hex,
  parseManifestText,
  buildProfileManifest,
} = require('./profileManifest');

function readProfileManifest(dir) {
  const file = path.join(path.resolve(String(dir || '')), PROFILE_MANIFEST_NAME);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    return error && error.code === 'ENOENT'
      ? { status: 'missing', manifest: null }
      : { status: 'invalid', manifest: null };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) {
    return { status: 'invalid', manifest: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { status: 'invalid', manifest: null };
  }
  const manifest = parseManifestText(raw);
  return manifest ? { status: 'ok', manifest } : { status: 'invalid', manifest: null };
}

function buildExpectedPlan({ view, secrets, cacheOptimizerSource, appVersion = '' }) {
  if (!view || typeof view !== 'object') throw new Error('INVALID_PROFILE');
  if (!secrets || typeof secrets.apiKey !== 'string' || !secrets.apiKey) throw new Error('KEY_MISSING');
  const mode = view.mode;
  if (mode !== 'direct' && mode !== 'proxy') throw new Error('INVALID_MODE');
  return createInstallPlan({
    modelId: view.modelId,
    apiKey: secrets.apiKey,
    mode,
    masterKey: mode === 'proxy' ? deriveMasterKey(secrets.apiKey, view.modelId) : undefined,
    cacheOptimizerSource: mode === 'proxy' ? cacheOptimizerSource : undefined,
    port: mode === 'proxy' ? view.port : undefined,
    bypassPermissions: view.bypassPermissions === true,
    slug: view.slug,
    appVersion,
  });
}

function inspectActual(dir, name) {
  const target = path.join(dir, name);
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, digest: '', unsafe: false };
    return { exists: true, digest: '', unsafe: true };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return { exists: true, digest: '', unsafe: true };
  try {
    return { exists: true, digest: sha256Hex(fs.readFileSync(target)), unsafe: false };
  } catch {
    return { exists: true, digest: '', unsafe: true };
  }
}

function digestOf(content) {
  return sha256Hex(Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
}

/**
 * Classifies every generated file. Pure read-only: safe to call from
 * profiles:list, diagnostics and a preview before any write.
 */
function inspectProfileTemplates(options = {}) {
  const { dir: rawDir, view, secrets, cacheOptimizerSource, appVersion = '' } = options;
  const dir = path.resolve(String(rawDir || ''));
  const manifestState = readProfileManifest(dir);
  let plan;
  try {
    plan = buildExpectedPlan({ view, secrets, cacheOptimizerSource, appVersion });
  } catch (error) {
    return {
      status: 'unavailable',
      errorCode: error && /^[A-Z_]+$/.test(String(error.message)) ? error.message : 'UPDATE_PREVIEW_FAILED',
      templateVersion: manifestState.manifest ? manifestState.manifest.templateVersion : 0,
      currentTemplate: null,
      appVersion: manifestState.manifest ? manifestState.manifest.appVersion : '',
      canUpdate: false,
      requiresModifiedConsent: false,
      counts: { current: 0, outdated: 0, modified: 0, missing: 0, unsafe: 0 },
      files: [],
      revision: '',
    };
  }
  if (manifestState.status !== 'ok') {
    return {
      status: manifestState.status === 'missing' ? 'legacy' : 'invalid',
      templateVersion: 0,
      currentTemplate: plan.templateVersion,
      currentFormat: plan.profileFormatVersion,
      appVersion: '',
      canUpdate: false,
      requiresModifiedConsent: false,
      counts: { current: 0, outdated: 0, modified: 0, missing: 0, unsafe: 0 },
      files: [],
      revision: '',
    };
  }
  const manifest = manifestState.manifest;
  const counts = { current: 0, outdated: 0, modified: 0, missing: 0, unsafe: 0 };
  const files = [];
  const revisionParts = [dir, plan.templateVersion, manifest.templateVersion];
  const actualManifest = inspectActual(dir, PROFILE_MANIFEST_NAME);
  revisionParts.push('manifest:' + actualManifest.digest + ':' + actualManifest.unsafe);
  for (const file of plan.files) {
    if (file.name === PROFILE_MANIFEST_NAME) continue;
    const actual = inspectActual(dir, file.name);
    const expectedDigest = digestOf(file.content);
    let state;
    if (actual.unsafe) state = 'unsafe';
    else if (!actual.exists) state = 'missing';
    else if (actual.digest === expectedDigest) state = 'current';
    else if (manifest.files[file.name] === actual.digest) state = 'outdated';
    else state = 'modified';
    counts[state] += 1;
    files.push({
      name: file.name,
      state,
      sensitive: Boolean(file.sensitive),
      description: file.description || '',
    });
    revisionParts.push(file.name + ':' + actual.digest + ':' + expectedDigest);
  }
  // App version alone is metadata, not a template change. Compare the manifest
  // with one that keeps the recorded appVersion so a plain app upgrade does not
  // flag every profile as outdated.
  const desiredManifestDigest = digestOf(
    buildProfileManifest(
      plan.files.filter((file) => file.name !== PROFILE_MANIFEST_NAME),
      { appVersion: manifest.appVersion },
    ),
  );
  const manifestNeedsWrite = actualManifest.unsafe || actualManifest.digest !== desiredManifestDigest;
  revisionParts.push('desired-manifest:' + desiredManifestDigest);
  let status = 'current';
  if (counts.unsafe > 0) status = 'unsafe';
  else if (manifestNeedsWrite || counts.outdated > 0 || counts.missing > 0 || counts.modified > 0) {
    const generatedUpdate =
      manifestNeedsWrite || counts.outdated > 0 || counts.missing > 0 || manifest.templateVersion !== plan.templateVersion;
    status = generatedUpdate ? 'outdated' : 'modified';
  }
  const canUpdate = (status === 'outdated' || status === 'modified') && counts.unsafe === 0;
  return {
    status,
    templateVersion: manifest.templateVersion,
    currentTemplate: plan.templateVersion,
    currentFormat: plan.profileFormatVersion,
    appVersion: manifest.appVersion,
    canUpdate,
    requiresModifiedConsent: counts.modified > 0,
    counts,
    files,
    revision: sha256Hex(revisionParts.join('\n')),
  };
}

function removeIfEmpty(dir) {
  try {
    fs.rmdirSync(dir);
  } catch {
    /* not empty or already absent */
  }
}

function applyProfileTemplateUpdate(options = {}) {
  const {
    dir: rawDir,
    view,
    secrets,
    revision,
    cacheOptimizerSource,
    appVersion = '',
    allowModified = false,
  } = options;
  const dir = path.resolve(String(rawDir || ''));
  const report = inspectProfileTemplates({ dir, view, secrets, cacheOptimizerSource, appVersion });
  if (report.status === 'legacy') throw new Error('PROFILE_LEGACY');
  if (report.status === 'invalid') throw new Error('PROFILE_MANIFEST_INVALID');
  if (report.status === 'unsafe') throw new Error('INVALID_DESTINATION');
  if (report.status === 'unavailable') throw new Error(report.errorCode || 'UPDATE_PREVIEW_FAILED');
  if (!revision || revision !== report.revision) throw new Error('PLAN_CHANGED');
  if (report.status === 'current' || !report.canUpdate) {
    return { alreadyCurrent: true, changed: [], backupDir: '', templateVersion: report.currentTemplate };
  }
  if (report.requiresModifiedConsent && allowModified !== true) throw new Error('MODIFIED_FILES');

  const plan = buildExpectedPlan({ view, secrets, cacheOptimizerSource, appVersion });
  const modifiedNames = new Set(report.files.filter((file) => file.state === 'modified').map((file) => file.name));
  const changes = [];
  for (const file of plan.files) {
    const actual = inspectActual(dir, file.name);
    if (actual.unsafe) throw new Error('INVALID_DESTINATION');
    const expectedDigest = digestOf(file.content);
    if (!actual.exists || actual.digest !== expectedDigest) changes.push({ file, existed: actual.exists });
  }
  // A valid manifest always differs in its own file hashes when a generated
  // file changed, so an updatable outdated profile has work here.
  if (changes.length === 0) {
    return { alreadyCurrent: true, changed: [], backupDir: '', templateVersion: report.currentTemplate };
  }

  const parent = path.dirname(dir);
  const tag = process.pid + '-' + crypto.randomBytes(6).toString('hex');
  const stageDir = path.join(parent, '.tr-update-' + tag);
  const backupRoot = path.join(dir, '.tr-backups');
  const backupDir = path.join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-') + '-' + tag);
  const placed = [];
  const moved = [];
  const changed = [];
  let backupCreated = false;
  try {
    fs.mkdirSync(stageDir, { recursive: false });
    for (const change of changes) {
      const staged = path.join(stageDir, change.file.name);
      fs.writeFileSync(staged, change.file.content, { encoding: 'utf8' });
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(staged, fileMode(change.file));
        } catch {
          /* permissions are best effort on POSIX too */
        }
      }
    }
    if (fs.existsSync(backupRoot)) {
      const rootStat = fs.lstatSync(backupRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('INVALID_DESTINATION');
    }
    for (const change of changes) {
      const target = path.join(dir, change.file.name);
      if (change.existed) {
        if (!backupCreated) {
          fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          backupCreated = true;
        }
        const saved = path.join(backupDir, change.file.name);
        fs.renameSync(target, saved);
        moved.push({ target, saved, name: change.file.name });
      }
      fs.renameSync(path.join(stageDir, change.file.name), target);
      placed.push(target);
      changed.push(change.file.name);
    }
  } catch (error) {
    for (const target of placed.reverse()) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* rollback continues */
      }
    }
    for (const item of moved.reverse()) {
      try {
        if (fs.existsSync(item.saved)) fs.renameSync(item.saved, item.target);
      } catch {
        /* rollback continues */
      }
    }
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    if (backupCreated) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      removeIfEmpty(backupRoot);
    }
    throw error;
  }
  try {
    fs.rmSync(stageDir, { recursive: true, force: true });
  } catch {
    /* a harmless empty staging folder is not worth failing a completed update */
  }
  let retained = false;
  for (const item of moved) {
    if (modifiedNames.has(item.name)) {
      retained = true;
      continue;
    }
    try {
      fs.rmSync(item.saved, { force: true });
    } catch {
      retained = true;
    }
  }
  if (!retained && backupCreated) {
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
      removeIfEmpty(backupRoot);
    } catch {
      retained = true;
    }
  }
  return {
    alreadyCurrent: false,
    changed,
    backupDir: retained ? backupDir : '',
    templateVersion: report.currentTemplate,
  };
}

module.exports = {
  readProfileManifest,
  inspectProfileTemplates,
  applyProfileTemplateUpdate,
};
