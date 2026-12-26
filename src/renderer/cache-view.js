'use strict';

/**
 * Renderer-side formatting for cache statistics. Pure functions (no DOM, no
 * Electron) so the wording and provider/estimate distinction are unit-tested.
 */
(function initCacheView(root) {
  function percent(rate) {
    const value = Number(rate);
    if (!Number.isFinite(value) || value < 0) return 0;
    return Math.round(Math.min(1, value) * 100);
  }

  function bucketText(bucket) {
    const safe = bucket && typeof bucket === 'object' ? bucket : {};
    const calls = Number.isFinite(safe.calls) ? safe.calls : 0;
    const hit = Number.isFinite(safe.hit) ? safe.hit : 0;
    const miss = Number.isFinite(safe.miss) ? safe.miss : 0;
    return 'вызовов ' + calls + ' · кэш-токены: ' + hit + ' попаданий / ' + miss + ' промахов · hit rate ' + percent(safe.hitRate) + '%';
  }

  function summaryText(cache) {
    if (!cache || !cache.available) return '';
    return 'Кэш DeepSeek по всем профилям: ' + bucketText(cache) + '.';
  }

  function sourcesText(cache) {
    const sources = cache && cache.bySource ? cache.bySource : {};
    const parts = [];
    const provider = sources.provider || {};
    const estimate = sources.estimate || {};
    if (Number(provider.calls) > 0) {
      parts.push('провайдер: ' + percent(provider.hitRate) + '% (' + provider.calls + ' выз.)');
    }
    if (Number(estimate.calls) > 0) {
      parts.push('оценка: ' + percent(estimate.hitRate) + '% (' + estimate.calls + ' выз.)');
    }
    return parts.join(' · ');
  }

  function profileText(profile) {
    if (!profile || profile.mode !== 'proxy') return '';
    const cache = profile.cache;
    if (!cache || !cache.available) return 'Кэш DeepSeek: по этому профилю данных пока нет.';
    const measured = sourcesText(cache);
    const note = measured
      ? ' Источник: ' + measured + '. «Оценка» — расчёт по общему префиксу, а не точные счётчики провайдера.'
      : cache.calls > 0
        ? ' Источник не разделён: запись сделана версией оптимизатора до обновления.'
        : '';
    return 'Кэш DeepSeek этого профиля: ' + bucketText(cache) + '.' + note;
  }

  function formatUpdated(value) {
    if (!Number.isFinite(value)) return '';
    try {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      return date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return '';
    }
  }

  const api = { percent, bucketText, sourcesText, summaryText, profileText, formatUpdated };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.StudioCacheView = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
