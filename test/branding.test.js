'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function readPngSize(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'должна быть сигнатура PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('branding: логотип и иконки присутствуют и валидны', () => {
  const svg = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'assets', 'logo.svg'), 'utf8');
  assert.match(svg, /<svg[^>]*viewBox="0 0 512 512"/);
  assert.equal(readPngSize(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'assets', 'icon.png'))).width, 256);
  assert.equal(readPngSize(fs.readFileSync(path.join(ROOT, 'build', 'icon.png'))).width, 256);
  assert.equal(readPngSize(fs.readFileSync(path.join(ROOT, 'assets', 'logo-512.png'))).width, 512);

  const ico = fs.readFileSync(path.join(ROOT, 'build', 'icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'резервное поле ICO');
  assert.equal(ico.readUInt16LE(2), 1, 'тип ICO — иконка');
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 5, 'в ICO должно быть несколько размеров');
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16;
    const w = ico[entry] === 0 ? 256 : ico[entry];
    sizes.push(w);
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico.subarray(offset, offset + 8).toString('hex'), '89504e470d0a1a0a', 'кадр ICO должен быть PNG');
  }
  assert.ok(sizes.includes(16) && sizes.includes(32) && sizes.includes(256), 'размеры 16/32/256 в ICO');
});

test('branding: анимированный логотип встроен в шапку интерфейса', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<span class="brand-mark"[^>]*>\s*<img src="assets\/logo-animated\.svg"[^>]*width="40" height="40"/);
});

test('branding: анимированный логотип перенесён в интерфейс и совпадает с assets/logo-animated.svg', () => {
  const source = fs.readFileSync(path.join(ROOT, 'assets', 'logo-animated.svg'), 'utf8');
  const renderer = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'assets', 'logo-animated.svg'), 'utf8');
  assert.equal(renderer, source, 'копия в рендерере должна совпадать с мастер-файлом');
  assert.match(renderer, /<svg[^>]*viewBox="0 0 512 512"/);
  assert.match(renderer, /@keyframes\s+[\w-]+\s*\{/);
  assert.match(renderer, /animation\s*:/);
  assert.match(renderer, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'render-icons.js'), 'utf8');
  assert.match(script, /logo-animated\.svg/);
  assert.match(script, /renderer', 'assets', 'logo-animated\.svg'/);
});

test('branding: package.json и окно используют иконку приложения', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.win.icon, 'build/icon.ico');
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /ICON_FILE = path\.join\(__dirname, '\.\.', 'renderer', 'assets', 'icon\.png'\)/);
  assert.match(main, /icon: ICON_FILE/);
});
