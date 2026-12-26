'use strict';

/**
 * Real Electron smoke test. Runs the actual main process, preload bridge and
 * renderer in an isolated temporary userData folder (no user profiles, no
 * network requests), then exits. Kept separate from npm test because CI skips
 * downloading the Electron binary.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let electronBinary;
try {
  electronBinary = require('electron');
} catch (error) {
  console.error('Electron binary is not installed:', error && error.message);
  process.exit(2);
}

const root = path.resolve(__dirname, '..');
const packaged = process.argv.includes('--packaged');
if (packaged) {
  electronBinary = path.join(root, 'dist', 'win-unpacked', 'TokenRouter Studio.exe');
  if (!require('node:fs').existsSync(electronBinary)) {
    console.error('Packaged build not found at ' + electronBinary + '. Run npm run dist first.');
    process.exit(2);
  }
}
const env = { ...process.env, TR_STUDIO_SMOKE: '1', ELECTRON_ENABLE_LOGGING: '' };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(String(electronBinary), packaged ? [] : ['.'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let out = '';
let err = '';
let finished = false;

// The app runs with an isolated userData folder (SMOKE_TEST in main.js). Chromium
// keeps cache files there open until the process exits, so the folder is removed
// here, after Electron is gone.
function removeSmokeData() {
  const dir = path.join(os.tmpdir(), 'tr-studio-smoke-' + child.pid);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.error('Could not remove temporary smoke data at ' + dir);
  }
}

const timer = setTimeout(() => {
  if (finished) return;
  console.error('Electron smoke test timed out');
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}, 45000);

child.stdout.on('data', (chunk) => {
  out += chunk.toString('utf8');
});
child.stderr.on('data', (chunk) => {
  err += chunk.toString('utf8');
});
child.on('error', (error) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  console.error('Failed to start Electron:', error.message);
  process.exit(1);
});
child.on('close', (code) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  removeSmokeData();
  const match = /__TR_STUDIO_SMOKE__(\{[^\r\n]+\})/.exec(out);
  if (!match || code !== 0) {
    console.error('Electron smoke test failed (exit ' + code + ')');
    if (err.trim()) console.error(err.trim().slice(-2000));
    if (out.trim()) console.error(out.trim().slice(-2000));
    process.exit(1);
  }
  let result;
  try {
    result = JSON.parse(match[1]);
  } catch {
    console.error('Malformed smoke result');
    process.exit(1);
  }
  const ok =
    result.ok === true &&
    result.nodeExposed === false &&
    result.rendererBound === true &&
    result.newControls === true &&
    result.screens === 6 &&
    result.profileCard === true &&
    result.cacheLine === true &&
    result.maintenanceBadge === true &&
    result.previewStatus === 'current' &&
    result.healthChecks >= 5 &&
    result.healthUiOk === true &&
    result.updateUiOk === true &&
    result.updatedStatus === 'current' &&
    Number.isInteger(result.studioMethods) &&
    result.studioMethods >= 30;
  console.log(JSON.stringify(result, null, 2));
  if (!ok) {
    console.error('Electron smoke assertions failed');
    process.exit(1);
  }
  console.log('Electron smoke: OK');
  process.exit(0);
});
