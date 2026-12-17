'use strict';
// Растеризует assets/logo.svg в PNG/ICO для интерфейса, окна и сборки Windows.
// Запуск: npm run icon  (эквивалент: electron scripts/render-icons.js)
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, nativeImage } = require('electron');

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

const ROOT = path.join(__dirname, '..');
const SOURCE_SVG = path.join(ROOT, 'assets', 'logo.svg');
const ANIMATED_SVG = path.join(ROOT, 'assets', 'logo-animated.svg');
const TMP_PAGE = path.join(ROOT, 'scripts', '.render-page.tmp.html');
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const MASTER_SIZE = 512;

function buildIco(frames) {
  // PNG-сжатые кадры ICO (поддерживаются Windows Vista+ и electron-builder).
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const entries = [];
  let offset = 6 + 16 * frames.length;
  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

function renderMaster(svg) {
  return new Promise((resolve, reject) => {
    const html =
      '<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}' +
      `svg{display:block;width:${MASTER_SIZE}px;height:${MASTER_SIZE}px}</style></head><body>${svg}</body></html>`;
    fs.writeFileSync(TMP_PAGE, html, 'utf8');
    let lastPng = null;
    let lastSize = null;
    const win = new BrowserWindow({
      width: MASTER_SIZE,
      height: MASTER_SIZE,
      useContentSize: true,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      show: false,
      webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    let done = false;
    const finish = (err, png) => {
      if (done) return;
      done = true;
      try { win.destroy(); } catch {}
      try { fs.unlinkSync(TMP_PAGE); } catch {}
      if (err) reject(err);
      else resolve(png);
    };
    win.webContents.on('paint', (_event, _dirty, image) => {
      try {
        lastPng = image.toPNG();
        lastSize = image.getSize();
      } catch {}
    });
    win.webContents.once('did-fail-load', (_e, code, desc) => finish(new Error(`load failed ${code} ${desc}`)));
    win.loadURL(pathToFileURL(TMP_PAGE).href).then(() => {
      let waited = 0;
      const timer = setInterval(() => {
        waited += 100;
        if (lastPng && waited >= 600) {
          clearInterval(timer);
          if (lastSize.width !== MASTER_SIZE || lastSize.height !== MASTER_SIZE) {
            return finish(new Error(`size mismatch wanted ${MASTER_SIZE}, got ${lastSize.width}x${lastSize.height}`));
          }
          finish(null, lastPng);
        } else if (waited > 8000) {
          clearInterval(timer);
          finish(new Error('timed out waiting for paint'));
        }
      }, 100);
    }).catch((err) => finish(err));
  });
}

app.whenReady().then(async () => {
  const svg = fs.readFileSync(SOURCE_SVG, 'utf8');
  const master = await renderMaster(svg);
  const masterImage = nativeImage.createFromBuffer(master);
  const frames = SIZES.map((size) => ({
    size,
    png: size === MASTER_SIZE ? master : masterImage.resize({ width: size, height: size, quality: 'best' }).toPNG(),
  }));
  const pngOf = (size) => frames.find((f) => f.size === size).png;
  const ico = buildIco(frames.filter((f) => f.size <= 256));

  fs.mkdirSync(path.join(ROOT, 'src', 'renderer', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'build'), { recursive: true });
  fs.copyFileSync(SOURCE_SVG, path.join(ROOT, 'src', 'renderer', 'assets', 'logo.svg'));
  // Анимированный логотип для шапки интерфейса не растеризуется: он копируется как есть.
  fs.copyFileSync(ANIMATED_SVG, path.join(ROOT, 'src', 'renderer', 'assets', 'logo-animated.svg'));
  fs.writeFileSync(path.join(ROOT, 'src', 'renderer', 'assets', 'icon.png'), pngOf(256));
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.png'), pngOf(256));
  fs.writeFileSync(path.join(ROOT, 'build', 'icon.ico'), ico);
  fs.writeFileSync(path.join(ROOT, 'assets', 'logo-512.png'), pngOf(512));
  console.log('icons rendered:', frames.map((f) => f.size).join(', '), '| ico', ico.length, 'bytes');
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
