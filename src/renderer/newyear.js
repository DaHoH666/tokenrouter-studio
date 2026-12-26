'use strict';

/**
 * New Year theme, snow canvas and greeting badge. Extracted from app.js so
 * seasonal rendering does not live in the main screen controller.
 */
(function initNewYearModule(root) {
  function createNewYear({ els, storageKey, greeting }) {
    /* ---------- New Year theme & snow ---------- */

    const snow = {
      ctx: null,
      flakes: [],
      raf: 0,
      running: false,
      reduced: false,
      width: 0,
      height: 0,
      dpr: 1,
      lastTime: 0,
    };

    function prefersReducedMotion() {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }

    function snowCount() {
      const area = snow.width * snow.height;
      return Math.max(24, Math.min(90, Math.round(area / 22000)));
    }

    function resizeSnowCanvas() {
      const canvas = els.snowLayer;
      if (!canvas) return;
      const width = Math.max(1, window.innerWidth || 1);
      const height = Math.max(1, window.innerHeight || 1);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      snow.width = width;
      snow.height = height;
      snow.dpr = dpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      if (snow.ctx) snow.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function makeFlakes(count) {
      const flakes = [];
      for (let i = 0; i < count; i += 1) {
        flakes.push({
          x: Math.random() * snow.width,
          y: Math.random() * snow.height,
          r: 1 + Math.random() * 2.4,
          speed: 14 + Math.random() * 34,
          drift: 8 + Math.random() * 22,
          phase: Math.random() * Math.PI * 2,
          alpha: 0.3 + Math.random() * 0.45,
        });
      }
      snow.flakes = flakes;
    }

    function drawSnow() {
      const ctx = snow.ctx;
      if (!ctx) return;
      ctx.clearRect(0, 0, snow.width, snow.height);
      for (const flake of snow.flakes) {
        ctx.beginPath();
        ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 246, 221, ${flake.alpha})`;
        ctx.fill();
      }
    }

    function snowTick(time) {
      if (!snow.running) return;
      const elapsed = snow.lastTime ? (time - snow.lastTime) / 1000 : 0.016;
      const dt = Math.min(0.05, Math.max(0, elapsed));
      snow.lastTime = time;
      for (const flake of snow.flakes) {
        flake.y += flake.speed * dt;
        flake.phase += dt * 0.8;
        flake.x += Math.sin(flake.phase) * flake.drift * dt;
        if (flake.y - flake.r > snow.height) {
          flake.y = -flake.r * 2;
          flake.x = Math.random() * snow.width;
        }
        if (flake.x < -flake.r * 2) flake.x = snow.width + flake.r;
        else if (flake.x > snow.width + flake.r * 2) flake.x = -flake.r;
      }
      drawSnow();
      snow.raf = window.requestAnimationFrame(snowTick);
    }

    function stopSnow() {
      snow.running = false;
      if (snow.raf) {
        window.cancelAnimationFrame(snow.raf);
        snow.raf = 0;
      }
      if (snow.ctx) snow.ctx.clearRect(0, 0, snow.width, snow.height);
    }

    function startSnow() {
      const canvas = els.snowLayer;
      if (!canvas) return;
      if (!snow.ctx) snow.ctx = canvas.getContext('2d');
      stopSnow();
      resizeSnowCanvas();
      makeFlakes(snowCount());
      snow.reduced = prefersReducedMotion();
      if (snow.reduced) {
        // Reduced motion: draw one static frame instead of animating.
        drawSnow();
        return;
      }
      snow.running = true;
      snow.lastTime = 0;
      snow.raf = window.requestAnimationFrame(snowTick);
    }

    function applyNewYear(enabled, { persist = true } = {}) {
      const on = Boolean(enabled);
      document.documentElement.dataset.theme = on ? 'newyear' : '';
      if (els.newyearToggle) {
        els.newyearToggle.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      if (on) startSnow();
      else stopSnow();
      if (persist) {
        try {
          window.localStorage.setItem(storageKey, on ? '1' : '0');
        } catch {
          /* storage can be unavailable — the theme still works for this session */
        }
      }
    }

    function readNewYearPreference() {
      try {
        return window.localStorage.getItem(storageKey) === '1';
      } catch {
        return false;
      }
    }

    function updateNewYearGreeting() {
      if (!els.newyearBadge) return;
      const api = window.TokenRouterGreeting;
      const text = api && typeof api.newYearGreeting === 'function' ? api.newYearGreeting(new Date()) : '';
      els.newyearBadge.textContent = text;
      els.newyearBadge.hidden = !text;
    }

    let greetingTimer = 0;

    function scheduleGreetingRefresh() {
      const now = new Date();
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
      const delay = Math.max(1000, Math.min(nextMidnight.getTime() - now.getTime(), 2147483647));
      window.clearTimeout(greetingTimer);
      greetingTimer = window.setTimeout(() => {
        updateNewYearGreeting();
        scheduleGreetingRefresh();
      }, delay);
    }

    function initNewYear() {
      applyNewYear(readNewYearPreference(), { persist: false });
      updateNewYearGreeting();
      scheduleGreetingRefresh();

      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) updateNewYearGreeting();
      });

      window.addEventListener('resize', () => {
        if (document.documentElement.dataset.theme !== 'newyear') return;
        const keepRunning = snow.running;
        resizeSnowCanvas();
        makeFlakes(snowCount());
        if (snow.reduced || !keepRunning) drawSnow();
      });

      if (window.matchMedia) {
        const query = window.matchMedia('(prefers-reduced-motion: reduce)');
        const onChange = () => {
          if (document.documentElement.dataset.theme === 'newyear') startSnow();
        };
        if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
        else if (typeof query.addListener === 'function') query.addListener(onChange);
      }
    }

    return { apply: applyNewYear, init: initNewYear, updateGreeting: updateNewYearGreeting };
  }

  const api = { create: createNewYear };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.StudioNewYear = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null);
