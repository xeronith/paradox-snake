/*
 * PARADOX — renderer & juice
 *
 * Everything on the board is drawn on one 720x720 logical canvas (24 cells of 30px)
 * that is scaled to whatever size CSS gives it. The renderer also owns purely
 * cosmetic state (particles, floating score text, rings, flashes, screen shake and
 * the fading "echo" trails left behind by rewinds) so the engine stays deterministic.
 */
(function (root) {
  'use strict';
  const Engine = root.ParadoxEngine;

  const CELL = 30;
  const SIZE = 720;
  const TAU = Math.PI * 2;

  const C = {
    mint: '#5dffb5',
    cyan: '#4fdcff',
    amber: '#ffb547',
    orange: '#ff8a3d',
    pink: '#ff4fd8',
    violet: '#8b6cff',
    red: '#ff4d6d',
    blue: '#3f7bff',
    icy: '#c7f4ff',
    gold: '#ffe27a',
    white: '#ffffff',
    dim: '#9fb0e0',
  };
  const SNAKE_NORMAL = ['#9dffd0', '#2fe0c8', '#3f7bff'];
  const SNAKE_OVERDRIVE = ['#fff6b0', '#ffb347', '#ff4f8b'];
  const SNAKE_REWIND = ['#e8fcff', '#5fd0ff', '#6f7bff'];
  // Lightning bolt silhouette in a unit box (-1..1), y down.
  const BOLT = [
    [0.2, -1],
    [-0.62, 0.14],
    [-0.08, 0.14],
    [-0.26, 1],
    [0.62, -0.2],
    [0.07, -0.2],
  ];

  // ---------------------------------------------------------------- helpers
  function clamp(v, a, b) {
    return v < a ? a : v > b ? b : v;
  }
  function rand(a, b) {
    return a + Math.random() * (b - a);
  }
  function cellPx(v) {
    return (v + 0.5) * CELL;
  }
  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgba(hex, a) {
    const [r, g, b] = hexToRgb(hex);
    return `rgba(${r},${g},${b},${a})`;
  }
  function roundRectPath(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function strokePoly(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
  }
  function fillCircle(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  }
  function toPixels(cells) {
    const out = new Array(cells.length);
    for (let i = 0; i < cells.length; i++) out[i] = { x: cellPx(cells[i].x), y: cellPx(cells[i].y) };
    return out;
  }

  // --------------------------------------------------------------------- fx
  function createFx() {
    return {
      particles: [],
      texts: [],
      rings: [],
      ghosts: [],
      flashes: [],
      shake: 0,
      offX: 0,
      offY: 0,
      ember: 0,
    };
  }

  function resetFx(fx) {
    fx.particles.length = 0;
    fx.texts.length = 0;
    fx.rings.length = 0;
    fx.ghosts.length = 0;
    fx.flashes.length = 0;
    fx.shake = 0;
    fx.offX = 0;
    fx.offY = 0;
    fx.ember = 0;
  }

  function mkParticle(x, y, vx, vy, life, size, color, drag, grav) {
    return { x, y, vx, vy, life, max: life, size, color, drag: drag == null ? 2.4 : drag, grav: grav || 0 };
  }

  // ------------------------------------------------------------- drawing bits
  function drawBackground(ctx) {
    ctx.fillStyle = '#060714';
    ctx.fillRect(0, 0, SIZE, SIZE);

    // faint central bloom
    const g = ctx.createRadialGradient(SIZE * 0.5, SIZE * 0.46, 40, SIZE * 0.5, SIZE * 0.5, SIZE * 0.72);
    g.addColorStop(0, 'rgba(70, 96, 255, 0.10)');
    g.addColorStop(0.55, 'rgba(40, 60, 180, 0.04)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SIZE, SIZE);

    // grid
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(126, 150, 255, 0.055)';
    ctx.beginPath();
    for (let i = 1; i < Engine.COLS; i++) {
      const p = i * CELL + 0.5;
      ctx.moveTo(p, 0);
      ctx.lineTo(p, SIZE);
      ctx.moveTo(0, p);
      ctx.lineTo(SIZE, p);
    }
    ctx.stroke();

    // every 6th line a touch brighter, as a spatial aid
    ctx.strokeStyle = 'rgba(126, 150, 255, 0.08)';
    ctx.beginPath();
    for (let i = 6; i < Engine.COLS; i += 6) {
      const p = i * CELL + 0.5;
      ctx.moveTo(p, 0);
      ctx.lineTo(p, SIZE);
      ctx.moveTo(0, p);
      ctx.lineTo(SIZE, p);
    }
    ctx.stroke();

    // Vignette
    const v = ctx.createRadialGradient(SIZE / 2, SIZE / 2, SIZE * 0.36, SIZE / 2, SIZE / 2, SIZE * 0.74);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(0,0,0,0.42)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, SIZE, SIZE);
  }

  function drawTtlRing(ctx, x, y, frac, rgb, t) {
    const r = CELL * 0.47;
    ctx.lineCap = 'round';
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = `rgba(${rgb},0.16)`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.stroke();
    if (frac > 0.01) {
      const urgent = frac < 0.3;
      if (urgent) {
        const blink = 0.55 + 0.45 * Math.sin(t * 18);
        ctx.strokeStyle = `rgba(255, 110, 130, ${0.9 * blink})`;
      } else {
        ctx.strokeStyle = `rgba(${rgb},0.9)`;
      }
      ctx.beginPath();
      ctx.arc(x, y, r, -Math.PI / 2, -Math.PI / 2 + TAU * frac);
      ctx.stroke();
    }
  }

  function drawFood(ctx, x, y, t, item) {
    const pulse = 0.5 + 0.5 * Math.sin(t * 4.2 + (item.x + item.y) * 0.7);
    const r = CELL * (0.26 + 0.03 * pulse);

    const glow = ctx.createRadialGradient(x, y, r * 0.3, x, y, r * 3.3);
    glow.addColorStop(0, 'rgba(255, 170, 60, 0.46)');
    glow.addColorStop(0.5, 'rgba(255, 140, 40, 0.12)');
    glow.addColorStop(1, 'rgba(255, 140, 40, 0)');
    ctx.fillStyle = glow;
    fillCircle(ctx, x, y, r * 3.3);

    // slow-turning sparkle cross
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(t * 0.8);
    ctx.strokeStyle = 'rgba(255, 246, 205, 0.8)';
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    for (let i = 0; i < 4; i++) {
      ctx.rotate(Math.PI / 2);
      ctx.beginPath();
      ctx.moveTo(r * 1.5, 0);
      ctx.lineTo(r * 1.95, 0);
      ctx.stroke();
    }
    ctx.restore();

    const bg = ctx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.1, x, y, r);
    bg.addColorStop(0, '#fff8d2');
    bg.addColorStop(0.45, '#ffc24d');
    bg.addColorStop(1, '#ff7a1a');
    ctx.fillStyle = bg;
    fillCircle(ctx, x, y, r);

    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    fillCircle(ctx, x - r * 0.32, y - r * 0.36, r * 0.17);
  }

  function drawShard(ctx, x, y, t, item) {
    const frac = clamp(item.ttlMs / item.ttlMax, 0, 1);
    const pop = clamp((item.ttlMax - item.ttlMs) / 220, 0, 1);
    const pulse = 0.5 + 0.5 * Math.sin(t * 5.2);
    const s = CELL * (0.29 + 0.025 * pulse) * (0.55 + 0.45 * pop);

    const glow = ctx.createRadialGradient(x, y, s * 0.2, x, y, s * 3.1);
    glow.addColorStop(0, 'rgba(79, 220, 255, 0.42)');
    glow.addColorStop(0.5, 'rgba(79, 220, 255, 0.10)');
    glow.addColorStop(1, 'rgba(79, 220, 255, 0)');
    ctx.fillStyle = glow;
    fillCircle(ctx, x, y, s * 3.1);

    drawTtlRing(ctx, x, y, frac, '79, 220, 255', t);

    // crystal diamond
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4 + Math.sin(t * 1.6) * 0.07);
    const dg = ctx.createLinearGradient(-s, -s, s, s);
    dg.addColorStop(0, '#e3fcff');
    dg.addColorStop(0.45, '#3fd4ff');
    dg.addColorStop(1, '#1458ff');
    roundRectPath(ctx, -s, -s, s * 2, s * 2, s * 0.42);
    ctx.fillStyle = dg;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.stroke();
    ctx.restore();

    // counter-clockwise rewind arrow
    const r = s * 0.5;
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2, s * 0.19);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI * 0.1, -Math.PI, true);
    ctx.stroke();
    // arrowhead at the leftmost point, pointing down (the direction of travel)
    const ex = -r;
    const ey = 0;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(ex, ey + r * 0.72);
    ctx.lineTo(ex + r * 0.5, ey - r * 0.12);
    ctx.lineTo(ex - r * 0.5, ey - r * 0.12);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawOrb(ctx, x, y, t, item) {
    const frac = clamp(item.ttlMs / item.ttlMax, 0, 1);
    const pop = clamp((item.ttlMax - item.ttlMs) / 220, 0, 1);
    const pulse = 0.5 + 0.5 * Math.sin(t * 6.4);
    const r = CELL * (0.285 + 0.02 * pulse) * (0.55 + 0.45 * pop);

    const glow = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 3.2);
    glow.addColorStop(0, 'rgba(255, 79, 216, 0.46)');
    glow.addColorStop(0.5, 'rgba(255, 79, 216, 0.10)');
    glow.addColorStop(1, 'rgba(255, 79, 216, 0)');
    ctx.fillStyle = glow;
    fillCircle(ctx, x, y, r * 3.2);

    drawTtlRing(ctx, x, y, frac, '255, 79, 216', t);

    const bg = ctx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.1, x, y, r);
    bg.addColorStop(0, '#ffe6fb');
    bg.addColorStop(0.4, '#ff58d9');
    bg.addColorStop(1, '#7a1cff');
    ctx.fillStyle = bg;
    fillCircle(ctx, x, y, r);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath();
    ctx.arc(x, y, r - 0.5, 0, TAU);
    ctx.stroke();

    const s = r * 0.92;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    for (let i = 0; i < BOLT.length; i++) {
      const X = x + BOLT[i][0] * s;
      const Y = y + BOLT[i][1] * s;
      if (i === 0) ctx.moveTo(X, Y);
      else ctx.lineTo(X, Y);
    }
    ctx.closePath();
    ctx.fill();
  }

  function drawPickups(ctx, items, t) {
    if (items.food) drawFood(ctx, cellPx(items.food.x), cellPx(items.food.y), t, items.food);
    if (items.shard) drawShard(ctx, cellPx(items.shard.x), cellPx(items.shard.y), t, items.shard);
    if (items.orb) drawOrb(ctx, cellPx(items.orb.x), cellPx(items.orb.y), t, items.orb);
  }

  function headDirection(pts) {
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[0].x - pts[i].x;
      const dy = pts[0].y - pts[i].y;
      const len = Math.hypot(dx, dy);
      if (len > 0.75) return { x: dx / len, y: dy / len };
    }
    return { x: 1, y: 0 };
  }

  function drawSnake(ctx, chain, pal, dim) {
    if (!chain || !chain.length) return;
    const pts = toPixels(chain);
    const head = pts[0];
    const tail = pts[pts.length - 1];
    ctx.save();
    if (dim != null) ctx.globalAlpha = dim;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (pts.length >= 2) {
      let body;
      if (Math.hypot(head.x - tail.x, head.y - tail.y) > 6) {
        body = ctx.createLinearGradient(head.x, head.y, tail.x, tail.y);
        body.addColorStop(0, pal[0]);
        body.addColorStop(0.55, pal[1]);
        body.addColorStop(1, pal[2]);
      } else {
        body = pal[1];
      }
      // soft outer glow (two translucent passes are far cheaper than shadowBlur)
      ctx.strokeStyle = rgba(pal[1], 0.07);
      ctx.lineWidth = CELL * 1.2;
      strokePoly(ctx, pts);
      ctx.strokeStyle = rgba(pal[1], 0.17);
      ctx.lineWidth = CELL * 0.9;
      strokePoly(ctx, pts);
      // body tube
      ctx.strokeStyle = body;
      ctx.lineWidth = CELL * 0.66;
      strokePoly(ctx, pts);
      // glossy ridge
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.lineWidth = CELL * 0.14;
      strokePoly(ctx, pts);
    }

    // head
    const r = CELL * 0.42;
    const halo = ctx.createRadialGradient(head.x, head.y, r * 0.4, head.x, head.y, r * 2.8);
    halo.addColorStop(0, rgba(pal[0], 0.4));
    halo.addColorStop(0.55, rgba(pal[0], 0.11));
    halo.addColorStop(1, rgba(pal[0], 0));
    ctx.fillStyle = halo;
    fillCircle(ctx, head.x, head.y, r * 2.8);

    const dir = headDirection(pts);
    const hg = ctx.createRadialGradient(head.x - dir.x * r * 0.3, head.y - dir.y * r * 0.3, r * 0.1, head.x, head.y, r);
    hg.addColorStop(0, '#ffffff');
    hg.addColorStop(0.3, pal[0]);
    hg.addColorStop(1, pal[1]);
    ctx.fillStyle = hg;
    fillCircle(ctx, head.x, head.y, r);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.beginPath();
    ctx.arc(head.x, head.y, r - 0.6, 0, TAU);
    ctx.stroke();

    // eyes look where the head is heading
    const px = -dir.y;
    const py = dir.x;
    for (const s of [-1, 1]) {
      const ex = head.x + dir.x * r * 0.22 + px * s * r * 0.42;
      const ey = head.y + dir.y * r * 0.22 + py * s * r * 0.42;
      ctx.fillStyle = '#ffffff';
      fillCircle(ctx, ex, ey, r * 0.3);
      ctx.fillStyle = '#081022';
      fillCircle(ctx, ex + dir.x * r * 0.11, ey + dir.y * r * 0.11, r * 0.16);
    }
    ctx.restore();
  }

  function drawEdgeTint(ctx, mode, t) {
    let col = null;
    let strength = 0;
    if (mode === 'rewind') {
      col = C.cyan;
      strength = 0.26 + 0.06 * Math.sin(t * 9);
    } else if (mode === 'dying') {
      col = C.red;
      strength = 0.25 + 0.12 * Math.sin(t * 16);
    } else if (mode === 'overdrive') {
      col = C.pink;
      strength = 0.16 + 0.05 * Math.sin(t * 5);
    }
    if (!col) return;
    const g = ctx.createRadialGradient(SIZE / 2, SIZE / 2, SIZE * 0.2, SIZE / 2, SIZE / 2, SIZE * 0.72);
    g.addColorStop(0, rgba(col, 0));
    g.addColorStop(0.62, rgba(col, strength * 0.22));
    g.addColorStop(1, rgba(col, strength));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, SIZE, SIZE);
    if (mode === 'rewind') {
      ctx.fillStyle = rgba(C.cyan, 0.05);
      ctx.fillRect(0, 0, SIZE, SIZE);
    }
  }

  function drawBorder(ctx, mode, t) {
    let col = '#7c9cff';
    if (mode === 'rewind') col = C.cyan;
    else if (mode === 'overdrive') col = C.pink;
    else if (mode === 'dying') col = C.red;
    const pulse = 0.5 + 0.5 * Math.sin(t * 2.2);
    ctx.save();
    ctx.lineJoin = 'round';
    roundRectPath(ctx, 3, 3, SIZE - 6, SIZE - 6, 20);
    ctx.strokeStyle = rgba(col, mode === 'normal' ? 0.08 + 0.05 * pulse : 0.3 + 0.14 * pulse);
    ctx.lineWidth = 10;
    ctx.stroke();
    roundRectPath(ctx, 3, 3, SIZE - 6, SIZE - 6, 20);
    ctx.strokeStyle = rgba(col, mode === 'normal' ? 0.45 : 0.9);
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  // ---------------------------------------------------------------- renderer
  function createRenderer(canvas) {
    const ctx = canvas.getContext('2d');
    const reduceMQ = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : null;
    const reduceMotion = !!(reduceMQ && reduceMQ.matches);
    const fx = createFx();
    let scale = SIZE; // device pixels per logical pixel

    function ensureBacking() {
      const cssW = canvas.clientWidth || SIZE;
      const dpr = Math.min(root.devicePixelRatio || 1, 2);
      const px = Math.max(1, Math.round(cssW * dpr));
      if (canvas.width !== px || canvas.height !== px) {
        canvas.width = px;
        canvas.height = px;
      }
      scale = canvas.width / SIZE;
    }

    // --- fx spawners -------------------------------------------------------
    function burst(x, y, o) {
      const count = reduceMotion ? Math.ceil(o.count * 0.35) : o.count;
      for (let i = 0; i < count; i++) {
        const ang = o.angle != null ? o.angle + rand(-o.spread, o.spread) : rand(0, TAU);
        const sp = rand(o.speed[0], o.speed[1]);
        const color = Array.isArray(o.color) ? o.color[i % o.color.length] : o.color;
        fx.particles.push(
          mkParticle(
            x + rand(-o.jitter, o.jitter),
            y + rand(-o.jitter, o.jitter),
            Math.cos(ang) * sp,
            Math.sin(ang) * sp,
            rand(o.life[0], o.life[1]),
            rand(o.size[0], o.size[1]),
            color,
            o.drag == null ? 2.4 : o.drag,
            o.grav || 0
          )
        );
      }
      if (fx.particles.length > 650) fx.particles.splice(0, fx.particles.length - 650);
    }

    function ring(x, y, r, color, life, lw) {
      fx.rings.push({ x, y, maxR: r, life, max: life, color, lw: lw || 3 });
    }

    function text(x, y, str, o) {
      fx.texts.push({
        x,
        y,
        text: str,
        life: o.life || 850,
        max: o.life || 850,
        color: o.color || C.white,
        size: o.size || 21,
        vy: o.vy || 40,
      });
      if (fx.texts.length > 40) fx.texts.shift();

      // Stack rapid pickups into a readable ladder: the newest label keeps its spot,
      // any older label in the same column that it would cover is lifted above it.
      const column = fx.texts.filter((tx) => Math.abs(tx.x - x) < 110).reverse(); // newest first
      const placed = [];
      for (const tx of column) {
        const half = tx.size * 0.5 + 4;
        for (let iter = 0; iter < 14; iter++) {
          const top = tx.y - half;
          const bottom = tx.y + half;
          let hit = null;
          for (const iv of placed) {
            if (top < iv.bottom && bottom > iv.top && (!hit || iv.top < hit.top)) hit = iv;
          }
          if (!hit) break;
          tx.y = hit.top - half - 2;
        }
        placed.push({ top: tx.y - half, bottom: tx.y + half });
      }
    }

    function flash(color, alpha) {
      fx.flashes.push({ color, alpha, max: alpha, decay: 2.2 });
    }

    function shake(px) {
      if (reduceMotion) return;
      fx.shake = Math.min(22, Math.max(fx.shake, px));
    }

    /**
     * Translate an engine event into cosmetic feedback. Never mutates game state.
     */
    function handleEvent(e) {
      switch (e.type) {
        case 'eat': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          const cols = e.overdrive ? [C.gold, C.amber, C.pink, '#ffffff'] : [C.amber, C.gold, '#ffffff'];
          burst(x, y, { count: 16 + e.combo * 3, speed: [70, 300], life: [260, 560], size: [3, 7.5], color: cols, drag: 2.6, grav: 90 });
          ring(x, y, CELL * (1.25 + e.combo * 0.12), e.overdrive ? C.pink : C.amber, 380, 3.5);
          // combo label first (older = gets lifted), then the score right above the bite
          if (e.combo > 1) {
            text(x, y - CELL * 1.6, `COMBO ×${e.combo}`, { color: e.combo >= 4 ? C.pink : C.gold, size: 14 + e.combo, life: 800, vy: 30 });
          }
          text(x, y - CELL * 0.7, `+${e.gain}`, { color: e.overdrive ? C.gold : C.amber, size: 22 + e.combo * 1.6, life: 900 });
          shake(1.4 + e.combo * 0.55);
          break;
        }
        case 'spawn': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          if (e.kind === 'shard') {
            ring(x, y, CELL * 1.4, C.cyan, 520, 3);
            burst(x, y, { count: 8, speed: [30, 130], life: [240, 460], size: [2.5, 5], color: [C.cyan, C.icy], drag: 2.8 });
          } else if (e.kind === 'orb') {
            ring(x, y, CELL * 1.4, C.pink, 520, 3);
            burst(x, y, { count: 8, speed: [30, 130], life: [240, 460], size: [2.5, 5], color: [C.pink, C.violet], drag: 2.8 });
          }
          break;
        }
        case 'despawn': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          const col = e.kind === 'orb' ? C.pink : e.kind === 'shard' ? C.cyan : C.amber;
          burst(x, y, { count: 9, speed: [15, 80], life: [300, 520], size: [2, 4.5], color: [col, C.dim], drag: 3.2 });
          break;
        }
        case 'shard': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          burst(x, y, { count: 24, speed: [90, 340], life: [300, 640], size: [3, 7], color: [C.cyan, C.icy, C.white, '#6f8cff'], drag: 2.4, grav: 40 });
          ring(x, y, CELL * 2.3, C.cyan, 460, 4);
          text(x, y - CELL * 0.7, e.charged ? 'REWIND +1' : `+${e.gain}`, { color: C.cyan, size: 21, life: 1000 });
          shake(4.5);
          break;
        }
        case 'orb': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          burst(x, y, { count: 30, speed: [100, 380], life: [320, 700], size: [3, 7.5], color: [C.pink, C.violet, C.gold, C.white], drag: 2.2, grav: 30 });
          ring(x, y, CELL * 2.6, C.pink, 520, 4.5);
          ring(x, y, CELL * 1.5, C.gold, 380, 3);
          text(x, y - CELL * 0.8, 'OVERDRIVE!', { color: C.pink, size: 24, life: 1050 });
          flash(C.pink, 0.12);
          shake(6.5);
          break;
        }
        case 'die': {
          // the fatal cell may be outside the board; pin the burst to the nearest cell
          const hitX = cellPx(clamp(e.x, 0, Engine.COLS - 1));
          const hitY = cellPx(clamp(e.y, 0, Engine.ROWS - 1));
          burst(hitX, hitY, { count: 34, speed: [80, 420], life: [320, 760], size: [3, 8], color: [C.red, '#ff9a6b', C.white, '#ffd0d8'], drag: 2.1, grav: 120 });
          ring(hitX, hitY, CELL * 3, C.red, 560, 5);
          flash(C.red, 0.2);
          shake(15);
          break;
        }
        case 'rewind-start': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          burst(x, y, { count: 26, speed: [60, 320], life: [260, 560], size: [2.5, 6], color: [C.cyan, C.icy, C.white], drag: 3.2 });
          ring(x, y, CELL * 3.2, C.cyan, 520, 4.5);
          ring(x, y, CELL * 1.6, C.white, 360, 2.5);
          flash(C.cyan, 0.16);
          shake(5);
          break;
        }
        case 'rewind-done': {
          const x = cellPx(e.x);
          const y = cellPx(e.y);
          if (e.undone && e.undone.length > 1) {
            fx.ghosts.push({ pts: e.undone.map((c) => ({ x: c.x, y: c.y })), life: 1500, max: 1500 });
            if (fx.ghosts.length > 4) fx.ghosts.shift();
          }
          ring(x, y, CELL * 2.1, C.cyan, 420, 3);
          burst(x, y, { count: 14, speed: [40, 190], life: [220, 460], size: [2.5, 5.5], color: [C.cyan, C.white, C.mint], drag: 3 });
          flash(C.cyan, 0.1);
          shake(3);
          break;
        }
        case 'gameover': {
          flash(C.red, 0.1);
          break;
        }
        default:
          break;
      }
    }

    /** Golden confetti for a new personal best. */
    function celebrate() {
      const colors = [C.gold, C.amber, C.cyan, C.mint, C.pink, C.white];
      const count = reduceMotion ? 24 : 90;
      for (let i = 0; i < count; i++) {
        fx.particles.push(
          mkParticle(rand(40, SIZE - 40), rand(-60, 60), rand(-70, 70), rand(60, 260), rand(900, 1700), rand(3, 7), colors[i % colors.length], 1.1, 160)
        );
      }
      ring(SIZE / 2, SIZE / 2, SIZE * 0.6, C.gold, 900, 5);
    }

    /** Extra labels that need the live state (e.g. speed-up text near the head). */
    function labelAt(x, y, str, color, size) {
      text(cellPx(x), cellPx(y) - CELL * 1.1, str, { color, size: size || 18, life: 900, vy: 26 });
    }

    // --- per-frame fx update ------------------------------------------------
    function updateFx(dt, state) {
      // screen shake decays quickly
      if (fx.shake > 0.06) {
        fx.shake *= Math.exp(-dt / 140);
        fx.offX = (Math.random() * 2 - 1) * fx.shake;
        fx.offY = (Math.random() * 2 - 1) * fx.shake;
      } else {
        fx.shake = 0;
        fx.offX = 0;
        fx.offY = 0;
      }

      // overdrive: embers shed from random body segments
      if (state.overdriveMsLeft > 0 && state.status === 'playing' && state.snake.length) {
        fx.ember += dt;
        const every = reduceMotion ? 80 : 24;
        while (fx.ember >= every) {
          fx.ember -= every;
          const seg = state.snake[Math.floor(Math.random() * state.snake.length)];
          fx.particles.push(
            mkParticle(
              cellPx(seg.x) + rand(-5, 5),
              cellPx(seg.y) + rand(-5, 5),
              rand(-26, 26),
              rand(-44, -8),
              rand(240, 540),
              rand(3, 7),
              Math.random() < 0.5 ? C.pink : C.amber,
              1.2,
              -34
            )
          );
        }
        if (fx.particles.length > 650) fx.particles.splice(0, fx.particles.length - 650);
      } else {
        fx.ember = 0;
      }

      const s = dt / 1000;
      for (let i = fx.particles.length - 1; i >= 0; i--) {
        const p = fx.particles[i];
        p.life -= dt;
        if (p.life <= 0) {
          fx.particles.splice(i, 1);
          continue;
        }
        p.x += p.vx * s;
        p.y += p.vy * s;
        const k = Math.exp(-p.drag * s);
        p.vx *= k;
        p.vy = p.vy * k + p.grav * s;
      }
      for (let i = fx.texts.length - 1; i >= 0; i--) {
        const tx = fx.texts[i];
        tx.life -= dt;
        tx.y -= tx.vy * s;
        if (tx.life <= 0) fx.texts.splice(i, 1);
      }
      for (let i = fx.rings.length - 1; i >= 0; i--) {
        fx.rings[i].life -= dt;
        if (fx.rings[i].life <= 0) fx.rings.splice(i, 1);
      }
      for (let i = fx.ghosts.length - 1; i >= 0; i--) {
        fx.ghosts[i].life -= dt;
        if (fx.ghosts[i].life <= 0) fx.ghosts.splice(i, 1);
      }
      for (let i = fx.flashes.length - 1; i >= 0; i--) {
        const f = fx.flashes[i];
        f.alpha -= f.max * f.decay * s * 2.2;
        if (f.alpha <= 0) fx.flashes.splice(i, 1);
      }
    }

    // --- fx drawing ---------------------------------------------------------
    function drawGhosts(t) {
      for (const gh of fx.ghosts) {
        if (!gh.pts || gh.pts.length < 2) continue;
        const k = clamp(gh.life / gh.max, 0, 1);
        const pts = toPixels(gh.pts);
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = rgba(C.cyan, 0.1 * k);
        ctx.lineWidth = CELL * 0.62;
        strokePoly(ctx, pts);
        ctx.strokeStyle = rgba(C.icy, 0.6 * k);
        ctx.lineWidth = 2.2;
        ctx.setLineDash([5, 11]);
        ctx.lineDashOffset = -t * 70;
        strokePoly(ctx, pts);
        ctx.restore();
      }
    }

    /** Ghost snakes of the abandoned future while scrubbing back. */
    function drawRewindEchoes(state) {
      const snaps = state.snapshots;
      const k = snaps.length;
      const idx = state.rewind.idx;
      const start = Math.floor(idx) + 1;
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (let i = start; i < k; i++) {
        const rel = (i - idx) / Math.max(1, k - idx);
        ctx.strokeStyle = rgba(C.cyan, 0.34 * (1 - rel) + 0.04);
        ctx.lineWidth = 2.4;
        strokePoly(ctx, toPixels(snaps[i].snake));
      }
      ctx.restore();
    }

    function drawParticles() {
      if (!fx.particles.length) return;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const p of fx.particles) {
        const k = Math.max(0, p.life / p.max);
        ctx.globalAlpha = Math.min(1, k * 1.25);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(0.3, p.size * (0.35 + 0.65 * k)), 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    function drawRings() {
      if (!fx.rings.length) return;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const r of fx.rings) {
        const k = clamp(r.life / r.max, 0, 1);
        const ease = 1 - Math.pow(1 - (1 - k), 2);
        ctx.globalAlpha = k * 0.9;
        ctx.strokeStyle = r.color;
        ctx.lineWidth = r.lw * (0.4 + 0.6 * k);
        ctx.beginPath();
        ctx.arc(r.x, r.y, Math.max(0.5, r.maxR * ease), 0, TAU);
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawTexts() {
      if (!fx.texts.length) return;
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const tx of fx.texts) {
        const k = clamp(tx.life / tx.max, 0, 1);
        const age = tx.max - tx.life;
        const pop = 1 + 0.3 * Math.max(0, 1 - age / 140);
        ctx.globalAlpha = clamp(tx.life / (tx.max * 0.45), 0, 1);
        ctx.font = `800 ${(tx.size * pop).toFixed(1)}px "Avenir Next", "Segoe UI", system-ui, -apple-system, sans-serif`;
        ctx.lineWidth = 4.5;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(4, 6, 16, 0.72)';
        ctx.strokeText(tx.text, tx.x, tx.y);
        ctx.fillStyle = tx.color;
        ctx.fillText(tx.text, tx.x, tx.y);
      }
      ctx.restore();
    }

    function drawFlashes() {
      for (const f of fx.flashes) {
        ctx.fillStyle = rgba(f.color, Math.max(0, f.alpha));
        ctx.fillRect(0, 0, SIZE, SIZE);
      }
    }

    // --- main frame ---------------------------------------------------------
    function draw(state, nowMs, dtMs) {
      ensureBacking();
      const dt = clamp(dtMs || 16, 0, 50);
      const t = nowMs / 1000;

      updateFx(dt, state);

      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, SIZE, SIZE);

      const rewinding = state.status === 'rewinding' && state.rewind;
      const mode = rewinding
        ? 'rewind'
        : state.status === 'dying'
          ? 'dying'
          : state.overdriveMsLeft > 0 && (state.status === 'playing' || state.status === 'paused')
            ? 'overdrive'
            : 'normal';

      ctx.save();
      ctx.translate(fx.offX, fx.offY);

      drawBackground(ctx);
      drawGhosts(t);
      if (rewinding) drawRewindEchoes(state);

      let chain;
      let items;
      if (rewinding) {
        const fr = Engine.getRewindFrame(state);
        chain = Engine.chainAt(fr.older.snake, fr.newer.snake, fr.f);
        const src = fr.f > 0.5 ? fr.newer : fr.older;
        items = { food: src.food, shard: src.shard, orb: src.orb };
      } else {
        items = { food: state.food, shard: state.shard, orb: state.orb };
        if (state.prevSnake && (state.status === 'playing' || state.status === 'paused')) {
          const alpha = clamp(state.accumMs / Engine.tickInterval(state), 0, 1);
          chain = Engine.chainAt(state.prevSnake, state.snake, alpha);
        } else {
          chain = state.snake;
        }
      }

      drawPickups(ctx, items, t);
      const pal = mode === 'overdrive' ? SNAKE_OVERDRIVE : mode === 'rewind' ? SNAKE_REWIND : SNAKE_NORMAL;
      drawSnake(ctx, chain, pal, state.status === 'ready' ? 0.85 : null);

      drawParticles();
      drawRings();
      drawTexts();

      ctx.restore();

      drawEdgeTint(ctx, mode, t);
      drawBorder(ctx, mode, t);
      drawFlashes();
    }

    function reset() {
      resetFx(fx);
    }

    return {
      draw,
      handleEvent,
      reset,
      celebrate,
      labelAt,
      get fx() {
        return fx;
      },
    };
  }

  root.ParadoxRender = { createRenderer, CELL, SIZE };
})(typeof window !== 'undefined' ? window : this);
