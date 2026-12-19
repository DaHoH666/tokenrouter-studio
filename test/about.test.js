'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
  isAllowedExternalUrl,
  maskHome,
  maskSecrets,
  buildDiagnostics,
} = require('../src/main/about');

function releaseResponse(status, payload, rawText) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (rawText !== undefined ? rawText : JSON.stringify(payload)),
  };
}

test('about constants point at the canonical repository', () => {
  assert.equal(OWNER, 'DaHoH666');
  assert.equal(REPO, 'tokenrouter-studio');
  assert.equal(REPO_URL, 'https://github.com/DaHoH666/tokenrouter-studio');
  assert.equal(RELEASES_URL, 'https://github.com/DaHoH666/tokenrouter-studio/releases');
  assert.equal(ISSUES_URL, 'https://github.com/DaHoH666/tokenrouter-studio/issues');
  assert.equal(API_LATEST_URL, 'https://api.github.com/repos/DaHoH666/tokenrouter-studio/releases/latest');
});

test('parseSemver and compareSemver follow semver ordering', () => {
  assert.deepEqual(parseSemver('v1.2.0'), { major: 1, minor: 2, patch: 0, prerelease: [] });
  assert.deepEqual(parseSemver('1.2.0-rc.1+build.5'), { major: 1, minor: 2, patch: 0, prerelease: ['rc', '1'] });
  assert.equal(parseSemver('1.2'), null);
  assert.equal(parseSemver('1.2.0.4'), null);
  assert.equal(parseSemver('abc'), null);
  assert.equal(parseSemver(''), null);
  assert.equal(parseSemver(null), null);
  assert.equal(parseSemver(120), null);

  assert.equal(compareSemver('1.2.0', '1.1.0'), 1);
  assert.equal(compareSemver('1.1.0', '1.2.0'), -1);
  assert.equal(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.2.0-alpha', '1.2.0'), -1);
  assert.equal(compareSemver('1.2.0', '1.2.0-alpha'), 1);
  assert.equal(compareSemver('1.2.0-alpha.2', '1.2.0-alpha.10'), -1);
  assert.equal(compareSemver('1.2.0-alpha.2', '1.2.0-beta'), -1);
  assert.equal(compareSemver('1.2.0-alpha', '1.2.0-alpha.1'), -1);
  assert.equal(compareSemver('1.2.0-alpha.1', '1.2.0-alpha.1'), 0);
  assert.equal(compareSemver('invalid', '1.0.0'), 0);

  assert.equal(isNewerVersion('1.2.0', '1.1.0'), true);
  assert.equal(isNewerVersion('1.1.0', '1.2.0'), false);
  assert.equal(isNewerVersion('1.2.0', '1.2.0'), false);
  assert.equal(isNewerVersion('bad', '1.1.0'), false);
  assert.equal(isNewerVersion('1.2.0', 'bad'), false);
});

test('checkForUpdates reports a newer release and sends GitHub API headers', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return releaseResponse(200, {
      tag_name: 'v1.2.0',
      html_url: 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v1.2.0',
      published_at: '2026-12-18T10:00:00Z',
      body: '## Что нового\n- профили',
    });
  };
  const result = await checkForUpdates({ fetchImpl, currentVersion: '1.1.0' });
  assert.equal(result.ok, true);
  assert.equal(result.current, '1.1.0');
  assert.equal(result.latest, '1.2.0');
  assert.equal(result.tag, 'v1.2.0');
  assert.equal(result.hasUpdate, true);
  assert.equal(result.url, 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v1.2.0');
  assert.equal(result.publishedAt, '2026-12-18T10:00:00Z');
  assert.equal(result.notes.includes('профили'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_LATEST_URL);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Accept, 'application/vnd.github+json');
  assert.equal(calls[0].options.headers['User-Agent'], 'TokenRouterStudio/1.1.0');
  assert.equal(calls[0].options.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(calls[0].options.body, undefined);

  const same = await checkForUpdates({ fetchImpl, currentVersion: '1.2.0' });
  assert.equal(same.hasUpdate, false);

  const older = await checkForUpdates({ fetchImpl, currentVersion: '1.3.0' });
  assert.equal(older.hasUpdate, false);
});

test('checkForUpdates never trusts foreign release URLs or oversized notes', async () => {
  const foreign = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () =>
      releaseResponse(200, {
        tag_name: 'v9.9.9',
        html_url: 'https://evil.example/DaHoH666/tokenrouter-studio/releases/tag/v9.9.9',
        body: 'x'.repeat(20000),
      }),
  });
  assert.equal(foreign.ok, true);
  assert.equal(foreign.hasUpdate, true);
  assert.equal(foreign.url, 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v9.9.9');
  assert.equal(foreign.notes.length, 6000);
  assert.equal(foreign.publishedAt, null);

  const lookalike = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () =>
      releaseResponse(200, {
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/DaHoH666/tokenrouter-studio-evil/releases/tag/v9.9.9',
      }),
  });
  assert.equal(lookalike.url, 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v9.9.9');

  const otherPage = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () =>
      releaseResponse(200, {
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/DaHoH666/tokenrouter-studio/issues/1',
      }),
  });
  assert.equal(otherPage.url, 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v9.9.9');
});

test('checkForUpdates maps GitHub errors to friendly messages', async () => {
  assert.deepEqual(await checkForUpdates({ currentVersion: '1.1.0' }), {
    ok: false,
    error: 'Проверка обновлений недоступна',
  });
  assert.deepEqual(await checkForUpdates({ currentVersion: '1.1.0', fetchImpl: null }), {
    ok: false,
    error: 'Проверка обновлений недоступна',
  });
  const cases = [
    [404, {}, 'Релизы ещё не опубликованы'],
    [403, {}, 'GitHub ограничил частоту запросов, попробуйте позже'],
    [429, {}, 'GitHub ограничил частоту запросов, попробуйте позже'],
    [500, {}, 'GitHub вернул ошибку 500'],
    [200, undefined, 'Некорректный ответ GitHub', '{not json'],
    [200, undefined, 'Некорректный ответ GitHub: нет номера версии', '{"tag_name":"nightly"}'],
    [200, undefined, 'Некорректный ответ GitHub: нет номера версии', '{"tag_name":123}'],
    [200, undefined, 'Слишком большой ответ GitHub', 'x'.repeat(300001)],
  ];
  for (const [status, payload, expected, raw] of cases) {
    const result = await checkForUpdates({
      currentVersion: '1.1.0',
      fetchImpl: async () => releaseResponse(status, payload, raw),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, expected, `status ${status}`);
  }

  const aborted = new Error('aborted');
  aborted.name = 'AbortError';
  const timeout = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () => {
      throw aborted;
    },
  });
  assert.deepEqual(timeout, { ok: false, error: 'Истекло время ожидания ответа GitHub' });

  const timeoutError = new Error('timed out');
  timeoutError.name = 'TimeoutError';
  const timeout2 = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () => {
      throw timeoutError;
    },
  });
  assert.equal(timeout2.error, 'Истекло время ожидания ответа GitHub');

  const offline = await checkForUpdates({
    currentVersion: '1.1.0',
    fetchImpl: async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    },
  });
  assert.deepEqual(offline, { ok: false, error: 'Не удалось связаться с GitHub' });

  const customOwner = await checkForUpdates({
    currentVersion: '1.0.0',
    owner: 'TestOwner',
    repo: 'test-repo',
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.github.com/repos/TestOwner/test-repo/releases/latest');
      return releaseResponse(200, { tag_name: 'v2.0.0' });
    },
  });
  assert.equal(customOwner.ok, true);
  assert.equal(customOwner.url, 'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v2.0.0');
});

test('isAllowedExternalUrl allows trusted TokenRouter and repository pages only', () => {
  assert.equal(
    isAllowedExternalUrl('https://tokenrouter.com/pricing#plans'),
    'https://tokenrouter.com/pricing',
  );
  assert.equal(isAllowedExternalUrl('https://www.tokenrouter.com/'), 'https://www.tokenrouter.com/');
  assert.equal(
    isAllowedExternalUrl('https://github.com/DaHoH666/tokenrouter-studio'),
    'https://github.com/DaHoH666/tokenrouter-studio',
  );
  assert.equal(
    isAllowedExternalUrl('https://github.com/DaHoH666/tokenrouter-studio/issues/new?template=bug.md#top'),
    'https://github.com/DaHoH666/tokenrouter-studio/issues/new?template=bug.md',
  );
  assert.equal(
    isAllowedExternalUrl('https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v1.2.0'),
    'https://github.com/DaHoH666/tokenrouter-studio/releases/tag/v1.2.0',
  );

  const blocked = [
    'http://tokenrouter.com/',
    'https://api.tokenrouter.com/v1/models',
    'http://github.com/DaHoH666/tokenrouter-studio',
    'https://tokenrouter.com:8443/',
    'https://user:pass@tokenrouter.com/',
    'https://api.tokenrouter.com.evil.example/',
    'https://evil.example/tokenrouter.com',
    'https://github.com/',
    'https://github.com/DaHoH666',
    'https://github.com/DaHoH666/tokenrouter-studio-evil',
    'https://github.com/DaHoH666/tokenrouter-studio/../claude-backup',
    'https://github.com/other/tokenrouter-studio',
    'https://raw.githubusercontent.com/DaHoH666/tokenrouter-studio/main/README.md',
    'javascript:alert(1)',
    'file:///C:/Windows/System32/cmd.exe',
    'mailto:someone@example.com',
    '',
    'not a url',
    null,
    undefined,
    123,
  ];
  for (const url of blocked) {
    assert.equal(isAllowedExternalUrl(url), null, `expected blocked: ${String(url)}`);
  }
  assert.equal(isAllowedExternalUrl(`https://tokenrouter.com/${'a'.repeat(2048)}`), null);
  assert.equal(
    isAllowedExternalUrl('https://github.com/TestOwner/test-repo/releases', { owner: 'TestOwner', repo: 'test-repo' }),
    'https://github.com/TestOwner/test-repo/releases',
  );
  assert.equal(
    isAllowedExternalUrl('https://github.com/DaHoH666/tokenrouter-studio/releases', { owner: 'TestOwner', repo: 'test-repo' }),
    null,
  );
});

test('maskHome and maskSecrets scrub personal paths and secrets', () => {
  if (process.platform === 'win32') {
    assert.equal(maskHome('Папка C:\\Users\\Alice\\Profiles\\p открыта', 'C:\\Users\\Alice'), 'Папка ~\\Profiles\\p открыта');
    assert.equal(maskHome('c:\\users\\alice\\x', 'C:\\Users\\Alice'), '~\\x');
    assert.equal(maskHome('путь C:/Users/Alice/x', 'C:\\Users\\Alice'), 'путь ~/x');
    assert.equal(maskHome('{"cwd":"C:\\\\Users\\\\Alice\\\\p"}', 'C:\\Users\\Alice'), '{"cwd":"~\\\\p"}');
  } else {
    assert.equal(maskHome('/home/alice/profiles/x', '/home/alice'), '~/profiles/x');
  }
  assert.equal(maskHome('no home here', 'C:\\Users\\Alice'), 'no home here');
  assert.equal(maskHome(null, 'C:\\Users\\Alice'), '');
  assert.equal(maskHome('C:\\Users\\Alice', ''), 'C:\\Users\\Alice');

  const key = 'sk-abcdef1234567890abcdef';
  const master = `sk-${'12'.repeat(24)}`;
  const raw = [
    `api=${key}`,
    `master=${master}`,
    'Authorization: Bearer tok_abcdef1234567890',
    'TOKENROUTER_API_KEY=sk-secretvalue',
    'LITELLM_MASTER_KEY="sk-secretmaster"',
    'LITELLM_CMD=C:\\Tools\\litellm.exe --config C:\\Profiles\\p\\config.yaml',
    'normal line',
  ].join('\n');
  const masked = maskSecrets(raw);
  assert.equal(masked.includes(key), false);
  assert.equal(masked.includes(master), false);
  assert.equal(masked.includes('tok_abcdef1234567890'), false);
  assert.equal(masked.includes('sk-secretvalue'), false);
  assert.equal(masked.includes('sk-secretmaster'), false);
  assert.equal(masked.includes('litellm.exe'), false);
  assert.match(masked, /api=sk-••••/);
  assert.match(masked, /master=sk-••••/);
  assert.match(masked, /Bearer ••••/);
  assert.match(masked, /TOKENROUTER_API_KEY=••••/);
  assert.match(masked, /LITELLM_MASTER_KEY=••••/);
  assert.match(masked, /LITELLM_CMD=••••/);
  assert.match(masked, /normal line/);
  assert.equal(maskSecrets(''), '');
  assert.equal(maskSecrets(null), '');
});

test('buildDiagnostics produces a masked bug-report block without secrets or MCP content', () => {
  const key = 'sk-abcdef1234567890abcdef';
  const home = 'C:\\Users\\Alice';
  const text = buildDiagnostics({
    appVersion: '1.2.0',
    platform: 'win32',
    osRelease: '10.0.26300',
    arch: 'x64',
    electronVersion: '45.7.0',
    chromeVersion: '146.0.0.0',
    nodeVersion: '24.0.0',
    isPackaged: true,
    homeDir: home,
    components: {
      claude: { found: true, version: '2.1.0', path: `${home}\\.local\\bin\\claude.exe` },
      uv: { found: true, version: 'uv 0.9.0', path: `${home}\\.local\\bin\\uv.exe` },
      litellm: { found: true, healthy: true, venvDir: `${home}\\AppData\\Roaming\\uv\\tools\\litellm`, issues: [] },
    },
    profileRoot: `${home}\\Documents\\TokenRouter Studio\\Profiles`,
    profileCount: 3,
    lastError: {
      code: 'API_ERROR',
      status: 500,
      route: 'profiles:proxyStart',
      message: `failed with key ${key}`,
    },
  });
  assert.match(text, /^TokenRouter Studio: 1\.2\.0$/m);
  assert.match(text, /^ОС: win32 10\.0\.26300 \(x64\)$/m);
  assert.match(text, /^Electron: 45\.7\.0$/m);
  assert.match(text, /^Chromium: 146\.0\.0\.0$/m);
  assert.match(text, /^Node\.js: 24\.0\.0$/m);
  assert.match(text, /^Режим: установленная сборка$/m);
  assert.match(text, /^Claude Code: найден, версия 2\.1\.0 · ~\\\.local\\bin\\claude\.exe$/m);
  assert.match(text, /^uv: найден, версия uv 0\.9\.0 · ~\\\.local\\bin\\uv\.exe$/m);
  assert.match(text, /^LiteLLM: исправен · ~\\AppData\\Roaming\\uv\\tools\\litellm$/m);
  assert.match(text, /^Папка профилей: ~\\Documents\\TokenRouter Studio\\Profiles$/m);
  assert.match(text, /^Профилей в реестре: 3$/m);
  assert.match(text, /^Последняя ошибка: API_ERROR \(HTTP 500\) · profiles:proxyStart$/m);
  assert.match(text, /^Текст ошибки: failed with key sk-••••$/m);
  assert.equal(text.includes(key), false);
  assert.equal(text.includes(home), false);
  const lines = text.split('\n');
  assert.equal(lines[lines.length - 1], 'Ключи и содержимое MCP-серверов в диагностику не включаются.');
});

test('buildDiagnostics explains missing and broken components', () => {
  const missing = buildDiagnostics({
    appVersion: '1.2.0',
    isPackaged: false,
    components: {
      claude: { found: false },
      uv: { found: false },
      litellm: { found: false, healthy: false },
    },
    lastError: null,
  });
  assert.match(missing, /^Режим: запуск из исходников$/m);
  assert.match(missing, /^Claude Code: не найден$/m);
  assert.match(missing, /^uv: не найден$/m);
  assert.match(missing, /^LiteLLM: не найден$/m);
  assert.match(missing, /^Последняя ошибка: нет$/m);
  assert.equal(/Папка профилей/.test(missing), false);
  assert.equal(/Профилей в реестре/.test(missing), false);
  assert.equal(/Electron:/.test(missing), false);

  const broken = buildDiagnostics({
    appVersion: '1.2.0',
    isPackaged: true,
    components: {
      claude: { found: true, path: 'claude', version: '' },
      uv: { found: false },
      litellm: { found: true, healthy: false, venvDir: 'C:\\venv', issues: ['litellm_missing', 'a2a_missing'] },
    },
    lastError: 'LITELLM_BROKEN sk-abcdef1234567890 with Bearer tok_1234567890',
  });
  assert.match(broken, /^Claude Code: найден, версия не определена · claude$/m);
  assert.match(broken, /^LiteLLM: неисправен \(litellm_missing, a2a_missing\)$/m);
  assert.match(broken, /^LiteLLM окружение: C:\\venv$/m);
  assert.match(broken, /^Последняя ошибка: LITELLM_BROKEN sk-•••• with Bearer ••••$/m);

  const noIssues = buildDiagnostics({
    appVersion: '1.2.0',
    components: { litellm: { found: true, healthy: false } },
  });
  assert.match(noIssues, /^LiteLLM: неисправен \(проверка не пройдена\)$/m);
  assert.equal(buildDiagnostics().includes('TokenRouter Studio: неизвестно'), true);
});
