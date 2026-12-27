'use strict';

/**
 * Verified in-app updates for the Windows portable build.
 *
 * The download URL and SHA-256 come from the same pinned GitHub Releases API
 * response, are re-validated here, and the executable is streamed to disk with
 * a strict byte limit. Only after the digest matches may the main process offer
 * to replace the portable EXE and restart. Code signing remains a separate
 * release-channel requirement; this module does not claim Authenticode status.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const UPDATE_NAME_RE = /^TokenRouter-Studio-(\d+\.\d+\.\d+)-win-x64\.exe$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
const ALLOWED_DOWNLOAD_PREFIX = '/DaHoH666/tokenrouter-studio/releases/download/';
const TRUSTED_FINAL_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

function updateError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function isTrustedDownloadUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username || url.password) return false;
  if (!url.pathname.startsWith(ALLOWED_DOWNLOAD_PREFIX)) return false;
  return UPDATE_NAME_RE.test(url.pathname.slice(url.pathname.lastIndexOf('/') + 1));
}

function isTrustedFinalUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.port === '' && !url.username && !url.password && TRUSTED_FINAL_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function normalizeExpected(expectedSha256, expectedSize) {
  const digest = typeof expectedSha256 === 'string' ? expectedSha256.toLowerCase() : '';
  if (!SHA256_RE.test(digest)) throw updateError('CHECKSUM_REQUIRED');
  if (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > MAX_UPDATE_BYTES) {
    throw updateError('INVALID_UPDATE_SIZE');
  }
  return { digest, size: expectedSize };
}

function sameDigest(a, b) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return { sha256: hash.digest('hex'), size };
}

/**
 * Downloads one update asset into destinationDir. Returns the final path only
 * after size and SHA-256 both match; partial or mismatching files are removed.
 */
async function downloadVerifiedUpdate(options = {}) {
  const {
    url,
    expectedSha256,
    expectedSize,
    destinationDir,
    fileName,
    fetchImpl = globalThis.fetch,
    onProgress = null,
    userAgent = 'TokenRouterStudio/1.3.1',
    timeoutMs = 20 * 60 * 1000,
  } = options;
  if (!isTrustedDownloadUrl(url)) throw updateError('UNTRUSTED_UPDATE_URL');
  const expected = normalizeExpected(expectedSha256, expectedSize);
  if (typeof fileName !== 'string' || !UPDATE_NAME_RE.test(fileName)) throw updateError('INVALID_UPDATE_NAME');
  if (typeof destinationDir !== 'string' || !destinationDir.trim()) throw updateError('INVALID_DESTINATION');
  if (typeof fetchImpl !== 'function') throw updateError('NETWORK');
  const dir = path.resolve(destinationDir);
  const finalPath = path.join(dir, fileName);
  const tempPath = path.join(dir, '.' + fileName + '.' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.part');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 20 * 60 * 1000));
  let fd = null;
  let renamed = false;
  let lastReport = 0;
  const report = (received, force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastReport < 120) return;
    lastReport = now;
    try {
      onProgress({ received, total: expected.size, percent: Math.min(100, Math.floor((received / expected.size) * 100)) });
    } catch {
      /* a broken progress listener must not corrupt the download */
    }
  };
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/octet-stream', 'User-Agent': userAgent },
        redirect: 'follow',
        credentials: 'omit',
        signal: controller.signal,
      });
    } catch (error) {
      if (error && (error.name === 'AbortError' || controller.signal.aborted)) throw updateError('TIMEOUT');
      throw updateError('NETWORK');
    }
    if (!response || !response.ok) throw updateError('UPDATE_HTTP_ERROR');
    if (response.url && !isTrustedFinalUrl(response.url)) throw updateError('UNTRUSTED_UPDATE_URL');
    const headers = response.headers;
    const rawLength = headers && typeof headers.get === 'function' ? headers.get('content-length') : null;
    if (rawLength !== null && rawLength !== undefined && rawLength !== '') {
      if (!/^[0-9]+$/.test(String(rawLength).trim()) || Number(rawLength) !== expected.size) throw updateError('SIZE_MISMATCH');
    }
    if (!response.body || typeof response.body[Symbol.asyncIterator] !== 'function') throw updateError('BAD_RESPONSE');
    fd = fs.openSync(tempPath, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    let received = 0;
    report(0, true);
    try {
      for await (const chunk of response.body) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (bytes.length === 0) continue;
        received += bytes.length;
        if (received > expected.size) throw updateError('SIZE_MISMATCH');
        hash.update(bytes);
        fs.writeSync(fd, bytes);
        report(received);
      }
    } catch (error) {
      if (error && error.code) throw error;
      if (error && (error.name === 'AbortError' || controller.signal.aborted)) throw updateError('TIMEOUT');
      throw updateError('NETWORK');
    }
    if (received !== expected.size) throw updateError('SIZE_MISMATCH');
    const digest = hash.digest('hex');
    if (!sameDigest(digest, expected.digest)) throw updateError('CHECKSUM_MISMATCH');
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, finalPath);
    renamed = true;
    report(received, true);
    return { path: finalPath, sha256: digest, size: received, verified: true };
  } finally {
    clearTimeout(timer);
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

/** Deletes stale downloaded installers/partials, keeping only the verified one. */
function pruneUpdateDirectory(dir, keepName) {
  const removed = [];
  if (typeof dir !== 'string' || !dir.trim()) return removed;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (name === keepName) continue;
    if (!(/.+\.exe$/i.test(name) || name.endsWith('.part'))) continue;
    const target = path.join(dir, name);
    try {
      if (fs.lstatSync(target).isFile()) {
        fs.rmSync(target, { force: true });
        removed.push(name);
      }
    } catch {
      /* best effort */
    }
  }
  return removed;
}

function psLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/** Builds the detached helper that waits for this process, swaps the EXE and relaunches it. */
function buildUpdateInstallScript({ oldPid, sourcePath, targetPath, logPath }) {
  if (!Number.isInteger(oldPid) || oldPid <= 0) throw updateError('INVALID_PID');
  for (const value of [sourcePath, targetPath, logPath]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\r\n]/.test(value)) throw updateError('INVALID_DESTINATION');
  }
  if (path.resolve(sourcePath).toLowerCase() === path.resolve(targetPath).toLowerCase()) throw updateError('INVALID_DESTINATION');
  return [
    "$ErrorActionPreference = 'Stop'",
    '$oldPid = ' + oldPid,
    '$source = ' + psLiteral(sourcePath),
    '$target = ' + psLiteral(targetPath),
    '$log = ' + psLiteral(logPath),
    `function Write-UpdateLog([string]$message) { try { Add-Content -LiteralPath $log -Value ((Get-Date -Format o) + ' ' + $message) -Encoding UTF8 } catch {} }`,
    "$backup = $target + '.old'",
    "$launched = $false",
    "$lastError = ''",
    "Write-UpdateLog 'waiting for old process'",
    '$deadline = (Get-Date).AddSeconds(120)',
    'while ((Get-Process -Id $oldPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 250 }',
    'Start-Sleep -Milliseconds 700',
    'for ($attempt = 0; $attempt -lt 80 -and -not $launched; $attempt++) {',
    '  $movedOld = $false',
    '  $restoreFailed = $false',
    '  try {',
    "    if (-not (Test-Path -LiteralPath $source)) { throw 'downloaded update is missing' }",
    '    if (Test-Path -LiteralPath $target) {',
    // The previous EXE must be safely moved aside before anything is written:
    // if it cannot be moved (still running/locked), retry instead of overwriting it.
    '      Move-Item -LiteralPath $target -Destination $backup -Force -ErrorAction Stop',
    '      $movedOld = $true',
    '    }',
    '    Copy-Item -LiteralPath $source -Destination $target -Force -ErrorAction Stop',
    '    Start-Process -FilePath $target',
    '    $launched = $true',
    "    Write-UpdateLog 'LAUNCHED updated executable'",
    '  } catch {',
    '    $lastError = $_.Exception.Message',
    '    if ($movedOld -and (Test-Path -LiteralPath $backup)) {',
    '      try {',
    '        if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue }',
    '        Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction Stop',
    "        Write-UpdateLog 'restored previous executable'",
    '      } catch {',
    '        $restoreFailed = $true',
    "        Write-UpdateLog ('restore failed: ' + $_.Exception.Message + '; previous version is kept at ' + $backup)",
    '      }',
    '    }',
    '    if ($restoreFailed) { break }',
    '    if ($attempt -lt 79) { Start-Sleep -Milliseconds 500 }',
    '  }',
    '}',
    'if ($launched) {',
    '  if (Test-Path -LiteralPath $backup) { try { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue } catch { } }',
    '  if (Test-Path -LiteralPath $source) { try { Remove-Item -LiteralPath $source -Force -ErrorAction SilentlyContinue } catch { } }',
    '  exit 0',
    '}',
    "Write-UpdateLog ('FAILED ' + $lastError)",
    'exit 1',
    '',
  ].join('\r\n');
}

function writeUpdateInstallScript(options) {
  const script = buildUpdateInstallScript(options);
  const dir = options.scriptDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'tr-studio-update-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.ps1');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  fs.writeFileSync(file, Buffer.concat([bom, Buffer.from(script, 'utf8')]), { mode: 0o600, flag: 'wx' });
  return file;
}

function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function launchUpdateInstaller({ scriptPath, spawnFn = spawn, env = process.env } = {}) {
  if (typeof scriptPath !== 'string' || !fs.existsSync(scriptPath)) return { ok: false, code: 'SPAWN_FAILED' };
  try {
    const child = spawnFn(
      powershellPath(env),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      { detached: true, stdio: 'ignore', windowsHide: true, env },
    );
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true };
  } catch {
    return { ok: false, code: 'SPAWN_FAILED' };
  }
}

module.exports = {
  UPDATE_NAME_RE,
  MAX_UPDATE_BYTES,
  isTrustedDownloadUrl,
  isTrustedFinalUrl,
  hashFile,
  downloadVerifiedUpdate,
  pruneUpdateDirectory,
  buildUpdateInstallScript,
  writeUpdateInstallScript,
  launchUpdateInstaller,
};
