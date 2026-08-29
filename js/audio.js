/**
 * ALPHA SKY CAR RACE 3D — audio.js
 * ---------------------------------------------------------------------------
 * Every sound in the game is synthesised at runtime with the Web Audio API:
 * no audio files to download, no decode stalls, and the engine note can be
 * driven continuously by the car's own gear and grip model instead of
 * crossfading samples.
 *
 *   AudioSystem  — context, buses, settings, lifecycle
 *   EngineSynth  — turbocharged V8, driven by revs/throttle/boost/grip
 *   AmbienceSynth— wind, rain, snow hiss, cavern tone
 *   SFXKit       — one-shot UI and gameplay sounds
 *   MusicEngine  — generative adaptive score
 *
 * Everything is defensive: if the AudioContext is unavailable or blocked the
 * game carries on silently rather than throwing.
 */

import { clamp, clamp01, lerp } from './config.js';

const NOTE = (semitonesFromA4) => 440 * Math.pow(2, semitonesFromA4 / 12);

/* ===========================================================================
 * ENGINE
 * ======================================================================== */

/**
 * Haas widener.
 *
 * Everything in this engine is synthesised mono, and mono broadband noise sits
 * as a point in the centre of the head, which is what makes an engine built
 * that way read as small. Delaying one channel by a few milliseconds and
 * rolling its top off
 * slightly makes the same signal occupy the full stereo field without any
 * comb-filtering you can hear, and it is the single biggest difference on
 * headphones. `bass` is fed straight through: low frequencies carry no useful
 * localisation and splitting them just thins the low end.
 */
function widener(ctx, dest, delayMs = 11, tilt = 4200) {
  const input = ctx.createGain();
  const merge = ctx.createChannelMerger(2);

  const left = ctx.createGain();
  input.connect(left);
  left.connect(merge, 0, 0);

  const delay = ctx.createDelay(0.05);
  delay.delayTime.value = delayMs / 1000;
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass'; tone.frequency.value = tilt; tone.Q.value = 0.4;
  input.connect(delay); delay.connect(tone); tone.connect(merge, 0, 1);

  merge.connect(dest);
  return input;
}

/**
 * The engine.
 *
 * A turbocharged V8, and it is built the way one actually sounds rather than
 * the way a jet does. That is not a cosmetic difference — the two are opposite
 * in every layer that matters:
 *
 *   HARMONIC, NOT INHARMONIC. A piston engine's note is a firing frequency and
 *   its integer harmonics. The old turbofan stack was deliberately detuned off
 *   the harmonic series, because a real fan's blade-passing tones do not line
 *   up; doing that here would give a car that sounds like an organ.
 *
 *   IT CYCLES. A jet's note climbs once, from idle to the ceiling, over the
 *   whole run. A car's climbs and RESETS, eight times, and that saw-tooth is
 *   most of what makes acceleration audible: `rpm` comes in from the gear
 *   model rather than being derived from speed, so a shift drops the note and
 *   the climb starts again.
 *
 *   IT CHOPS. The exhaust is band-passed noise amplitude-modulated at the
 *   firing frequency, which is the hard edge on the note — the difference
 *   between a car and a synthesiser playing a sawtooth.
 *
 * On top of that: turbo spool that rises with load and lags it, a wastegate
 * chirp on lift, tyre roar and wind that both track road speed, a nitrous
 * hiss, and a knock that appears as the engine takes damage.
 */
class EngineSynth {
  constructor(ctx, dest, noiseBuffer) {
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.out.gain.value = 0;

    /* ---- output chain ----------------------------------------------------
     * Voiced through a low shelf before the bus, so the whole engine is
     * weighted toward the bottom the way one is from the driver's seat. Mid
     * and top go through the widener; the sub-bass bypasses it and stays
     * centred, because low frequencies carry no useful localisation and
     * splitting them just thins the bottom end. */
    this.shelf = ctx.createBiquadFilter();
    this.shelf.type = 'lowshelf';
    this.shelf.frequency.value = 210;
    this.shelf.gain.value = 8.0;
    this.out.connect(this.shelf);
    this.shelf.connect(dest);

    this.stereo = widener(ctx, this.out, 10, 5600);
    this.centre = this.out;                     // sub-bass path, no widening

    this.running = false;
    this.rpm = 0;             // 0..1, lags the commanded value
    this.turbo = 0;           // spool state, lags harder still
    this.crankUntil = 0;
    this._lastThrottle = 0;

    const noiseSource = (filterType, freq, q, target = this.stereo) => {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuffer;
      src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = filterType; f.frequency.value = freq; f.Q.value = q;
      const g = ctx.createGain();
      g.gain.value = 0;
      src.connect(f); f.connect(g); g.connect(target);
      return { src, filter: f, gain: g };
    };

    /* ---- the note: a harmonic stack through a moving lowpass -------------
     * Eight partials at integer multiples of the firing frequency, falling off
     * as 1/n^1.15, run through a lowpass that opens with load. Closing that
     * filter off-throttle and opening it on is the whole difference between a
     * car coasting and a car pulling. */
    this.toneFilter = ctx.createBiquadFilter();
    this.toneFilter.type = 'lowpass';
    this.toneFilter.frequency.value = 700;
    this.toneFilter.Q.value = 0.9;
    this.toneFilter.connect(this.stereo);

    this.partials = [];
    for (let n = 1; n <= 8; n++) {
      const o = ctx.createOscillator();
      // Sawtooth on the fundamental for body, triangles above it so the stack
      // does not turn to fizz once eight of them are running.
      o.type = n === 1 ? 'sawtooth' : n <= 3 ? 'triangle' : 'sine';
      // A couple of cents of detune per partial: eight perfectly phase-locked
      // oscillators read as one synthetic tone rather than as eight cylinders.
      o.detune.value = (n % 2 ? 1 : -1) * (3 + n * 1.6);
      o.frequency.value = 40 * n;
      const g = ctx.createGain();
      g.gain.value = 0.10 / Math.pow(n, 1.15);
      o.connect(g); g.connect(this.toneFilter);
      this.partials.push({ osc: o, n, base: 0.10 / Math.pow(n, 1.15), gain: g });
    }

    /* ---- exhaust chop ----------------------------------------------------
     * Band-passed noise, amplitude-modulated at the firing frequency by an
     * oscillator wired straight into the gain. This is the hard edge on the
     * note and the one layer that is unmistakably a piston engine. */
    this.chop = noiseSource('bandpass', 620, 1.1);
    this.chopLfo = ctx.createOscillator();
    this.chopLfo.type = 'sawtooth';
    this.chopLfo.frequency.value = 40;
    this.chopDepth = ctx.createGain();
    this.chopDepth.gain.value = 0;
    this.chopLfo.connect(this.chopDepth);
    this.chopDepth.connect(this.chop.gain.gain);

    /* ---- turbo -----------------------------------------------------------
     * A pure tone climbing with boost pressure, plus the compressor's own
     * airflow hiss under it. The whistle lags the throttle by a long way,
     * which is the whole character of a turbo car. */
    this.whistle = ctx.createOscillator();
    this.whistle.type = 'sine';
    this.whistle.frequency.value = 2200;
    this.whistleGain = ctx.createGain();
    this.whistleGain.gain.value = 0;
    const wf = ctx.createBiquadFilter();
    wf.type = 'bandpass'; wf.frequency.value = 3400; wf.Q.value = 2.2;
    this.whistle.connect(this.whistleGain); this.whistleGain.connect(wf); wf.connect(this.stereo);
    this.induction = noiseSource('bandpass', 1800, 1.4);

    /* ---- tyres and wind --------------------------------------------------
     * Both track ROAD SPEED rather than engine load, so a car coasting at four
     * hundred still sounds like it is doing four hundred. Tyre roar is the
     * deck under the contact patch; wind is everything the body is pushing
     * out of the way, and it goes with v². */
    this.tyres = noiseSource('bandpass', 320, 0.6);
    this.wind = noiseSource('highpass', 1100, 0.5);

    /* ---- the bottom end --------------------------------------------------
     * Two centred layers. `rumble` is the low band of the exhaust — the
     * chest-hit — and `sub` is a tone an octave below the firing frequency,
     * which is what gives the engine weight on headphones where a small
     * speaker cannot reproduce the noise floor down there at all. */
    this.rumble = noiseSource('lowpass', 95, 1.5, this.centre);
    this.sub = ctx.createOscillator();
    this.sub.type = 'sine';
    this.sub.frequency.value = 40;
    this.subGain = ctx.createGain();
    this.subGain.gain.value = 0;
    this.sub.connect(this.subGain); this.subGain.connect(this.centre);

    /* ---- nitrous ---------------------------------------------------------
     * A bottle emptying: broad hiss with an unstable amplitude, plus a low
     * roar under it. Two incommensurate LFOs so the flutter never settles into
     * a pattern the ear can predict. */
    /* ---- brakes ----------------------------------------------------------
     * Two layers, because a brake makes two noises. The pads are a broadband
     * scrape that comes up with pedal pressure; the rotor squeal is a narrow
     * resonant tone that only appears when a wheel is close to locking, which
     * is exactly the moment the driver needs to be told. Keeping them separate
     * means threshold braking sounds different from standing on it. */
    this.brakePads = noiseSource('bandpass', 1400, 1.1);
    this.brakeSqueal = ctx.createOscillator();
    this.brakeSqueal.type = 'sawtooth';
    this.brakeSqueal.frequency.value = 2400;
    this.squealGain = ctx.createGain();
    this.squealGain.gain.value = 0;
    const sqf = ctx.createBiquadFilter();
    sqf.type = 'bandpass'; sqf.frequency.value = 2600; sqf.Q.value = 7.5;
    this.brakeSqueal.connect(this.squealGain); this.squealGain.connect(sqf);
    sqf.connect(this.stereo);

    this.nitrous = noiseSource('highpass', 2400, 0.7);
    this.nitrousLow = noiseSource('lowpass', 150, 1.0, this.centre);
    this.lfoA = ctx.createOscillator(); this.lfoA.frequency.value = 8.7;
    this.lfoB = ctx.createOscillator(); this.lfoB.frequency.value = 13.3;
    this.lfoAG = ctx.createGain(); this.lfoAG.gain.value = 0;
    this.lfoBG = ctx.createGain(); this.lfoBG.gain.value = 0;
    this.lfoA.connect(this.lfoAG); this.lfoAG.connect(this.nitrous.gain.gain);
    this.lfoB.connect(this.lfoBG); this.lfoBG.connect(this.nitrousLow.gain.gain);

    /* ---- overrun ---------------------------------------------------------
     * Lift off a loaded engine at revs and the unburnt charge lights in the
     * pipe: a burble, then a crack. It is the single most recognisable noise
     * a fast car makes and it only ever happens on a LIFT, which is what
     * makes it worth having — the sound tells you the driver came off the
     * throttle, so every corner entry announces itself. */
    this.overrun = noiseSource('bandpass', 520, 2.2);
    this.overrunLfo = ctx.createOscillator();
    this.overrunLfo.type = 'square';
    this.overrunLfo.frequency.value = 17;
    this.overrunDepth = ctx.createGain();
    this.overrunDepth.gain.value = 0;
    this.overrunLfo.connect(this.overrunDepth);
    this.overrunDepth.connect(this.overrun.gain.gain);

    /* ---- wheelspin -------------------------------------------------------
     * Scrub from the DRIVEN wheels turning faster than the road, which is a
     * different noise from a slide: higher, harder and modulated by the tyre
     * hopping. It is the only feedback that says the throttle is being wasted,
     * and without it a standing start is silent about whether it went well. */
    this.spin = noiseSource('bandpass', 1250, 2.6);
    this.spinLfo = ctx.createOscillator();
    this.spinLfo.type = 'sine';
    this.spinLfo.frequency.value = 23;
    this.spinDepth = ctx.createGain();
    this.spinDepth.gain.value = 0;
    this.spinLfo.connect(this.spinDepth);
    this.spinDepth.connect(this.spin.gain.gain);

    /* ---- road surface ----------------------------------------------------
     * A second, brighter tyre band on top of the roar. Road noise is not one
     * colour: the low band is the carcass and the high band is the tread, and
     * the high one climbs far more steeply with speed. Having both is most of
     * what makes speed audible with the engine at constant revs. */
    this.roar = noiseSource('bandpass', 1500, 0.9);

    /* ---- damage: detonation knock ---------------------------------------- */
    this.knockOsc = ctx.createOscillator();
    this.knockOsc.type = 'square';
    this.knockOsc.frequency.value = 62;
    this.knockGain = ctx.createGain();
    this.knockGain.gain.value = 0;
    const kf = ctx.createBiquadFilter();
    kf.type = 'bandpass'; kf.frequency.value = 340; kf.Q.value = 3.4;
    this.knockOsc.connect(this.knockGain); this.knockGain.connect(kf); kf.connect(this.centre);
  }

  start() {
    if (this.running) return;
    this.running = true;
    const t = this.ctx.currentTime;
    try {
      for (const p of this.partials) p.osc.start(t);
      for (const n of [this.chop, this.induction, this.tyres, this.wind,
        this.rumble, this.nitrous, this.nitrousLow, this.brakePads,
        this.overrun, this.spin, this.roar]) n.src.start(t);
      this.brakeSqueal.start(t);
      this.chopLfo.start(t);
      this.overrunLfo.start(t); this.spinLfo.start(t);
      this.whistle.start(t);
      this.lfoA.start(t); this.lfoB.start(t);
      this.sub.start(t);
      this.knockOsc.start(t);
    } catch (e) { /* already started */ }
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setValueAtTime(this.out.gain.value, t);
    this.out.gain.linearRampToValueAtTime(1, t + 0.45);
  }

  /**
   * Cold start: the starter motor cranks, the engine catches, and the idle
   * settles. Called once when a run begins, and it is the one moment in the
   * game where the car is quiet enough to hear itself.
   */
  ignite() {
    const t = this.ctx.currentTime;
    this.rpm = 0;
    this.turbo = 0;
    // A cold start has nothing to burble about and nothing spinning.
    this.overrunHold = 0;
    this._lastThr = 0;
    this.crankUntil = t + 1.9;
    const ctx = this.ctx;

    /* A real start is four distinct events and you can hear every one of them:
     * the solenoid engaging, the starter dragging the engine over against
     * compression, the first cylinders catching, and the flare as the ECU
     * over-fuels before settling to idle. Running them together as one whoosh
     * is what makes a start sound like a sound effect instead of an engine. */

    // 1. The solenoid: a hard click as the starter engages.
    const click = ctx.createGain();
    click.gain.setValueAtTime(0.0001, t);
    click.gain.exponentialRampToValueAtTime(0.22, t + 0.006);
    click.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    const cs0 = ctx.createBufferSource();
    cs0.buffer = this.chop.src.buffer; cs0.loop = true;
    const cf0 = ctx.createBiquadFilter();
    cf0.type = 'bandpass'; cf0.frequency.value = 1800; cf0.Q.value = 2.2;
    cs0.connect(cf0); cf0.connect(click); click.connect(this.out);
    cs0.start(t); cs0.stop(t + 0.12);

    /* 2. The starter. Not a smooth ramp — it LABOURS, dragging the engine
     * over compression and speeding up between strokes, so the whir is
     * amplitude-modulated at the cranking rate. */
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.0001, t + 0.05);
    cg.gain.exponentialRampToValueAtTime(0.20, t + 0.18);
    cg.gain.setValueAtTime(0.20, t + 1.05);
    cg.gain.exponentialRampToValueAtTime(0.0001, t + 1.30);
    const cs = ctx.createBufferSource();
    cs.buffer = this.chop.src.buffer; cs.loop = true;
    const cf = ctx.createBiquadFilter();
    cf.type = 'bandpass'; cf.Q.value = 3.6;
    cf.frequency.setValueAtTime(210, t + 0.05);
    cf.frequency.exponentialRampToValueAtTime(520, t + 1.15);
    // Compression strokes: a slow chop that speeds up as the engine spins.
    const drag = ctx.createOscillator();
    drag.type = 'sawtooth';
    drag.frequency.setValueAtTime(7.5, t);
    drag.frequency.linearRampToValueAtTime(15, t + 1.15);
    const dragDepth = ctx.createGain();
    dragDepth.gain.value = 0.11;
    drag.connect(dragDepth); dragDepth.connect(cg.gain);
    drag.start(t); drag.stop(t + 1.35);
    cs.connect(cf); cf.connect(cg); cg.connect(this.out);
    cs.start(t + 0.05); cs.stop(t + 1.35);

    // 3. The catch: three uneven cylinder thumps as it picks up.
    for (const [at, amp] of [[1.02, 0.34], [1.13, 0.44], [1.21, 0.52]]) {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(amp, t + at + 0.018);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.20);
      const src = ctx.createBufferSource();
      src.buffer = this.chop.src.buffer; src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass'; f.frequency.value = 260;
      src.connect(f); f.connect(g); g.connect(this.out);
      src.start(t + at); src.stop(t + at + 0.24);
    }

    /* 4. The flare. It over-revs on the first fuelling and falls back to idle,
     * and that drop is the moment the car reads as ALIVE rather than switched
     * on. Driving the harmonic stack directly so it is the engine flaring
     * rather than a noise layered over it. */
    const flareTop = 190, idleF = 44;
    for (const p of this.partials) {
      const f = p.osc.frequency;
      f.cancelScheduledValues(t + 1.20);
      f.setValueAtTime(Math.min(60 * p.n, 14000), t + 1.20);
      f.exponentialRampToValueAtTime(Math.min(flareTop * p.n, 14000), t + 1.46);
      f.exponentialRampToValueAtTime(Math.min(idleF * p.n, 14000), t + 2.15);
    }
    const flare = ctx.createGain();
    flare.gain.setValueAtTime(0.0001, t + 1.20);
    flare.gain.exponentialRampToValueAtTime(0.30, t + 1.44);
    flare.gain.exponentialRampToValueAtTime(0.0001, t + 2.20);
    const fs = ctx.createBufferSource();
    fs.buffer = this.chop.src.buffer; fs.loop = true;
    const ff = ctx.createBiquadFilter();
    ff.type = 'bandpass'; ff.Q.value = 1.1;
    ff.frequency.setValueAtTime(420, t + 1.20);
    ff.frequency.exponentialRampToValueAtTime(900, t + 1.46);
    ff.frequency.exponentialRampToValueAtTime(300, t + 2.15);
    fs.connect(ff); ff.connect(flare); flare.connect(this.out);
    fs.start(t + 1.18); fs.stop(t + 2.25);
  }

  stop() {
    const t = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setValueAtTime(this.out.gain.value, t);
    this.out.gain.linearRampToValueAtTime(0, t + 0.4);
  }

  /**
   * @param s {speed01, throttle, boost, turbo, accel, damage01,
   *           rpm, gear, drift, airborne, brake, lockUp, wheelSpin}
   */
  update(s) {
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const set = (param, v, k = 0.08) => param.setTargetAtTime(v, t, k);

    /* Every field defaults. An AudioParam handed a NaN throws, and one throw
     * inside the engine update leaves the whole synth half-written for the
     * rest of the frame — so a caller that omits a field gets silence in that
     * channel rather than taking the engine down with it. `clamp01(undefined)`
     * is NaN, not 0, which is exactly the trap this closes. */
    const spd = clamp01(s.speed01 ?? 0);
    const nos = clamp01(s.boost ?? 0);
    const thr = clamp01(s.throttle ?? 0);
    const turboPower = clamp01(s.turbo ?? 0);
    const accel = clamp(s.accel ?? 0, -1, 1);
    const gaining = Math.max(0, accel);
    const drift = clamp01(s.drift ?? 0);
    const air = clamp01(s.airborne ?? 0);
    const grounded = 1 - air;
    const spin = clamp01(s.wheelSpin ?? 0);
    /* ENGINE LOAD, which is not the same thing as throttle position. An
     * engine pulling hard and one holding a steady speed can sit at the same
     * revs with the same pedal, and they do not sound remotely alike: one is
     * working against the car's inertia and the other is only fighting drag.
     * `accel` is the difference, and feeding it through here is most of what
     * makes acceleration audible as acceleration rather than as revs. */
    const load = clamp01(thr * 0.55 + gaining * 0.75);
    /* A LIFT: on the throttle a moment ago, off it now, with revs still up.
     * Held for a beat after it happens so the burble decays instead of
     * switching off with the pedal. */
    const lifted = clamp01((this._lastThr ?? 0) * 1.4 - thr - 0.15);
    this.overrunHold = Math.max((this.overrunHold ?? 0) * 0.90, lifted);
    this._lastThr = thr;

    /* Revs. The gear model hands in a 0..1 position within the current ratio,
     * which is what makes the note reset at every shift instead of climbing
     * once across the whole run. Falling back to speed keeps a caller that has
     * no gear model audible rather than silent. */
    const cranking = t < this.crankUntil;
    const rpmTarget = cranking ? 0.10
      : clamp01(0.14 + (s.rpm ?? spd) * 0.72 + thr * 0.16 + gaining * 0.06);
    /* Revs rise fast and fall slower — a light flywheel picks up quicker than
     * it slows down, and the asymmetry is audible on every lift. */
    const rise = rpmTarget > this.rpm;
    this.rpm += (rpmTarget - this.rpm) * (cranking ? 0.02 : rise ? 0.20 : 0.11);
    const rpm = this.rpm;

    // Firing frequency: ~34 Hz at idle to ~250 Hz on the limiter.
    const f0 = lerp(34, 250, Math.pow(rpm, 1.05));
    for (const p of this.partials) {
      set(p.osc.frequency, Math.min(f0 * p.n, 14000), 0.05);
      /* Upper partials only appear under load. Off the throttle the stack
       * collapses to its bottom three, which is exactly what a car coasting
       * sounds like from inside it. */
      const voice = p.n <= 3 ? 1 : lerp(0.18, 1.0, thr) * lerp(0.5, 1.0, rpm);
      // Under load the stack hardens: a pulling engine is a brighter engine.
      set(p.gain.gain, p.base * lerp(0.55, 1.35, rpm) * voice * lerp(0.82, 1.30, load));
    }
    // The lowpass is the throttle: shut off-power, wide open on it.
    set(this.toneFilter.frequency, lerp(420, 5200, thr * 0.72 + rpm * 0.28), 0.06);
    set(this.toneFilter.Q, lerp(0.7, 1.8, thr));

    // Exhaust chop at the firing frequency. The depth is the aggression.
    set(this.chopLfo.frequency, f0, 0.05);
    set(this.chop.filter.frequency, lerp(420, 1500, rpm), 0.08);
    set(this.chop.gain.gain, lerp(0.05, 0.30, rpm) * lerp(0.55, 1.2, thr) * lerp(0.9, 1.25, load));
    set(this.chopDepth.gain, lerp(0.03, 0.16, rpm) * lerp(0.4, 1.1, thr) * lerp(0.85, 1.35, load));

    /* Overrun burble, on the lift only, and only with revs to burn. The LFO
     * chops it into individual cracks rather than a wash of hiss. */
    const burble = this.overrunHold * Math.pow(rpm, 1.3) * (1 - thr);
    set(this.overrunLfo.frequency, lerp(9, 26, rpm), 0.06);
    set(this.overrun.gain.gain, burble * 0.10, 0.05);
    set(this.overrun.filter.frequency, lerp(360, 900, rpm), 0.06);
    set(this.overrunDepth.gain, burble * 0.085, 0.05);

    /* Wheelspin. Louder than a slide and pitched higher, because a spinning
     * driven wheel is scrubbing at several times road speed. */
    set(this.spinLfo.frequency, lerp(16, 34, spin), 0.08);
    set(this.spin.gain.gain, Math.pow(spin, 1.3) * 0.11 * grounded, 0.05);
    set(this.spin.filter.frequency, lerp(900, 2100, spin), 0.07);
    set(this.spinDepth.gain, Math.pow(spin, 1.4) * 0.05, 0.06);

    /* Turbo. Spools slowly toward load and bleeds off slowly too, so lifting
     * mid-corner leaves the whistle hanging for a beat — which is what makes a
     * turbo car sound like a turbo car rather than a big naturally-aspirated
     * one. */
    const boostTarget = clamp01(thr * 0.85 + rpm * 0.35 + nos * 0.4 - 0.12);
    this.turbo += (boostTarget - this.turbo) * (boostTarget > this.turbo ? 0.035 : 0.055);
    const tb = clamp01(this.turbo);
    set(this.whistle.frequency, lerp(1500, 7200, Math.pow(tb, 0.8) * lerp(0.5, 1, rpm)), 0.09);
    set(this.whistleGain.gain, Math.pow(tb, 1.6) * 0.055 * lerp(0.5, 1, rpm));
    set(this.induction.filter.frequency, lerp(1200, 3600, tb));
    set(this.induction.gain.gain, tb * 0.075 * lerp(0.6, 1.1, thr));

    /* Tyres and wind. Both cut hard while the car is off the deck — silence
     * where road noise should be is the single strongest cue that the wheels
     * are not touching anything, and it costs nothing. */
    set(this.tyres.filter.frequency, lerp(220, 900, spd), 0.10);
    set(this.tyres.gain.gain, (lerp(0.02, 0.19, Math.pow(spd, 1.2)) + drift * 0.14) * grounded);
    /* Tread roar. Climbs far more steeply than the carcass band, so the two
     * together make speed audible even with the engine held at one note. */
    set(this.roar.filter.frequency, lerp(950, 2600, Math.pow(spd, 0.8)), 0.10);
    set(this.roar.gain.gain, Math.pow(spd, 2.2) * 0.085 * grounded);
    set(this.wind.filter.frequency, lerp(900, 3200, spd));
    set(this.wind.gain.gain, Math.pow(spd, 1.9) * 0.14);

    // The bottom end tracks the engine, not the road.
    set(this.rumble.filter.frequency, lerp(64, 132, rpm), 0.14);
    set(this.rumble.gain.gain, lerp(0.10, 0.42, Math.pow(rpm, 0.85)) * lerp(0.6, 1.15, thr) + nos * 0.30);
    set(this.sub.frequency, clamp(f0 * 0.5, 24, 118), 0.12);
    set(this.subGain.gain, lerp(0.05, 0.175, Math.pow(rpm, 1.15)) + nos * 0.16 + turboPower * 0.10);

    /* Nitrous: the bottle emptying. Both stages feed it and the combined
     * figure is allowed past what either reaches alone — nitrous and Turbo
     * together is the loudest the car ever is, and it should be unmistakably
     * that rather than a slightly louder version of nitrous. */
    const fire = clamp01(nos * 0.82 + turboPower * 0.42);
    set(this.nitrous.gain.gain, fire * 0.30);
    set(this.nitrous.filter.frequency, lerp(2600, 5400, fire));

    /* Brakes. Pads scale with pedal and with how fast the disc is turning —
     * a brake at a standstill makes no noise at all — and the squeal only
     * arrives near lock-up, sliding up in pitch as the wheel stops. */
    const brake = clamp01(s.brake ?? 0);
    const lock = clamp01(s.lockUp ?? 0);
    set(this.brakePads.gain.gain, brake * spd * 0.14 * grounded, 0.05);
    set(this.brakePads.filter.frequency, lerp(900, 2200, brake), 0.06);
    set(this.squealGain.gain, Math.pow(lock, 1.6) * brake * spd * 0.055 * grounded, 0.04);
    set(this.brakeSqueal.frequency, lerp(1900, 3400, lock), 0.05);
    set(this.nitrousLow.gain.gain, fire * 0.42);
    set(this.nitrousLow.filter.frequency, lerp(110, 220, fire));
    set(this.lfoAG.gain, fire * 0.10);
    set(this.lfoBG.gain, fire * 0.14);

    // A damaged engine knocks, and knocks irregularly.
    const dmg = clamp01(((s.damage01 ?? 0) - 0.45) / 0.55);
    set(this.knockGain.gain, dmg * 0.075 * (0.35 + Math.random() * 0.65), 0.04);
    if (dmg > 0.02) this.knockOsc.frequency.setTargetAtTime(f0 * (0.5 + Math.random() * 0.4), t, 0.05);

    this._lastThrottle = thr;
    set(this.out.gain, 1);
  }

  dispose() {
    try {
      for (const p of this.partials) p.osc.stop();
      this.chopLfo.stop();
      this.whistle.stop();
      for (const n of [this.chop, this.induction, this.tyres, this.wind,
        this.rumble, this.nitrous, this.nitrousLow, this.brakePads]) n.src.stop();
      this.brakeSqueal.stop();
      this.lfoA.stop(); this.lfoB.stop();
      this.sub.stop();
      this.knockOsc.stop();
    } catch (e) { /* not started */ }
    this.out.disconnect();
  }
}

/* ===========================================================================
 * AMBIENCE
 * ======================================================================== */

class AmbienceSynth {
  constructor(ctx, dest, noiseBuffer) {
    this.ctx = ctx;
    /* Everything routes through this so the whole bed can be taken off in one
     * move. Weather ambience belongs to the RACE, not to the application: it
     * used to keep running under the menus, the pause screen and the results
     * because nothing ever told it to stop, so a wet venue meant rain in the
     * garage. It starts silent and only the track turns it up. */
    this.out = ctx.createGain();
    this.out.gain.value = 0;
    this.out.connect(dest);
    this.active = 0;

    const mkNoise = (type, freq, q, gain) => {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuffer; src.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = ctx.createGain(); g.gain.value = gain;
      src.connect(f); f.connect(g); g.connect(this.out);
      return { src, filter: f, gain: g, started: false };
    };

    this.wind = mkNoise('bandpass', 480, 0.6, 0);
    this.rain = mkNoise('highpass', 2400, 0.4, 0);
    this.hiss = mkNoise('bandpass', 6200, 1.4, 0);   // snow / dust
    this.cavern = mkNoise('lowpass', 180, 1.0, 0);

    // Slow LFO so the wind breathes instead of sitting there.
    this.lfo = ctx.createOscillator();
    this.lfo.type = 'sine';
    this.lfo.frequency.value = 0.11;
    this.lfoGain = ctx.createGain();
    this.lfoGain.gain.value = 260;
    this.lfo.connect(this.lfoGain);
    this.lfoGain.connect(this.wind.filter.frequency);
  }

  start() {
    const t = this.ctx.currentTime;
    for (const n of [this.wind, this.rain, this.hiss, this.cavern]) {
      if (!n.started) { try { n.src.start(t); n.started = true; } catch (e) { /* noop */ } }
    }
    try { this.lfo.start(t); } catch (e) { /* noop */ }
  }

  /** Fade the whole weather bed in or out. Off everywhere but on track. */
  setActive(on) {
    const t = this.ctx.currentTime;
    this.active = on ? 1 : 0;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setTargetAtTime(this.active, t, on ? 0.35 : 0.22);
  }

  set(weather, speed01, cavern = 0) {
    const t = this.ctx.currentTime;
    const s = (p, v) => p.setTargetAtTime(v, t, 0.35);
    const w = weather || {};
    s(this.wind.gain.gain, 0.020 + speed01 * 0.085 + (w.wind || 0) * 0.05);
    s(this.wind.filter.frequency, 380 + speed01 * 1400);
    s(this.rain.gain.gain, w.precip === 'rain' ? 0.035 + (w.precipRate || 0) * 0.075 : 0);
    s(this.hiss.gain.gain, (w.precip === 'snow' || w.precip === 'dust') ? 0.020 + (w.precipRate || 0) * 0.035 : 0);
    s(this.cavern.gain.gain, cavern * 0.06);
  }

  dispose() {
    try {
      for (const n of [this.wind, this.rain, this.hiss, this.cavern]) n.src.stop();
      this.lfo.stop();
    } catch (e) { /* noop */ }
    this.out.disconnect();
  }
}

/* ===========================================================================
 * SFX KIT
 * ======================================================================== */

class SFXKit {
  constructor(ctx, dest, noiseBuffer) {
    this.ctx = ctx;
    this.dest = dest;
    this.noiseBuffer = noiseBuffer;
    this.last = new Map();
  }

  _tone({ freq = 440, type = 'sine', dur = 0.15, gain = 0.3, sweep = 0, attack = 0.005, curve = 'exp', detune = 0, filter = null, delay = 0 }) {
    const ctx = this.ctx;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.detune.value = detune;
    osc.frequency.setValueAtTime(freq, t0);
    if (sweep) {
      const target = Math.max(20, freq + sweep);
      if (curve === 'exp') osc.frequency.exponentialRampToValueAtTime(target, t0 + dur);
      else osc.frequency.linearRampToValueAtTime(target, t0 + dur);
    }
    let node = osc;
    if (filter) {
      const f = ctx.createBiquadFilter();
      f.type = filter.type || 'lowpass';
      f.frequency.setValueAtTime(filter.freq || 1200, t0);
      if (filter.sweep) f.frequency.exponentialRampToValueAtTime(Math.max(60, filter.freq + filter.sweep), t0 + dur);
      f.Q.value = filter.q || 1;
      node.connect(f); node = f;
    }
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    node.connect(g); g.connect(this.dest);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
    return { osc, gain: g };
  }

  _noise({ dur = 0.3, gain = 0.3, type = 'lowpass', freq = 1200, sweep = -900, q = 1, attack = 0.004, delay = 0 }) {
    const ctx = this.ctx;
    const t0 = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.setValueAtTime(freq, t0); f.Q.value = q;
    if (sweep) f.frequency.exponentialRampToValueAtTime(Math.max(50, freq + sweep), t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f); f.connect(g); g.connect(this.dest);
    src.start(t0); src.stop(t0 + dur + 0.02);
    return src;
  }

  /** Rate-limit a sound so rapid events do not stack into mush. */
  _guard(name, ms) {
    const now = performance.now();
    if (this.last.get(name) > now - ms) return false;
    this.last.set(name, now);
    return true;
  }

  play(name, opts = {}) {
    const v = opts.volume ?? 1;
    switch (name) {
      /* ---- UI ---- */
      // UI sounds share a house style: a short filtered transient over a low
      // body note, so they sit in the same mix as the car rather than sounding
      // like a different application. Every one is guarded — the menu fires
      // these on pointer move and they would otherwise stack into a buzz.
      case 'hover':
        if (!this._guard('hover', 40)) return;
        this._tone({ freq: 1240, type: 'sine', dur: 0.05, gain: 0.060 * v, sweep: 210 });
        this._noise({ dur: 0.03, gain: 0.022 * v, type: 'highpass', freq: 5200, sweep: 1800 });
        break;
      case 'click':
        this._tone({ freq: 740, type: 'square', dur: 0.055, gain: 0.10 * v, sweep: -240,
          filter: { type: 'lowpass', freq: 2600 } });
        this._noise({ dur: 0.045, gain: 0.055 * v, type: 'highpass', freq: 2800, sweep: 1500 });
        this._tone({ freq: 118, type: 'sine', dur: 0.09, gain: 0.11 * v, sweep: -30 });
        break;
      case 'select':
        this._tone({ freq: 620, type: 'triangle', dur: 0.10, gain: 0.12 * v, sweep: 400 });
        this._tone({ freq: 930, type: 'sine', dur: 0.16, gain: 0.085 * v, delay: 0.05 });
        this._tone({ freq: 96, type: 'sine', dur: 0.16, gain: 0.14 * v, sweep: -22 });
        this._noise({ dur: 0.06, gain: 0.04 * v, type: 'bandpass', freq: 3600, sweep: 1200, q: 2 });
        break;
      case 'back':
        this._tone({ freq: 520, type: 'triangle', dur: 0.12, gain: 0.11 * v, sweep: -230 });
        this._tone({ freq: 88, type: 'sine', dur: 0.18, gain: 0.13 * v, sweep: -18 });
        break;
      case 'confirm':
        this._tone({ freq: 523, type: 'sine', dur: 0.14, gain: 0.13 * v });
        this._tone({ freq: 784, type: 'sine', dur: 0.20, gain: 0.12 * v, delay: 0.08 });
        this._tone({ freq: 1046, type: 'sine', dur: 0.30, gain: 0.10 * v, delay: 0.16 });
        // Launch has weight under it — it is the biggest button in the game.
        this._tone({ freq: 65, type: 'sine', dur: 0.55, gain: 0.22 * v, sweep: -14 });
        this._noise({ dur: 0.42, gain: 0.09 * v, type: 'bandpass', freq: 900, sweep: 1600, q: 1.2 });
        break;
      case 'error':
        this._tone({ freq: 180, type: 'sawtooth', dur: 0.20, gain: 0.09 * v, sweep: -60, filter: { type: 'lowpass', freq: 900 } });
        break;
      case 'toggle':
        this._tone({ freq: opts.on ? 900 : 600, type: 'square', dur: 0.05, gain: 0.06 * v, filter: { type: 'lowpass', freq: 2200 } });
        break;
      case 'slider':
        if (!this._guard('slider', 28)) return;
        this._tone({ freq: 1400 + (opts.value || 0) * 900, type: 'sine', dur: 0.03, gain: 0.025 * v });
        break;

      /* ---- gameplay ---- */
      case 'checkpoint':
        this._tone({ freq: 660, type: 'sine', dur: 0.18, gain: 0.14 * v, sweep: 340 });
        this._tone({ freq: 990, type: 'triangle', dur: 0.26, gain: 0.10 * v, delay: 0.06 });
        this._noise({ dur: 0.30, gain: 0.05 * v, type: 'bandpass', freq: 2400, sweep: 2600, q: 2 });
        break;
      case 'ring':
        if (!this._guard('ring', 45)) return;
        this._tone({ freq: 1250 + (opts.pitch || 0) * 220, type: 'sine', dur: 0.10, gain: 0.075 * v, sweep: 420 });
        break;
      case 'ringBoost':
        this._tone({ freq: 420, type: 'sawtooth', dur: 0.28, gain: 0.11 * v, sweep: 900, filter: { type: 'lowpass', freq: 900, sweep: 3200, q: 4 } });
        break;
      case 'collision':
        // Bodywork strike: a panel deforming, then the structure ringing,
        // with a real impact under it.
        this._noise({ dur: 0.07, gain: 0.60 * v, type: 'highpass', freq: 3600, sweep: -2100, attack: 0.0008 });
        this._noise({ dur: 0.50, gain: 0.44 * v, type: 'bandpass', freq: 1500, sweep: -1220, q: 1.6 });
        this._tone({ freq: 138, type: 'triangle', dur: 0.40, gain: 0.40 * v, sweep: -92, filter: { type: 'lowpass', freq: 620 } });
        this._tone({ freq: 46, type: 'sine', dur: 0.70, gain: 0.55 * v, sweep: -16, attack: 0.003 });
        break;
      case 'explosion':
        /* A detonation, in the order a detonation happens.
         *
         * The CRACK is the shock front and it is over in under a tenth of a
         * second. The BODY is the deflagration behind it. The RUMBLE is what
         * you feel rather than hear, and it is the longest-lived thing here —
         * a big warhead is still moving air a second and a half later. Then
         * the debris, and finally the reflection off whatever is around you,
         * which is the layer that tells the ear this happened somewhere with
         * ground under it rather than in a vacuum.
         * ------------------------------------------------------------------ */
        // 1. Shock front — the crack.
        this._noise({ dur: 0.055, gain: 0.80 * v, type: 'highpass', freq: 5200, sweep: -3400, attack: 0.0005 });
        this._noise({ dur: 0.10, gain: 0.62 * v, type: 'bandpass', freq: 2100, sweep: -1500, q: 0.8, attack: 0.0008 });
        // 2. Body — the fuel going off.
        this._tone({ freq: 124, type: 'sawtooth', dur: 0.34, gain: 0.72 * v, sweep: -88, attack: 0.0018,
          filter: { type: 'lowpass', freq: 940, sweep: -700, q: 2.2 } });
        this._noise({ dur: 0.55, gain: 0.70 * v, type: 'lowpass', freq: 1800, sweep: -1560, q: 0.8, attack: 0.006 });
        // 3. Rumble — three sub layers, each longer and lower than the last.
        this._tone({ freq: 58, type: 'sine', dur: 1.7, gain: 0.92 * v, sweep: -24, attack: 0.004 });
        this._tone({ freq: 29, type: 'sine', dur: 2.4, gain: 0.74 * v, sweep: -10, attack: 0.012 });
        this._tone({ freq: 19, type: 'sine', dur: 3.0, gain: 0.46 * v, sweep: -5, attack: 0.030, delay: 0.05 });
        // 4. Debris, and then the reflection coming back off the world.
        this._noise({ dur: 1.9, gain: 0.52 * v, type: 'lowpass', freq: 2600, sweep: -2400, q: 0.7, delay: 0.10 });
        this._noise({ dur: 1.3, gain: 0.30 * v, type: 'bandpass', freq: 2200, sweep: -1750, q: 0.9, delay: 0.28 });
        this._noise({ dur: 1.6, gain: 0.20 * v, type: 'lowpass', freq: 700, sweep: -520, q: 0.6, delay: 0.46 });
        break;
      case 'shield':
        this._tone({ freq: 300, type: 'sine', dur: 0.55, gain: 0.13 * v, sweep: 500, filter: { type: 'bandpass', freq: 900, q: 6 } });
        break;
      case 'boost':
        // The solenoid opening: a mechanical click, then the bottle starting
        // to empty into the plenum.
        if (!this._guard('boost', 340)) return;
        this._tone({ freq: 62, type: 'sine', dur: 0.42, gain: 0.26 * v, sweep: -18 });
        this._noise({ dur: 0.05, gain: 0.20 * v, type: 'bandpass', freq: 3800, sweep: -1400, q: 5.0, attack: 0.001 });
        this._noise({ dur: 0.75, gain: 0.19 * v, type: 'highpass', freq: 2200, sweep: 1900, q: 0.8, delay: 0.04 });
        break;
      case 'burnerLight':
      case 'nitrousOpen': {
        /* The bottle going in. A hard solenoid crack, a low detonation body as
         * the charge lights, then a long roaring wash that decays as delivery
         * stabilises. Deliberately loud — it is the loudest single event in
         * the game, because it is the one that takes the car to a speed
         * nothing else reaches. */
        if (!this._guard('nitrousOpen', 300)) return;
        this._noise({ dur: 0.055, gain: 0.52 * v, type: 'highpass', freq: 2600, sweep: 5200, attack: 0.001 });
        this._tone({ freq: 132, type: 'sawtooth', dur: 0.30, gain: 0.40 * v, sweep: -96, attack: 0.002,
          filter: { type: 'lowpass', freq: 900, sweep: -520, q: 2.2 } });
        this._tone({ freq: 47, type: 'sine', dur: 0.90, gain: 0.46 * v, sweep: -17, attack: 0.004 });
        // The flame front: broadband roar opening up and then burning down.
        this._noise({ dur: 0.34, gain: 0.40 * v, type: 'lowpass', freq: 380, sweep: 3400, q: 0.9, attack: 0.003 });
        this._noise({ dur: 1.30, gain: 0.30 * v, type: 'bandpass', freq: 520, sweep: -390, q: 0.55, delay: 0.06 });
        this._noise({ dur: 0.95, gain: 0.15 * v, type: 'highpass', freq: 3200, sweep: -2100, delay: 0.03 });
        break;
      }
      case 'stuntBank': {
        /* Banking a stunt — an inversion, a loop, a landed jump. A rising
         * two-note chime with a hit under it, climbing with `opts.step` so a
         * run that keeps scoring keeps escalating rather than repeating one
         * sound thirty times. */
        if (!this._guard('stuntBank', 200)) return;
        const q = clamp01(opts.step ?? 0.5);
        this._tone({ freq: 392 + q * 120, type: 'triangle', dur: 0.13, gain: 0.16 * v, sweep: 180 });
        this._tone({ freq: 588 + q * 180, type: 'sine', dur: 0.26, gain: 0.13 * v, delay: 0.07, sweep: 120 });
        this._tone({ freq: 54, type: 'sine', dur: 0.34, gain: 0.24 * v, sweep: -14, attack: 0.004 });
        this._noise({ dur: 0.09, gain: 0.10 * v, type: 'bandpass', freq: 2600, sweep: 1800, q: 2.4 });
        break;
      }
      case 'blowOff': {
        /* The wastegate. Boost that was on its way to a suddenly closed
         * throttle has to go somewhere, and where it goes is out through a
         * valve — a hard chirp that flutters as the pressure drops. `opts.step`
         * is how much boost there was, so a lift at full chat is a bark and a
         * lift off part throttle is a tut. */
        if (!this._guard('blowOff', 220)) return;
        const k = clamp01(opts.step ?? 0.6);
        this._noise({ dur: 0.05 + k * 0.06, gain: (0.12 + k * 0.22) * v, type: 'bandpass',
          freq: 2600 + k * 1400, sweep: -1500, q: 3.4, attack: 0.001 });
        this._noise({ dur: 0.14 + k * 0.14, gain: (0.06 + k * 0.12) * v, type: 'highpass',
          freq: 3400, sweep: -1900, delay: 0.02 });
        this._tone({ freq: 210 + k * 160, type: 'triangle', dur: 0.09, gain: 0.08 * v, sweep: -140,
          filter: { type: 'bandpass', freq: 1800, q: 4 } });
        break;
      }
      case 'gearShift': {
        /* An upshift. Three things happen inside a tenth of a second and all
         * three are audible: the dog ring engages (a hard metallic bite), the
         * wastegate dumps the boost that was on its way to a closed throttle
         * (the chirp), and the engine picks the note back up in the new ratio.
         * The last one is what makes a shift feel like progress rather than an
         * interruption. */
        if (!this._guard('gearShift', 300)) return;
        this._tone({ freq: 74, type: 'square', dur: 0.20, gain: 0.44 * v, sweep: -26, attack: 0.002,
          filter: { type: 'lowpass', freq: 260, q: 3.0 } });
        this._tone({ freq: 38, type: 'sine', dur: 0.55, gain: 0.44 * v, sweep: 22, attack: 0.006 });
        // Clutch bite: short, hard, high — the metal-on-metal engagement.
        this._noise({ dur: 0.045, gain: 0.26 * v, type: 'bandpass', freq: 3100, sweep: -1500, q: 5.0, attack: 0.001 });
        this._tone({ freq: 196, type: 'sawtooth', dur: 0.10, gain: 0.17 * v, sweep: -78, delay: 0.012,
          filter: { type: 'lowpass', freq: 1500, q: 4 } });
        // Shaft spinning up into the new ratio behind it.
        this._tone({ freq: 118, type: 'triangle', dur: 0.46, gain: 0.20 * v, sweep: 168, delay: 0.05,
          filter: { type: 'lowpass', freq: 900, sweep: 700, q: 2.6 } });
        break;
      }
      case 'boostOut':
        // The bottle closing, and the exhaust settling back down.
        if (!this._guard('boostOut', 340)) return;
        this._noise({ dur: 0.42, gain: 0.13 * v, type: 'bandpass', freq: 900, sweep: -700, q: 1.3 });
        this._tone({ freq: 130, type: 'sine', dur: 0.28, gain: 0.08 * v, sweep: -70 });
        break;
      case 'flyby':
        /* A rival going past. Doppler in two halves: the approach arrives
         * bright and rising, the departure falls away behind it, and the gap
         * between them is the pass itself. */
        if (!this._guard('flyby', 700)) return;
        this._noise({ dur: 0.34, gain: 0.15 * v, type: 'bandpass', freq: 900, sweep: 1500, q: 1.1 });
        this._noise({ dur: 0.62, gain: 0.17 * v, type: 'bandpass', freq: 2100, sweep: -1700, q: 0.9, delay: 0.20 });
        this._tone({ freq: 150, type: 'sawtooth', dur: 0.55, gain: 0.09 * v, sweep: -80, delay: 0.16,
          filter: { type: 'lowpass', freq: 1100, q: 2.0 } });
        break;
      /* ---- weapons ---- */
      case 'gunFire':
        // Rotary cannon. Four layers because a real one is four things at
        // once: the crack of the round leaving, the muzzle blast, the low
        // thump of the gas, and the mechanical clatter of the breech. Guarded
        // tightly so a held trigger reads as one continuous rip rather than a
        // wall of overlapping copies.
        if (!this._guard('gunFire', 52)) return;
        this._noise({ dur: 0.035, gain: 0.62 * v, type: 'highpass', freq: 3200, sweep: -2000, attack: 0.0008 });
        this._noise({ dur: 0.11, gain: 0.50 * v, type: 'bandpass', freq: 780, sweep: -430, q: 0.8, attack: 0.001 });
        this._tone({ freq: 152, type: 'square', dur: 0.075, gain: 0.44 * v, sweep: -84, attack: 0.001,
          filter: { type: 'lowpass', freq: 1100, q: 2.6 } });
        this._tone({ freq: 58, type: 'sine', dur: 0.14, gain: 0.46 * v, sweep: -20, attack: 0.002 });
        break;
      case 'heavyGunFire':
        // A 40 mm. One round at a time, and you hear the whole thing: the
        // breech, the muzzle blast, and the low thud rolling off after it.
        if (!this._guard('heavyGunFire', 130)) return;
        this._noise({ dur: 0.05, gain: 0.72 * v, type: 'highpass', freq: 2400, sweep: -1600, attack: 0.0008 });
        this._noise({ dur: 0.24, gain: 0.62 * v, type: 'bandpass', freq: 520, sweep: -300, q: 0.7, attack: 0.002 });
        this._tone({ freq: 104, type: 'square', dur: 0.16, gain: 0.58 * v, sweep: -58, attack: 0.001,
          filter: { type: 'lowpass', freq: 760, q: 2.4 } });
        this._tone({ freq: 41, type: 'sine', dur: 0.36, gain: 0.62 * v, sweep: -12, attack: 0.003 });
        break;
      case 'gunFireDistant':
        // Somebody else's guns: no muzzle crack, just the report arriving.
        if (!this._guard('gunFireDistant', 130)) return;
        this._noise({ dur: 0.16, gain: 0.09 * v, type: 'bandpass', freq: 620, sweep: -320, q: 1.1 });
        break;
      case 'missileLaunch':
        /* A launch is four things in a row and the ORDER is what sells it:
         * the rail lets go, the motor lights, the motor RUNS, and then the
         * round is far enough away that all you have left is a receding hiss.
         *
         * The old version fired the whole thing at once, which is why a
         * several-hundred-kilo round leaving the rail sounded like a click.
         * Everything below is delayed into its place, and the motor is now the
         * long loud part rather than a tail on the end of a transient.
         * ------------------------------------------------------------------ */
        if (!this._guard('missileLaunch', 130)) return;
        // 1. Rail release — metal letting go, sharp and immediately gone.
        this._noise({ dur: 0.035, gain: 0.50 * v, type: 'highpass', freq: 4200, sweep: -2600, attack: 0.0006 });
        this._tone({ freq: 1750, type: 'square', dur: 0.045, gain: 0.10 * v, sweep: -900, attack: 0.0008 });
        // 2. Ignition — the charge, with a real body under it.
        this._tone({ freq: 108, type: 'sawtooth', dur: 0.26, gain: 0.62 * v, sweep: -54, attack: 0.0016, delay: 0.012,
          filter: { type: 'lowpass', freq: 820, sweep: -420, q: 2.2 } });
        this._tone({ freq: 42, type: 'sine', dur: 1.05, gain: 0.78 * v, sweep: -13, attack: 0.004, delay: 0.012 });
        this._tone({ freq: 26, type: 'sine', dur: 1.35, gain: 0.44 * v, sweep: -7, attack: 0.010, delay: 0.02 });
        // 3. Motor run — the loud part. Broadband, opening up as the plume
        //    establishes, then held while the round accelerates away.
        this._noise({ dur: 0.34, gain: 0.72 * v, type: 'lowpass', freq: 420, sweep: 4200, q: 0.9, attack: 0.004, delay: 0.02 });
        this._noise({ dur: 1.05, gain: 0.58 * v, type: 'bandpass', freq: 1500, sweep: -1080, q: 0.6, delay: 0.09 });
        this._tone({ freq: 300, type: 'sawtooth', dur: 0.95, gain: 0.30 * v, sweep: -215, delay: 0.05,
          filter: { type: 'lowpass', freq: 2100, sweep: -1650 } });
        // 4. Departure — a thin receding hiss, well after the rest has gone.
        this._noise({ dur: 1.5, gain: 0.24 * v, type: 'bandpass', freq: 2600, sweep: -2100, q: 1.1, delay: 0.55 });
        break;
      case 'grenadeThrow':
        if (!this._guard('grenadeThrow', 140)) return;
        this._noise({ dur: 0.14, gain: 0.17 * v, type: 'bandpass', freq: 1400, sweep: -900, q: 1.6 });
        this._tone({ freq: 320, type: 'triangle', dur: 0.20, gain: 0.10 * v, sweep: -180 });
        break;
      case 'lockTone':
        // The seeker acquiring: the steady tone every pilot knows.
        if (!this._guard('lockTone', 420)) return;
        for (let i = 0; i < 3; i++) {
          this._tone({ freq: 1320, type: 'square', dur: 0.055, gain: 0.055 * v, delay: i * 0.075,
            filter: { type: 'lowpass', freq: 3200 } });
        }
        this._tone({ freq: 1980, type: 'sine', dur: 0.26, gain: 0.05 * v, delay: 0.23 });
        break;
      case 'lockWarn':
        // Somebody has a lock on YOU.
        if (!this._guard('lockWarn', 900)) return;
        this._tone({ freq: 640, type: 'sawtooth', dur: 0.13, gain: 0.09 * v, filter: { type: 'lowpass', freq: 1800 } });
        this._tone({ freq: 640, type: 'sawtooth', dur: 0.13, gain: 0.09 * v, delay: 0.19, filter: { type: 'lowpass', freq: 1800 } });
        break;
      case 'collisionWarn': {
        // Ground-proximity style alert. The pitch steps up with the threat
        // level so the ear knows how bad it is before the eye reads the
        // distance, and it is deliberately harsh — this is not a nice sound.
        const lvl = opts.pitch || 0;
        const f = [520, 700, 980][clamp(lvl, 0, 2)];
        this._tone({ freq: f, type: 'square', dur: 0.075, gain: 0.16 * v,
          filter: { type: 'bandpass', freq: f * 1.6, q: 2.2 } });
        this._tone({ freq: f * 0.5, type: 'sawtooth', dur: 0.085, gain: 0.11 * v,
          filter: { type: 'lowpass', freq: 1400 } });
        if (lvl >= 2) this._tone({ freq: 86, type: 'sine', dur: 0.14, gain: 0.22 * v, sweep: -22 });
        break;
      }
      case 'overheat':
        // Engine overheat: a hot, distressed two-tone with a metallic strain
        // under it, so it is unmistakably the ENGINE and not the ground.
        if (!this._guard('overheat', 780)) return;
        this._tone({ freq: 880, type: 'sawtooth', dur: 0.20, gain: 0.16 * v, sweep: -180,
          filter: { type: 'bandpass', freq: 1500, q: 3.0 } });
        this._tone({ freq: 660, type: 'sawtooth', dur: 0.22, gain: 0.15 * v, sweep: -140, delay: 0.22,
          filter: { type: 'bandpass', freq: 1200, q: 3.0 } });
        this._noise({ dur: 0.55, gain: 0.13 * v, type: 'bandpass', freq: 2600, sweep: -900, q: 4.0 });
        this._tone({ freq: 62, type: 'sine', dur: 0.60, gain: 0.24 * v, sweep: -14 });
        break;
      case 'overheatCritical':
        // The last few seconds before the engine lets go.
        if (!this._guard('overheatCritical', 420)) return;
        this._tone({ freq: 1180, type: 'square', dur: 0.10, gain: 0.20 * v,
          filter: { type: 'bandpass', freq: 2200, q: 3.5 } });
        this._tone({ freq: 1180, type: 'square', dur: 0.10, gain: 0.20 * v, delay: 0.13,
          filter: { type: 'bandpass', freq: 2200, q: 3.5 } });
        this._noise({ dur: 0.34, gain: 0.20 * v, type: 'bandpass', freq: 3400, sweep: -1800, q: 5.0 });
        this._tone({ freq: 44, type: 'sine', dur: 0.42, gain: 0.34 * v, sweep: -12 });
        break;
      case 'gearLock':
        this._noise({ dur: 0.16, gain: 0.10 * v, type: 'bandpass', freq: 1100, sweep: -600, q: 2.4 });
        break;
      case 'power':
        this._tone({ freq: 300, type: 'triangle', dur: 0.36, gain: 0.13 * v, sweep: 1300, filter: { type: 'bandpass', freq: 1100, q: 5 } });
        this._tone({ freq: 1600, type: 'sine', dur: 0.24, gain: 0.06 * v, sweep: -700, delay: 0.06 });
        break;
      case 'powerReady':
        this._tone({ freq: 1046, type: 'sine', dur: 0.10, gain: 0.055 * v });
        this._tone({ freq: 1568, type: 'sine', dur: 0.12, gain: 0.045 * v, delay: 0.06 });
        break;
      case 'powerBlocked':
        this._tone({ freq: 220, type: 'square', dur: 0.09, gain: 0.05 * v, sweep: -70 });
        break;
      case 'alert':
        if (!this._guard('alert', 700)) return;
        this._tone({ freq: 880, type: 'square', dur: 0.09, gain: 0.075 * v });
        this._tone({ freq: 880, type: 'square', dur: 0.09, gain: 0.075 * v, delay: 0.15 });
        break;
      case 'thunder':
        this._noise({ dur: 2.4, gain: 0.30 * v, type: 'lowpass', freq: 700, sweep: -600, q: 0.6, delay: opts.delay || 0 });
        this._tone({ freq: 52, type: 'sine', dur: 1.9, gain: 0.22 * v, sweep: -20, delay: (opts.delay || 0) + 0.1 });
        break;
      case 'countdown':
        // Range-clearance tone, not a musical beep.
        this._tone({ freq: 620, type: 'square', dur: 0.14, gain: 0.12 * v, filter: { type: 'lowpass', freq: 1800 } });
        this._noise({ dur: 0.05, gain: 0.035 * v, type: 'highpass', freq: 4000, sweep: 1200 });
        break;
      case 'go':
        this._tone({ freq: 990, type: 'square', dur: 0.42, gain: 0.17 * v, filter: { type: 'lowpass', freq: 3200 } });
        break;
      case 'victory':
        [0, 4, 7, 12].forEach((s, i) => this._tone({
          freq: NOTE(s + 3), type: 'triangle', dur: 0.8, gain: 0.11 * v, delay: i * 0.13,
        }));
        break;
      case 'defeat':
        [0, -3, -7, -12].forEach((s, i) => this._tone({
          freq: NOTE(s - 5), type: 'sawtooth', dur: 0.9, gain: 0.10 * v, delay: i * 0.20,
          filter: { type: 'lowpass', freq: 1100, sweep: -700 },
        }));
        break;
      case 'objective':
        [0, 5, 9].forEach((s, i) => this._tone({ freq: NOTE(s + 7), type: 'sine', dur: 0.4, gain: 0.09 * v, delay: i * 0.08 }));
        break;
      case 'unlock':
        [0, 7, 12, 16, 19].forEach((s, i) => this._tone({ freq: NOTE(s), type: 'triangle', dur: 0.55, gain: 0.09 * v, delay: i * 0.09 }));
        break;
      case 'nearMiss':
        if (!this._guard('nearMiss', 220)) return;
        this._noise({ dur: 0.22, gain: 0.12 * v * (0.4 + (opts.closeness || 0)), type: 'bandpass', freq: 900, sweep: 2600, q: 1.6 });
        break;
      case 'overtake':
        this._tone({ freq: 520, type: 'triangle', dur: 0.22, gain: 0.10 * v, sweep: 520 });
        break;
      /* ---- the road ------------------------------------------------------
       * Five sounds that only exist because the game is now a car on a deck.
       * Every one of them is a thing the driving model raises as an event, so
       * they are cues rather than decoration. */
      case 'tyreSqueal': {
        /* Rubber past its limit. A band-passed squeal whose centre frequency
         * wanders — a fixed one reads as a synthesiser tone — over the low
         * scrub of the contact patch tearing. Guarded hard: this fires every
         * frame the tyres are sliding and must read as one continuous squeal
         * rather than a machine gun. */
        if (!this._guard('tyreSqueal', 110)) return;
        const w = 1150 + Math.random() * 900;
        this._noise({ dur: 0.30, gain: 0.13 * v, type: 'bandpass', freq: w, sweep: (Math.random() - 0.5) * 800, q: 7.5, attack: 0.02 });
        this._noise({ dur: 0.26, gain: 0.09 * v, type: 'bandpass', freq: w * 1.9, sweep: -400, q: 9.0, attack: 0.03 });
        this._noise({ dur: 0.24, gain: 0.06 * v, type: 'lowpass', freq: 420, sweep: -160, q: 0.9 });
        break;
      }
      case 'scrape':
        // The rail. Metal on metal, and sparks.
        if (!this._guard('scrape', 130)) return;
        this._noise({ dur: 0.22, gain: 0.20 * v, type: 'bandpass', freq: 2600 + Math.random() * 1400, sweep: -900, q: 3.2, attack: 0.004 });
        this._noise({ dur: 0.16, gain: 0.14 * v, type: 'highpass', freq: 5200, sweep: -1800 });
        this._tone({ freq: 88, type: 'square', dur: 0.14, gain: 0.16 * v, sweep: -26,
          filter: { type: 'lowpass', freq: 500, q: 2.2 } });
        break;
      case 'airborne':
        /* Going light. The road noise is about to disappear, so this is a
         * short upward whoosh that hands over to that silence — the absence is
         * the cue, and this is what makes the absence legible. */
        if (!this._guard('airborne', 500)) return;
        this._noise({ dur: 0.34, gain: 0.11 * v, type: 'bandpass', freq: 700, sweep: 1600, q: 0.8, attack: 0.02 });
        this._tone({ freq: 180, type: 'sine', dur: 0.30, gain: 0.07 * v, sweep: 140 });
        break;
      case 'land':
        // Coming back down clean: suspension compressing, tyres taking it up.
        if (!this._guard('land', 160)) return;
        this._tone({ freq: 62, type: 'sine', dur: 0.24, gain: 0.26 * v, sweep: -20, attack: 0.003 });
        this._noise({ dur: 0.13, gain: 0.16 * v, type: 'lowpass', freq: 620, sweep: -320, q: 1.1, attack: 0.002 });
        this._noise({ dur: 0.30, gain: 0.08 * v, type: 'bandpass', freq: 1400, sweep: -700, q: 2.0, delay: 0.03 });
        break;
      case 'landHard':
        // Bottoming out. The bump stops, the floor, and a bang.
        if (!this._guard('landHard', 200)) return;
        this._noise({ dur: 0.05, gain: 0.42 * v, type: 'highpass', freq: 2200, sweep: -1400, attack: 0.001 });
        this._tone({ freq: 46, type: 'sine', dur: 0.60, gain: 0.44 * v, sweep: -15, attack: 0.003 });
        this._tone({ freq: 128, type: 'square', dur: 0.16, gain: 0.24 * v, sweep: -70, attack: 0.002,
          filter: { type: 'lowpass', freq: 700, q: 2.6 } });
        this._noise({ dur: 0.42, gain: 0.17 * v, type: 'bandpass', freq: 900, sweep: -520, q: 1.0, delay: 0.02 });
        break;
      case 'warn':
        if (!this._guard('warn', 480)) return;
        this._tone({ freq: 400, type: 'sawtooth', dur: 0.20, gain: 0.09 * v, sweep: -110, filter: { type: 'lowpass', freq: 1400 } });
        break;
      default:
        break;
    }
  }
}

/* ===========================================================================
 * MUSIC ENGINE — generative adaptive score
 * ======================================================================== */

const SCALES = {
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
};

const TRACKS = {
  // Four menu beds. They rotate on every return to the menu so the garage is
  // not the same eight bars for the whole session.
  menu: { root: -9, scale: 'dorian', bpm: 92, prog: [0, 5, 3, 4], baseIntensity: 0.35, pad: 1.0, arp: 0.4, drums: 0.25 },
  menu2: { root: -12, scale: 'lydian', bpm: 78, prog: [0, 4, 2, 6], baseIntensity: 0.30, pad: 1.3, arp: 0.3, drums: 0.12 },
  menu3: { root: -7, scale: 'minor', bpm: 104, prog: [0, 3, 5, 4], baseIntensity: 0.42, pad: 0.85, arp: 0.65, drums: 0.45 },
  menu4: { root: -14, scale: 'phrygian', bpm: 86, prog: [0, 1, 5, 3], baseIntensity: 0.38, pad: 1.1, arp: 0.5, drums: 0.30 },
  race: { root: -7, scale: 'minor', bpm: 138, prog: [0, 0, 5, 3], baseIntensity: 0.6, pad: 0.7, arp: 0.9, drums: 1.0 },
  survival: { root: -10, scale: 'phrygian', bpm: 146, prog: [0, 1, 0, 5], baseIntensity: 0.7, pad: 0.5, arp: 1.0, drums: 1.0 },
  timeattack: { root: -5, scale: 'dorian', bpm: 152, prog: [0, 4, 5, 3], baseIntensity: 0.65, pad: 0.6, arp: 1.0, drums: 1.0 },
  free: { root: -12, scale: 'lydian', bpm: 84, prog: [0, 4, 2, 5], baseIntensity: 0.25, pad: 1.2, arp: 0.3, drums: 0.0 },
  boss: { root: -12, scale: 'phrygian', bpm: 152, prog: [0, 0, 1, 0], baseIntensity: 0.85, pad: 0.6, arp: 1.0, drums: 1.2 },
  gameover: { root: -14, scale: 'minor', bpm: 68, prog: [0, 5, 3, 4], baseIntensity: 0.2, pad: 1.4, arp: 0.0, drums: 0.0 },
  victory: { root: -5, scale: 'lydian', bpm: 124, prog: [0, 4, 5, 4], baseIntensity: 0.7, pad: 1.0, arp: 0.8, drums: 0.8 },
};

class MusicEngine {
  constructor(ctx, dest, noiseBuffer) {
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.out.gain.value = 1;
    this.noiseBuffer = noiseBuffer;

    this.reverb = ctx.createConvolver();
    this.reverb.buffer = this._impulse(2.4, 2.6);
    this.wet = ctx.createGain(); this.wet.gain.value = 0.30;
    this.dry = ctx.createGain(); this.dry.gain.value = 0.85;
    this.out.connect(this.dry); this.dry.connect(dest);
    this.out.connect(this.reverb); this.reverb.connect(this.wet); this.wet.connect(dest);

    this.track = TRACKS.menu;
    this.intensity = 0.4;
    this.targetIntensity = 0.4;
    this.step = 0;
    this.nextTime = 0;
    this.timer = null;
    this.playing = false;
    this.rngState = 12345;
  }

  _rand() {
    this.rngState = (this.rngState * 1664525 + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  _impulse(duration, decay) {
    const ctx = this.ctx;
    const rate = ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * duration));
    const buf = ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < len; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  setTrack(name, intensity = null) {
    const t = TRACKS[name] || TRACKS.race;
    if (t === this.track && intensity == null) return;
    this.track = t;
    this.step = 0;
    if (intensity != null) this.targetIntensity = intensity;
    else this.targetIntensity = t.baseIntensity;
  }

  setIntensity(v) { this.targetIntensity = clamp01(v); }

  start() {
    if (this.playing) return;
    this.playing = true;
    this.nextTime = this.ctx.currentTime + 0.08;
    this.timer = setInterval(() => this._schedule(), 60);
  }

  stop() {
    this.playing = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  _voice(freq, t, dur, gain, type, filterFreq, q = 1) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = type; o.frequency.value = freq;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass'; f.frequency.value = filterFreq; f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(f); f.connect(g); g.connect(this.out);
    o.start(t); o.stop(t + dur + 0.02);
  }

  _drum(kind, t, gain) {
    const ctx = this.ctx;
    if (kind === 'kick') {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(150, t);
      o.frequency.exponentialRampToValueAtTime(42, t + 0.13);
      const g = ctx.createGain();
      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g); g.connect(this.out);
      o.start(t); o.stop(t + 0.24);
    } else {
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuffer; s.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = kind === 'snare' ? 'bandpass' : 'highpass';
      f.frequency.value = kind === 'snare' ? 1900 : 7200;
      f.Q.value = kind === 'snare' ? 1.2 : 0.8;
      const g = ctx.createGain();
      const dur = kind === 'snare' ? 0.16 : 0.045;
      g.gain.setValueAtTime(gain, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      s.connect(f); f.connect(g); g.connect(this.out);
      s.start(t); s.stop(t + dur + 0.02);
    }
  }

  _schedule() {
    if (!this.playing) return;
    const ctx = this.ctx;
    const T = this.track;
    this.intensity = lerp(this.intensity, this.targetIntensity, 0.05);
    const I = this.intensity;
    const beat = 60 / (T.bpm * lerp(0.92, 1.08, I));
    const sixteenth = beat / 4;

    while (this.nextTime < ctx.currentTime + 0.35) {
      const t = this.nextTime;
      const s = this.step;
      const bar = Math.floor(s / 16) % T.prog.length;
      const scale = SCALES[T.scale];
      const chordRoot = T.root + scale[T.prog[bar] % scale.length];
      const deg = (i) => NOTE(chordRoot + scale[i % scale.length] + 12 * Math.floor(i / scale.length));

      // --- pad: sustained chord at the top of each bar --------------------
      if (s % 16 === 0 && T.pad > 0) {
        for (const iv of [0, 2, 4]) {
          this._voice(deg(iv) / 2, t, beat * 3.6, 0.035 * T.pad * lerp(0.6, 1.0, I), 'sawtooth', 700 + I * 900, 1.2);
        }
      }
      // --- bass ------------------------------------------------------------
      if (s % 4 === 0) {
        this._voice(NOTE(chordRoot) / 4, t, beat * 0.85, 0.10 * lerp(0.6, 1.15, I), 'triangle', 400, 1);
      }
      // --- arp -------------------------------------------------------------
      if (T.arp > 0 && I > 0.28) {
        const density = I > 0.7 ? 1 : 2;
        if (s % density === 0) {
          const idx = [0, 2, 4, 6, 4, 2][(s / density) % 6 | 0];
          this._voice(deg(idx) * 2, t, sixteenth * 1.6,
            0.030 * T.arp * lerp(0.4, 1.0, I) * (this._rand() > 0.18 ? 1 : 0.3),
            'square', 1400 + I * 2600, 3);
        }
      }
      // --- drums ------------------------------------------------------------
      if (T.drums > 0 && I > 0.2) {
        const dg = T.drums * lerp(0.35, 1.0, I);
        if (s % 8 === 0) this._drum('kick', t, 0.28 * dg);
        if (s % 16 === 8) this._drum('snare', t, 0.13 * dg);
        if (I > 0.5 && s % 2 === 0) this._drum('hat', t, 0.045 * dg * (s % 4 === 0 ? 1 : 0.6));
        if (I > 0.85 && s % 16 === 14) this._drum('snare', t, 0.10 * dg);
      }

      this.nextTime += sixteenth;
      this.step = (s + 1) % (16 * T.prog.length);
    }
  }

  dispose() { this.stop(); this.out.disconnect(); }
}

/* ===========================================================================
 * AUDIO SYSTEM
 * ======================================================================== */

export class AudioSystem {
  constructor() {
    this.ready = false;
    this.failed = false;
    this.ctx = null;
    this.settings = {
      masterVolume: 0.85, musicVolume: 0.55, sfxVolume: 0.9, environmentVolume: 0.8,
    };
    this.muted = false;
  }

  init() {
    if (this.ready || this.failed) return this.ready;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('Web Audio unavailable');
      this.ctx = new AC({ latencyHint: 'interactive' });

      this.master = this.ctx.createGain();
      this.master.gain.value = this.settings.masterVolume;

      /* ---- master voicing ------------------------------------------------
       * A low shelf and a narrow lift around 55 Hz put real weight under the
       * whole mix — engine, cannon and detonations alike — and a small presence
       * bump keeps the top from being buried by it. The limiter then holds the
       * peaks, which is what lets everything below it run this hot without
       * clipping on a burst of explosions. */
      this.bass = this.ctx.createBiquadFilter();
      this.bass.type = 'lowshelf';
      this.bass.frequency.value = 145;
      this.bass.gain.value = 6.0;

      this.subLift = this.ctx.createBiquadFilter();
      this.subLift.type = 'peaking';
      this.subLift.frequency.value = 55;
      this.subLift.Q.value = 0.85;
      this.subLift.gain.value = 5.0;

      this.presence = this.ctx.createBiquadFilter();
      this.presence.type = 'peaking';
      this.presence.frequency.value = 3100;
      this.presence.Q.value = 0.7;
      this.presence.gain.value = 2.4;

      // A gentle limiter keeps explosions from clipping the mix.
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -10;
      this.limiter.knee.value = 10;
      this.limiter.ratio.value = 9;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.20;

      this.master.connect(this.bass);
      this.bass.connect(this.subLift);
      this.subLift.connect(this.presence);
      this.presence.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);

      const bus = (v) => { const g = this.ctx.createGain(); g.gain.value = v; g.connect(this.master); return g; };
      this.musicBus = bus(this.settings.musicVolume);
      this.sfxBus = bus(this.settings.sfxVolume);
      this.envBus = bus(this.settings.environmentVolume);

      this.noiseBuffer = this._makeNoise(2.5);
      this.engine = new EngineSynth(this.ctx, this.envBus, this.noiseBuffer);
      this.ambience = new AmbienceSynth(this.ctx, this.envBus, this.noiseBuffer);
      this.sfx = new SFXKit(this.ctx, this.sfxBus, this.noiseBuffer);
      this.uiSfx = new SFXKit(this.ctx, this.sfxBus, this.noiseBuffer);
      this.music = new MusicEngine(this.ctx, this.musicBus, this.noiseBuffer);

      this.ready = true;
      return true;
    } catch (err) {
      console.warn('[Audio] disabled:', err.message);
      this.failed = true;
      return false;
    }
  }

  _makeNoise(seconds) {
    const rate = this.ctx.sampleRate;
    const len = Math.floor(rate * seconds);
    const buf = this.ctx.createBuffer(1, len, rate);
    const d = buf.getChannelData(0);
    // Slightly pink-tinted noise reads warmer than pure white.
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.0990460;
      b1 = 0.96300 * b1 + w * 0.2965164;
      b2 = 0.57000 * b2 + w * 1.0526913;
      d[i] = clamp((b0 + b1 + b2 + w * 0.1848) * 0.28, -1, 1);
    }
    return buf;
  }

  /** Must be called from a user gesture — browsers block audio otherwise. */
  async unlock() {
    if (!this.init()) return false;
    try {
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.ambience.start();
      return this.ctx.state === 'running';
    } catch (e) { return false; }
  }

  applySettings(s) {
    Object.assign(this.settings, s || {});
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    const m = this.muted ? 0 : 1;
    this.master.gain.setTargetAtTime(this.settings.masterVolume * m, t, 0.05);
    this.musicBus.gain.setTargetAtTime(this.settings.musicVolume, t, 0.05);
    this.sfxBus.gain.setTargetAtTime(this.settings.sfxVolume, t, 0.05);
    this.envBus.gain.setTargetAtTime(this.settings.environmentVolume, t, 0.05);
  }

  setMuted(v) { this.muted = v; this.applySettings(); }

  /* ---- façade ---------------------------------------------------------- */
  play(name, opts) { if (this.ready && !this.muted) try { this.sfx.play(name, opts); } catch (e) { /* noop */ } }
  ui(name, opts) { if (this.ready && !this.muted) try { this.uiSfx.play(name, opts); } catch (e) { /* noop */ } }

  startEngine() { if (this.ready) this.engine.start(); }
  igniteEngine() { if (this.ready) { this.engine.start(); this.engine.ignite(); } }
  stopEngine() { if (this.ready) this.engine.stop(); }
  updateEngine(state) { if (this.ready) try { this.engine.update(state); } catch (e) { /* noop */ } }

  setEnvironment(weather, speed01, cavern) {
    if (this.ready) try { this.ambience.set(weather, speed01, cavern); } catch (e) { /* noop */ }
  }

  /**
   * Turn the weather bed on or off.
   *
   * Rain, wind and snow hiss belong to a run. Leaving them playing under the
   * menus, the pause screen and the results is what put rain in the garage on
   * a wet venue, so the track owns this and everything else silences it.
   */
  setAmbience(on) {
    if (this.ready) try { this.ambience.setActive(!!on); } catch (e) { /* noop */ }
  }

  /**
   * Rotate through the four menu beds. Called instead of setMusic('menu') so
   * every trip back to the garage gets a different one.
   */
  setMenuMusic(intensity) {
    const beds = ['menu', 'menu3', 'menu2', 'menu4'];
    this._menuBed = ((this._menuBed ?? -1) + 1) % beds.length;
    this.setMusic(beds[this._menuBed], intensity);
    return beds[this._menuBed];
  }

  setMusic(track, intensity) {
    if (!this.ready) return;
    this.music.setTrack(track, intensity);
    this.music.start();
  }
  setMusicIntensity(v) { if (this.ready) this.music.setIntensity(v); }
  stopMusic() { if (this.ready) this.music.stop(); }

  suspend() {
    if (!this.ready) return;
    this.music.stop();
    this.engine.stop();
    try { this.ctx.suspend(); } catch (e) { /* noop */ }
  }
  async resume() {
    if (!this.ready) return;
    try { await this.ctx.resume(); } catch (e) { /* noop */ }
  }

  dispose() {
    if (!this.ready) return;
    this.music.dispose();
    this.engine.dispose();
    this.ambience.dispose();
    try { this.ctx.close(); } catch (e) { /* noop */ }
    this.ready = false;
  }
}
