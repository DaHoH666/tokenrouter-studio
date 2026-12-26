'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
const MAIN = path.join(ROOT, 'src', 'main');

const read = (file) => fs.readFileSync(file, 'utf8');
const html = read(path.join(RENDERER, 'index.html'));
const appJs = read(path.join(RENDERER, 'app.js'));
const greetingJs = read(path.join(RENDERER, 'greeting.js'));
const glassJs = read(path.join(RENDERER, 'liquid-glass.js'));
const cacheViewJs = read(path.join(RENDERER, 'cache-view.js'));
const newyearJs = read(path.join(RENDERER, 'newyear.js'));
const errorCatalogJs = read(path.join(RENDERER, 'error-catalog.js'));
const preloadJs = read(path.join(MAIN, 'preload.js'));
const mainJs = read(path.join(MAIN, 'main.js'));

function matchAll(source, regex) {
  const out = new Set();
  for (const m of source.matchAll(regex)) out.add(m[1]);
  return out;
}

const htmlIds = matchAll(html, /\bid="([^"]+)"/g);
const htmlScreens = matchAll(html, /data-screen="([^"]+)"/g);

test('renderer looks up only element ids that exist in index.html', () => {
  const used = new Set([
    ...matchAll(appJs, /(?:^|[^\w$.])\$\('([A-Za-z0-9_-]+)'\)/g),
    ...matchAll(appJs, /getElementById\('([A-Za-z0-9_-]+)'\)/g),
  ]);
  assert.ok(used.size > 80, `expected many id lookups, got ${used.size}`);
  const missing = [...used].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, []);
});

test('every studio method used by the renderer is exposed by preload', () => {
  const exposed = matchAll(preloadJs, /^\s{2}([A-Za-z]+):/gm);
  const used = matchAll(appJs, /\bstudio\.([A-Za-z]+)\s*\(/g);
  assert.ok(used.size > 20, `expected many studio calls, got ${used.size}`);
  const missing = [...used].filter((name) => !exposed.has(name));
  assert.deepEqual(missing, []);
  for (const dynamicName of ['proxyStart', 'proxyStop', 'proxyRestart']) {
    assert.ok(exposed.has(dynamicName), `preload is missing ${dynamicName}`);
  }
  // Dynamic bracket access is only allowed for the proxy action dispatch.
  const bracketTargets = matchAll(appJs, /\bstudio\[([^\]]+)\]\(/g);
  assert.deepEqual([...bracketTargets], ['method']);
});

test('every preload invoke channel has a main handler and vice versa', () => {
  const preloadChannels = matchAll(preloadJs, /invoke\('([^']+)'/g);
  const mainChannels = matchAll(mainJs, /\bhandle\('([^']+)'/g);
  assert.ok(preloadChannels.size >= 30, `expected 30+ channels, got ${preloadChannels.size}`);
  assert.deepEqual([...preloadChannels].sort(), [...mainChannels].sort());

  const sent = matchAll(mainJs, /\.send\('([^']+)'/g);
  const listened = matchAll(preloadJs, /ipcRenderer\.on\('([^']+)'/g);
  assert.deepEqual([...sent].sort(), [...listened].sort());
});

test('preload exposes only the studio bridge and never raw ipcRenderer', () => {
  const exposes = matchAll(preloadJs, /exposeInMainWorld\('([^']+)'/g);
  assert.deepEqual([...exposes], ['studio']);
  assert.doesNotMatch(preloadJs, /exposeInMainWorld\([^)]*ipcRenderer/);
  const exposed = matchAll(preloadJs, /^\s{2}([A-Za-z]+):/gm);
  for (const method of exposed) {
    assert.match(
      preloadJs,
      new RegExp(`\\n\\s{2}${method}:\\s*\\([^)]*\\)\\s*=>`),
      `preload property "${method}" must be a wrapper function, not a raw channel`,
    );
  }
});

test('main process keeps the renderer sandboxed', () => {
  assert.match(mainJs, /contextIsolation:\s*true/);
  assert.match(mainJs, /nodeIntegration:\s*false/);
  assert.match(mainJs, /sandbox:\s*true/);
  assert.match(mainJs, /webSecurity:\s*true/);
  assert.doesNotMatch(mainJs, /webSecurity:\s*false/);
  assert.doesNotMatch(mainJs, /nodeIntegrationInWorker:\s*true/);
  assert.doesNotMatch(mainJs, /enableRemoteModule/);
  assert.match(mainJs, /preload:\s*path\.join\(__dirname,\s*'preload\.js'\)/);
  assert.match(mainJs, /setWindowOpenHandler\(\(\)\s*=>\s*\(\{\s*action:\s*'deny'\s*\}\)\)/);
  assert.match(mainJs, /contents\.on\('will-navigate'/);
  assert.match(mainJs, /will-attach-webview/);
  assert.match(mainJs, /mainFrame/);
});

test('main process confirms destructive actions and restricts launch, shortcut and open targets', () => {
  const handlerBody = (channel) => {
    const start = mainJs.indexOf(`handle('${channel}'`);
    assert.ok(start > 0, `missing handler ${channel}`);
    const next = mainJs.indexOf("\n  handle('", start + 1);
    return mainJs.slice(start, next > 0 ? next : undefined);
  };

  // Destructive handlers ask for confirmation in the main process, not only in the renderer.
  assert.match(mainJs, /dialog\.showMessageBox\(mainWindow,/);
  for (const channel of ['profiles:delete', 'profiles:rebuild', 'app:uninstall']) {
    assert.match(handlerBody(channel), /await confirmDestructive\(/, `${channel} must ask for main-process confirmation`);
  }

  // Recreating a shortcut authorizes the launcher path first and never records the raw view path.
  const recreateBody = handlerBody('profiles:recreateShortcut');
  assert.match(recreateBody, /authorizeLaunch\(view\.launchPath\)/);
  assert.doesNotMatch(recreateBody, /launchPath:\s*view\.launchPath/);

  // shell.writeShortcutLink with 'replace' returns false when the .lnk does not
  // exist yet (SHORTCUT_FAILED on the first shortcut creation), so the write
  // operation must be chosen from the file state instead of hard-coded 'replace'.
  const shortcutStart = mainJs.indexOf('function createShortcutForProfile(');
  const shortcutEnd = mainJs.indexOf('\nfunction ', shortcutStart + 1);
  assert.ok(shortcutStart > 0 && shortcutEnd > shortcutStart, 'createShortcutForProfile must be defined');
  const shortcutBody = mainJs.slice(shortcutStart, shortcutEnd);
  assert.match(shortcutBody, /shortcutWriteOperation\(fs\.existsSync\(lnk\)\)/);
  assert.doesNotMatch(shortcutBody, /writeShortcutLink\(\s*lnk\s*,\s*'replace'/);
  assert.doesNotMatch(shortcutBody, /writeShortcutLink\(\s*lnk\s*,\s*'create'/);

  // shell:openPath only opens existing folders inside allowed locations.
  assert.match(handlerBody('shell:openPath'), /resolveAllowedDir\(target\)/);
  const resolveStart = mainJs.indexOf('function resolveAllowedDir(');
  const resolveEnd = mainJs.indexOf('async function confirmDestructive(', resolveStart);
  assert.ok(resolveStart > 0 && resolveEnd > resolveStart, 'resolveAllowedDir must be defined');
  const resolveBody = mainJs.slice(resolveStart, resolveEnd);
  assert.match(resolveBody, /stat\.isDirectory\(\)/);
  assert.match(resolveBody, /realpathSync\.native/);

  // Handlers that read, run or rewrite profile files require a verified profile folder.
  for (const channel of [
    'profiles:launch',
    'profiles:proxyStart',
    'profiles:proxyRestart',
    'profiles:updateKey',
    'profiles:catalog',
    'profiles:rebuild',
    'profiles:testModel',
  ]) {
    assert.match(handlerBody(channel), /requireVerifiedProfile\(ctx\)/, `${channel} must verify the profile folder`);
  }
  for (const channel of ['profiles:proxyStatus', 'profiles:proxyStop']) {
    assert.match(handlerBody(channel), /UNVERIFIED_PROFILE/, `${channel} must reject unverified folders`);
  }

  // Registry launchers are derived and must be regular files inside the profile folder.
  assert.match(mainJs, /function registryLaunchPath\(entry\)/);
  assert.match(mainJs, /isVerifiedProfileDir\(dir\)/);
  assert.match(mainJs, /isRegularFileInside\(dir, resolved\)/);

  // The renderer knows the new error codes.
  assert.match(errorCatalogJs, /case 'UNVERIFIED_PROFILE':/);
  assert.match(errorCatalogJs, /case 'CANCELLED':/);
  assert.match(errorCatalogJs, /case 'CHECKSUM_MISMATCH':/);
  assert.match(errorCatalogJs, /case 'MODIFIED_FILES':/);
});

test('renderer scripts avoid HTML sinks and dynamic code execution', () => {
  for (const [name, source] of [
    ['app.js', appJs],
    ['greeting.js', greetingJs],
    ['liquid-glass.js', glassJs],
    ['cache-view.js', cacheViewJs],
    ['newyear.js', newyearJs],
    ['error-catalog.js', errorCatalogJs],
  ]) {
    assert.doesNotMatch(source, /\.innerHTML\b/, `${name} must not assign innerHTML`);
    assert.doesNotMatch(source, /\.outerHTML\b/, `${name} must not assign outerHTML`);
    assert.doesNotMatch(source, /insertAdjacentHTML\s*\(/, `${name} must not use insertAdjacentHTML`);
    assert.doesNotMatch(source, /document\.write\s*\(/, `${name} must not use document.write`);
    assert.doesNotMatch(source, /\beval\s*\(/, `${name} must not use eval`);
    assert.doesNotMatch(source, /\bnew\s+Function\s*\(/, `${name} must not use new Function`);
    assert.doesNotMatch(source, /(?:^|[^\w$.])require\s*\(/, `${name} must not call require`);
  }
});

test('index.html keeps strict CSP, local-only scripts and no inline handlers', () => {
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="[^"]*default-src 'none'/);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /style-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /base-uri 'none'/);
  assert.match(html, /form-action 'none'/);
  assert.doesNotMatch(html, /\son[a-z]+\s*=\s*"/i, 'inline event handlers are forbidden');
  assert.doesNotMatch(html, /\sstyle="[^"]*"/, 'inline style attributes are forbidden');
  assert.doesNotMatch(html, /\s(?:src|href)="(?:https?:)?\/\//i, 'external resources are forbidden');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="(?:greeting|liquid-glass|cache-view|newyear|error-catalog|app)\.js")[^>]*>[\s\S]*?<\/script>/);
  for (const asset of ['greeting.js', 'liquid-glass.js', 'newyear.js', 'error-catalog.js', 'cache-view.js', 'app.js']) {
    assert.match(html, new RegExp(`<script src="${asset.replace('.', '\\.')}"></script>`));
  }
  assert.match(html, /<link rel="stylesheet" href="styles\.css">/);
});

test('index.html declares the 1.2 screens, dialogs and controls', () => {
  for (const screen of ['key', 'model', 'install', 'done', 'profiles', 'about']) {
    assert.ok(htmlScreens.has(screen), `missing data-screen="${screen}"`);
  }
  assert.deepEqual(
    [...matchAll(appJs, /showScreen\('([^']+)'\)/g)].filter((name) => !htmlScreens.has(name)),
    [],
  );
  for (const id of [
    'uninstall-dialog',
    'key-update-dialog',
    'rebuild-dialog',
    'profile-delete-dialog',
    'components-dialog',
    'nav-profiles',
    'nav-about',
    'nav-components',
    'profile-list',
    'cache-summary',
    'profiles-empty',
    'profiles-refresh',
    'profiles-new',
    'about-version',
    'check-updates',
    'copy-diagnostics',
    'update-result',
    'diagnostics-result',
  ]) {
    assert.ok(htmlIds.has(id), `missing #${id}`);
  }
  // Every modal dialog is opened via showModal(), never shown inline.
  const dialogRefs = {
    'key-update-dialog': 'keyUpdateDialog',
    'rebuild-dialog': 'rebuildDialog',
    'profile-delete-dialog': 'profileDeleteDialog',
    'components-dialog': 'componentsDialog',
  };
  for (const [id, ref] of Object.entries(dialogRefs)) {
    assert.match(appJs, new RegExp(`\\$\\(['"]${id}['"]\\)`), `#${id} must be looked up`);
    assert.match(appJs, new RegExp(`els\\.${ref}\\.showModal\\(`), `${id} must use showModal()`);
  }
});

test('every profile card action has a click handler', () => {
  const created = new Set([
    ...matchAll(appJs, /makeActionButton\('[^']*',\s*'([a-z-]+)'/g),
    ...matchAll(appJs, /dataset\.action\s*=\s*'([a-z-]+)'/g),
  ]);
  assert.ok(created.size >= 12, `expected 12+ action types, got ${created.size}`);
  for (const action of ['launch', 'open', 'shortcut', 'key', 'test', 'test-confirm', 'test-cancel',
    'rebuild', 'delete', 'proxy-start', 'proxy-stop', 'proxy-restart', 'log', 'log-copy']) {
    assert.ok(created.has(action), `action "${action}" is never created`);
  }
  const handled = matchAll(appJs, /\baction === '([a-z-]+)'/g);
  const missing = [...created].filter((action) => !handled.has(action));
  assert.deepEqual(missing, []);
  // Busy-state branch also knows the action for disabling buttons.
  assert.match(appJs, /controls\.appendChild\(makeActionButton\(/);
});

test('renderer passes profile directory through dialog handlers, not dataset', () => {
  // Dialog openers receive the directory as an explicit argument.
  for (const fn of ['openKeyUpdateDialog', 'openRebuildDialog', 'openDeleteDialog']) {
    assert.match(appJs, new RegExp(`function ${fn}\\(`), `${fn} must be defined`);
  }
  // No API key or master key is ever written into DOM attributes.
  assert.doesNotMatch(appJs, /dataset\.(?:apiKey|masterKey|key)\b/);
  assert.doesNotMatch(appJs, /setAttribute\(['"](?:data-key|data-secret|value)['"]/);
});

test('proxy status probes use their own sequence and cannot cancel a profile list refresh', () => {
  const probeStart = appJs.indexOf('async function refreshProxyStatus(');
  const probeEnd = appJs.indexOf('function refreshProxyStatuses(', probeStart);
  assert.ok(probeStart > 0 && probeEnd > probeStart, 'refreshProxyStatus must be defined');
  const probeBody = appJs.slice(probeStart, probeEnd);
  assert.match(probeBody, /\+\+state\.proxyProbeSeq/);
  assert.equal(probeBody.includes('state.profileLoadSeq'), false, 'probe must not advance profileLoadSeq');
  const loadStart = appJs.indexOf('async function loadProfiles(');
  const loadEnd = appJs.indexOf('async function refreshProxyStatus(', loadStart);
  assert.ok(loadStart > 0 && loadEnd > loadStart, 'loadProfiles must be defined');
  const loadBody = appJs.slice(loadStart, loadEnd);
  assert.match(loadBody, /const seq = \+\+state\.profileLoadSeq;/);
  assert.match(loadBody, /if \(seq !== state\.profileLoadSeq\) return;/);
});

function topLevelBlock(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} must be defined`);
  let end = source.length;
  for (const marker of ['\nfunction ', '\nasync function ']) {
    const idx = source.indexOf(marker, start + startMarker.length);
    if (idx > start && idx < end) end = idx;
  }
  return source.slice(start, end);
}

test('rail navigation locks during the API key check and stale key checks are ignored', () => {
  const railBody = topLevelBlock(appJs, 'function railLocked(');
  assert.match(railBody, /state\.keyLoading/);

  const submitBody = topLevelBlock(appJs, 'async function handleKeySubmit(');
  assert.match(submitBody, /state\.keyLoading = true;\s*syncRailNav\(\);/);
  assert.match(
    submitBody,
    /const submitScreen = state\.screen;\s*const submitSeq = state\.navSeq;\s*const isStale = \(\) => state\.screen !== submitScreen \|\| state\.navSeq !== submitSeq;/,
  );
  assert.ok(
    (submitBody.match(/if \(isStale\(\)\) return;/g) || []).length >= 3,
    'handleKeySubmit must bail out after every await when the user navigated away',
  );
  assert.match(submitBody, /finally \{[\s\S]*?state\.keyLoading = false;[\s\S]*?syncRailNav\(\);/);

  const uninstallBody = topLevelBlock(appJs, 'function openUninstallDialog(');
  assert.match(uninstallBody, /if \(state\.keyLoading \|\| railLocked\(\)\) return;/);
});

test('components repair never keeps a stale diagnosis and forces a recheck', () => {
  const repairBody = topLevelBlock(appJs, 'async function handleComponentsRepair(');
  assert.match(repairBody, /await studio\.diagnoseComponents\(\)/);
  assert.match(repairBody, /state\.components\.diagnosis = null;\s*renderComponentsDiagnosis\(null\);/);
  assert.equal(
    repairBody.includes('state.components.diagnosis = result.diagnosis || state.components.diagnosis'),
    false,
    'repair must not fall back to the pre-repair diagnosis',
  );
  assert.match(repairBody, /if \(!freshDiagnosis\)/);
});

test('install and rebuild screens surface temporary-folder cleanup warnings', () => {
  const doneBody = topLevelBlock(appJs, 'function showDone(');
  assert.match(doneBody, /Array\.isArray\(result\.warnings\)/);
  assert.match(doneBody, /Не удалось удалить временную папку/);
  assert.match(doneBody, /tempNote/);

  const rebuildBody = topLevelBlock(appJs, 'async function handleRebuildSubmit(');
  assert.match(rebuildBody, /Array\.isArray\(result\.warnings\)/);
  assert.match(rebuildBody, /result\.shortcutFailed \|\| tempWarnings\.length > 0/);

  assert.match(mainJs, /warnings: Array\.isArray\(result\.warnings\) \? result\.warnings : \[\]/);
  assert.match(mainJs, /userAgent: 'TokenRouterStudio\/' \+ app\.getVersion\(\)/);
});
