/*
 * PARADOX — bootstrapping, input, HUD and game flow
 *
 * Glue between the pure engine, the canvas renderer, the WebAudio synth and the
 * DOM. The loop is a plain requestAnimationFrame: engine.update() emits events,
 * those drive sound + particles + overlays, then the renderer and HUD catch up.
 */
(function () {
  'use strict';

  const Engine = window.ParadoxEngine;
  const AudioKit = window.ParadoxAudio;
  const RenderKit = window.ParadoxRender;

  const STORE_BEST = 'paradox.best';
  const RESTART_LOCK_MS = 450; // brief guard so mashing rewind on death can't skip the results screen

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'),
    canvas: $('board'),
    score: $('score'),
    best: $('best'),
    bestLine: $('best-line'),
    comboValue: $('combo-value'),
    comboMeter: $('combo-meter'),
    comboFill: $('combo-fill'),
    overdrive: $('overdrive'),
    overdriveFill: $('overdrive-fill'),
    pips: $('pips'),
    level: $('level'),
    btnMute: $('btn-mute'),
    btnPause: $('btn-pause'),
    btnStart: $('btn-start'),
    btnResume: $('btn-resume'),
    btnAgain: $('btn-again'),
    btnTouchRewind: $('btn-touch-rewind'),
    overlayStart: $('overlay-start'),
    overlayPause: $('overlay-pause'),
    overlayOver: $('overlay-over'),
    overCard: $('over-card'),
    overEyebrow: $('over-eyebrow'),
    overTitle: $('over-title'),
    finalScore: $('final-score'),
    finalBest: $('final-best'),
    statFruits: $('stat-fruits'),
    statCombo: $('stat-combo'),
    statRewinds: $('stat-rewinds'),
    statTime: $('stat-time'),
    bannerDying: $('banner-dying'),
    bannerRewind: $('banner-rewind'),
    dyingText: $('dying-text'),
    dyingFill: $('dying-fill'),
  };

  const ICON = {
    soundOn:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19.2 5.8a8.6 8.6 0 0 1 0 12.4"/></svg>',
    soundOff:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M17 9.5l4.5 5M21.5 9.5l-4.5 5"/></svg>',
    pause:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l11-6.8a.8.8 0 0 0 0-1.4l-11-6.8A.8.8 0 0 0 8 5.2z"/></svg>',
  };

  // ------------------------------------------------------------- instances
  const state = Engine.createState();
  const renderer = RenderKit.createRenderer(el.canvas);
  const audio = AudioKit.createAudio();

  let best = loadBest();
  let gameOverAt = -Infinity;
  let hasTouch = false;

  // Last values pushed to the DOM, so the per-frame sync only touches what changed.
  const prev = {
    status: '',
    scoreText: null,
    bestText: null,
    combo: -1,
    rewinds: -1,
    level: -1,
    overdrive: false,
    beating: false,
    dyingText: '',
    dyingWidth: '',
    comboWidth: '',
    overdriveWidth: '',
    pauseIcon: '',
    pauseDisabled: null,
  };

  const pipEls = [];
  for (let i = 0; i < Engine.MAX_REWINDS; i++) {
    const pip = document.createElement('span');
    pip.className = 'pip';
    el.pips.appendChild(pip);
    pipEls.push(pip);
  }

  // ---------------------------------------------------------------- helpers
  function fmt(n) {
    return Math.max(0, Math.round(n)).toLocaleString('en-US');
  }

  function fmtTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function loadBest() {
    try {
      const v = parseInt(window.localStorage.getItem(STORE_BEST) || '0', 10);
      return Number.isFinite(v) && v > 0 ? v : 0;
    } catch (e) {
      return 0;
    }
  }

  function saveBest(v) {
    try {
      window.localStorage.setItem(STORE_BEST, String(v));
    } catch (e) {
      /* storage unavailable: best score just won't persist */
    }
  }

  function blurActive() {
    const a = document.activeElement;
    if (a && a !== document.body && typeof a.blur === 'function') a.blur();
  }

  function pop(node) {
    node.classList.remove('pop');
    void node.offsetWidth; // restart the CSS animation
    node.classList.add('pop');
  }

  const timers = new WeakMap();
  function flashClass(node, cls, ms) {
    for (const c of ['gain', 'spend', 'denied']) node.classList.remove(c);
    void node.offsetWidth;
    node.classList.add(cls);
    clearTimeout(timers.get(node));
    timers.set(
      node,
      setTimeout(() => node.classList.remove(cls), ms || 520)
    );
  }

  function markPressed(node) {
    node.classList.add('pressed');
    clearTimeout(timers.get(node));
    timers.set(
      node,
      setTimeout(() => node.classList.remove('pressed'), 140)
    );
  }

  // ------------------------------------------------------------- game flow
  function startRun() {
    audio.ensure();
    audio.play('start');
    gameOverAt = -Infinity;
    Engine.startGame(state);
    renderer.reset();
    prev.status = ''; // force the HUD/overlays to resync from scratch
    prev.scoreText = null;
    prev.combo = -1;
    prev.rewinds = -1;
    prev.level = -1;
    prev.dyingText = '';
    blurActive();
    syncUI();
  }

  function tryRewind() {
    const events = Engine.beginRewind(state);
    if (events) {
      handleEvents(events);
      syncUI();
      return true;
    }
    if (state.status === 'playing' || state.status === 'dying') {
      // Not allowed: no charges, or the timeline has no frame to return to yet.
      audio.play('denied');
      flashClass(el.pips, 'denied', 420);
      const h = state.snake[0];
      renderer.labelAt(h.x, h.y, state.rewindsLeft > 0 ? 'NOT YET' : 'NO REWIND LEFT', '#ff8fa3', 16);
    }
    return false;
  }

  function togglePause() {
    if (state.status === 'playing') {
      Engine.pause(state);
      audio.play('pause');
      blurActive();
      syncUI();
    } else if (state.status === 'paused') {
      Engine.resume(state);
      audio.play('resume');
      blurActive();
      syncUI();
    }
  }

  function onSpace() {
    switch (state.status) {
      case 'ready':
        startRun();
        break;
      case 'playing':
      case 'dying':
        tryRewind();
        break;
      case 'paused':
        togglePause();
        break;
      case 'gameover':
        if (performance.now() - gameOverAt > RESTART_LOCK_MS) startRun();
        break;
      default:
        break;
    }
  }

  function onEnter() {
    switch (state.status) {
      case 'ready':
        startRun();
        break;
      case 'playing':
      case 'paused':
        togglePause();
        break;
      case 'gameover':
        if (performance.now() - gameOverAt > RESTART_LOCK_MS) startRun();
        break;
      default:
        break;
    }
  }

  function toggleMute() {
    audio.toggleMute();
    syncButtons();
  }

  function onGameOver() {
    gameOverAt = performance.now();
    const isBest = state.score > best;
    if (isBest) {
      best = state.score;
      saveBest(best);
    }
    el.overCard.classList.toggle('is-best', isBest);
    el.overEyebrow.textContent = isBest ? 'New high score' : 'Signal lost';
    el.overTitle.textContent = isBest ? 'NEW BEST!' : 'GAME OVER';
    el.finalScore.textContent = fmt(state.score);
    el.finalBest.textContent = isBest ? 'Personal best' : `Best ${fmt(best)}`;
    el.statFruits.textContent = String(state.fruitsEaten);
    el.statCombo.textContent = '×' + state.maxCombo;
    el.statRewinds.textContent = String(state.rewindsUsed);
    el.statTime.textContent = fmtTime(state.timeMs);
    audio.play('gameover');
    if (isBest && state.score > 0) {
      renderer.celebrate();
      audio.play('best');
    }
  }

  /** Route engine events to sound, particles and the game-over bookkeeping. */
  function handleEvents(events) {
    for (const e of events) {
      if (e.type === 'levelup') {
        const h = state.snake[0];
        renderer.handleEvent(e);
        renderer.labelAt(h.x, h.y - 1.3, 'SPEED UP', '#9be7ff', 16);
        audio.play('levelup');
        continue;
      }
      renderer.handleEvent(e);
      switch (e.type) {
        case 'eat':
          audio.play('eat', { combo: e.combo, overdrive: e.overdrive });
          break;
        case 'spawn':
          audio.play('spawn', { kind: e.kind });
          break;
        case 'shard':
          audio.play('shard', { charged: e.charged });
          break;
        case 'orb':
          audio.play('orb');
          break;
        case 'die':
          audio.play('die');
          break;
        case 'rewind-start':
          audio.play('rewind', { durationMs: e.durationMs });
          break;
        case 'rewind-done':
          audio.play('rewind-done');
          break;
        case 'overdrive-end':
          audio.play('overdrive-end');
          break;
        case 'gameover':
          onGameOver();
          break;
        default:
          break;
      }
    }
  }

  // -------------------------------------------------------------------- hud
  function syncButtons() {
    el.btnMute.innerHTML = audio.muted ? ICON.soundOff : ICON.soundOn;
    el.btnMute.setAttribute('aria-pressed', String(audio.muted));
    el.btnMute.setAttribute('aria-label', audio.muted ? 'Unmute sound' : 'Mute sound');
    el.btnMute.title = audio.muted ? 'Unmute (M)' : 'Mute (M)';

    const icon = state.status === 'paused' ? ICON.play : ICON.pause;
    if (prev.pauseIcon !== icon) {
      el.btnPause.innerHTML = icon;
      prev.pauseIcon = icon;
    }
    const canPause = state.status === 'playing' || state.status === 'paused';
    if (prev.pauseDisabled !== !canPause) {
      el.btnPause.disabled = !canPause;
      prev.pauseDisabled = !canPause;
    }
    el.btnPause.setAttribute('aria-label', state.status === 'paused' ? 'Resume' : 'Pause');
    el.btnPause.title = state.status === 'paused' ? 'Resume (P)' : 'Pause (P)';
  }

  function syncUI() {
    const s = state;

    if (s.status !== prev.status) {
      prev.status = s.status;
      el.app.dataset.status = s.status;
      el.overlayStart.hidden = s.status !== 'ready';
      el.overlayPause.hidden = s.status !== 'paused';
      el.overlayOver.hidden = s.status !== 'gameover';
      el.bannerDying.hidden = s.status !== 'dying';
      el.bannerRewind.hidden = s.status !== 'rewinding';
      syncButtons();
    }

    // score + live best
    const scoreText = fmt(s.score);
    if (scoreText !== prev.scoreText) {
      el.score.textContent = scoreText;
      if (prev.scoreText !== null) pop(el.score);
      prev.scoreText = scoreText;
    }
    const beating = s.score > best && s.score > 0;
    const bestText = fmt(Math.max(best, s.score));
    if (bestText !== prev.bestText) {
      el.best.textContent = bestText;
      prev.bestText = bestText;
    }
    if (beating !== prev.beating) {
      el.bestLine.classList.toggle('live', beating);
      prev.beating = beating;
    }

    // combo meter
    if (s.combo !== prev.combo) {
      if (prev.combo !== -1 && s.combo > prev.combo && s.combo > 1) pop(el.comboValue);
      el.comboValue.textContent = '×' + s.combo;
      el.comboValue.dataset.tier = String(s.combo);
      el.comboMeter.dataset.tier = String(s.combo);
      prev.combo = s.combo;
    }
    const comboWidth = ((Math.max(0, Math.min(1, s.comboMsLeft / Engine.COMBO_WINDOW_MS)) * 100).toFixed(1)) + '%';
    if (comboWidth !== prev.comboWidth) {
      el.comboFill.style.width = comboWidth;
      prev.comboWidth = comboWidth;
    }

    // overdrive
    const od = s.overdriveMsLeft > 0;
    if (od !== prev.overdrive) {
      el.overdrive.classList.toggle('active', od);
      prev.overdrive = od;
    }
    if (od) {
      const odWidth = ((Math.max(0, Math.min(1, s.overdriveMsLeft / Engine.OVERDRIVE_MS)) * 100).toFixed(1)) + '%';
      if (odWidth !== prev.overdriveWidth) {
        el.overdriveFill.style.width = odWidth;
        prev.overdriveWidth = odWidth;
      }
    }

    // rewind charges
    if (s.rewindsLeft !== prev.rewinds) {
      const gained = prev.rewinds >= 0 && s.rewindsLeft > prev.rewinds;
      const spent = prev.rewinds >= 0 && s.rewindsLeft < prev.rewinds;
      for (let i = 0; i < pipEls.length; i++) pipEls[i].classList.toggle('on', i < s.rewindsLeft);
      if (gained) flashClass(el.pips, 'gain');
      else if (spent) flashClass(el.pips, 'spend');
      prev.rewinds = s.rewindsLeft;
    }

    // speed level
    if (s.level !== prev.level) {
      el.level.textContent = String(s.level);
      if (prev.level !== -1) pop(el.level);
      prev.level = s.level;
    }

    // slow-motion death window banner
    if (s.status === 'dying') {
      const text =
        s.rewindsLeft > 0
          ? `${hasTouch ? 'Tap ⟲ REWIND' : 'Press SPACE to rewind'} · ${s.rewindsLeft} left`
          : 'No rewind charges left…';
      if (text !== prev.dyingText) {
        el.dyingText.textContent = text;
        prev.dyingText = text;
      }
      const dyingWidth = ((Math.max(0, s.dyingMsLeft) / Engine.DYING_MS) * 100).toFixed(1) + '%';
      if (dyingWidth !== prev.dyingWidth) {
        el.dyingFill.style.width = dyingWidth;
        prev.dyingWidth = dyingWidth;
      }
    }
  }

  // ------------------------------------------------------------------ input
  const KEY_DIRS = {
    ArrowUp: 'up',
    KeyW: 'up',
    ArrowDown: 'down',
    KeyS: 'down',
    ArrowLeft: 'left',
    KeyA: 'left',
    ArrowRight: 'right',
    KeyD: 'right',
  };

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    audio.ensure();

    const dir = KEY_DIRS[e.code];
    if (dir) {
      if (state.status === 'playing') {
        e.preventDefault();
        Engine.queueDir(state, dir);
      }
      return;
    }
    if (e.repeat) return;

    switch (e.code) {
      case 'Space':
        e.preventDefault();
        onSpace();
        break;
      case 'Enter':
      case 'NumpadEnter':
        e.preventDefault();
        onEnter();
        break;
      case 'KeyR':
        if (state.status === 'playing' || state.status === 'dying') tryRewind();
        else if (state.status === 'gameover' && performance.now() - gameOverAt > RESTART_LOCK_MS) startRun();
        break;
      case 'KeyP':
      case 'Escape':
        e.preventDefault();
        togglePause();
        break;
      case 'KeyM':
        toggleMute();
        break;
      default:
        break;
    }
  });

  el.btnStart.addEventListener('click', () => {
    audio.ensure();
    startRun();
  });
  el.btnAgain.addEventListener('click', () => {
    audio.ensure();
    startRun();
  });
  el.btnResume.addEventListener('click', togglePause);
  el.btnPause.addEventListener('click', togglePause);
  el.btnMute.addEventListener('click', toggleMute);

  // on-screen controls (touch devices / small screens)
  document.querySelectorAll('[data-dir]').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      audio.ensure();
      markPressed(btn);
      const dir = btn.dataset.dir;
      if (state.status === 'ready') {
        startRun();
        Engine.queueDir(state, dir);
      } else if (state.status === 'playing') {
        Engine.queueDir(state, dir);
      }
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  el.btnTouchRewind.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.ensure();
    markPressed(el.btnTouchRewind);
    if (state.status === 'ready') startRun();
    else if (state.status === 'gameover') {
      if (performance.now() - gameOverAt > RESTART_LOCK_MS) startRun();
    } else tryRewind();
  });

  // swipe on the board -> direction
  let swipe = null;
  el.canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    swipe = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try {
      el.canvas.setPointerCapture(e.pointerId);
    } catch (err) {
      /* not fatal */
    }
  });
  el.canvas.addEventListener('pointerup', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    swipe = null;
    if (Math.hypot(dx, dy) < 22) return;
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
    if (state.status === 'playing') Engine.queueDir(state, dir);
  });
  el.canvas.addEventListener('pointercancel', () => {
    swipe = null;
  });

  // Layout modes are driven by the measured cabinet width (styles.css keys off these flags),
  // so the HUD adapts to the space it actually has — including short landscape phones.
  function syncLayoutMode() {
    const w = el.app.clientWidth;
    el.app.toggleAttribute('data-compact', w <= 620);
    el.app.toggleAttribute('data-tiny', w <= 420);
    el.app.toggleAttribute('data-tight', w <= 340);
  }
  if (window.ResizeObserver) new ResizeObserver(syncLayoutMode).observe(el.app);
  window.addEventListener('resize', syncLayoutMode);
  syncLayoutMode();

  // touch affordances: show the on-screen pad for coarse pointers, or as soon as a touch happens
  const coarseMQ = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
  function setTouch(on) {
    hasTouch = !!on;
    document.body.classList.toggle('has-touch', hasTouch);
  }
  setTouch((coarseMQ && coarseMQ.matches) || /[?&]touch=1\b/.test(window.location.search));
  window.addEventListener(
    'touchstart',
    () => {
      if (!hasTouch) setTouch(true);
    },
    { passive: true }
  );

  // auto-pause when the player looks away
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.status === 'playing') Engine.pause(state);
  });
  window.addEventListener('blur', () => {
    if (state.status === 'playing') Engine.pause(state);
  });

  // -------------------------------------------------------------- main loop
  let lastFrame = performance.now();
  function frame(now) {
    const dt = Math.min(Math.max(0, now - lastFrame), 100);
    lastFrame = now;
    const events = Engine.update(state, dt);
    if (events.length) handleEvents(events);
    renderer.draw(state, now, dt);
    syncUI();
    window.requestAnimationFrame(frame);
  }

  // one-shot class cleanup after pop/flash animations
  [el.score, el.comboValue, el.level].forEach((node) => {
    node.addEventListener('animationend', () => node.classList.remove('pop'));
  });
  el.pips.addEventListener('animationend', (ev) => {
    if (ev.target === el.pips) el.pips.classList.remove('gain', 'spend', 'denied');
  });

  syncButtons();
  syncUI();
  window.requestAnimationFrame(frame);

  // Small debug surface for tests and tinkering in the console.
  window.__paradox = {
    engine: Engine,
    state,
    renderer,
    audio,
    start: startRun,
    rewind: tryRewind,
    pause: togglePause,
    get best() {
      return best;
    },
  };
})();
