(function () {
  'use strict';

  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- Scroll reveal ---------- */
  var revealEls = document.querySelectorAll('[data-reveal]');
  if ('IntersectionObserver' in window && !reduceMotion) {
    var revealObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-in');
          revealObserver.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    revealEls.forEach(function (el) { revealObserver.observe(el); });
  } else {
    revealEls.forEach(function (el) { el.classList.add('is-in'); });
  }

  /* ---------- Steps rail progress ---------- */
  var steps = document.querySelector('[data-steps]');
  if (steps) {
    if ('IntersectionObserver' in window && !reduceMotion) {
      var stepsObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            steps.classList.add('is-in');
            stepsObserver.disconnect();
          }
        });
      }, { threshold: 0.25 });
      stepsObserver.observe(steps);
    } else {
      steps.classList.add('is-in');
    }
  }

  /* ---------- Routing map ---------- */
  var map = document.getElementById('rm-map');
  if (map) {
    var nodes = Array.prototype.slice.call(map.querySelectorAll('.rm-node'));
    var lanes = Array.prototype.slice.call(map.querySelectorAll('.rm-lane'));
    var slugEl = document.getElementById('rm-slug');
    var portEl = document.getElementById('rm-port');
    var epsEl = document.getElementById('rm-eps');
    var current = 0;
    var timer = null;
    var interacted = false;

    function selectNode(index) {
      if (index === current) return;
      current = index;
      nodes.forEach(function (node, i) {
        var on = i === index;
        node.classList.toggle('is-active', on);
        node.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      lanes.forEach(function (lane, i) {
        lane.classList.toggle('is-on', i === index);
      });
      var node = nodes[index];
      slugEl.textContent = node.getAttribute('data-slug');
      portEl.textContent = node.getAttribute('data-port');
      epsEl.textContent = '';
      node.getAttribute('data-eps').split(',').forEach(function (ep) {
        var s = document.createElement('span');
        s.textContent = ep;
        epsEl.appendChild(s);
      });
    }

    function stopAuto() {
      if (timer) { clearInterval(timer); timer = null; }
    }

    function startAuto() {
      if (interacted || reduceMotion) return;
      stopAuto();
      timer = setInterval(function () {
        selectNode((current + 1) % nodes.length);
      }, 3200);
    }

    nodes.forEach(function (node) {
      node.addEventListener('click', function () {
        interacted = true;
        stopAuto();
        selectNode(parseInt(node.getAttribute('data-i'), 10));
      });
      node.addEventListener('focus', function () {
        interacted = true;
        stopAuto();
        selectNode(parseInt(node.getAttribute('data-i'), 10));
      });
    });
    map.addEventListener('keydown', function () {
      interacted = true;
      stopAuto();
    });
    var panel = document.getElementById('rm-panel');
    if (panel) {
      panel.addEventListener('mouseenter', stopAuto);
      panel.addEventListener('mouseleave', startAuto);
      panel.addEventListener('focusin', function () { interacted = true; stopAuto(); });
    }
    startAuto();
  }

  /* ---------- Bento spotlight ---------- */
  if (!reduceMotion) {
    document.querySelectorAll('.panel[data-tilt]').forEach(function (card) {
      card.addEventListener('pointermove', function (ev) {
        var r = card.getBoundingClientRect();
        card.style.setProperty('--my', (ev.clientX - r.left) + 'px');
        card.style.setProperty('--mx', (ev.clientY - r.top) + 'px');
      });
    });
  }

  /* ---------- Proxy mode switch ---------- */
  var segBtns = document.querySelectorAll('.seg-btn[data-proxy-mode]');
  segBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var mode = btn.getAttribute('data-proxy-mode');
      segBtns.forEach(function (b) {
        var on = b === btn;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      document.querySelectorAll('[data-proxy-panel]').forEach(function (p) {
        p.hidden = p.getAttribute('data-proxy-panel') !== mode;
      });
    });
  });

  /* ---------- New-year toggle ---------- */
  var nyCard = document.getElementById('ny-card');
  var nyToggle = document.getElementById('ny-toggle');
  if (nyCard && nyToggle) {
    nyToggle.addEventListener('click', function () {
      var on = !nyCard.classList.contains('is-ny');
      nyCard.classList.toggle('is-ny', on);
      nyToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      nyToggle.textContent = on ? 'Выключить снег' : 'Включить снег';
    });
  }

  /* ---------- Screenshot gallery ---------- */
  var gallery = document.querySelector('[data-gallery]');
  if (gallery) {
    var tabs = Array.prototype.slice.call(gallery.querySelectorAll('[role="tab"]'));
    var panels = tabs.map(function (t) { return document.getElementById(t.getAttribute('aria-controls')); });
    var caps = Array.prototype.slice.call(gallery.querySelectorAll('.g-cap'));
    var DURATION = 5000;
    var active = 0;
    var remaining = DURATION;
    var startedAt = 0;
    var autoTimer = null;
    var paused = false;
    var inView = true;
    var hovering = false;
    var focused = false;

    function showPanel(index, focusTab) {
      active = (index + tabs.length) % tabs.length;
      tabs.forEach(function (tab, i) {
        var on = i === active;
        tab.classList.remove('is-active');
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.setAttribute('tabindex', on ? '0' : '-1');
        if (on) {
          void tab.offsetWidth; // restart progress bar animation
          tab.classList.add('is-active');
        }
        panels[i].hidden = !on;
        if (on) {
          panels[i].classList.remove('is-enter');
          void panels[i].offsetWidth;
          panels[i].classList.add('is-enter');
        }
      });
      caps.forEach(function (cap, i) {
        var on = i === active;
        cap.hidden = !on;
        cap.classList.toggle('is-active', on);
      });
      if (focusTab) tabs[active].focus();
      remaining = DURATION;
      startedAt = 0;
      schedule();
    }

    function clearAuto() {
      if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
    }

    function pauseTimer() {
      clearAuto();
      if (startedAt) {
        remaining = Math.max(remaining - (Date.now() - startedAt), 0);
        startedAt = 0;
      }
    }

    function schedule() {
      clearAuto();
      if (reduceMotion) return;
      if (paused || hovering || focused || !inView) {
        // Pausing for any reason must bank the elapsed time, otherwise the
        // countdown restarts in full after every hover/focus/scroll pause.
        pauseTimer();
        gallery.classList.add('is-paused');
        return;
      }
      gallery.classList.remove('is-paused');
      if (!startedAt) startedAt = Date.now();
      autoTimer = setTimeout(function () {
        startedAt = 0;
        showPanel(active + 1, false);
      }, Math.max(remaining, 100));
    }

    function hold() {
      if (!paused) return;
      pauseTimer();
      gallery.classList.add('is-paused');
    }

    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () {
        remaining = DURATION;
        showPanel(i, false);
      });
      tab.addEventListener('keydown', function (ev) {
        var next = null;
        if (ev.key === 'ArrowRight') next = active + 1;
        else if (ev.key === 'ArrowLeft') next = active - 1;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = tabs.length - 1;
        if (next !== null) {
          ev.preventDefault();
          remaining = DURATION;
          showPanel(next, true);
        }
      });
    });

    gallery.addEventListener('mouseenter', function () { hovering = true; schedule(); });
    gallery.addEventListener('mouseleave', function () { hovering = false; schedule(); });
    gallery.addEventListener('focusin', function () { focused = true; schedule(); });
    gallery.addEventListener('focusout', function () {
      focused = gallery.contains(document.activeElement);
      schedule();
      if (!focused) {
        focused = false;
        schedule();
      }
    });

    if ('IntersectionObserver' in window) {
      var gObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          inView = entry.isIntersecting;
          schedule();
        });
      }, { threshold: 0.25 });
      gObserver.observe(gallery);
    }

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        paused = true;
        hold();
      } else {
        paused = false;
        schedule();
      }
    });

    schedule();
  }

  /* ---------- Copy SHA-256 ---------- */
  var copyBtn = document.getElementById('copy-sha');
  if (copyBtn) {
    var resetTimer = null;
    copyBtn.addEventListener('click', function () {
      var value = copyBtn.getAttribute('data-copy') || '';
      var done = function (ok) {
        copyBtn.textContent = ok ? 'Скопировано' : 'Выделите хеш вручную';
        copyBtn.classList.toggle('is-done', ok);
        clearTimeout(resetTimer);
        resetTimer = setTimeout(function () {
          copyBtn.textContent = 'Скопировать';
          copyBtn.classList.remove('is-done');
        }, 1800);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(fallbackCopy(value)); });
      } else {
        done(fallbackCopy(value));
      }
    });
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }
})();
