/*
 * PARADOX — sound effects
 *
 * Every sound is synthesized at runtime with WebAudio, so the prototype ships
 * without audio assets. The AudioContext is created lazily on the first user
 * gesture (browsers block audio started without one).
 */
(function (root) {
  'use strict';

  function createAudio() {
    let ctx = null;
    let master = null;
    let noiseBuffer = null;
    let muted = false;
    try {
      muted = root.localStorage.getItem('paradox.muted') === '1';
    } catch (e) {
      /* storage unavailable: default to sound on */
    }

    function ensure() {
      if (ctx) {
        if (ctx.state === 'suspended') ctx.resume().catch(function () {});
        return ctx;
      }
      const AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
      } catch (e) {
        return null;
      }
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.5;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.knee.value = 18;
      comp.ratio.value = 5;
      comp.attack.value = 0.004;
      comp.release.value = 0.18;
      master.connect(comp);
      comp.connect(ctx.destination);

      // Shared white-noise buffer for clicks and whooshes.
      const len = Math.floor(ctx.sampleRate * 0.6);
      noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      return ctx;
    }

    function audible() {
      if (!ctx) ensure();
      return !!ctx && !muted;
    }

    /** One enveloped oscillator note (with optional pitch glide). */
    function tone(o) {
      if (!audible()) return;
      const t0 = ctx.currentTime + (o.delay || 0);
      const dur = o.dur || 0.15;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = o.type || 'sine';
      osc.frequency.setValueAtTime(Math.max(1, o.freq), t0);
      if (o.to) osc.frequency.exponentialRampToValueAtTime(Math.max(1, o.to), t0 + dur);
      const peak = Math.max(0.0002, o.gain == null ? 0.12 : o.gain);
      const attack = o.attack == null ? 0.006 : o.attack;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(peak, t0 + Math.min(attack, dur * 0.5));
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    }

    /** A filtered noise burst. */
    function noise(o) {
      if (!audible() || !noiseBuffer) return;
      const t0 = ctx.currentTime + (o.delay || 0);
      const dur = o.dur || 0.1;
      const src = ctx.createBufferSource();
      src.buffer = noiseBuffer;
      src.loop = true;
      const filt = ctx.createBiquadFilter();
      filt.type = o.filter || 'bandpass';
      filt.frequency.setValueAtTime(o.freq || 1200, t0);
      if (o.to) filt.frequency.exponentialRampToValueAtTime(Math.max(20, o.to), t0 + dur);
      filt.Q.value = o.q == null ? 0.8 : o.q;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain || 0.08), t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filt);
      filt.connect(g);
      g.connect(master);
      src.start(t0);
      src.stop(t0 + dur + 0.03);
    }

    function arp(notes, o) {
      notes.forEach(function (f, i) {
        tone({ type: o.type || 'triangle', freq: f, dur: o.dur || 0.14, gain: o.gain || 0.1, delay: (o.delay || 0) + i * (o.step || 0.06) });
      });
    }

    /** Play a named effect. `data` carries per-call tweaks (combo, kind, durationMs...). */
    function play(name, data) {
      if (muted) return;
      if (!ensure()) return;
      const d = data || {};
      switch (name) {
        case 'eat': {
          const step = Math.max(0, Math.min(4, (d.combo || 1) - 1));
          const f = 392 * Math.pow(2, (step * 2) / 12); // climbs a whole tone per combo tier
          const g = d.overdrive ? 0.16 : 0.13;
          tone({ type: 'triangle', freq: f, to: f * 1.5, dur: 0.11, gain: g });
          tone({ type: 'sine', freq: f * 2, to: f * 3, dur: 0.09, gain: g * 0.45, delay: 0.012 });
          if (step >= 2) tone({ type: 'triangle', freq: f * 1.5, dur: 0.08, gain: g * 0.5, delay: 0.05 });
          noise({ freq: 3200, dur: 0.035, gain: 0.035 });
          break;
        }
        case 'levelup':
          arp([523.25, 659.25, 783.99], { dur: 0.12, gain: 0.085, step: 0.055 });
          break;
        case 'spawn': {
          const f = d.kind === 'orb' ? 660 : d.kind === 'shard' ? 990 : 560;
          tone({ type: 'sine', freq: f, to: f * 1.35, dur: 0.14, gain: 0.035 });
          break;
        }
        case 'shard':
          arp([783.99, 987.77, 1318.51], { dur: 0.16, gain: 0.11, step: 0.06 });
          if (d.charged) tone({ type: 'sine', freq: 1568, to: 2093, dur: 0.22, gain: 0.07, delay: 0.19 });
          break;
        case 'orb':
          tone({ type: 'sawtooth', freq: 160, to: 760, dur: 0.34, gain: 0.085, attack: 0.03 });
          tone({ type: 'triangle', freq: 320, to: 1520, dur: 0.34, gain: 0.09, attack: 0.03 });
          noise({ freq: 400, to: 3600, dur: 0.34, gain: 0.05 });
          break;
        case 'overdrive-end':
          tone({ type: 'sine', freq: 620, to: 300, dur: 0.2, gain: 0.055 });
          break;
        case 'rewind': {
          const dur = Math.min(0.9, Math.max(0.25, (d.durationMs || 500) / 1000));
          tone({ type: 'sawtooth', freq: 880, to: 140, dur, gain: 0.075, attack: 0.02 });
          tone({ type: 'sine', freq: 1320, to: 220, dur, gain: 0.075, attack: 0.02 });
          tone({ type: 'triangle', freq: 660, to: 110, dur, gain: 0.055, attack: 0.02, delay: 0.04 });
          noise({ freq: 3000, to: 240, dur, gain: 0.055, q: 1.4 });
          break;
        }
        case 'rewind-done':
          tone({ type: 'sine', freq: 300, to: 640, dur: 0.14, gain: 0.09 });
          tone({ type: 'triangle', freq: 600, to: 1280, dur: 0.1, gain: 0.05, delay: 0.05 });
          break;
        case 'die':
          tone({ type: 'sawtooth', freq: 240, to: 52, dur: 0.5, gain: 0.12 });
          tone({ type: 'square', freq: 120, to: 40, dur: 0.42, gain: 0.045 });
          noise({ filter: 'lowpass', freq: 1400, to: 120, dur: 0.45, gain: 0.13 });
          break;
        case 'gameover':
          arp([329.63, 261.63, 196, 130.81], { dur: 0.34, gain: 0.105, step: 0.165 });
          break;
        case 'best':
          arp([523.25, 659.25, 783.99, 1046.5], { dur: 0.24, gain: 0.1, step: 0.09, delay: 0.55 });
          break;
        case 'denied':
          tone({ type: 'square', freq: 150, dur: 0.07, gain: 0.055 });
          tone({ type: 'square', freq: 112, dur: 0.09, gain: 0.055, delay: 0.085 });
          break;
        case 'pause':
          tone({ type: 'sine', freq: 520, to: 380, dur: 0.1, gain: 0.065 });
          break;
        case 'resume':
          tone({ type: 'sine', freq: 380, to: 560, dur: 0.1, gain: 0.065 });
          break;
        case 'start':
          arp([392, 523.25, 659.25, 783.99], { dur: 0.14, gain: 0.095, step: 0.07 });
          break;
        default:
          break;
      }
    }

    function setMuted(m) {
      muted = !!m;
      try {
        root.localStorage.setItem('paradox.muted', muted ? '1' : '0');
      } catch (e) {
        /* ignore */
      }
      if (master) master.gain.value = muted ? 0 : 0.5;
    }

    function toggleMute() {
      setMuted(!muted);
      return muted;
    }

    return {
      ensure,
      play,
      setMuted,
      toggleMute,
      get muted() {
        return muted;
      },
    };
  }

  root.ParadoxAudio = { createAudio };
})(typeof window !== 'undefined' ? window : this);
