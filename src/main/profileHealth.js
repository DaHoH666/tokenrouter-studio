'use strict';

/**
 * Unified read-only health report for one profile. Combines file/version
 * maintenance, installed components and the local proxy view into one
 * serialisable structure. Contains no keys, env values or MCP settings.
 */

const { createZip } = require('./zip');
const { maskSecrets } = require('./about');

const HEALTH_SCHEMA = 1;
const PROXY_LABELS = {
  running: 'Прокси работает и принимает мастер-ключ профиля.',
  stopped: 'Прокси остановлен. Его запустит лаунчер Claude Code или кнопка «Запустить».',
  mismatch: 'Прокси отвечает, но мастер-ключ профиля не подходит. Перезапустите прокси.',
  unhealthy: 'Прокси запущен, но не отвечает как ожидается. Откройте журнал прокси.',
  foreign: 'Порт занят другим процессом. Освободите порт или пересоберите профиль.',
};
const MAINTENANCE_LABELS = {
  current: 'ok',
  outdated: 'warn',
  modified: 'warn',
  missing: 'warn',
  legacy: 'warn',
  invalid: 'error',
  unsafe: 'error',
  unavailable: 'warn',
};

function makeCheck(id, title, state, detail) {
  return { id, title, state, detail: String(detail || '') };
}

function buildProfileHealthReport(options = {}) {
  const {
    appVersion = '',
    generatedAt = new Date().toISOString(),
    profile = {},
    maintenance = null,
    components = null,
    proxy = null,
    logFailure = '',
  } = options;
  const checks = [];

  const m = maintenance || { status: 'unavailable', counts: {} };
  const counts = m.counts || {};
  let filesDetail;
  if (m.status === 'current') filesDetail = 'Файлы соответствуют шаблону ' + (m.templateVersion || m.currentTemplate || '?') + '.';
  else if (m.status === 'outdated') {
    filesDetail =
      'Доступно обновление файлов: устаревших ' + (counts.outdated || 0) + ', отсутствующих ' + (counts.missing || 0) + ', изменённых вручную ' + (counts.modified || 0) + '. Установлен шаблон ' + (m.templateVersion || '?') + ', актуален ' + (m.currentTemplate || '?') + '.';
  } else if (m.status === 'modified') filesDetail = 'Изменены вручную: ' + (counts.modified || 0) + '. Обновление возможно только с резервной копией.';
  else if (m.status === 'legacy') filesDetail = 'Нет манифеста версии: профиль создан старой версией приложения. Пересоберите его для версионируемого обслуживания.';
  else if (m.status === 'invalid') filesDetail = 'Манифест версии повреждён. Требуется пересборка профиля.';
  else if (m.status === 'unsafe') filesDetail = 'Среди генерируемых файлов есть символическая ссылка или необычный тип. Обновление остановлено.';
  else filesDetail = 'Не удалось построить ожидаемый набор файлов. Проверьте API-ключ и пересоберите профиль.';
  checks.push(makeCheck('files', 'Файлы и версия шаблона', MAINTENANCE_LABELS[m.status] || 'warn', filesDetail));

  const mode = profile.mode === 'proxy' ? 'proxy' : profile.mode === 'direct' ? 'direct' : '';
  const modeDetail = mode === 'proxy'
    ? 'LiteLLM-прокси на 127.0.0.1:' + (profile.port || '?') + '.'
    : mode === 'direct'
      ? 'Прямое подключение к TokenRouter без локального прокси.'
      : 'Режим профиля не распознан.';
  checks.push(makeCheck('profile', 'Профиль', mode && (mode !== 'proxy' || profile.port) ? 'ok' : 'error', modeDetail));

  const comp = components && typeof components === 'object' ? components : null;
  if (!comp) {
    checks.push(makeCheck('components', 'Компоненты', 'warn', 'Диагностика компонентов недоступна.'));
  } else {
    const claude = comp.claude || {};
    checks.push(
      makeCheck(
        'claude',
        'Claude Code',
        claude.found ? 'ok' : 'error',
        claude.found ? 'Найден' + (claude.version ? ', версия ' + claude.version : '') + '.' : 'Не найден. Установите компоненты или пересоберите профиль.',
      ),
    );
    const uv = comp.uv || {};
    checks.push(makeCheck('uv', 'uv', uv.found ? 'ok' : mode === 'proxy' ? 'warn' : 'info', uv.found ? 'Найден' + (uv.version ? ', версия ' + uv.version : '') + '.' : 'Не найден.'));
    const litellm = comp.litellm || {};
    if (mode === 'direct') {
      checks.push(makeCheck('litellm', 'LiteLLM', 'info', 'Не используется в прямом режиме.'));
    } else if (litellm.healthy) {
      checks.push(makeCheck('litellm', 'LiteLLM', 'ok', 'Окружение LiteLLM исправно.'));
    } else {
      const issues = Array.isArray(litellm.issues) && litellm.issues.length ? ' Проблемы: ' + litellm.issues.join(', ') + '.' : '';
      checks.push(makeCheck('litellm', 'LiteLLM', 'error', (litellm.found ? 'Окружение LiteLLM повреждено.' : 'LiteLLM не найден.') + issues + ' Откройте «Компоненты» → «Проверить и починить».'));
    }
  }

  if (mode === 'proxy') {
    if (proxy && PROXY_LABELS[proxy.state]) {
      const state = proxy.state === 'running' ? 'ok' : proxy.state === 'stopped' ? 'info' : 'error';
      checks.push(makeCheck('proxy', 'Локальный прокси', state, PROXY_LABELS[proxy.state] + (proxy.code && proxy.state !== 'running' ? ' Код: ' + proxy.code + '.' : '')));
    } else {
      checks.push(makeCheck('proxy', 'Локальный прокси', 'warn', 'Не удалось определить состояние прокси.'));
    }
    if (logFailure) {
      checks.push(makeCheck('proxy-log', 'Журнал прокси', proxy && proxy.state === 'running' ? 'info' : 'warn', 'В последних строках журнала найдена известная ошибка запуска: ' + logFailure + '.'));
    }
  }

  const summary = { ok: 0, warn: 0, error: 0, info: 0 };
  for (const check of checks) summary[check.state] = (summary[check.state] || 0) + 1;
  const overall = summary.error > 0 ? 'error' : summary.warn > 0 ? 'warn' : 'ok';
  return {
    schema: HEALTH_SCHEMA,
    generatedAt,
    appVersion: String(appVersion || ''),
    overall,
    profile: {
      displayName: String(profile.displayName || ''),
      modelId: String(profile.modelId || ''),
      mode,
      port: mode === 'proxy' ? Number(profile.port) || 0 : 0,
      templateVersion: Number(m.templateVersion) || 0,
    },
    summary,
    checks,
  };
}

function buildHealthArchive(options = {}) {
  const { report, diagnosticsText = '', proxyLog = '' } = options;
  const safeReport = maskSecrets(JSON.stringify(report || {}, null, 2) + '\n');
  const entries = [
    { name: 'health-report.json', data: safeReport },
    { name: 'diagnostics.txt', data: maskSecrets(String(diagnosticsText || '')) },
  ];
  const log = maskSecrets(String(proxyLog || ''));
  if (log.trim()) entries.push({ name: 'proxy.log', data: log.endsWith('\n') ? log : log + '\n' });
  return createZip(entries, { now: report && report.generatedAt ? new Date(report.generatedAt) : new Date() });
}

module.exports = { HEALTH_SCHEMA, buildProfileHealthReport, buildHealthArchive };
