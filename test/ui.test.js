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

test('renderer scripts avoid HTML sinks and dynamic code execution', () => {
  for (const [name, source] of [
    ['app.js', appJs],
    ['greeting.js', greetingJs],
    ['liquid-glass.js', glassJs],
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
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc="(?:greeting|liquid-glass|app)\.js")[^>]*>[\s\S]*?<\/script>/);
  for (const asset of ['greeting.js', 'liquid-glass.js', 'app.js']) {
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
