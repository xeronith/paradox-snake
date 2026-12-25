'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine.js');

// ---------------------------------------------------------------- helpers
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function make(seed = 1, opts = {}) {
  return E.createState({ rng: mulberry32(seed), ...opts });
}

function placeFood(state, x, y) {
  state.food = { x, y };
}

/** Put a fruit right in front of the head and take one step. */
function feedAhead(state) {
  const h = state.snake[0];
  placeFood(state, h.x + state.dir.x, h.y + state.dir.y);
  return E.step(state);
}

/** Run updates of 16ms until a rewind scrub finishes (or the cap is hit). */
function scrubToEnd(state, capFrames = 120) {
  const events = [];
  let frames = 0;
  while (state.status === 'rewinding' && frames < capFrames) {
    events.push(...E.update(state, 16));
    frames++;
  }
  return { events, frames };
}

function dedupe(pts) {
  return pts.filter((p, i) => i === 0 || p.x !== pts[i - 1].x || p.y !== pts[i - 1].y);
}

function sameCells(a, b) {
  return a.length === b.length && a.every((c, i) => c.x === b[i].x && c.y === b[i].y);
}

// ------------------------------------------------------------------ tests
test('createState: starts in the middle, ready to play, with food off the snake', () => {
  const s = make(1);
  assert.equal(s.status, 'ready');
  assert.equal(s.snake.length, E.START_LENGTH);
  assert.deepEqual(s.snake[0], { x: 12, y: 12 });
  assert.deepEqual(s.dir, { x: 1, y: 0 });
  assert.equal(s.rewindsLeft, E.START_REWINDS);
  assert.equal(s.rewindsUsed, 0);
  assert.equal(s.score, 0);
  assert.equal(s.combo, 1);
  assert.equal(s.level, 1);
  assert.ok(s.food);
  assert.ok(!s.snake.some((c) => c.x === s.food.x && c.y === s.food.y));

  // food lands on a free in-bounds cell for every seed
  for (let seed = 1; seed <= 40; seed++) {
    const t = make(seed);
    assert.ok(t.food.x >= 0 && t.food.x < t.cols && t.food.y >= 0 && t.food.y < t.rows);
    assert.ok(!t.snake.some((c) => c.x === t.food.x && c.y === t.food.y));
  }
});

test('update: the snake moves exactly one cell per tick interval', () => {
  const s = make(1);
  placeFood(s, 1, 1);
  E.startGame(s);
  const head0 = { ...s.snake[0] };
  const interval = E.tickInterval(s);
  assert.equal(interval, 1000 / E.BASE_TPS);

  E.update(s, interval * 0.5);
  assert.deepEqual(s.snake[0], head0, 'no step before the interval elapses');

  E.update(s, interval * 0.5 + 0.01);
  assert.deepEqual(s.snake[0], { x: head0.x + 1, y: head0.y });
  assert.equal(s.snake.length, E.START_LENGTH);
  assert.deepEqual(s.snake[1], head0, 'the rest of the body follows');
  assert.ok(Math.abs(s.timeMs - (interval + 0.01)) < 1e-9);
});

test('queueDir: rejects reversals, duplicates and overflow; applies turns in order', () => {
  const ready = make(1);
  assert.equal(E.queueDir(ready, 'up'), false, 'cannot steer before the run starts');

  const s = make(1);
  placeFood(s, 1, 1);
  E.startGame(s);
  assert.equal(E.queueDir(s, 'left'), false, 'no reversing into your own neck');
  assert.equal(E.queueDir(s, 'right'), false, 'same direction is a no-op');
  assert.equal(E.queueDir(s, { x: 1, y: 1 }), false, 'diagonals are not directions');
  assert.equal(E.queueDir(s, 'nonsense'), false);

  assert.equal(E.queueDir(s, 'up'), true);
  assert.equal(E.queueDir(s, 'down'), false, 'cannot reverse a pending turn');
  assert.equal(E.queueDir(s, 'up'), false, 'cannot queue the same turn twice');
  assert.equal(E.queueDir(s, 'left'), true);
  assert.equal(E.queueDir(s, 'down'), false, 'only two turns may be buffered');

  E.step(s);
  assert.deepEqual(s.dir, { x: 0, y: -1 });
  E.step(s);
  assert.deepEqual(s.dir, { x: -1, y: 0 });
  assert.equal(s.queue.length, 0);
  assert.equal(E.queueDir(s, { x: 0, y: 1 }), true, 'objects work too');
});

test('eating: grows by one, scores, and respawns fruit away from the body', () => {
  const s = make(3);
  placeFood(s, 6, 6);
  E.startGame(s);
  const events = feedAhead(s);
  const eat = events.find((e) => e.type === 'eat');
  assert.ok(eat);
  assert.equal(eat.gain, 10);
  assert.equal(eat.combo, 1);
  assert.equal(eat.overdrive, false);
  assert.equal(s.score, 10);
  assert.equal(s.fruitsEaten, 1);
  assert.equal(s.snake.length, E.START_LENGTH + 1);
  assert.deepEqual(s.snake[0], { x: 13, y: 12 });
  assert.equal(s.comboMsLeft, E.COMBO_WINDOW_MS);
  assert.ok(events.some((e) => e.type === 'spawn' && e.kind === 'food'));

  const occupied = new Set(s.snake.map((c) => `${c.x},${c.y}`));
  assert.ok(s.food && !occupied.has(`${s.food.x},${s.food.y}`));
  assert.ok(s.food.x !== eat.x || s.food.y !== eat.y, 'fresh fruit is not sitting under the head');
});

test('combo: consecutive bites climb to the cap and multiply the score', () => {
  const s = make(5);
  placeFood(s, 1, 1);
  E.startGame(s);
  let expected = 0;
  let levelUps = 0;
  for (let i = 1; i <= 7; i++) {
    const ev = feedAhead(s);
    const eat = ev.find((e) => e.type === 'eat');
    const combo = Math.min(i, E.COMBO_CAP);
    assert.equal(eat.combo, combo);
    expected += E.FRUIT_SCORE * combo;
    if (ev.some((e) => e.type === 'levelup')) {
      levelUps++;
      assert.equal(i, E.FRUITS_PER_LEVEL, 'first speed level at the 4th fruit');
    }
    assert.equal(s.score, expected);
  }
  assert.equal(s.maxCombo, E.COMBO_CAP);
  assert.equal(s.snake.length, E.START_LENGTH + 7);
  assert.equal(s.level, 2);
  assert.equal(levelUps, 1);
  assert.ok(Math.abs(s.speedTps - (E.BASE_TPS + 7 * E.TPS_PER_FRUIT)) < 1e-9);
});

test('combo: the multiplier drops back to x1 when the window runs out', () => {
  const s = make(7);
  s.cols = 400; // room to keep running while the timer drains
  placeFood(s, 1, 1);
  E.startGame(s);
  feedAhead(s);
  feedAhead(s);
  assert.equal(s.combo, 2);
  assert.equal(s.score, 30);

  const events = [];
  for (let i = 0; i < 40 && s.status === 'playing'; i++) events.push(...E.update(s, 100));
  assert.equal(s.status, 'playing');
  assert.ok(events.some((e) => e.type === 'combo-break'));
  assert.equal(s.combo, 1);
  assert.equal(s.comboMsLeft, 0);
  assert.equal(s.score, 30, 'score already earned is kept');
});

test('walls are fatal: dying freezes into slow motion, then game over', () => {
  const s = make(11);
  placeFood(s, 1, 1);
  E.startGame(s);
  s.snake = [
    { x: 23, y: 5 },
    { x: 22, y: 5 },
    { x: 21, y: 5 },
    { x: 20, y: 5 },
  ];
  s.dir = { x: 1, y: 0 };

  const die = E.step(s).find((e) => e.type === 'die');
  assert.ok(die);
  assert.equal(die.cause, 'wall');
  assert.equal(die.canRewind, true);
  assert.equal(s.status, 'dying');
  assert.deepEqual(s.snake[0], { x: 23, y: 5 }, 'the head never enters the wall');
  assert.equal(E.canRewind(s), true, 'the death window still allows a rewind');

  // dying is slow-motion real time, not play time
  const timeAtDeath = s.timeMs;
  for (let i = 0; i < 14; i++) E.update(s, 100);
  assert.equal(s.status, 'dying');
  assert.equal(s.timeMs, timeAtDeath);
  assert.equal(s.dyingMsLeft, E.DYING_MS - 1400);

  const end = E.update(s, 100);
  assert.equal(s.status, 'gameover');
  assert.ok(end.some((e) => e.type === 'gameover'));
  assert.equal(E.canRewind(s), false);
  assert.equal(E.queueDir(s, 'up'), false);
});

test('hitting your own body is fatal', () => {
  const s = make(2);
  placeFood(s, 1, 1);
  E.startGame(s);
  s.snake = [
    { x: 2, y: 2 },
    { x: 1, y: 2 },
    { x: 1, y: 3 },
    { x: 2, y: 3 },
  ];
  s.dir = { x: -1, y: 0 };
  const die = E.step(s).find((e) => e.type === 'die');
  assert.equal(die.cause, 'self');
  assert.equal(s.status, 'dying');
});

test('tail chasing: a vacating tail cell is safe, unless the bite grows the snake', () => {
  const safe = make(2);
  placeFood(safe, 8, 8);
  E.startGame(safe);
  safe.snake = [
    { x: 2, y: 2 },
    { x: 2, y: 3 },
    { x: 1, y: 3 },
    { x: 1, y: 2 },
  ];
  safe.dir = { x: -1, y: 0 };
  const ev = E.step(safe);
  assert.ok(!ev.some((e) => e.type === 'die'));
  assert.equal(safe.status, 'playing');
  assert.deepEqual(safe.snake[0], { x: 1, y: 2 });
  assert.equal(safe.snake.length, 4);

  const grows = make(2);
  E.startGame(grows);
  grows.snake = [
    { x: 2, y: 2 },
    { x: 2, y: 3 },
    { x: 1, y: 3 },
    { x: 1, y: 2 },
  ];
  grows.dir = { x: -1, y: 0 };
  placeFood(grows, 1, 2); // fruit sits on the tail: eating means the tail does not move
  const die = E.step(grows).find((e) => e.type === 'die');
  assert.ok(die);
  assert.equal(die.cause, 'self');
});

test('paradox shards: every 3rd fruit drops one, granting a rewind charge up to the cap', () => {
  const s = make(9);
  placeFood(s, 1, 1);
  E.startGame(s);
  feedAhead(s);
  feedAhead(s);
  assert.equal(s.shard, null);
  const ev3 = feedAhead(s);
  assert.ok(ev3.some((e) => e.type === 'spawn' && e.kind === 'shard'));
  assert.ok(s.shard);
  assert.equal(s.fruitsEaten, 3);
  assert.equal(s.shard.ttlMs, E.SHARD_TTL_MS);

  // step onto the shard
  let h = s.snake[0];
  s.shard = { x: h.x + s.dir.x, y: h.y + s.dir.y, ttlMs: E.SHARD_TTL_MS, ttlMax: E.SHARD_TTL_MS };
  placeFood(s, 1, 1);
  const scoreBefore = s.score;
  const pickup = E.step(s).find((e) => e.type === 'shard');
  assert.ok(pickup);
  assert.equal(pickup.charged, true);
  assert.equal(s.rewindsLeft, E.START_REWINDS + 1);
  assert.equal(s.score - scoreBefore, E.SHARD_SCORE);
  assert.equal(s.shard, null);
  assert.equal(s.snake.length, E.START_LENGTH + 3, 'pickups do not grow the snake');

  // with a full bank the shard converts into bonus score instead
  s.rewindsLeft = E.MAX_REWINDS;
  h = s.snake[0];
  s.shard = { x: h.x + s.dir.x, y: h.y + s.dir.y, ttlMs: 5000, ttlMax: 5000 };
  placeFood(s, 1, 1);
  const fullScore = s.score;
  const full = E.step(s).find((e) => e.type === 'shard');
  assert.equal(full.charged, false);
  assert.equal(s.rewindsLeft, E.MAX_REWINDS);
  assert.equal(s.score - fullScore, E.SHARD_SCORE_AT_MAX);
});

test('pickups expire on their own when left on the board', () => {
  const s = make(15);
  s.cols = 400;
  placeFood(s, 1, 1);
  E.startGame(s);
  s.shard = { x: 300, y: 0, ttlMs: 500, ttlMax: E.SHARD_TTL_MS };
  s.orb = { x: 301, y: 0, ttlMs: 300, ttlMax: E.ORB_TTL_MS };
  const events = [];
  for (let i = 0; i < 8; i++) events.push(...E.update(s, 100));
  assert.equal(s.orb, null);
  assert.equal(s.shard, null);
  const despawns = events.filter((e) => e.type === 'despawn');
  assert.deepEqual(
    despawns.map((e) => e.kind),
    ['orb', 'shard']
  );
});

test('overdrive: the orb doubles fruit score, speeds the snake up, then wears off', () => {
  const s = make(13);
  placeFood(s, 1, 1);
  E.startGame(s);
  let ev = [];
  for (let i = 0; i < 4; i++) ev = feedAhead(s);
  assert.ok(ev.some((e) => e.type === 'spawn' && e.kind === 'orb'));
  assert.ok(s.orb);
  assert.equal(s.overdriveMsLeft, 0);

  let h = s.snake[0];
  s.orb = { x: h.x + s.dir.x, y: h.y + s.dir.y, ttlMs: 5000, ttlMax: 5000 };
  placeFood(s, 1, 1);
  const scoreBefore = s.score;
  const orbEv = E.step(s).find((e) => e.type === 'orb');
  assert.ok(orbEv);
  assert.equal(s.score - scoreBefore, E.ORB_SCORE);
  assert.equal(s.overdriveMsLeft, E.OVERDRIVE_MS);
  assert.equal(E.effectiveTps(s), s.speedTps * E.OVERDRIVE_SPEED);
  assert.ok(E.tickInterval(s) < 1000 / s.speedTps);

  const comboBefore = s.combo;
  const eat = feedAhead(s).find((e) => e.type === 'eat');
  assert.equal(eat.overdrive, true);
  assert.equal(eat.combo, Math.min(E.COMBO_CAP, comboBefore + 1));
  assert.equal(eat.gain, E.FRUIT_SCORE * eat.combo * E.OVERDRIVE_SCORE_MULT);

  s.cols = 400; // room to run out the clock
  let ended = false;
  for (let i = 0; i < 70 && s.status === 'playing'; i++) {
    if (E.update(s, 100).some((e) => e.type === 'overdrive-end')) ended = true;
  }
  assert.ok(ended);
  assert.equal(s.overdriveMsLeft, 0);
  assert.equal(E.effectiveTps(s), s.speedTps);
});

test('rewind: scrubbing back restores the timeline, spends a charge and resumes cleanly', () => {
  const s = make(21);
  s.cols = 400;
  placeFood(s, 1, 1);
  E.startGame(s);

  // 3 seconds of plain running first, so a full rewind window exists...
  for (let i = 0; i < 60; i++) E.update(s, 50);
  assert.equal(s.timeMs, 3000);
  // ...then eat two fruits and keep going a little
  feedAhead(s);
  feedAhead(s);
  for (let i = 0; i < 4; i++) E.step(s);
  assert.equal(s.score, 30);
  assert.equal(s.combo, 2);
  assert.equal(s.snake.length, E.START_LENGTH + 2);

  const headBefore = { ...s.snake[0] };
  const timeBefore = s.timeMs;
  const starts = E.beginRewind(s);
  assert.ok(starts && starts[0].type === 'rewind-start');
  assert.equal(s.status, 'rewinding');
  assert.equal(E.queueDir(s, 'up'), false, 'steering is ignored while scrubbing');
  assert.equal(E.beginRewind(s), null, 'no double rewinds');

  // scrub frame by frame: the play clock frame index only moves backwards
  let prevIdx = s.rewind.idx;
  let midFrames = 0;
  let done = [];
  let frames = 0;
  while (s.status === 'rewinding' && frames < 120) {
    const fr = E.getRewindFrame(s);
    assert.ok(fr && fr.f >= 0 && fr.f <= 1);
    assert.ok(s.rewind.idx <= prevIdx);
    if (s.rewind.idx < prevIdx) midFrames++;
    prevIdx = s.rewind.idx;
    done = done.concat(E.update(s, 16));
    frames++;
  }
  assert.equal(s.status, 'playing');
  assert.ok(midFrames > 3, 'the scrub is animated, not a jump cut');
  assert.ok(frames * 16 <= E.REWIND_MAX_MS + 32, 'scrubbing takes at most REWIND_MAX_MS');
  const doneEv = done.find((e) => e.type === 'rewind-done');
  assert.ok(doneEv);
  assert.equal(doneEv.undone.length, E.START_LENGTH + 2, 'the abandoned timeline is handed to the echo effect');

  // the restored state is the one from ~2.6s earlier, before those fruits were eaten
  assert.equal(s.rewindsLeft, E.START_REWINDS - 1);
  assert.equal(s.rewindsUsed, 1);
  assert.ok(timeBefore - s.timeMs >= E.REWIND_WINDOW_MS - 250, 'reaches nearly the whole window back');
  assert.ok(timeBefore - s.timeMs <= E.REWIND_WINDOW_MS, 'never further than the window');
  assert.equal(s.score, 0);
  assert.equal(s.fruitsEaten, 0);
  assert.equal(s.combo, 1);
  assert.equal(s.snake.length, E.START_LENGTH);
  assert.notDeepEqual(s.snake[0], headBefore);
  assert.equal(s.accumMs, 0);
  assert.equal(s.snapshots[s.snapshots.length - 1].timeMs, s.timeMs);
  assert.ok(sameCells(s.snapshots[s.snapshots.length - 1].snake, s.snake));

  // play continues normally from the restored frame: 600ms at 7 steps/s = 4 steps
  const restoredHead = { ...s.snake[0] };
  for (let i = 0; i < 12; i++) E.update(s, 50);
  assert.equal(s.status, 'playing');
  assert.deepEqual(s.snake[0], { x: restoredHead.x + 4, y: restoredHead.y });
  const eat = feedAhead(s).find((e) => e.type === 'eat');
  assert.ok(eat, 'fruit can be eaten again after rewinding');
  assert.equal(s.fruitsEaten, 1);
});

test('rewind during the slow-motion death window saves the run', () => {
  const s = make(31);
  s.cols = 40;
  placeFood(s, 1, 1);
  E.startGame(s);

  for (let i = 0; i < 40; i++) E.update(s, 50); // 2s of running right on row 12
  assert.equal(s.status, 'playing');
  assert.equal(E.queueDir(s, 'up'), true);

  let died = false;
  for (let i = 0; i < 60 && !died; i++) died = E.update(s, 50).some((e) => e.type === 'die');
  assert.ok(died, 'turning up drives the snake into the top wall');
  assert.equal(s.deathCause, 'wall');
  assert.equal(s.status, 'dying');

  const starts = E.beginRewind(s);
  assert.ok(starts && starts[0].type === 'rewind-start');
  assert.equal(s.status, 'rewinding');

  const { events } = scrubToEnd(s);
  assert.ok(events.some((e) => e.type === 'rewind-done'));
  assert.equal(s.status, 'playing');
  assert.equal(s.rewindsLeft, E.START_REWINDS - 1);
  assert.equal(s.dyingMsLeft, 0);
  assert.equal(s.deathCause, null);

  for (const c of s.snake) {
    assert.ok(c.x >= 0 && c.x < s.cols && c.y >= 0 && c.y < s.rows, 'snake is back on the board');
  }
  // the restored frame predates the fatal turn, so the run keeps going
  const before = { ...s.snake[0] };
  for (let i = 0; i < 10; i++) E.update(s, 50);
  assert.equal(s.status, 'playing');
  assert.notDeepEqual(s.snake[0], before);
});

test('rewind is denied without charges or history, leaving the state untouched', () => {
  const s = make(4);
  placeFood(s, 1, 1);
  E.startGame(s);
  assert.equal(E.beginRewind(s), null, 'no history yet');

  E.step(s);
  s.rewindsLeft = 0;
  assert.equal(E.canRewind(s), false);
  assert.equal(E.beginRewind(s), null);
  assert.equal(s.status, 'playing');
  assert.equal(s.rewindsUsed, 0);

  s.rewindsLeft = 2;
  assert.equal(E.pause(s), true);
  assert.equal(E.beginRewind(s), null, 'paused games do not rewind');
  assert.equal(E.resume(s), true);
  s.status = 'gameover';
  assert.equal(E.beginRewind(s), null, 'finished games do not rewind');
});

test('rewind with a short history goes back to the earliest recorded frame', () => {
  const s = make(17);
  placeFood(s, 1, 1);
  E.startGame(s);
  for (let i = 0; i < 4; i++) E.step(s);
  assert.equal(s.snapshots.length, 4);
  const firstHead = { ...s.snapshots[0].snake[0] };

  const starts = E.beginRewind(s);
  assert.ok(starts);
  assert.equal(starts[0].targetIdx, 0);
  const { events, frames } = scrubToEnd(s);
  assert.ok(events.some((e) => e.type === 'rewind-done'));
  assert.equal(s.status, 'playing');
  assert.deepEqual(s.snake[0], firstHead);
  assert.equal(s.snake.length, E.START_LENGTH);
  assert.equal(s.snapshots.length, 1);
  assert.equal(s.rewindsLeft, E.START_REWINDS - 1);
  assert.equal(s.timeMs, 0);
  assert.equal(E.beginRewind(s), null, 'the charge is gone');
  assert.ok(frames > 0);
});

test('history is pruned to the rewind window and stays bounded', () => {
  const s = make(23);
  s.cols = 4000;
  placeFood(s, 1, 1);
  E.startGame(s);
  for (let i = 0; i < 400; i++) E.update(s, 100); // 40 seconds of running
  assert.equal(s.status, 'playing');
  assert.ok(s.snapshots.length <= E.MAX_HISTORY);
  const oldest = s.snapshots[0].timeMs;
  // Frames are pruned at each step, and the clock may have advanced less than one interval since.
  assert.ok(s.timeMs - oldest <= E.REWIND_WINDOW_MS + 250 + E.tickInterval(s) + 1e-6, 'old frames are dropped');
  assert.ok(s.timeMs - oldest >= E.REWIND_WINDOW_MS - 200, 'the full window is still covered');
});

test('speed and level ramp with fruit and cap out', () => {
  const s = make(43);
  s.cols = 4000;
  placeFood(s, 0, 0);
  E.startGame(s);
  let levelUps = 0;
  for (let i = 0; i < 45; i++) {
    if (feedAhead(s).some((e) => e.type === 'levelup')) levelUps++;
  }
  assert.equal(s.fruitsEaten, 45);
  assert.equal(s.speedTps, E.MAX_TPS);
  const maxLevel = 1 + Math.floor((E.MAX_TPS - E.BASE_TPS) / E.TPS_PER_FRUIT / E.FRUITS_PER_LEVEL);
  assert.equal(s.level, maxLevel);
  assert.equal(levelUps, maxLevel - 1);
});

test('pause freezes the game and resume continues it', () => {
  const s = make(41);
  placeFood(s, 1, 1);
  E.startGame(s);
  E.update(s, 100);
  assert.equal(E.pause(s), true);
  const at = { t: s.timeMs, snake: s.snake.map((c) => ({ ...c })) };
  for (let i = 0; i < 10; i++) assert.deepEqual(E.update(s, 100), []);
  assert.equal(s.timeMs, at.t);
  assert.deepEqual(s.snake, at.snake);
  assert.equal(E.pause(s), false);
  assert.equal(E.resume(s), true);
  E.update(s, 60);
  assert.ok(s.timeMs > at.t, 'clock resumes');
  assert.notDeepEqual(s.snake, at.snake, 'the snake steps again');
  assert.equal(E.resume(s), false);
});

test('seeded rng makes fruit placement reproducible', () => {
  const a = make(77);
  const b = make(77);
  E.startGame(a);
  E.startGame(b);
  placeFood(a, 1, 1);
  placeFood(b, 1, 1);
  for (let i = 0; i < 12; i++) {
    assert.deepEqual(feedAhead(a).filter((e) => e.type === 'spawn'), feedAhead(b).filter((e) => e.type === 'spawn'));
    assert.deepEqual(a.food, b.food);
  }
  assert.deepEqual(a.shard, b.shard);
  assert.deepEqual(a.orb, b.orb);
});

test('chainAt: blend endpoints match the timeline frames and corners stay sharp', () => {
  // straight slide, same length
  const o = [
    { x: 5, y: 5 },
    { x: 4, y: 5 },
    { x: 3, y: 5 },
    { x: 2, y: 5 },
  ];
  const n = [
    { x: 6, y: 5 },
    { x: 5, y: 5 },
    { x: 4, y: 5 },
    { x: 3, y: 5 },
  ];
  assert.deepEqual(dedupe(E.chainAt(o, n, 0)), o);
  assert.deepEqual(dedupe(E.chainAt(o, n, 1)), n);
  const mid = E.chainAt(o, n, 0.5);
  assert.deepEqual(mid[0], { x: 5.5, y: 5 });
  assert.deepEqual(mid[mid.length - 1], { x: 2.5, y: 5 });
  assert.deepEqual(mid[1], { x: 5, y: 5 });

  // turning without growing: the elbow cell stays on the spine at alpha = 1
  const t = [
    { x: 5, y: 4 },
    { x: 5, y: 5 },
    { x: 4, y: 5 },
    { x: 3, y: 5 },
  ];
  assert.deepEqual(dedupe(E.chainAt(o, t, 1)), t);
  const tmid = E.chainAt(o, t, 0.5);
  assert.deepEqual(tmid[0], { x: 5, y: 4.5 });
  assert.deepEqual(tmid[1], { x: 5, y: 5 }, 'the corner joint is not cut away');
  assert.deepEqual(tmid[2], { x: 4, y: 5 });

  // growing (turning into fruit): the old body stays put while the head slides forward
  const g = [
    { x: 5, y: 6 },
    { x: 4, y: 6 },
    { x: 3, y: 6 },
  ];
  const gt = [
    { x: 5, y: 5 },
    { x: 5, y: 6 },
    { x: 4, y: 6 },
    { x: 3, y: 6 },
  ];
  assert.deepEqual(dedupe(E.chainAt(g, gt, 0)), g);
  assert.deepEqual(dedupe(E.chainAt(g, gt, 1)), gt);
  assert.deepEqual(E.chainAt(g, gt, 0.5), [
    { x: 5, y: 5.5 },
    { x: 5, y: 6 },
    { x: 4, y: 6 },
    { x: 3, y: 6 },
  ]);

  // identical frames (live state right after a rewind restore) pass through untouched
  assert.deepEqual(E.chainAt(o, o.map((c) => ({ ...c })), 0.37), o);
});

test('random play: invariants hold across many seeded games (and rewinds)', () => {
  const names = ['up', 'down', 'left', 'right'];
  let deaths = 0;
  let rewindsStarted = 0;
  let rewindsFinished = 0;
  let fruits = 0;
  let steps = 0;

  for (let seed = 1; seed <= 60; seed++) {
    const rng = mulberry32(seed * 7919);
    const s = E.createState({ rng, cols: 12, rows: 12 });
    E.startGame(s);

    for (let i = 0; i < 700 && (s.status === 'playing' || s.status === 'rewinding'); i++) {
      if (s.status === 'playing') {
        // A noisy "greedy" agent: usually steers toward the fruit, sometimes wanders,
        // and rewinds now and then — enough to exercise eating, growth and scrubbing.
        const head = s.snake[0];
        const toward = [];
        if (s.food) {
          if (s.food.x > head.x) toward.push('right');
          else if (s.food.x < head.x) toward.push('left');
          if (s.food.y > head.y) toward.push('down');
          else if (s.food.y < head.y) toward.push('up');
        }
        if (toward.length && rng() < 0.6) E.queueDir(s, toward[Math.floor(rng() * toward.length)]);
        else if (rng() < 0.14) E.queueDir(s, names[Math.floor(rng() * 4)]);
        if (rng() < 0.03 && E.canRewind(s)) {
          if (E.beginRewind(s)) rewindsStarted++;
        }
      }
      const ev = E.update(s, 16 + rng() * 30);
      for (const e of ev) {
        if (e.type === 'die') deaths++;
        if (e.type === 'rewind-done') rewindsFinished++;
      }

      if (s.status === 'playing') {
        steps++;
        const ids = new Set(s.snake.map((c) => c.x + ',' + c.y));
        assert.equal(ids.size, s.snake.length, 'segments never overlap');
        assert.equal(s.snake.length, E.START_LENGTH + s.fruitsEaten, 'length = start + fruits eaten');
        for (const c of s.snake) assert.ok(c.x >= 0 && c.x < s.cols && c.y >= 0 && c.y < s.rows, 'body in bounds');
        assert.ok(s.food && !ids.has(s.food.x + ',' + s.food.y), 'food is never under the snake');
        if (s.shard) assert.ok(!ids.has(s.shard.x + ',' + s.shard.y), 'shard is never under the snake');
        if (s.orb) assert.ok(!ids.has(s.orb.x + ',' + s.orb.y), 'orb is never under the snake');
        assert.ok(s.rewindsLeft >= 0 && s.rewindsLeft <= E.MAX_REWINDS);
        assert.ok(s.combo >= 1 && s.combo <= E.COMBO_CAP);
        assert.ok(s.timeMs >= 0);
        assert.ok(s.snapshots.length <= E.MAX_HISTORY);

        // The newest snapshot is the frame the snake was last drawn from (none before the first step).
        const snaps = s.snapshots;
        if (snaps.length) {
          const older = snaps[snaps.length - 1].snake;
          assert.ok(s.snake.length - older.length === 0 || s.snake.length - older.length === 1);
          assert.ok(E.chainAt(older, s.snake, 1).every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
          assert.deepEqual(dedupe(E.chainAt(older, s.snake, 1)), s.snake, 'alpha=1 reproduces the live snake');
          assert.deepEqual(dedupe(E.chainAt(older, s.snake, 0)), older, 'alpha=0 reproduces the old snake');
        }
      } else if (s.status === 'rewinding') {
        const fr = E.getRewindFrame(s);
        assert.ok(fr && fr.f >= 0 && fr.f <= 1);
        assert.ok(s.rewind.idx >= s.rewind.targetIdx - 1e-9 && s.rewind.idx <= s.rewind.fromIdx + 1e-9);
      }
    }
    fruits += s.fruitsEaten;
    if (s.status === 'dying') deaths++;
  }

  // make sure the random games actually exercised the interesting paths
  assert.ok(steps > 1000, `expected a healthy number of steps, got ${steps}`);
  assert.ok(fruits > 60, `expected plenty of fruit, got ${fruits}`);
  assert.ok(deaths > 20, `expected some crashes, got ${deaths}`);
  assert.ok(rewindsStarted > 15, `expected rewinds to start, got ${rewindsStarted}`);
  assert.ok(rewindsFinished > 10, `expected rewinds to finish, got ${rewindsFinished}`);
});
