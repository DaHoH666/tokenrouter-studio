'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { checkForUpdates } = require('../src/main/about');
const {
  downloadVerifiedUpdate,
  hashFile,
  pruneUpdateDirectory,
  buildUpdateInstallScript,
  writeUpdateInstallScript,
  launchUpdateInstaller,
} = require('../src/main/updates');

const NAME = 'TokenRouter-Studio-1.4.0-win-x64.exe';
const URL_OK = 'https://github.com/DaHoH666/tokenrouter-studio/releases/download/v1.4.0/' + NAME;
const PAYLOAD = Buffer.from('MZ' + 'fake-update-binary-'.repeat(2000));
const SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function responseFrom(buffer, extra = {}) {
  return {
    ok: true,
    status: 200,
    url: 'https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=abc',
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(buffer.length) : null) },
    body: Readable.from([buffer.subarray(0, 17), buffer.subarray(17, 111), buffer.subarray(111)]),
    ...extra,
  };
}

test('checkForUpdates selects only the canonical asset with a matching SHA-256 digest', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        tag_name: 'v1.4.0',
        html_url: 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v1.4.0',
        assets: [
          { name: 'notes.txt', size: 10, digest: 'sha256:' + SHA, browser_download_url: URL_OK },
          { name: NAME, size: PAYLOAD.length, digest: 'sha256:' + SHA, browser_download_url: URL_OK },
        ],
      }),
  });
  const result = await checkForUpdates({ fetchImpl, currentVersion: '1.3.0' });
  assert.equal(result.ok, true);
  assert.equal(result.asset.name, NAME);
  assert.equal(result.asset.sha256, SHA);
  assert.equal(result.asset.size, PAYLOAD.length);
  assert.equal(result.asset.url, URL_OK);

  const badDigest = await checkForUpdates({
    currentVersion: '1.3.0',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tag_name: 'v1.4.0', assets: [{ ...result.asset, sha256: SHA, digest: 'md5:abc', browser_download_url: URL_OK }] }) }),
  });
  assert.equal(badDigest.asset, null);

  const foreign = await checkForUpdates({
    currentVersion: '1.3.0',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tag_name: 'v1.4.0', assets: [{ ...result.asset, digest: 'sha256:' + SHA, browser_download_url: 'https://evil.example/' + NAME }] }) }),
  });
  assert.equal(foreign.asset, null);

  const noAssets = await checkForUpdates({ currentVersion: '1.3.0', fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ tag_name: 'v1.4.0' }) }) });
  assert.equal(noAssets.asset, null);
});

test('downloadVerifiedUpdate streams to disk and accepts only matching size and SHA-256', async (t) => {
  const dir = tempDir(t);
  const progress = [];
  const result = await downloadVerifiedUpdate({
    url: URL_OK,
    expectedSha256: SHA,
    expectedSize: PAYLOAD.length,
    destinationDir: dir,
    fileName: NAME,
    fetchImpl: async (url, options) => {
      assert.equal(url, URL_OK);
      assert.equal(options.redirect, 'follow');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers.Authorization, undefined);
      return responseFrom(PAYLOAD);
    },
    onProgress: (value) => progress.push(value),
  });
  assert.equal(result.verified, true);
  assert.equal(result.sha256, SHA);
  assert.equal(result.path, path.join(dir, NAME));
  assert.deepEqual(fs.readFileSync(result.path), PAYLOAD);
  assert.deepEqual((await hashFile(result.path)), { sha256: SHA, size: PAYLOAD.length });
  assert.equal(progress[0].percent, 0);
  assert.equal(progress.at(-1).percent, 100);
  assert.deepEqual(fs.readdirSync(dir), [NAME]);
});

test('downloadVerifiedUpdate rejects a bad digest or size and leaves no partial file', async (t) => {
  const dir = tempDir(t);
  const common = { url: URL_OK, expectedSize: PAYLOAD.length, destinationDir: dir, fileName: NAME };
  await assert.rejects(
    downloadVerifiedUpdate({ ...common, expectedSha256: '0'.repeat(64), fetchImpl: async () => responseFrom(PAYLOAD) }),
    (error) => error.code === 'CHECKSUM_MISMATCH',
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  await assert.rejects(
    downloadVerifiedUpdate({ ...common, expectedSha256: SHA, fetchImpl: async () => responseFrom(Buffer.concat([PAYLOAD, Buffer.from('extra')])) }),
    (error) => error.code === 'SIZE_MISMATCH',
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  await assert.rejects(
    downloadVerifiedUpdate({
      ...common,
      expectedSha256: SHA,
      fetchImpl: async () => responseFrom(PAYLOAD, { headers: { get: () => '999' } }),
    }),
    (error) => error.code === 'SIZE_MISMATCH',
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  await assert.rejects(
    downloadVerifiedUpdate({
      ...common,
      expectedSha256: SHA,
      fetchImpl: async () => responseFrom(PAYLOAD, { url: 'https://evil.example/' + NAME }),
    }),
    (error) => error.code === 'UNTRUSTED_UPDATE_URL',
  );
});

test('downloadVerifiedUpdate validates its inputs before any network request', async (t) => {
  const dir = tempDir(t);
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return responseFrom(PAYLOAD);
  };
  const base = { url: URL_OK, expectedSha256: SHA, expectedSize: PAYLOAD.length, destinationDir: dir, fileName: NAME, fetchImpl };
  await assert.rejects(downloadVerifiedUpdate({ ...base, url: 'http://github.com/DaHoH666/tokenrouter-studio/releases/download/v1.4.0/' + NAME }), /UNTRUSTED_UPDATE_URL/);
  await assert.rejects(downloadVerifiedUpdate({ ...base, url: 'https://evil.example/' + NAME }), /UNTRUSTED_UPDATE_URL/);
  await assert.rejects(downloadVerifiedUpdate({ ...base, fileName: '../evil.exe' }), /INVALID_UPDATE_NAME/);
  await assert.rejects(downloadVerifiedUpdate({ ...base, expectedSha256: '' }), /CHECKSUM_REQUIRED/);
  await assert.rejects(downloadVerifiedUpdate({ ...base, expectedSize: 0 }), /INVALID_UPDATE_SIZE/);
  await assert.rejects(downloadVerifiedUpdate({ ...base, fetchImpl: async () => ({ ok: false, status: 404 }) }), /UPDATE_HTTP_ERROR/);
  assert.equal(fetched, 0, 'validation rejects every malformed input before fetch');
});

test('update installer script parses as PowerShell, has no executable payload interpolation, and uses safe spawn args', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, "Token Router's folder", 'TokenRouter Studio.exe');
  const source = path.join(dir, NAME);
  const log = path.join(dir, 'update.log');
  const script = buildUpdateInstallScript({ oldPid: 12345, sourcePath: source, targetPath: target, logPath: log });
  assert.match(script, /Copy-Item -LiteralPath \$source/);
  assert.match(script, /Start-Process -FilePath \$target/);
  assert.match(script, /if \(\$movedOld -and \(Test-Path -LiteralPath \$backup\)\) \{/);
  assert.doesNotMatch(script, /\$copied -and \$movedOld/, 'restore must not depend on the copy step having completed');
  assert.match(script, /if \(\$restoreFailed\) \{ break \}/);
  assert.match(script, /Token Router''s folder/);
  assert.throws(() => buildUpdateInstallScript({ oldPid: 0, sourcePath: source, targetPath: target, logPath: log }), /INVALID_PID/);
  assert.throws(() => buildUpdateInstallScript({ oldPid: 1, sourcePath: target, targetPath: target, logPath: log }), /INVALID_DESTINATION/);
  assert.throws(() => buildUpdateInstallScript({ oldPid: 1, sourcePath: source, targetPath: 'relative.exe', logPath: log }), /INVALID_DESTINATION/);
  const scriptPath = writeUpdateInstallScript({ oldPid: 12345, sourcePath: source, targetPath: target, logPath: log, scriptDir: dir });
  const raw = fs.readFileSync(scriptPath);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  if (process.platform === 'win32') {
    const parse = [
      '$tokens = $null; $errors = $null;',
      '[System.Management.Automation.Language.Parser]::ParseFile($env:TR_PS_SCRIPT, [ref]$tokens, [ref]$errors) | Out-Null;',
      'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
    ].join(' ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parse], {
      env: { ...process.env, TR_PS_SCRIPT: scriptPath },
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(scriptPath), true, out);
  }
  let captured = null;
  const launched = launchUpdateInstaller({
    scriptPath,
    spawnFn: (file, args, options) => {
      captured = { file, args, options };
      return { unref() {} };
    },
  });
  assert.equal(launched.ok, true);
  assert.match(captured.file, /powershell\.exe$/i);
  assert.deepEqual(captured.args.slice(-2), ['-File', scriptPath]);
  assert.equal(captured.options.windowsHide, true);
  assert.equal(captured.options.detached, true);
  assert.equal(launchUpdateInstaller({ scriptPath: path.join(dir, 'missing.ps1'), spawnFn: () => ({}) }).ok, false);
});

test('update installer helper restores the previous EXE when copying the update fails after it was moved', async (t) => {
  if (process.platform !== 'win32') return;
  const dir = tempDir(t);
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(appDir);
  const target = path.join(appDir, 'TokenRouter Studio.exe');
  const backup = target + '.old';
  const source = path.join(dir, NAME);
  const log = path.join(dir, 'update.log');
  const ready = path.join(dir, 'lock.ready');
  fs.writeFileSync(target, 'OLD-EXE');
  fs.writeFileSync(source, 'MZ-NEW-UPDATE');
  // Only the retry loop is shortened for the test; the rest is the real helper script.
  const script = buildUpdateInstallScript({ oldPid: 999999, sourcePath: source, targetPath: target, logPath: log })
    .replace('-lt 80', '-lt 3')
    .replace('Start-Sleep -Milliseconds 700', 'Start-Sleep -Milliseconds 10')
    .replace(/Start-Sleep -Milliseconds 500/g, 'Start-Sleep -Milliseconds 20');
  const scriptPath = path.join(dir, 'helper.ps1');
  fs.writeFileSync(scriptPath, '\ufeff' + script, 'utf8');
  // Hold the downloaded update exclusively so Move-Item succeeds but Copy-Item fails.
  const locker = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$fs = [System.IO.File]::Open($env:TR_LOCK_FILE, 'Open', 'Read', 'None'); Set-Content -LiteralPath $env:TR_LOCK_READY -Value '1'; Start-Sleep -Seconds 30",
    ],
    { env: { ...process.env, TR_LOCK_FILE: source, TR_LOCK_READY: ready }, stdio: 'ignore', windowsHide: true },
  );
  const stopLocker = async () => {
    try {
      locker.kill();
    } catch {
      /* already exited */
    }
    await new Promise((resolve) => {
      if (locker.exitCode !== null || locker.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 3000);
      locker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  t.after(stopLocker);
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  if (!fs.existsSync(ready)) {
    await stopLocker();
    assert.fail('lock holder must take the update file');
  }
  let run;
  try {
    run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      encoding: 'utf8',
      timeout: 60000,
    });
  } finally {
    // Release the lock before tempDir's cleanup hook removes the folder.
    await stopLocker();
  }
  assert.notEqual(run.status, 0, 'helper reports failure when the update cannot be copied');
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD-EXE', 'the previous executable stays at its path');
  assert.equal(fs.existsSync(backup), false, 'the previous executable is not stranded as .old');
});

test('pruneUpdateDirectory keeps only the current verified installer', (t) => {
  const dir = tempDir(t);
  for (const name of [NAME, 'TokenRouter-Studio-1.2.2-win-x64.exe', '.partial.part', 'notes.txt']) fs.writeFileSync(path.join(dir, name), 'x');
  fs.mkdirSync(path.join(dir, 'folder.exe'));
  const removed = pruneUpdateDirectory(dir, NAME);
  assert.deepEqual(removed.sort(), ['.partial.part', 'TokenRouter-Studio-1.2.2-win-x64.exe'].sort());
  assert.deepEqual(fs.readdirSync(dir).sort(), [NAME, 'folder.exe', 'notes.txt'].sort());
});
