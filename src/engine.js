/*
 * PARADOX — game engine
 *
 * Pure, DOM-free game logic. Loaded as `window.ParadoxEngine` in the browser and
 * `require()`d by the Node test suite, so the rules can be verified headlessly.
 *
 * Coordinate model: integer grid cells, `x` grows right, `y` grows down.
 * `state.snake[0]` is the head. Time that matters for gameplay is `state.timeMs`
 * (the "play clock"), which only advances while the game is being played, so a
 * rewind can literally move the clock backwards.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ParadoxEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ------------------------------------------------------------------ tuning
  const COLS = 24;
  const ROWS = 24;
  const START_LENGTH = 4;

  // Speed ramps with every fruit eaten, up to MAX_TPS.
  const BASE_TPS = 7; // grid steps per second
  const TPS_PER_FRUIT = 0.2;
  const MAX_TPS = 13;
  const FRUITS_FOR_MAX_SPEED = Math.ceil((MAX_TPS - BASE_TPS) / TPS_PER_FRUIT); // 30
  const FRUITS_PER_LEVEL = 4;

  // Scoring
  const FRUIT_SCORE = 10;
  const SHARD_SCORE = 20;
  const SHARD_SCORE_AT_MAX = 50; // consolation when the rewind bank is already full
  const ORB_SCORE = 15;
  const COMBO_CAP = 5;
  const COMBO_WINDOW_MS = 3200; // time to reach the next fruit and raise the multiplier

  // Overdrive (the magenta orb)
  const OVERDRIVE_MS = 6000;
  const OVERDRIVE_SPEED = 1.25;
  const OVERDRIVE_SCORE_MULT = 2;

  // Rewind (the headline twist)
  const MAX_REWINDS = 3;
  const START_REWINDS = 1;
  const REWIND_WINDOW_MS = 2600; // how far back a rewind can reach
  const REWIND_REPLAY_TPS = 30; // timeline frames replayed per second while scrubbing back
  const REWIND_MAX_MS = 800; // cap on the scrub-back animation
  const DYING_MS = 1500; // slow-motion "time fracture" window to rewind out of a crash

  // Timed pickups
  const SHARD_EVERY = 3; // a shard drops after every 3rd fruit
  const ORB_EVERY = 4; // an orb drops after every 4th fruit
  const SHARD_TTL_MS = 11000;
  const ORB_TTL_MS = 8000;

  // Safety rails
  const MAX_HISTORY = 200; // hard cap on rewind snapshots
  const HISTORY_MARGIN_MS = 250;
  const MAX_FRAME_MS = 100; // clamp for huge frame gaps
  const MAX_STEPS_PER_UPDATE = 6;
  const MAX_QUEUED_TURNS = 2;

  const DIRS = Object.freeze({
    up: Object.freeze({ x: 0, y: -1 }),
    down: Object.freeze({ x: 0, y: 1 }),
    left: Object.freeze({ x: -1, y: 0 }),
    right: Object.freeze({ x: 1, y: 0 }),
  });

  // ---------------------------------------------------------------- helpers
  function cloneCell(c) {
    return { x: c.x, y: c.y };
  }

  function cloneItem(it) {
    return it ? { x: it.x, y: it.y, ttlMs: it.ttlMs, ttlMax: it.ttlMax } : null;
  }

  function sameCell(a, b) {
    return !!a && !!b && a.x === b.x && a.y === b.y;
  }

  /** Pick a uniformly random cell that is not occupied by the snake or any pickup. */
  function pickFreeCell(state) {
    const taken = new Set();
    const key = (x, y) => y * state.cols + x;
    for (const c of state.snake) taken.add(key(c.x, c.y));
    if (state.food) taken.add(key(state.food.x, state.food.y));
    if (state.shard) taken.add(key(state.shard.x, state.shard.y));
    if (state.orb) taken.add(key(state.orb.x, state.orb.y));
    let free = state.cols * state.rows - taken.size;
    if (free <= 0) return null;
    let n = Math.floor(state.rng() * free);
    if (!(n >= 0) || n >= free) n = 0;
    for (let y = 0; y < state.rows; y++) {
      for (let x = 0; x < state.cols; x++) {
        if (taken.has(key(x, y))) continue;
        if (n === 0) return { x, y };
        n--;
      }
    }
    return null;
  }

  // ------------------------------------------------------------ state setup
  function createState(options) {
    const o = options || {};
    const state = {
      cols: o.cols || COLS,
      rows: o.rows || ROWS,
      rng: typeof o.rng === 'function' ? o.rng : Math.random,

      snake: [],
      dir: cloneCell(DIRS.right),
      queue: [],

      food: null,
      shard: null,
      orb: null,

      score: 0,
      fruitsEaten: 0,
      level: 1,
      combo: 1,
      comboMsLeft: 0,
      maxCombo: 1,
      overdriveMsLeft: 0,
      speedTps: BASE_TPS,
      rewindsLeft: START_REWINDS,
      rewindsUsed: 0,

      timeMs: 0, // play clock; rewinds move it backwards
      accumMs: 0, // frame time banked toward the next grid step
      status: 'ready', // ready | playing | paused | rewinding | dying | gameover
      deathCause: null,
      dyingMsLeft: 0,

      prevSnake: null, // snake before the latest step, used by the renderer to interpolate
      snapshots: [], // timeline frames for rewinding
      rewind: null, // { idx, fromIdx, targetIdx, tps } while scrubbing back
    };
    resetGame(state);
    return state;
  }

  function resetGame(state) {
    const cx = Math.floor(state.cols / 2);
    const cy = Math.floor(state.rows / 2);
    state.snake = [];
    for (let i = 0; i < START_LENGTH; i++) state.snake.push({ x: cx - i, y: cy });
    state.dir = cloneCell(DIRS.right);
    state.queue = [];

    state.food = null;
    state.shard = null;
    state.orb = null;

    state.score = 0;
    state.fruitsEaten = 0;
    state.level = 1;
    state.combo = 1;
    state.comboMsLeft = 0;
    state.maxCombo = 1;
    state.overdriveMsLeft = 0;
    state.speedTps = BASE_TPS;
    state.rewindsLeft = START_REWINDS;
    state.rewindsUsed = 0;

    state.timeMs = 0;
    state.accumMs = 0;
    state.status = 'ready';
    state.deathCause = null;
    state.dyingMsLeft = 0;
    state.prevSnake = null;
    state.snapshots = [];
    state.rewind = null;

    state.food = pickFreeCell(state);
    return state;
  }

  function startGame(state) {
    resetGame(state);
    state.status = 'playing';
    return state;
  }

  // -------------------------------------------------------------- snapshots
  function takeSnapshot(state) {
    return {
      timeMs: state.timeMs,
      snake: state.snake.map(cloneCell),
      dir: cloneCell(state.dir),
      queue: state.queue.map(cloneCell),
      food: cloneItem(state.food),
      shard: cloneItem(state.shard),
      orb: cloneItem(state.orb),
      score: state.score,
      fruitsEaten: state.fruitsEaten,
      level: state.level,
      combo: state.combo,
      comboMsLeft: state.comboMsLeft,
      maxCombo: state.maxCombo,
      overdriveMsLeft: state.overdriveMsLeft,
      speedTps: state.speedTps,
      rewindsLeft: state.rewindsLeft,
    };
  }

  function restoreSnapshot(state, snap) {
    state.snake = snap.snake.map(cloneCell);
    state.dir = cloneCell(snap.dir);
    state.queue = snap.queue.map(cloneCell);
    state.food = cloneItem(snap.food);
    state.shard = cloneItem(snap.shard);
    state.orb = cloneItem(snap.orb);
    state.score = snap.score;
    state.fruitsEaten = snap.fruitsEaten;
    state.level = snap.level;
    state.combo = snap.combo;
    state.comboMsLeft = snap.comboMsLeft;
    state.maxCombo = snap.maxCombo;
    state.overdriveMsLeft = snap.overdriveMsLeft;
    state.speedTps = snap.speedTps;
    state.rewindsLeft = snap.rewindsLeft;
    state.timeMs = snap.timeMs;
  }

  /** Drop timeline frames that fell out of the rewind window (or exceed the hard cap). */
  function pruneHistory(state) {
    const snaps = state.snapshots;
    while (
      snaps.length > 1 &&
      (snaps.length > MAX_HISTORY || state.timeMs - snaps[0].timeMs > REWIND_WINDOW_MS + HISTORY_MARGIN_MS)
    ) {
      snaps.shift();
    }
  }

  // ------------------------------------------------------------ speed / time
  function effectiveTps(state) {
    return state.speedTps * (state.overdriveMsLeft > 0 ? OVERDRIVE_SPEED : 1);
  }

  function tickInterval(state) {
    return 1000 / effectiveTps(state);
  }

  // ------------------------------------------------------------------ input
  /**
   * Queue a turn. Reversing into yourself, repeating the pending direction, or
   * buffering more than MAX_QUEUED_TURNS turns is rejected so quick double-taps
   * can chain corners cleanly.
   */
  function queueDir(state, input) {
    if (state.status !== 'playing') return false;
    const d = typeof input === 'string' ? DIRS[input] : input;
    if (!d || typeof d.x !== 'number' || typeof d.y !== 'number') return false;
    if (Math.abs(d.x) + Math.abs(d.y) !== 1) return false;
    const last = state.queue.length ? state.queue[state.queue.length - 1] : state.dir;
    if (d.x === last.x && d.y === last.y) return false;
    if (d.x === -last.x && d.y === -last.y) return false;
    if (state.queue.length >= MAX_QUEUED_TURNS) return false;
    state.queue.push({ x: d.x, y: d.y });
    return true;
  }

  // ------------------------------------------------------------------- step
  function eatFruit(state, out) {
    const fruit = state.food;
    state.fruitsEaten += 1;

    // Combo only climbs if the previous fruit is still "fresh".
    state.combo = state.comboMsLeft > 0 ? Math.min(COMBO_CAP, state.combo + 1) : 1;
    state.comboMsLeft = COMBO_WINDOW_MS;
    if (state.combo > state.maxCombo) state.maxCombo = state.combo;

    const overdrive = state.overdriveMsLeft > 0;
    const gain = FRUIT_SCORE * state.combo * (overdrive ? OVERDRIVE_SCORE_MULT : 1);
    state.score += gain;

    state.speedTps = Math.min(MAX_TPS, BASE_TPS + state.fruitsEaten * TPS_PER_FRUIT);
    const cappedFruits = Math.min(state.fruitsEaten, FRUITS_FOR_MAX_SPEED);
    const level = 1 + Math.floor(cappedFruits / FRUITS_PER_LEVEL);
    const leveledUp = level > state.level;
    if (leveledUp) state.level = level;

    out.push({
      type: 'eat',
      x: fruit.x,
      y: fruit.y,
      gain,
      combo: state.combo,
      overdrive,
      leveledUp,
    });
    if (leveledUp) out.push({ type: 'levelup', level });

    // New fruit
    state.food = pickFreeCell(state);
    if (state.food) out.push({ type: 'spawn', kind: 'food', x: state.food.x, y: state.food.y });

    // Timed pickups ride on fruit milestones. If one is already on the board it is not stacked.
    if (state.fruitsEaten % SHARD_EVERY === 0 && !state.shard) {
      const cell = pickFreeCell(state);
      if (cell) {
        state.shard = { x: cell.x, y: cell.y, ttlMs: SHARD_TTL_MS, ttlMax: SHARD_TTL_MS };
        out.push({ type: 'spawn', kind: 'shard', x: cell.x, y: cell.y });
      }
    }
    if (state.fruitsEaten % ORB_EVERY === 0 && !state.orb) {
      const cell = pickFreeCell(state);
      if (cell) {
        state.orb = { x: cell.x, y: cell.y, ttlMs: ORB_TTL_MS, ttlMax: ORB_TTL_MS };
        out.push({ type: 'spawn', kind: 'orb', x: cell.x, y: cell.y });
      }
    }
  }

  function collectShard(state, out) {
    const shard = state.shard;
    const charged = state.rewindsLeft < MAX_REWINDS;
    const gain = charged ? SHARD_SCORE : SHARD_SCORE_AT_MAX;
    state.score += gain;
    if (charged) state.rewindsLeft += 1;
    state.shard = null;
    out.push({ type: 'shard', x: shard.x, y: shard.y, gain, charged, rewindsLeft: state.rewindsLeft });
  }

  function collectOrb(state, out) {
    const orb = state.orb;
    state.score += ORB_SCORE;
    state.overdriveMsLeft = OVERDRIVE_MS;
    state.orb = null;
    out.push({ type: 'orb', x: orb.x, y: orb.y, gain: ORB_SCORE });
  }

  /**
   * Advance the game by exactly one grid step. Pushes events onto `out` (if given)
   * and returns the event list.
   */
  function step(state, out) {
    const events = out || [];
    if (state.status !== 'playing') return events;

    // Record the pre-step state first, so there is always a timeline frame to go back to.
    state.snapshots.push(takeSnapshot(state));
    pruneHistory(state);

    if (state.queue.length) state.dir = state.queue.shift();

    const head = state.snake[0];
    const nx = head.x + state.dir.x;
    const ny = head.y + state.dir.y;
    const next = { x: nx, y: ny };
    const eats = sameCell(state.food, next);

    // Collision: walls are always fatal. Your own tail cell is safe unless this
    // bite grows the snake (then the tail stays where it is).
    let cause = null;
    if (nx < 0 || ny < 0 || nx >= state.cols || ny >= state.rows) {
      cause = 'wall';
    } else {
      const bodyToCheck = eats ? state.snake.length : state.snake.length - 1;
      for (let i = 0; i < bodyToCheck; i++) {
        if (state.snake[i].x === nx && state.snake[i].y === ny) {
          cause = 'self';
          break;
        }
      }
    }

    if (cause) {
      state.deathCause = cause;
      state.status = 'dying';
      state.dyingMsLeft = DYING_MS;
      state.accumMs = 0;
      events.push({ type: 'die', cause, x: nx, y: ny, canRewind: canRewind(state) });
      return events;
    }

    state.prevSnake = state.snake.map(cloneCell);
    state.snake.unshift({ x: nx, y: ny });
    if (!eats) state.snake.pop();

    if (eats) eatFruit(state, events);
    if (sameCell(state.shard, next)) collectShard(state, events);
    if (sameCell(state.orb, next)) collectOrb(state, events);
    return events;
  }

  // ----------------------------------------------------------------- update
  /**
   * Advance the game by `dtMs` of real time. Handles the play clock, timed pickups,
   * combo/overdrive timers, the grid-step accumulator, the slow-motion death window
   * and the rewind scrub animation. Returns the events emitted during this update.
   */
  function update(state, dtMs) {
    const out = [];
    if (typeof dtMs !== 'number' || !(dtMs > 0)) return out;
    if (dtMs > MAX_FRAME_MS) dtMs = MAX_FRAME_MS;

    if (state.status === 'dying') {
      state.dyingMsLeft -= dtMs;
      if (state.dyingMsLeft <= 0) {
        state.dyingMsLeft = 0;
        state.status = 'gameover';
        out.push({ type: 'gameover', score: state.score });
      }
      return out;
    }

    if (state.status === 'rewinding') {
      updateRewind(state, dtMs, out);
      return out;
    }

    if (state.status !== 'playing') return out;

    state.timeMs += dtMs;

    if (state.comboMsLeft > 0) {
      state.comboMsLeft -= dtMs;
      if (state.comboMsLeft <= 0) {
        state.comboMsLeft = 0;
        if (state.combo > 1) {
          state.combo = 1;
          out.push({ type: 'combo-break' });
        }
      }
    }

    if (state.overdriveMsLeft > 0) {
      state.overdriveMsLeft -= dtMs;
      if (state.overdriveMsLeft <= 0) {
        state.overdriveMsLeft = 0;
        out.push({ type: 'overdrive-end' });
      }
    }

    for (const kind of ['shard', 'orb']) {
      const item = state[kind];
      if (!item) continue;
      item.ttlMs -= dtMs;
      if (item.ttlMs <= 0) {
        state[kind] = null;
        out.push({ type: 'despawn', kind, x: item.x, y: item.y });
      }
    }

    state.accumMs += dtMs;
    let steps = 0;
    while (state.status === 'playing' && state.accumMs >= tickInterval(state) && steps < MAX_STEPS_PER_UPDATE) {
      state.accumMs -= tickInterval(state);
      step(state, out);
      steps++;
    }

    // Never bank time across a stall or a crash; the next step waits for fresh input.
    if (state.status !== 'playing') state.accumMs = 0;
    else if (state.accumMs >= tickInterval(state)) state.accumMs = tickInterval(state) * 0.999;

    return out;
  }

  // ------------------------------------------------------------ pause/resume
  function pause(state) {
    if (state.status !== 'playing') return false;
    state.status = 'paused';
    return true;
  }

  function resume(state) {
    if (state.status !== 'paused') return false;
    state.status = 'playing';
    return true;
  }

  // ----------------------------------------------------------------- rewind
  /** Rewinding is possible while alive or during the slow-motion death window, with a charge. */
  function canRewind(state) {
    if (state.status !== 'playing' && state.status !== 'dying') return false;
    return state.rewindsLeft > 0 && state.snapshots.length >= 1;
  }

  /**
   * Spend a charge and start scrubbing back through the timeline. The actual
   * restore happens in finishRewind() once the scrub animation reaches its target,
   * so the player watches their last ~2.6 seconds play in reverse for at most
   * REWIND_MAX_MS. Returns the emitted events, or null when a rewind is not allowed.
   */
  function beginRewind(state) {
    if (!canRewind(state)) return null;

    const snaps = state.snapshots;
    const k = snaps.length;
    const fromIdx = k; // frame k is the live state
    const targetTime = state.timeMs - REWIND_WINDOW_MS;

    let targetIdx;
    if (snaps[k - 1].timeMs < targetTime) {
      // History is shorter than the window: go back as far as it goes.
      targetIdx = 0;
    } else {
      targetIdx = k - 1;
      for (let i = 0; i < k; i++) {
        if (snaps[i].timeMs >= targetTime) {
          targetIdx = i;
          break;
        }
      }
    }
    // Always undo at least two steps when the history allows it, so a rewind is never a no-op.
    if (k >= 2) targetIdx = Math.min(targetIdx, k - 2);

    const span = fromIdx - targetIdx;
    const tps = Math.max(REWIND_REPLAY_TPS, span / (REWIND_MAX_MS / 1000));

    state.rewind = { idx: fromIdx, fromIdx, targetIdx, tps };
    state.status = 'rewinding';
    state.accumMs = 0;
    state.queue = [];

    const head = state.snake[0];
    return [
      {
        type: 'rewind-start',
        x: head.x,
        y: head.y,
        fromIdx,
        targetIdx,
        durationMs: (span / tps) * 1000,
      },
    ];
  }

  function updateRewind(state, dtMs, out) {
    const rw = state.rewind;
    if (!rw) return;
    rw.idx -= (rw.tps * dtMs) / 1000;
    if (rw.idx <= rw.targetIdx) {
      rw.idx = rw.targetIdx;
      finishRewind(state, out);
    }
  }

  function finishRewind(state, out) {
    const rw = state.rewind;
    if (!rw) return;
    const snaps = state.snapshots;
    const targetIdx = rw.targetIdx;
    const snap = snaps[targetIdx];
    const undone = state.snake.map(cloneCell); // the abandoned timeline, for the echo effect

    restoreSnapshot(state, snap);
    state.rewindsLeft = Math.max(0, snap.rewindsLeft - 1);
    state.rewindsUsed += 1;
    state.snapshots = snaps.slice(0, targetIdx + 1);
    state.rewind = null;
    state.status = 'playing';
    state.accumMs = 0;
    state.prevSnake = null;
    state.dyingMsLeft = 0;
    state.deathCause = null;
    state.queue = []; // stale key presses from before the rewind must not fire

    const events = out || [];
    events.push({
      type: 'rewind-done',
      x: state.snake[0].x,
      y: state.snake[0].y,
      undone,
      targetIdx,
    });
  }

  /**
   * While scrubbing: returns the two timeline frames surrounding the current
   * position (older = earlier frame, newer = next frame; `newer` is the live state
   * when the scrub is at the head of the timeline) and the blend factor f in [0,1].
   * At f = 1 the snake looks exactly like `newer`, at f = 0 like `older`.
   */
  function getRewindFrame(state) {
    const rw = state.rewind;
    if (!rw) return null;
    const snaps = state.snapshots;
    const k = snaps.length;
    const idx = rw.idx;
    let j = Math.floor(idx);
    if (j < 0) j = 0;
    if (j > k - 1) j = k - 1;
    const older = snaps[j];
    const newer = j + 1 < k ? snaps[j + 1] : state;
    const f = Math.max(0, Math.min(1, idx - j));
    return { older, newer, f, idx };
  }

  // ------------------------------------------------------------ interpolation
  /**
   * Build the snake's "spine" (list of grid-space points, head first) for a blend
   * factor alpha between two consecutive timeline frames, where `newer` is the
   * result of one forward step from `older` (same length, or one segment longer).
   *
   * The head glides from older[0] toward newer[0] while the body joint at older[0]
   * stays put, so corners keep their right-angle elbow at the exact tick boundary.
   * When the snake did not grow, the tail retracts toward its neighbour; when it
   * grew, the whole old body stays put. alpha = 0 -> `older`, alpha = 1 -> `newer`.
   *
   * Identical frames (e.g. the live state right after a rewind restore, where the
   * newest snapshot IS the current state) are returned as-is: there was no step.
   */
  function chainAt(older, newer, alpha) {
    const n = older.length;
    const m = newer.length;
    if (n === 0) return newer.map(cloneCell);
    if (n === m && older[0].x === newer[0].x && older[0].y === newer[0].y) return older.map(cloneCell);
    const pts = [];
    const a = Math.max(0, Math.min(1, alpha));

    pts.push({
      x: older[0].x + (newer[0].x - older[0].x) * a,
      y: older[0].y + (newer[0].y - older[0].y) * a,
    });

    if (n === 1) {
      pts.push(cloneCell(older[0]));
      return pts;
    }

    if (m > n) {
      // Grew: old body (including the old head cell) is fixed; the new head slides forward.
      for (let i = 0; i < n; i++) pts.push(cloneCell(older[i]));
    } else {
      // Same length: body joint stays, tail slides toward its neighbour.
      for (let i = 0; i <= n - 2; i++) pts.push(cloneCell(older[i]));
      const tail = older[n - 1];
      const prev = older[n - 2];
      pts.push({
        x: tail.x + (prev.x - tail.x) * a,
        y: tail.y + (prev.y - tail.y) * a,
      });
    }
    return pts;
  }

  return {
    // tuning
    COLS,
    ROWS,
    START_LENGTH,
    BASE_TPS,
    TPS_PER_FRUIT,
    MAX_TPS,
    FRUITS_PER_LEVEL,
    OVERDRIVE_MS,
    OVERDRIVE_SPEED,
    OVERDRIVE_SCORE_MULT,
    FRUIT_SCORE,
    SHARD_SCORE,
    SHARD_SCORE_AT_MAX,
    ORB_SCORE,
    COMBO_CAP,
    COMBO_WINDOW_MS,
    MAX_REWINDS,
    START_REWINDS,
    REWIND_WINDOW_MS,
    REWIND_REPLAY_TPS,
    REWIND_MAX_MS,
    DYING_MS,
    SHARD_EVERY,
    ORB_EVERY,
    SHARD_TTL_MS,
    ORB_TTL_MS,
    MAX_HISTORY,
    DIRS,

    // api
    createState,
    resetGame,
    startGame,
    queueDir,
    step,
    update,
    pause,
    resume,
    canRewind,
    beginRewind,
    getRewindFrame,
    chainAt,
    effectiveTps,
    tickInterval,
    cloneCell,
  };
});
