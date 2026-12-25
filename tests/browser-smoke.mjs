#!/usr/bin/env node
/*
 * PARADOX — browser smoke test
 *
 * Drives the already-installed Chrome/Chromium in headless mode over the Chrome
 * DevTools Protocol (no npm dependencies, no browser downloads) and walks through
 * a real run in two fresh tabs:
 *   desktop tab: start screen -> eating -> shard/orb -> slow-motion crash -> rewind
 *                -> game over -> restart -> pause -> steering -> mute
 *   touch tab:   on-screen controls, swipe steering, rewind button, landscape
 *   file:// tab: opening index.html straight from disk, no server
 * Screenshots for eyeballing land in tests/artifacts/ (git-ignored).
 *
 * Usage:  npm run smoke            (needs Node 22+ for the global WebSocket)
 *         CHROME_PATH=/path/to/chrome npm run smoke
 *         SMOKE_TRACE=1 npm run smoke   (log every CDP command)
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = path.join(ROOT, 'tests', 'artifacts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ chrome
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

// ------------------------------------------------------------- static mini-server
function startServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const file = path.join(ROOT, pathname === '/' ? 'index.html' : pathname);
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ------------------------------------------------------------- tiny CDP client
class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.trace = !!process.env.SMOKE_TRACE;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')));
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
          else p.resolve(msg.result);
        } else if (msg.method) {
          for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
        }
      });
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    if (this.trace) {
      const extra = params && params.touchPoints ? JSON.stringify(params.touchPoints) : '';
      console.log(`    > ${method} ${params && params.type ? params.type : ''} ${extra}`.trim());
    }
    return new Promise((resolve, reject) => {
      // A command that never answers usually means the page is stuck; fail loudly instead of hanging.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 20000);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function launchChrome(binary, userDataDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-background-networking',
    '--mute-audio',
    '--hide-scrollbars',
    '--window-size=1280,900',
    'about:blank',
  ];
  const proc = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not announce a DevTools endpoint in time:\n' + stderr.slice(-800))), 20000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, wsUrl: m[1] });
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (code ${code}):\n${stderr.slice(-800)}`));
    });
  });
}

// ------------------------------------------------------------------- harness
let passed = 0;
function check(cond, label) {
  if (!cond) throw new Error('Check failed: ' + label);
  passed++;
  console.log('  ok  ' + label);
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Space: { key: ' ', code: 'Space', vk: 32 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  KeyP: { key: 'p', code: 'KeyP', vk: 80 },
  KeyM: { key: 'm', code: 'KeyM', vk: 77 },
};

/** One browser tab attached to the CDP browser session. */
class PageSession {
  constructor(cdp) {
    this.cdp = cdp;
    this.pageErrors = [];
    this.targetId = null;
    this.sessionId = null;
  }

  async open() {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.cdp.on('Runtime.exceptionThrown', (p, sid) => {
      if (sid !== sessionId) return;
      this.pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'unknown exception');
    });
    this.cdp.on('Runtime.consoleAPICalled', (p, sid) => {
      if (sid !== sessionId || p.type !== 'error') return;
      this.pageErrors.push(
        (p.args || [])
          .map((a) => a.value || a.description || '')
          .join(' ')
      );
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    return this;
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  async close() {
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      /* ignore */
    }
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error('Page JS error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result.value;
  }

  async waitFor(expression, { timeout = 6000, label = expression } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.evaluate(expression);
        if (v) return v;
      } catch (err) {
        lastErr = err; // the execution context can vanish briefly while navigating
      }
      await sleep(40);
    }
    throw new Error('Timed out waiting for: ' + label + (lastErr ? ` (${lastErr.message})` : ''));
  }

  async goto(url) {
    await this.send('Page.navigate', { url });
    await this.waitFor(`!!(window.__paradox && document.readyState === 'complete')`, { label: 'app boot: ' + url });
    await this.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
  }

  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(ARTIFACTS, name);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    console.log('  shot ' + path.relative(ROOT, file));
  }

  async press(name) {
    const k = KEYS[name];
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async tap(x, y) {
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    await sleep(40);
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  async centerOf(selector) {
    const r = await this.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`
    );
    if (!r || !(r.w > 0)) throw new Error('Element not visible: ' + selector);
    return r;
  }
}

// ---------------------------------------------------------------- desktop run
async function desktopPass(page, base) {
  console.log('\nDesktop 1280x900');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`${base}/index.html`);

  await page.waitFor(`__paradox.state.status === 'ready'`);
  check(
    await page.evaluate(`(() => {
      const st = (id) => getComputedStyle(document.getElementById(id)).display;
      const c = document.getElementById('board');
      const g = c.getContext('2d');
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let bright = 0;
      for (let i = 0; i < d.length; i += 4 * 97) if (d[i] + d[i + 1] + d[i + 2] > 150) bright++;
      return st('overlay-start') !== 'none' && st('overlay-pause') === 'none' && st('overlay-over') === 'none'
        && c.clientWidth > 380 && c.width === Math.round(c.clientWidth * Math.min(devicePixelRatio, 2)) && bright > 60;
    })()`),
    'start screen is up and the board is rendered'
  );
  await sleep(350);
  await page.shot('01-start.png');

  // --- start the run
  await page.press('Enter');
  await page.waitFor(`__paradox.state.status === 'playing'`, { label: 'Enter starts the run' });
  check(await page.evaluate(`document.getElementById('overlay-start').hidden`), 'start overlay hides when playing');
  await sleep(420);
  check(
    await page.evaluate(`(() => { const s = __paradox.state; return s.snake[0].x > 12 && s.timeMs > 300; })()`),
    'snake moves right on its own after starting'
  );
  // the renderer glides the head between grid cells using the frame's leftover time
  const glide = await page.evaluate(`(() => {
    const s = __paradox.state, E = __paradox.engine;
    if (!s.prevSnake) return null;
    const a = Math.max(0, Math.min(1, s.accumMs / E.tickInterval(s)));
    const chain = E.chainAt(s.prevSnake, s.snake, a);
    return { alpha: a, headX: chain[0].x, cellX: s.snake[0].x };
  })()`);
  check(glide && glide.alpha > 0 && glide.alpha < 1 && glide.headX > glide.cellX - 1 && glide.headX < glide.cellX, 'head is interpolated between grid cells (smooth glide, not cell teleporting)');

  // --- eat three fruits -> combo x3 and a paradox shard
  for (let i = 1; i <= 3; i++) {
    await page.evaluate(`(() => { const s = __paradox.state; const h = s.snake[0]; s.food = { x: h.x + s.dir.x, y: h.y + s.dir.y }; return true; })()`);
    await page.waitFor(`__paradox.state.fruitsEaten >= ${i}`, { label: `fruit ${i} eaten` });
  }
  await sleep(110);
  const afterThree = await page.evaluate(`(() => { const s = __paradox.state; return { score: s.score, combo: s.combo, len: s.snake.length, shard: !!s.shard, text: document.getElementById('score').textContent, comboText: document.getElementById('combo-value').textContent, pips: document.querySelectorAll('.pip.on').length }; })()`);
  check(afterThree.score === 60 && afterThree.combo === 3 && afterThree.len === 7, 'three bites: score 60, combo x3, length 7');
  check(afterThree.shard === true, 'every 3rd fruit drops a paradox shard');
  check(afterThree.text === '60' && afterThree.comboText === '×3' && afterThree.pips === 1, 'HUD shows score, combo and rewind charge');
  await page.shot('02-play.png');

  // --- 4th fruit -> overdrive orb -> grab it -> eat during overdrive for double score
  // re-centre the snake first so it has room before the right wall
  await page.evaluate(`(() => { const s = __paradox.state; s.snake = [8, 7, 6, 5].map((x) => ({ x, y: 12 })); s.prevSnake = null; s.dir = { x: 1, y: 0 }; s.queue = []; s.food = { x: 2, y: 2 }; s.accumMs = 0; return true; })()`);
  await page.evaluate(`(() => { const s = __paradox.state; const h = s.snake[0]; s.food = { x: h.x + s.dir.x, y: h.y + s.dir.y }; return true; })()`);
  await page.waitFor(`__paradox.state.fruitsEaten >= 4`);
  check(await page.evaluate(`!!__paradox.state.orb`), 'every 4th fruit drops an overdrive orb');
  await page.evaluate(`(() => { const s = __paradox.state; const h = s.snake[0]; s.orb = { x: h.x + s.dir.x, y: h.y + s.dir.y, ttlMs: 8000, ttlMax: 8000 }; s.food = { x: 2, y: 2 }; return true; })()`);
  await page.waitFor(`__paradox.state.overdriveMsLeft > 0`, { label: 'orb pickup starts overdrive' });
  check(
    await page.evaluate(`(() => { const s = __paradox.state; return document.getElementById('overdrive').classList.contains('active') && __paradox.engine.effectiveTps(s) > s.speedTps; })()`),
    'overdrive badge is active and the snake speeds up'
  );
  const scoreBefore = await page.evaluate(`__paradox.state.score`);
  await page.evaluate(`(() => { const s = __paradox.state; const h = s.snake[0]; s.food = { x: h.x + s.dir.x, y: h.y + s.dir.y }; return true; })()`);
  await page.waitFor(`__paradox.state.score > ${scoreBefore} + 10`);
  check(await page.evaluate(`__paradox.state.score === ${scoreBefore} + 100`), 'overdrive fruit scores 10 x combo(5) x 2 = 100');
  await sleep(120);
  await page.shot('03-overdrive.png');

  // --- stage a clean crash: snake on the left of row 8 heading right, let it hit the wall
  await page.evaluate(`(() => { const s = __paradox.state; s.snake = [4, 3, 2, 1].map((x) => ({ x, y: 8 })); s.prevSnake = null; s.dir = { x: 1, y: 0 }; s.queue = []; s.food = { x: 20, y: 18 }; s.orb = null; s.shard = null; return true; })()`);
  await page.waitFor(`__paradox.state.snake[0].x >= 12`, { label: 'snake runs across the board' });
  await page.waitFor(`__paradox.state.status === 'dying'`, { timeout: 6000, label: 'wall crash enters slow motion' });
  const dying = await page.evaluate(`(() => { const s = __paradox.state; return { cause: s.deathCause, rewinds: s.rewindsLeft, banner: !document.getElementById('banner-dying').hidden, text: document.getElementById('dying-text').textContent, time: s.timeMs, x: s.snake[0].x }; })()`);
  check(dying.cause === 'wall' && dying.banner && /SPACE/.test(dying.text), 'crash freezes in slow motion and asks for SPACE to rewind');
  await sleep(160);
  await page.shot('04-dying.png');

  // --- SPACE rewinds: scrub back, restore the timeline, spend a charge
  await page.press('Space');
  await page.waitFor(`__paradox.state.status === 'rewinding'`, { label: 'Space starts the rewind' });
  await sleep(170);
  const mid = await page.evaluate(`(() => { const s = __paradox.state; return { status: s.status, idx: s.rewind ? s.rewind.idx : null, from: s.rewind ? s.rewind.fromIdx : null, target: s.rewind ? s.rewind.targetIdx : null, banner: !document.getElementById('banner-rewind').hidden }; })()`);
  check(mid.status === 'rewinding' && mid.banner && mid.idx < mid.from && mid.idx > mid.target, 'rewind scrubs back through the timeline (not an instant jump)');
  await page.shot('05-rewind.png');
  await page.waitFor(`__paradox.state.status === 'playing'`, { timeout: 2500, label: 'rewind finishes' });
  const afterRewind = await page.evaluate(`(() => { const s = __paradox.state; return { x: s.snake[0].x, y: s.snake[0].y, time: s.timeMs, rewinds: s.rewindsLeft, used: s.rewindsUsed, pips: document.querySelectorAll('.pip.on').length, banner: !document.getElementById('banner-dying').hidden }; })()`);
  check(afterRewind.x < 23 && afterRewind.x >= 0 && afterRewind.y >= 0 && afterRewind.y < 24, 'snake is back on the board, alive');
  check(afterRewind.used === 1 && afterRewind.rewinds === dying.rewinds - 1 && afterRewind.pips === dying.rewinds - 1, 'one rewind charge was spent');
  const travelled = dying.time - afterRewind.time;
  check(travelled >= 2000 && travelled <= 2700, `play clock jumped back ${Math.round(travelled)}ms (window 2600ms)`);
  check(afterRewind.banner === false, 'rewind banners are cleared');
  await sleep(140);
  await page.shot('06-after-rewind.png');

  // --- no charges left: the next crash ends the run
  await page.waitFor(`__paradox.state.status === 'dying'`, { timeout: 6000, label: 'second crash (no charges left)' });
  check(await page.evaluate(`/No rewind charges/.test(document.getElementById('dying-text').textContent)`), 'with zero charges the banner says so');
  await page.waitFor(`__paradox.state.status === 'gameover'`, { timeout: 3000, label: 'slow-mo window expires into game over' });
  // a reflexive Space right after game over must NOT skip the results screen
  await page.press('Space');
  await sleep(50);
  const stillOver = await page.evaluate(`__paradox.state.status`);
  const overNow = await page.evaluate(`(() => { const s = __paradox.state; return { score: s.score, best: __paradox.best, stored: localStorage.getItem('paradox.best'), shown: !document.getElementById('overlay-over').hidden, card: document.getElementById('over-card').classList.contains('is-best'), final: document.getElementById('final-score').textContent, eyebrow: document.getElementById('over-eyebrow').textContent, statRewinds: document.getElementById('stat-rewinds').textContent, statFruits: document.getElementById('stat-fruits').textContent }; })()`);
  check(overNow.shown && overNow.final === overNow.score.toLocaleString('en-US'), 'game over overlay shows the final score');
  check(overNow.card && overNow.eyebrow === 'New high score' && overNow.stored === String(overNow.score), 'a new best is highlighted and saved to localStorage');
  check(overNow.statRewinds === '1' && overNow.statFruits === '4', 'run stats are filled in (4 fruits, 1 rewind)');
  await sleep(430);
  await page.shot('07-gameover.png');

  // --- restart: the lock has expired by now, so Enter starts a fresh run
  check(stillOver === 'gameover', 'restart keys are locked briefly so mashing rewind cannot skip the results');
  await page.press('Enter');
  await page.waitFor(`__paradox.state.status === 'playing'`, { label: 'Enter restarts after game over' });
  check(
    await page.evaluate(`(() => { const s = __paradox.state; return s.score === 0 && s.rewindsUsed === 0 && s.rewindsLeft === 1 && s.snake.length === 4 && document.getElementById('overlay-over').hidden && document.getElementById('best').textContent === __paradox.best.toLocaleString('en-US'); })()`),
    'restart resets the run and keeps the best score'
  );

  // --- pause toggle
  await page.press('KeyP');
  await sleep(80);
  check(await page.evaluate(`__paradox.state.status === 'paused' && !document.getElementById('overlay-pause').hidden && document.getElementById('btn-pause').disabled === false`), 'P pauses');
  const pausedTime = await page.evaluate(`__paradox.state.timeMs`);
  await sleep(250);
  check((await page.evaluate(`__paradox.state.timeMs`)) === pausedTime, 'the play clock is frozen while paused');
  await page.shot('07b-paused.png');
  await page.press('KeyP');
  await page.waitFor(`__paradox.state.status === 'playing'`, { label: 'P resumes' });

  // --- arrow keys steer (with a reversal rejected)
  await page.evaluate(`(() => { const s = __paradox.state; s.snake = [12, 11, 10, 9].map((x) => ({ x, y: 12 })); s.prevSnake = null; s.dir = { x: 1, y: 0 }; s.queue = []; s.food = { x: 2, y: 2 }; s.accumMs = 0; return true; })()`);
  await page.press('ArrowLeft');
  await sleep(40);
  check(await page.evaluate(`__paradox.state.dir.x === 1 && __paradox.state.queue.length === 0`), 'reversing into yourself is ignored');
  await page.press('ArrowUp');
  await page.waitFor(`__paradox.state.dir.y === -1`, { label: 'ArrowUp turns the snake' });
  await page.press('ArrowLeft');
  await page.waitFor(`__paradox.state.dir.x === -1`, { label: 'second queued turn applies on the next step' });
  await page.press('KeyM');
  await sleep(60);
  check(await page.evaluate(`__paradox.audio.muted === true && document.getElementById('btn-mute').getAttribute('aria-pressed') === 'true' && localStorage.getItem('paradox.muted') === '1'`), 'M mutes and persists the preference');
  await page.press('KeyM');
  await sleep(60);
  check(await page.evaluate(`__paradox.audio.muted === false`), 'M unmutes');

  check(page.pageErrors.length === 0, 'no console errors or uncaught exceptions on desktop' + (page.pageErrors.length ? ': ' + page.pageErrors.join(' | ') : ''));
}

// ------------------------------------------------------------------ touch run
async function touchPass(page, base) {
  console.log('\nTouch device 390x844');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`${base}/index.html?touch=1`);
  await page.waitFor(`__paradox.state.status === 'ready'`);
  check(
    await page.evaluate(`(() => {
      const t = document.getElementById('touch');
      const o = document.getElementById('overlay-start');
      const c = document.getElementById('board');
      return document.body.classList.contains('has-touch') && getComputedStyle(t).display === 'flex' && getComputedStyle(o).position === 'fixed'
        && c.getBoundingClientRect().width >= 320 && document.documentElement.scrollWidth <= window.innerWidth;
    })()`),
    'touch layout: dpad + rewind button shown, start card is a full-screen sheet, no horizontal overflow'
  );
  await sleep(350);
  await page.shot('08-mobile-start.png');

  const startBtn = await page.centerOf('#btn-start');
  await page.tap(startBtn.x, startBtn.y);
  await page.waitFor(`__paradox.state.status === 'playing'`, { label: 'tapping START begins the run' });

  // swipe up on the board
  const board = await page.centerOf('#board');
  await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: board.x, y: board.y + 40, id: 7 }] });
  await page.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: board.x, y: board.y - 30, id: 7 }] });
  await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitFor(`__paradox.state.dir.y === -1`, { label: 'swipe up turns the snake' });

  // dpad left, then the rewind button
  const leftBtn = await page.centerOf('.dpad .left');
  await page.tap(leftBtn.x, leftBtn.y);
  await page.waitFor(`__paradox.state.dir.x === -1`, { label: 'dpad tap turns the snake' });
  await sleep(120);
  await page.shot('09-mobile-play.png');

  const rwBtn = await page.centerOf('#btn-touch-rewind');
  await page.tap(rwBtn.x, rwBtn.y);
  await page.waitFor(`__paradox.state.status === 'rewinding'`, { label: 'rewind button starts a rewind' });
  await page.waitFor(`__paradox.state.status === 'playing'`, { timeout: 2500, label: 'touch rewind finishes' });
  check(await page.evaluate(`__paradox.state.rewindsUsed >= 1 && document.querySelectorAll('.pip.on').length === __paradox.state.rewindsLeft`), 'touch rewind spent a charge and the pips agree');

  // landscape sanity (visual)
  await page.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true });
  await sleep(450);
  check(await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), 'landscape phone: no horizontal overflow');
  await page.shot('10-mobile-landscape.png');

  check(page.pageErrors.length === 0, 'no console errors or uncaught exceptions on touch' + (page.pageErrors.length ? ': ' + page.pageErrors.join(' | ') : ''));
}

// ------------------------------------------------------------------ file:// run
async function filePass(page) {
  console.log('\nDirect file:// open (no server)');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1, mobile: false });
  await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
  await page.waitFor(`__paradox.state.status === 'ready'`);
  await page.press('Enter');
  await page.waitFor(`__paradox.state.status === 'playing'`, { label: 'Enter starts a run from file://' });
  await sleep(380);
  check(await page.evaluate(`__paradox.state.timeMs > 250 && __paradox.state.snake[0].x > 12`), 'double-clicking index.html works with no server (classic scripts, no fetches)');
  check(page.pageErrors.length === 0, 'no console errors when opened from disk' + (page.pageErrors.length ? ': ' + page.pageErrors.join(' | ') : ''));
}

// ----------------------------------------------------------------------- main
async function main() {
  const binary = findChrome();
  if (!binary) {
    console.error('No Chrome/Chromium binary found. Set CHROME_PATH to an existing browser binary and re-run.');
    process.exit(2);
  }
  console.log('Chrome:', binary);

  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const { server, port } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradox-smoke-'));
  let chrome = null;
  let cdp = null;
  let desktop = null;
  let touch = null;

  try {
    chrome = await launchChrome(binary, userDataDir);
    cdp = new CDP(chrome.wsUrl);
    await cdp.connect();

    desktop = await new PageSession(cdp).open();
    await desktopPass(desktop, base);
    await desktop.close();

    // A separate tab keeps the touch emulation clean from the desktop session.
    touch = await new PageSession(cdp).open();
    await touchPass(touch, base);
    await touch.close();

    const local = await new PageSession(cdp).open();
    await filePass(local);
    await local.close();

    console.log(`\nAll ${passed} browser checks passed. Screenshots: ${path.relative(process.cwd(), ARTIFACTS)}/`);
  } finally {
    try {
      if (cdp) cdp.close();
    } catch {
      /* ignore */
    }
    try {
      chrome?.proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    server.close();
    await sleep(150);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('\nSMOKE TEST FAILED\n' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
