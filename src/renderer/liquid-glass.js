(function attachLiquidGlass(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }
  root.TokenRouterLiquidGlass = api;
  if (typeof document === 'undefined') return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => api.initLiquidGlass());
  } else {
    api.initLiquidGlass();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildLiquidGlass() {
  'use strict';

  const GLASS_SELECTOR = [
    '.rail',
    '.panel',
    '.mode-card',
    '.notice',
    '.confirm-dialog',
    '.btn-primary',
    '.btn-ghost',
    '.btn-danger',
    '.theme-toggle',
    '.chip',
  ].join(', ');

  /**
   * Position of the pointer inside a glass surface, as percentages clamped to
   * its bounds. Drives the specular highlight through --mx / --my.
   */
  function glassSpot(x, y, rect) {
    const width = rect && rect.width > 0 ? rect.width : 0;
    const height = rect && rect.height > 0 ? rect.height : 0;
    if (!width || !height) return { x: 50, y: 0 };
    const px = ((x - rect.left) / width) * 100;
    const py = ((y - rect.top) / height) * 100;
    const clamp = (v) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
    return { x: clamp(px), y: clamp(py) };
  }

  /**
   * Tracks pointer movement over glass surfaces and updates their glare
   * position at most once per animation frame. Returns false when there is
   * no document to attach to.
   */
  function initLiquidGlass(doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || typeof targetDoc.addEventListener !== 'function') return false;
    const view = targetDoc.defaultView || (typeof window !== 'undefined' ? window : null);
    let pending = null;
    let raf = 0;

    const apply = () => {
      raf = 0;
      if (!pending) return;
      const { target, x, y } = pending;
      pending = null;
      if (!target || !target.isConnected) return;
      const rect = target.getBoundingClientRect();
      const spot = glassSpot(x, y, rect);
      target.style.setProperty('--mx', spot.x + '%');
      target.style.setProperty('--my', spot.y + '%');
    };

    targetDoc.addEventListener(
      'pointermove',
      (event) => {
        const el = event.target;
        const target = el && typeof el.closest === 'function' ? el.closest(GLASS_SELECTOR) : null;
        if (!target) return;
        pending = { target, x: event.clientX, y: event.clientY };
        if (view && typeof view.requestAnimationFrame === 'function') {
          if (!raf) raf = view.requestAnimationFrame(apply);
        } else {
          apply();
        }
      },
      { passive: true }
    );
    return true;
  }

  return { glassSpot, initLiquidGlass, GLASS_SELECTOR };
});
