'use strict';

/**
 * «О программе», проверка обновлений через GitHub Releases API и сбор
 * диагностики для багрепорта. Ключи, содержимое env-файлов и ответы API
 * в диагностику не попадают.
 */

const OWNER = 'DaHoH666';
const REPO = 'tokenrouter-studio';
const REPO_URL = 'https://github.com/' + OWNER + '/' + REPO;
const RELEASES_URL = REPO_URL + '/releases';
const ISSUES_URL = REPO_URL + '/issues';
const API_LATEST_URL = 'https://api.github.com/repos/' + OWNER + '/' + REPO + '/releases/latest';
const TRUSTED_HOSTS = new Set(['tokenrouter.com', 'www.tokenrouter.com']);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_RELEASE_BODY = 6000;
const MAX_RESPONSE_CHARS = 300000;
const MAX_UPDATE_ASSET_BYTES = 512 * 1024 * 1024;
const UPDATE_ASSET_SHA256_RE = /^sha256:([a-f0-9]{64})$/i;

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const m = SEMVER_RE.exec(value.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] < pb[key]) return -1;
    if (pa[key] > pb[key]) return 1;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function isNewerVersion(latest, current) {
  if (!parseSemver(latest) || !parseSemver(current)) return false;
  return compareSemver(latest, current) > 0;
}

function canonicalReleaseUrl(tag) {
  return RELEASES_URL + '/tag/' + encodeURIComponent(tag);
}

async function checkForUpdates({ fetchImpl, currentVersion, timeoutMs = 10000, owner = OWNER, repo = REPO } = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'Проверка обновлений недоступна' };
  }
  const url = 'https://api.github.com/repos/' + owner + '/' + repo + '/releases/latest';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TokenRouterStudio/' + String(currentVersion || '0.0.0'),
    };
    if (controller) headers['X-GitHub-Api-Version'] = '2022-11-28';
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller ? controller.signal : undefined });
    let text = '';
    if (res && typeof res.text === 'function') text = String(await res.text());
    if (!res || !res.ok) {
      const status = res && res.status;
      if (status === 404) return { ok: false, error: 'Релизы ещё не опубликованы' };
      if (status === 403 || status === 429) return { ok: false, error: 'GitHub ограничил частоту запросов, попробуйте позже' };
      return { ok: false, error: 'GitHub вернул ошибку' + (status ? ' ' + status : '') };
    }
    if (text.length > MAX_RESPONSE_CHARS) return { ok: false, error: 'Слишком большой ответ GitHub' };
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: 'Некорректный ответ GitHub' };
    }
    if (!data || typeof data.tag_name !== 'string' || !parseSemver(data.tag_name)) {
      return { ok: false, error: 'Некорректный ответ GitHub: нет номера версии' };
    }
    const latest = data.tag_name.replace(/^v/, '');
    const checkedUrl =
      typeof data.html_url === 'string' ? isAllowedExternalUrl(data.html_url, { owner, repo }) : null;
    let releaseUrl = canonicalReleaseUrl(data.tag_name);
    if (checkedUrl) {
      try {
        if (new URL(checkedUrl).pathname.startsWith('/' + owner + '/' + repo + '/releases/')) {
          releaseUrl = checkedUrl;
        }
      } catch {
        // остаётся каноническая ссылка
      }
    }
    const notes = typeof data.body === 'string' ? data.body.slice(0, MAX_RELEASE_BODY) : '';
    return {
      ok: true,
      current: String(currentVersion || ''),
      latest,
      tag: data.tag_name,
      hasUpdate: isNewerVersion(latest, String(currentVersion || '')),
      url: releaseUrl,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
      notes,
      asset: selectUpdateAsset(data.assets, latest),
    };
  } catch (err) {
    const name = err && err.name;
    if (name === 'AbortError' || name === 'TimeoutError') {
      return { ok: false, error: 'Истекло время ожидания ответа GitHub' };
    }
    return { ok: false, error: 'Не удалось связаться с GitHub' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Разрешены только https-ссылки на доверенные хосты TokenRouter и на
 * страницы этого репозитория на github.com (без порта и учётных данных).
 */
function selectUpdateAsset(assets, version) {
  if (!Array.isArray(assets) || typeof version !== 'string' || !parseSemver(version)) return null;
  const expectedName = 'TokenRouter-Studio-' + version + '-win-x64.exe';
  for (const raw of assets) {
    if (!raw || typeof raw !== 'object' || raw.name !== expectedName) continue;
    const size = raw.size;
    if (!Number.isInteger(size) || size <= 0 || size > MAX_UPDATE_ASSET_BYTES) return null;
    const digestMatch = typeof raw.digest === 'string' ? UPDATE_ASSET_SHA256_RE.exec(raw.digest) : null;
    if (!digestMatch) return null;
    let url;
    try {
      url = new URL(raw.browser_download_url);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username || url.password) return null;
    const prefix = '/' + OWNER + '/' + REPO + '/releases/download/';
    if (!url.pathname.startsWith(prefix) || !url.pathname.endsWith('/' + expectedName)) return null;
    return { name: expectedName, size, sha256: digestMatch[1].toLowerCase(), url: url.toString() };
  }
  return null;
}

function isAllowedExternalUrl(url, { owner = OWNER, repo = REPO } = {}) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.port !== '') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (TRUSTED_HOSTS.has(host)) {
    parsed.hash = '';
    return parsed.toString();
  }
  if (host !== 'github.com') return null;
  const prefix = '/' + owner + '/' + repo;
  const p = parsed.pathname;
  if (p !== prefix && !p.startsWith(prefix + '/')) return null;
  parsed.hash = '';
  return parsed.toString();
}

function maskHome(text, homeDir) {
  if (typeof text !== 'string') return '';
  if (typeof homeDir !== 'string') return text;
  const trimmed = homeDir.replace(/[\\/]+$/, '');
  if (trimmed.length < 3) return text;
  // Скрывает домашний каталог в любом написании: C:\Users\X, C:/Users/X,
  // c:\users\x (Windows) и экранированный вариант из JSON (C:\\Users\\X).
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const escaped = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(?:[\\\\/]|\\\\\\\\|\\\\/)+');
  return text.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), '~');
}

/**
 * Маскирует похожие на ключи и секреты строки (sk-..., Bearer ...,
 * значения TOKENROUTER_API_KEY/LITELLM_MASTER_KEY/LITELLM_CMD) перед тем, как
 * текст попадёт в диагностику или в лог.
 */
function maskSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return text
    .replace(/\bsk-[A-Za-z0-9._-]{6,}/g, 'sk-••••')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{6,}=*/gi, '$1••••')
    .replace(/\b(TOKENROUTER_API_KEY|LITELLM_MASTER_KEY)\s*=\s*\S+/gi, '$1=••••')
    .replace(/\b(LITELLM_CMD)\s*=\s*[^\r\n]*/gi, '$1=••••');
}

function buildDiagnostics(info) {
  const i = info || {};
  const lines = [];
  lines.push('TokenRouter Studio: ' + (i.appVersion || 'неизвестно'));
  lines.push('ОС: ' + (i.platform || process.platform) + ' ' + (i.osRelease || '') + ' (' + (i.arch || process.arch) + ')');
  if (i.electronVersion) lines.push('Electron: ' + i.electronVersion);
  if (i.chromeVersion) lines.push('Chromium: ' + i.chromeVersion);
  if (i.nodeVersion) lines.push('Node.js: ' + i.nodeVersion);
  lines.push('Режим: ' + (i.isPackaged ? 'установленная сборка' : 'запуск из исходников'));

  const comp = i.components || {};
  const claude = comp.claude || {};
  lines.push(
    'Claude Code: ' +
      (claude.found
        ? 'найден, версия ' + (claude.version || 'не определена') + (claude.path ? ' · ' + claude.path : '')
        : 'не найден'),
  );
  const uv = comp.uv || {};
  lines.push(
    'uv: ' + (uv.found ? 'найден, версия ' + (uv.version || 'не определена') + (uv.path ? ' · ' + uv.path : '') : 'не найден'),
  );
  const litellm = comp.litellm || {};
  if (litellm.healthy) {
    lines.push('LiteLLM: исправен' + (litellm.venvDir ? ' · ' + litellm.venvDir : ''));
  } else if (litellm.found) {
    lines.push(
      'LiteLLM: неисправен (' + (Array.isArray(litellm.issues) && litellm.issues.length ? litellm.issues.join(', ') : 'проверка не пройдена') + ')',
    );
    if (litellm.venvDir) lines.push('LiteLLM окружение: ' + litellm.venvDir);
  } else {
    lines.push('LiteLLM: не найден' + (litellm.venvDir ? ' · окружение ' + litellm.venvDir : ''));
  }

  if (i.profileRoot) lines.push('Папка профилей: ' + i.profileRoot);
  if (Number.isInteger(i.profileCount)) lines.push('Профилей в реестре: ' + i.profileCount);
  if (i.lastError && typeof i.lastError === 'object') {
    lines.push(
      'Последняя ошибка: ' +
        (i.lastError.code || 'ERROR') +
        (i.lastError.status ? ' (HTTP ' + i.lastError.status + ')' : '') +
        (i.lastError.route ? ' · ' + i.lastError.route : ''),
    );
    if (i.lastError.message) lines.push('Текст ошибки: ' + maskSecrets(String(i.lastError.message)).slice(0, 300));
  } else if (typeof i.lastError === 'string' && i.lastError) {
    lines.push('Последняя ошибка: ' + maskSecrets(i.lastError).slice(0, 300));
  } else {
    lines.push('Последняя ошибка: нет');
  }
  lines.push('Ключи и содержимое MCP-серверов в диагностику не включаются.');
  return lines.map((l) => maskSecrets(maskHome(l, i.homeDir))).join('\n');
}

module.exports = {
  OWNER,
  REPO,
  REPO_URL,
  RELEASES_URL,
  ISSUES_URL,
  API_LATEST_URL,
  parseSemver,
  compareSemver,
  isNewerVersion,
  checkForUpdates,
  selectUpdateAsset,
  isAllowedExternalUrl,
  maskHome,
  maskSecrets,
  buildDiagnostics,
};
