'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const view = require('../src/renderer/cache-view.js');

test('cache view distinguishes measured provider counters from streaming estimates', () => {
  const cache = {
    available: true,
    calls: 5,
    hit: 900,
    miss: 600,
    hitRate: 0.6,
    bySource: {
      provider: { calls: 2, hit: 800, miss: 200, hitRate: 0.8 },
      estimate: { calls: 3, hit: 100, miss: 400, hitRate: 0.2 },
    },
  };
  const text = view.profileText({ mode: 'proxy', cache });
  assert.match(text, /вызовов 5/);
  assert.match(text, /900 попаданий \/ 600 промахов/);
  assert.match(text, /hit rate 60%/);
  assert.match(text, /провайдер: 80% \(2 выз\.\)/);
  assert.match(text, /оценка: 20% \(3 выз\.\)/);
  assert.match(text, /а не точные счётчики провайдера/);
});

test('cache view labels legacy mixed totals and empty profiles honestly', () => {
  assert.match(
    view.profileText({ mode: 'proxy', cache: { available: true, calls: 2, hit: 1, miss: 1, hitRate: 0.5 } }),
    /Источник не разделён/,
  );
  assert.match(view.profileText({ mode: 'proxy', cache: { available: false } }), /данных пока нет/);
  assert.equal(view.profileText({ mode: 'direct', cache: { available: true, calls: 9 } }), '');
  assert.equal(view.summaryText({ available: false }), '');
  assert.match(view.summaryText({ available: true, calls: 1, hit: 0, miss: 0, hitRate: 0 }), /по всем профилям/);
  assert.equal(view.percent(-1), 0);
  assert.equal(view.percent(7), 100);
});
