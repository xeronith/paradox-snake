# PARADOX — snake with a rewind button

> **Die. Rewind. Do it better.**

PARADOX is a dependency-free browser prototype of snake with a smart twist: **your mistakes are not final**.
The game records the last 2.6 seconds of play, and one press of <kbd>Space</kbd> (or the on-screen ⟲ button)
scrubs that timeline backwards — leaving a ghost of the abandoned future behind — so you can replay the moment
differently. Crash, and time freezes in slow motion for a beat so you can rewind out of it.

| Start | Overdrive |
| --- | --- |
| ![Start screen](docs/start.jpg) | ![Overdrive gameplay](docs/overdrive.jpg) |
| **Rewind** | **Game over** |
| ![Rewinding through the timeline](docs/rewind.jpg) | ![New best game over screen](docs/gameover.jpg) |

<img src="docs/mobile.jpg" width="250" alt="Touch layout on a phone with a d-pad and a rewind button" align="right" />

## The twist & the mechanics

- **⟲ Rewind** — the headline mechanic. Every grid step is stored as a timeline frame. Rewinding spends a charge
  and scrubs back up to **2.6 s** (animated in at most 0.8 s) to the frame from that moment. Snake, fruit, pickups
  and their timers, combo, overdrive, speed and score all roll back to that frame; the spent charge does not come
  back. Steering is ignored while scrubbing and any buffered turns are cleared so you resume cleanly.
- **Time fracture (the death save)** — hitting a wall or yourself does not end the run immediately. A **1.5 s**
  slow-motion window opens with the play clock frozen and the banner *“Press SPACE to rewind”*. With at least one
  charge you can undo the crash; with zero charges the window expires into game over.
- **◆ Paradox shard** — every 3rd fruit drops a cyan shard (11 s time-to-live). Grab it for **+1 rewind charge**
  (bank of 3). If the bank is already full it pays **+50** points instead.
- **⚡ Overdrive orb** — every 4th fruit drops a magenta orb (8 s time-to-live). Grab it for 6 s of
  **double fruit score** and **25 % faster** movement.
- **Chain combos** — eat again before the combo bar (3.2 s) runs out: every consecutive fruit raises the
  multiplier, up to **×5**, and is scored with it.
- **Speed ramp** — 7 → 13 cells per second (+0.2 per fruit), with a speed level every 4 fruits (8 levels).

| Source | Reward |
| --- | --- |
| Fruit | `10 × combo × 2 (overdrive)` — up to 100 per bite |
| Paradox shard | +20 score and +1 rewind charge (+50 instead when the bank is full) |
| Overdrive orb | +15 score and 6 s of overdrive |

Both pickups are optional and timed: they vanish if you leave them. A shard or orb milestone that lands while the
same pickup is still sitting on the board is skipped, not stacked.

## Play it

No build step, no dependencies, no network requests.

- **Double-click `index.html`**, or
- run `npm start` and open <http://localhost:8080>.

### Controls

| Action | Keyboard | Touch |
| --- | --- | --- |
| Move | Arrow keys or <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> (two turns can be queued; reversals are ignored) | Swipe on the board, or tap the on-screen d-pad |
| Rewind | <kbd>Space</kbd> or <kbd>R</kbd> while playing or during the slow-motion crash | Tap **⟲ Rewind** |
| Start / restart | <kbd>Enter</kbd> (or <kbd>Space</kbd> on the title and after game over) | Tap **Start run** / **Play again** |
| Pause / resume | <kbd>P</kbd> or <kbd>Esc</kbd>, or the pause button (also auto-pauses when the tab is hidden or loses focus) | Pause button in the HUD |
| Mute | <kbd>M</kbd> or the speaker button | Speaker button in the HUD |

Best score and the mute preference are kept in `localStorage` (`paradox.best`, `paradox.muted`). Restart keys are
ignored for a moment after game over so mashing rewind cannot skip the results screen.

## Project layout

```
index.html              page shell, HUD, overlays and banners
styles.css              neon arcade look; compact/tiny/tight layout modes for phones
src/engine.js           pure game logic — window.ParadoxEngine in the browser, module.exports in Node
src/render.js           canvas drawing, smooth motion, particles, floating labels, echoes, screen shake
src/audio.js            WebAudio synth — every sound is generated at runtime
src/main.js             requestAnimationFrame loop, input, HUD sync, overlays, storage
tests/engine.test.js    node:test unit tests + seeded random-play property test
tests/browser-smoke.mjs headless Chrome walkthrough over the DevTools Protocol (no npm deps)
docs/                   screenshots used above
```

The code is plain classic-script JavaScript (no bundler, no modules over `file://`) and works in current
evergreen browsers. With `prefers-reduced-motion` the renderer drops screen shake and most particles.

## Testing

```sh
npm test          # engine tests (node:test), no dependencies
npm run smoke     # real browser walkthrough in your installed Chrome/Chromium (Node 22+)
```

- **`npm test`** runs 22 `node:test` cases against `src/engine.js`: movement timing, the direction queue,
  eating and growth, combo escalation and expiry, wall/self/tail-chase collisions, shard and orb drops and
  pickups, overdrive scoring and expiry, pause/resume, rewind scrubbing and restore, the slow-motion death save,
  denied rewinds, short-history and history-pruning behaviour, the speed/level cap, seeded reproducibility, the
  interpolation chain, and a seeded random-play property test that asserts the invariants hold across thousands
  of steps and dozens of rewinds.
- **`npm run smoke`** starts a throwaway static server, launches the already-installed Chrome/Chromium headless
  (set `CHROME_PATH` if it is not in a standard location — nothing is downloaded) and drives it over CDP.
  34 checks cover the desktop run from title screen to new-high-score screen (eating, shard, orb, overdrive math,
  crash, rewind, charge accounting, play-clock rollback, restart lock, pause, steering, mute), a 390×844 touch
  phone in portrait and landscape (sheet-style title, tap-to-start, swipe, d-pad, rewind button, no overflow),
  and opening `index.html` straight from disk. Screenshots are written to `tests/artifacts/` (git-ignored).
  Set `SMOKE_TRACE=1` to log every CDP command.

## How the rewind works

- **Timeline frames.** At the start of every grid step the engine pushes a deep copy of the gameplay state
  (snake cells, direction and queue, fruit, pickups with their TTLs, score, combo, overdrive, speed, charges,
  play clock) onto `state.snapshots`. Frames older than the 2.6 s window (+250 ms margin) are pruned, with a
  hard cap of 200 frames.
- **A play clock that can go backwards.** `state.timeMs` only advances while the game is actually being
  played, so “2.6 seconds ago” is simply the first frame at or after `timeMs − 2600`. Timers and death slow-motion
  run on real frame time and never move that clock.
- **Scrubbing.** `beginRewind()` enters the `rewinding` state with a floating frame index that starts on the
  live state and eases down to the target frame (at least two steps back when history allows, and never longer
  than 0.8 s). `getRewindFrame()` exposes the two frames around the index and a blend factor; the renderer draws
  the snake’s spine blended between them plus faint echoes of the frames being undone. When the index reaches
  the target, `finishRewind()` restores that frame, spends the charge, truncates the timeline there and clears
  buffered input.
- **Smooth motion without a physics engine.** `chainAt(older, newer, alpha)` glides the head between cells
  while keeping the body joint at the old head cell, so right-angle elbows stay sharp at tick boundaries; the
  tail retracts when moving and stays put when the snake grows. The same function animates normal play and the
  rewind scrub.

Everything that tunes the feel lives at the top of `src/engine.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `BASE_TPS`, `MAX_TPS`, `TPS_PER_FRUIT` | 7, 13, 0.2 | starting speed, cap, ramp per fruit |
| `REWIND_WINDOW_MS`, `REWIND_MAX_MS` | 2600, 800 | rewind reach and scrub duration cap |
| `START_REWINDS`, `MAX_REWINDS` | 1, 3 | starting charges and bank size |
| `DYING_MS` | 1500 | slow-motion death window |
| `COMBO_WINDOW_MS`, `COMBO_CAP` | 3200, 5 | chain timer and multiplier cap |
| `SHARD_EVERY`, `SHARD_TTL_MS` | 3, 11000 | shard drop cadence and lifetime |
| `ORB_EVERY`, `ORB_TTL_MS` | 4, 8000 | orb drop cadence and lifetime |
| `OVERDRIVE_MS`, `OVERDRIVE_SPEED`, `OVERDRIVE_SCORE_MULT` | 6000, 1.25, 2 | overdrive duration, speed and score |
| `FRUIT_SCORE`, `SHARD_SCORE`, `SHARD_SCORE_AT_MAX`, `ORB_SCORE` | 10, 20, 50, 15 | base scores |
| `COLS`, `ROWS`, `START_LENGTH` | 24, 24, 4 | board and starting snake |

## Limitations & ideas for a next iteration

- **Prototype scope.** One 24×24 board, one fixed difficulty ramp, no online leaderboards, no saved mid-run
  state, no gamepad support. Sound is synth-only with an on/off toggle (no volume slider).
- **Balance is reasoned, not playtested at scale.** The numbers come from simulation, unit tests and a scripted
  browser walkthrough. Combo windows are generous by design so a competent run reaches ×5 quickly; expect the
  constants above to move once real players try it.
- **Rewinds roll back rewards inside the window.** Score and combo earned after the restored frame are lost —
  deliberate, so rewinding can never farm points, but it can feel strict when you rewind to dodge a crash right
  after a big bite.
- **One of each pickup.** Only one fruit, one shard and one orb exist at a time; a pickup left uncollected blocks
  the next drop of its kind.
- **Ideas worth trying next:** an echo of your best run slithering alongside you as a rival, daily seeded runs
  with shareable scores, portals or moving hazards on later levels, a larger “perfect rewind” bonus for scrubbing
  the full 2.6 s, gamepad and rebindable keys, a PWA wrapper for offline install.

## License

MIT — see [LICENSE](LICENSE).
