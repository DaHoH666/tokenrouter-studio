'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { glassSpot, initLiquidGlass } = require('../src/renderer/liquid-glass');

test('glassSpot переводит позицию курсора в проценты внутри панели', () => {
  const rect = { left: 100, top: 50, width: 200, height: 100 };
  assert.deepEqual(glassSpot(150, 75, rect), { x: 25, y: 25 });
});

test('glassSpot ограничивает блик пределами панели и терпит пустой прямоугольник', () => {
  const rect = { left: 0, top: 0, width: 100, height: 50 };
  assert.deepEqual(glassSpot(-40, 90, rect), { x: 0, y: 100 });
  assert.deepEqual(glassSpot(200, -10, rect), { x: 100, y: 0 });
  assert.deepEqual(glassSpot(10, 10, { left: 0, top: 0, width: 0, height: 0 }), { x: 50, y: 0 });
});

test('initLiquidGlass ставит --mx и --my на ближайшую стеклянную панель', () => {
  const listeners = {};
  const calls = [];
  const panel = {
    isConnected: true,
    style: { setProperty: (name, value) => calls.push([name, value]) },
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 200, height: 100 }),
  };
  const child = { closest: (selector) => (selector.includes('.panel') ? panel : null) };
  const doc = {
    defaultView: { requestAnimationFrame: (fn) => { fn(); return 1; } },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };

  assert.equal(initLiquidGlass(doc), true);
  listeners.pointermove({ target: child, clientX: 150, clientY: 75 });
  assert.deepEqual(calls, [['--mx', '25%'], ['--my', '25%']]);
});

test('initLiquidGlass игнорирует клики вне панелей и отсутствие документа', () => {
  assert.equal(initLiquidGlass(null), false);

  let handler = null;
  const doc = {
    defaultView: { requestAnimationFrame: () => { throw new Error('не должен вызываться'); } },
    addEventListener: (type, fn) => { handler = fn; },
  };
  assert.equal(initLiquidGlass(doc), true);
  handler({ target: { closest: () => null }, clientX: 10, clientY: 10 });
  handler({ target: null, clientX: 10, clientY: 10 });
});
