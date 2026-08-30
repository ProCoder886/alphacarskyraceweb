/**
 * ALPHA CARS RACE 3D — player.js
 * ---------------------------------------------------------------------------
 * The player car: input (keyboard / touch / gamepad), the arcade flight
 * model, boost, damage, collision + near-miss detection, and the five special
 * powers.
 *
 * Car frame convention (shared with renderer.js):
 *   nose = local -Z · up = local +Y · right wing = local +X
 *   +rotation about local +X  = pitch up
 *   +rotation about local +Y  = yaw left
 *   +rotation about local -Z  = roll right
 */

import * as THREE from 'three';
import { ExhaustFlame } from './renderer.js';
import { VehicleModel, buildRig } from './vehicle.js';
import { sweepCollider, colliderDistance, colliderEscape } from './world.js';
import {
  PHYSICS, POWERS, WORLD, WEATHER, DEFAULT_BINDINGS, SCORE, SPEED,
  clamp, clamp01, lerp, damp, shapeAxis,
} from './config.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _tumble = new THREE.Vector3();
/** Nitrous burns green — the trail colour the reheat washes the exhaust to. */
const NITROUS_GREEN = new THREE.Color(0x8effc0);
/* What an exhaust plume turns into a few chassis lengths behind the nozzle:
 * pale, faintly blue, and almost colourless. Both ends of every engine trail
 * are mixed against this. */
const TRAIL_VAPOUR = new THREE.Color(0xdde6ee);

/* ===========================================================================
 * INPUT
 * ======================================================================== */

export class InputManager {
  constructor(bindings = null) {
    this.bindings = bindings ? { ...DEFAULT_BINDINGS, ...bindings } : { ...DEFAULT_BINDINGS };
    this._migrateBrakeKey(bindings);
    this.keys = new Set();
    this.pressed = new Set();     // edge-triggered this frame
    this.released = new Set();
    this.enabled = true;
    /** Mouse firing is only live in flight, never in the menus. */
    this.mouseEnabled = false;
    this.captureNext = null;      // rebinding callback

    this.touch = { x: 0, y: 0, active: false, buttons: new Set(), pressedButtons: new Set() };
    /* Mouse buttons. Left is the trigger, right launches the selected missile.
     * Held state and edge state are tracked separately for the same reason the
     * keyboard tracks both: the guns repeat while held, the launcher does not. */
    this.mouse = { down: new Set(), pressed: new Set() };
    this.gamepadIndex = null;
    this.gamepadDeadzone = 0.14;
    this.sensitivity = 1;
    this.invertPitch = false;
    /* The throttle holds itself down. See the tail of the control read for
     * why, and for what still overrides it. */
    this.autoThrottle = true;
    this.lastSource = 'keyboard';

    this._onKeyDown = (e) => {
      if (this.captureNext) {
        e.preventDefault();
        const cb = this.captureNext; this.captureNext = null;
        cb(e.code);
        return;
      }
      if (!this.enabled) return;
      // Never swallow browser-level shortcuts the user may need.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!this.keys.has(e.code)) this.pressed.add(e.code);
      this.keys.add(e.code);
      this.lastSource = 'keyboard';
      if (this._isBound(e.code)) e.preventDefault();
    };
    this._onKeyUp = (e) => {
      this.keys.delete(e.code);
      this.released.add(e.code);
    };
    this._onBlur = () => {
      this.keys.clear(); this.mouse.down.clear();
      this.touch.buttons.clear(); this.touch.active = false; this.touch.x = this.touch.y = 0;
    };
    this._onGamepad = (e) => { this.gamepadIndex = e.gamepad.index; this.lastSource = 'gamepad'; };
    this._onGamepadOut = () => { this.gamepadIndex = null; };

    /* ---- mouse ------------------------------------------------------------
     * Bound on the whole window rather than the canvas so a click anywhere in
     * the viewport fires, and only while the game owns the input — otherwise
     * clicking a menu button would also squeeze the trigger. The context menu
     * is suppressed for the same reason: right-click is a weapon, and a native
     * menu popping up mid-merge would be the end of the run. */
    this._onMouseDown = (e) => {
      if (!this.enabled || !this.mouseEnabled) return;
      if (e.button !== 0 && e.button !== 2) return;
      // Never steal a click that is landing on a real control.
      if (e.target && e.target.closest && e.target.closest('button, input, select, a, .screen.active')) return;
      if (!this.mouse.down.has(e.button)) this.mouse.pressed.add(e.button);
      this.mouse.down.add(e.button);
      this.lastSource = 'mouse';
      e.preventDefault();
    };
    this._onMouseUp = (e) => { this.mouse.down.delete(e.button); };
    this._onContextMenu = (e) => { if (this.enabled && this.mouseEnabled) e.preventDefault(); };
    this._onMouseLeave = () => { this.mouse.down.clear(); };

    window.addEventListener('keydown', this._onKeyDown, { passive: false });
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
    window.addEventListener('contextmenu', this._onContextMenu);
    window.addEventListener('mouseleave', this._onMouseLeave);
    window.addEventListener('gamepadconnected', this._onGamepad);
    window.addEventListener('gamepaddisconnected', this._onGamepadOut);
  }

  _isBound(code) {
    for (const list of Object.values(this.bindings)) if (list.includes(code)) return true;
    return false;
  }

  /**
   * A saved profile predating F becoming the air brake.
   *
   * Bindings are persisted as a WHOLE map the moment a player rebinds anything,
   * so a profile written before this change pins `brake` to Ctrl/H and
   * `fullscreen` to F, and the spread above faithfully restores both — leaving
   * the one key the brake is now documented on doing nothing at all.
   *
   * The fix is narrow on purpose. It fires only when the saved map holds the
   * OLD DEFAULTS EXACTLY: fullscreen on F alone, and F nowhere on the brake.
   * Anyone who deliberately put F somewhere of their own, or who moved
   * fullscreen themselves, has a map that does not match and is left alone.
   */
  _migrateBrakeKey(saved) {
    if (!saved) return;
    const fs = saved.fullscreen, brake = saved.brake;
    if (!Array.isArray(fs) || fs.length !== 1 || fs[0] !== 'KeyF') return;
    if (Array.isArray(brake) && brake.includes('KeyF')) return;
    this.bindings.fullscreen = [...DEFAULT_BINDINGS.fullscreen];
    this.bindings.brake = ['KeyF', ...(brake || DEFAULT_BINDINGS.brake).filter((c) => c !== 'KeyF')];
  }

  setBindings(b) {
    this.bindings = { ...DEFAULT_BINDINGS, ...(b || {}) };
    this._migrateBrakeKey(b);
  }
  rebind(action, code) {
    // A key can only drive one action — strip it from anywhere else first.
    for (const [k, list] of Object.entries(this.bindings)) {
      if (k === action) continue;
      const i = list.indexOf(code);
      if (i >= 0) this.bindings[k] = list.filter((c) => c !== code);
    }
    this.bindings[action] = [code];
  }
  resetBindings() { this.bindings = { ...DEFAULT_BINDINGS }; }
  captureKey(cb) { this.captureNext = cb; }

  isDown(action) {
    const list = this.bindings[action];
    if (!list) return false;
    for (const c of list) if (this.keys.has(c)) return true;
    return false;
  }
  justPressed(action) {
    const list = this.bindings[action];
    if (!list) return false;
    for (const c of list) if (this.pressed.has(c)) return true;
    return false;
  }

  /* ---- touch surface (driven by ui.js) --------------------------------- */
  setTouchAxis(x, y) { this.touch.x = clamp(x, -1, 1); this.touch.y = clamp(y, -1, 1); this.touch.active = true; this.lastSource = 'touch'; }
  clearTouchAxis() { this.touch.x = 0; this.touch.y = 0; this.touch.active = false; }
  setTouchButton(name, down) {
    if (down) {
      if (!this.touch.buttons.has(name)) this.touch.pressedButtons.add(name);
      this.touch.buttons.add(name);
      this.lastSource = 'touch';
    } else this.touch.buttons.delete(name);
  }

  /* ---- gamepad --------------------------------------------------------- */
  _gamepad() {
    if (!navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    if (this.gamepadIndex != null && pads[this.gamepadIndex]) return pads[this.gamepadIndex];
    for (const p of pads) if (p && p.connected) { this.gamepadIndex = p.index; return p; }
    return null;
  }

  /** Consolidated control state for this frame. */
  sample() {
    const s = {
      /** Throttle 0..1 and brake 0..1 — a car has two pedals, not a stick. */
      throttle: 0, brake: 0,
      /** Steering, -1..1 across the deck. This is the whole game. */
      steer: 0,
      /** Manual body lean, for hanging the back out on purpose. */
      lean: 0,
      handbrake: 0, boost: false,
      gun: false, heavy: false, cycleGun: false, cycleWeapon: false, cycleTarget: false,
      lookBack: false,
      /** Weapon id to select-and-fire this frame, from its dedicated key. */
      weapon: null,
      powers: [false, false, false, false, false],
    };
    if (!this.enabled) return s;

    // Keyboard
    if (this.isDown('accelerate')) s.throttle += 1;
    if (this.isDown('brake')) s.brake += 1;
    if (this.isDown('steerRight')) s.steer += 1;
    if (this.isDown('steerLeft')) s.steer -= 1;
    if (this.isDown('leanRight')) s.lean += 1;
    if (this.isDown('leanLeft')) s.lean -= 1;
    if (this.isDown('handbrake')) s.handbrake = 1;
    if (this.isDown('boost')) s.boost = true;
    if (this.isDown('lookBack')) s.lookBack = true;
    // Guns are held; everything else is a discrete press.
    if (this.isDown('fireGun')) s.gun = true;
    if (this.justPressed('fireWeapon')) s.heavy = true;
    if (this.justPressed('cycleGun')) s.cycleGun = true;
    if (this.justPressed('cycleWeapon')) s.cycleWeapon = true;
    if (this.justPressed('cycleTarget')) s.cycleTarget = true;
    // One key per weapon: select it and fire it in the same press.
    if (this.justPressed('weaponMissile')) s.weapon = 'missile';
    else if (this.justPressed('weaponLaser')) s.weapon = 'laser';
    else if (this.justPressed('weaponGrenade')) s.weapon = 'grenade';
    else if (this.justPressed('weaponRpg')) s.weapon = 'rpg';
    for (let i = 0; i < 5; i++) if (this.justPressed(`power${i + 1}`)) s.powers[i] = true;

    // Mouse: left is the trigger, right launches. Left is a HELD state so the
    // guns keep firing; right is edge-triggered so one click is one rocket.
    if (this.mouseEnabled) {
      if (this.mouse.down.has(0)) s.gun = true;
      if (this.mouse.pressed.has(2)) s.heavy = true;
    }

    /* Touch. The stick is the steering wheel and nothing else: horizontal is
     * where on the deck you want to be, and pushing it forward or back is the
     * throttle and the brake. On a phone the stick is the one control you are
     * always holding, so it has to be the one that actually drives the car. */
    if (this.touch.active) {
      s.steer += this.touch.x;
      if (this.touch.y < -0.15) s.throttle += clamp01(-this.touch.y);
      if (this.touch.y > 0.15) s.brake += clamp01(this.touch.y);
    }
    const tb = this.touch.buttons;
    if (tb.has('boost')) s.boost = true;
    if (tb.has('brake')) s.brake += 1;
    if (tb.has('throttle')) s.throttle += 1;
    if (tb.has('handbrake')) s.handbrake = 1;
    if (tb.has('leanLeft')) s.lean -= 1;
    if (tb.has('leanRight')) s.lean += 1;
    if (tb.has('lookBack')) s.lookBack = true;
    if (tb.has('gun')) s.gun = true;
    if (this.touch.pressedButtons.has('heavy')) s.heavy = true;
    // Both arm toggles are edge-triggered: holding one should not cycle the
    // whole rack in a quarter of a second.
    if (this.touch.pressedButtons.has('cycleWeapon')) s.cycleWeapon = true;
    if (this.touch.pressedButtons.has('cycleGun')) s.cycleGun = true;
    for (let i = 0; i < 5; i++) if (this.touch.pressedButtons.has(`power${i + 1}`)) s.powers[i] = true;

    // Gamepad: left stick steers, triggers are the pedals.
    const gp = this._gamepad();
    if (gp) {
      const ax = (i) => shapeAxis(gp.axes[i] || 0, this.gamepadDeadzone, 0.4);
      const lx = ax(0), rx = ax(2);
      if (lx) this.lastSource = 'gamepad';
      s.steer += lx;
      s.lean += rx * 0.85;
      const btn = (i) => gp.buttons[i]?.pressed;
      const val = (i) => gp.buttons[i]?.value || 0;
      if (btn(0)) s.boost = true;
      if (btn(2)) s.handbrake = 1;
      s.throttle += val(7);
      s.brake += val(6);
      for (let i = 0; i < 4; i++) if (btn(12 + i) && !this._gpPrev?.[12 + i]) s.powers[i] = true;
      if (btn(1) && !this._gpPrev?.[1]) s.powers[4] = true;
      this._gpPrev = gp.buttons.map((b) => b.pressed);
    }

    s.steer = clamp(s.steer, -1, 1) * this.sensitivity;
    s.lean = clamp(s.lean, -1, 1) * this.sensitivity;
    s.throttle = clamp01(s.throttle);
    s.brake = clamp01(s.brake);

    /* --- AUTO THROTTLE -----------------------------------------------------
     * The car drives itself forward. On a road in the sky there is no reason
     * to ask the driver to hold a pedal down for the entire run — the only
     * interesting decisions are WHERE on the road to be and WHEN to lift, and
     * a held throttle key costs a hand that could be doing either.
     *
     * Lifting is still a decision, and it still belongs to the driver: brake
     * or handbrake and the throttle gives way completely, which is the whole
     * of corner entry. An explicitly held throttle key or pedal is untouched —
     * it just no longer has anything left to add.
     *
     * The floor is the resting state, so `s.throttle` is a MAXIMUM against it
     * rather than a replacement: a gamepad trigger at 40% still reads 40% on
     * the brakes, and full everywhere else. */
    if (this.autoThrottle) {
      const lift = clamp01(s.brake + (s.handbrake || 0));
      s.throttle = Math.max(s.throttle, 1 - lift);
    }
    return s;
  }
  endFrame() {
    this.pressed.clear();
    this.released.clear();
    this.mouse.pressed.clear();
    this.touch.pressedButtons.clear();
  }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    window.removeEventListener('contextmenu', this._onContextMenu);
    window.removeEventListener('mouseleave', this._onMouseLeave);
    window.removeEventListener('gamepadconnected', this._onGamepad);
    window.removeEventListener('gamepaddisconnected', this._onGamepadOut);
  }
}

/* ===========================================================================
 * CAR VISUAL — body + exhaust plumes + tyre smoke (shared by player and AI)
 * ======================================================================== */

/* The models are authored nose +Z and the fit turns them around, which mirrors
 * both the axle axis and the steering sense. Rather than baking a correction
 * into four GLBs — and having to remember it for the next one — the two signs
 * live here, where the wheels are actually driven. */
const WHEEL_SPIN_SIGN = 1;
const WHEEL_STEER_SIGN = -1;

export class CarVisual {
  constructor(render, spec, detail = 2, opts = {}) {
    this.render = render;
    this.spec = spec;
    this.detail = detail;
    /* `opts.paint` repaints just the bodywork on this one car — see
     * CarFactory._repaint. The rivals use it to run the same model in
     * different colours without a second model or a second livery. */
    const inst = render.carFactory.instance(spec, detail, opts.paint ?? null);
    this.paint = opts.paint ?? null;
    this.group = inst.group;
    this.surfaces = inst.surfaces;
    /** Tailpipe anchors, in the corrected car frame. */
    this.nozzles = inst.nozzlePositions;
    /** Rear contact patches — where tyre smoke comes from. */
    this.wingTips = inst.wingTips;
    this.length = inst.length;
    this.span = inst.span;
    this.radius = inst.radius;
    /* The sphere the collision system treats the car as.
     *
     * This used to be `span * 0.42` — 42% of the car's WIDTH, which for the
     * 911 is 78 cm. A four-and-a-half metre car with a 78 cm collision radius
     * drives straight through anything it does not hit dead centre, and that
     * is exactly what it was doing to traffic. Half the diagonal of the
     * footprint is the honest figure for a body this shape: generous enough
     * that a nose-first impact registers where it looks like it should, and
     * trimmed slightly so squeezing down the side of a barrier is still a
     * near miss rather than a hit. */
    this.bodyRadius = Math.max(0.9,
      Math.hypot(inst.length || 4.4, inst.span || 1.9) * 0.5 * 0.82);
    this.engineRadius = inst.engineRadius;
    /* How far below the body's origin the tyres are. The DRIVING MODEL lifts
     * the car by exactly this much off the deck, so the visual must not lift
     * it again — the group stays on its own origin and only carries
     * suspension travel. */
    this.groundOffset = inst.groundOffset || 0;
    /* The four wheels, measured off the model in the car's own frame. Null on
     * the procedural body, which has no separable wheels to drive. */
    this.wheels = inst.wheels || null;

    this.root = new THREE.Group();
    this.root.add(this.group);
    render.scene.add(this.root);

    // Afterburners at every nozzle.
    this.burners = [];
    for (const n of this.nozzles) {
      const ab = new ExhaustFlame(this.engineRadius, spec.colors.emissive);
      ab.group.position.copy(n);
      this.group.add(ab.group);
      this.burners.push(ab);
    }

    // Power effect shell (shield / phase / turbo). Rendered back-face only with
    // a sharp fresnel so it reads as a thin envelope around the chassis rather
    // than a solid ball obscuring the route.
    this._shellMats = {
      shield: render.materials.energy(0x5fe4ff, { intensity: 0.22, hexScale: 2.6, fresnel: 5.5, side: THREE.BackSide, pulse: 0.6 }),
      phase: render.materials.energy(0xb478ff, { intensity: 0.26, hexScale: 1.6, fresnel: 4.2, scroll: 2.6, side: THREE.BackSide }),
      turbo: render.materials.energy(0xff8a3a, { intensity: 0.20, hexScale: 3.4, fresnel: 5.8, side: THREE.BackSide, pulse: 0.4 }),
      lift: render.materials.energy(0x39f5ff, { intensity: 0.20, hexScale: 2.0, fresnel: 5.0, scroll: 1.8, side: THREE.BackSide, pulse: 0.8 }),
    };
    this.shell = new THREE.Mesh(
      new THREE.IcosahedronGeometry(Math.max(this.span, this.length) * 0.62, 2),
      this._shellMats.shield,
    );
    this.shell.visible = false;
    this.shell.renderOrder = 7;
    this.root.add(this.shell);

    // Engine trails + wingtip vapour.
    this.engineTrails = [];
    this.tipTrails = [];
    if (opts.trails !== false) {
      // Short and tight: an exhaust plume, not a ribbon streamer. The old
      // lengths buried the chassis under two enormous stripes.
      const segs = Math.max(8, Math.round(render.quality.preset.trailSegments * (detail >= 2 ? 0.5 : 0.28)));
      for (const n of this.nozzles) {
        /* The car's trail colour, washed most of the way to white. The raw
         * livery tint is chosen so the CAR reads against terrain, and a plume
         * in that colour is a saturated stripe — the one thing real exhaust
         * never looks like. Lightened here it becomes a tint on the hot core,
         * with the shader turning it to vapour behind that. */
        const tint = new THREE.Color(spec.colors.trail).lerp(TRAIL_VAPOUR, 0.42);
        const t = render.vfx.createTrail(tint.getHex(), this.engineRadius * 2.4, segs,
          { minDist: 1.4, opacity: 0, taper: 2.4, tail: TRAIL_VAPOUR.getHex() });
        t.anchor = n.clone();
        t.baseColor = tint;
        this.engineTrails.push(t);
      }
      /* Tyre marks off the rear contact patches. Normal-blended and pale, so
       * a slide leaves a smear on the deck rather than a light source. */
      if (detail >= 2) {
        for (const w of this.wingTips) {
          const t = render.vfx.createTrail(0xe8e4dc, 0.34, Math.round(segs * 0.7),
            { minDist: 1.1, opacity: 0, taper: 2.4, blending: THREE.NormalBlending });
          t.anchor = w.clone();
          this.tipTrails.push(t);
        }
      }
    }

    this.controlBlend = { pitch: 0, roll: 0, steer: 0, drift: 0, lean: 0 };
    this._wp = new THREE.Vector3();
    this.visible = true;
    this.bodyVisible = true;
    this.damageSmokeTimer = 0;
  }

  setVisible(v) {
    this.visible = v;
    this._applyVisibility();
    for (const t of this.engineTrails) t.mesh.visible = v;
    for (const t of this.tipTrails) t.mesh.visible = v;
  }

  /**
   * Issue this body in a different livery. Instances share their template's
   * materials, so each one has to own a copy before it can be tinted — without
   * the clone, recolouring one rival would recolour every car built from the
   * same body, the player's included.
   */
  recolour(hex) {
    const tint = new THREE.Color(hex);
    const seen = new Map();
    this.group.traverse((n) => {
      if (!n.isMesh || !n.material) return;
      const src = n.material;
      const one = (mat) => {
        let copy = seen.get(mat);
        if (!copy) {
          copy = mat.clone();
          // Multiply rather than replace: the panel work, weathering and
          // markings in the texture survive, only the hue changes.
          if (copy.color) copy.color.copy(tint);
          if (copy.emissive) copy.emissive.copy(tint).multiplyScalar(0.16);
          seen.set(mat, copy);
        }
        return copy;
      };
      n.material = Array.isArray(src) ? src.map(one) : one(src);
    });
    this._ownMaterials = Array.from(seen.values());
    // The plume carries the livery too, so a pack reads as a pack.
    for (const t of this.engineTrails) { t.baseColor = tint.clone(); t.material.uniforms.uColor.value.copy(tint); }
    for (const b of this.burners) b.uniforms.uColor.value.copy(tint);
  }

  /**
   * Override the ribbon colour independently of the livery.
   *
   * `recolour` ties the plume to the body hue, which is right for the player
   * but loses hostiles against dark terrain. Enemies call this afterwards with
   * a pale wash of their livery so their line stays legible from a distance
   * while the body keeps its saturated colour.
   *
   * @param {number} hex
   */
  setTrailColor(hex) {
    // Lightened the same way the player's own plume is, so a hostile ribbon is
    // vapour with a tint in it rather than a coloured stripe across the sky.
    const tint = new THREE.Color(hex).lerp(TRAIL_VAPOUR, 0.42);
    for (const t of this.engineTrails) {
      t.baseColor = tint.clone();
      t.material.uniforms.uColor.value.copy(tint);
    }
  }

  /**
   * Hide the body without touching the trails — that is what makes the
   * cockpit camera a cockpit. Plumes stream out behind the eye point so they
   * stay correct and stay visible.
   */
  setBodyVisible(v) {
    if (this.bodyVisible === v) return;
    this.bodyVisible = v;
    this._applyVisibility();
  }

  _applyVisibility() { this.root.visible = this.visible && this.bodyVisible; }

  resetTrails() {
    for (const t of this.engineTrails) t.reset();
    for (const t of this.tipTrails) t.reset();
  }

  /**
  /**
   * @param state {throttle, boost, speed01, steer, drift, alive, gLoad,
   *               damage01, phase, accel, brake, airborne}
   */
  update(dt, state) {
    this.root.position.copy(state.position);
    this.root.quaternion.copy(state.quaternion);

    /* --- what the body does on top of where the car is --------------------
     * None of this moves the car. It is squat under power, dive under brakes,
     * roll under lateral load and yaw into the slide — and without it the car
     * reads as a decal being dragged along a spline rather than as three
     * quarters of a tonne being asked to change direction.
     * ------------------------------------------------------------------ */
    const cb = this.controlBlend;
    const l = 1 / PHYSICS.bodyTau;
    cb.steer = damp(cb.steer ?? 0, state.steer || 0, l * 1.2, dt);
    cb.drift = damp(cb.drift ?? 0, state.drift || 0, l, dt);
    cb.lean = damp(cb.lean ?? 0, state.lean || 0, l * 0.9, dt);
    // Squat and dive. Positive `accel` is gaining speed, so the nose lifts.
    const pitchWant = clamp((state.brake || 0) * 0.8 - (state.accel || 0) * 0.55, -1, 1);
    cb.pitch = damp(cb.pitch ?? 0, pitchWant, l * 0.8, dt);
    // Roll follows the lateral load the tyres are actually carrying.
    const rollWant = clamp((state.lateralG || 0) * 0.55 + cb.lean * 0.4, -1, 1);
    cb.roll = damp(cb.roll ?? 0, rollWant, l, dt);

    /* Attitude. The damped control blends carry the exaggerated, readable
     * part; the suspension's own pitch and roll are added on top so what the
     * springs are actually doing reaches the screen. */
    const sus = state.body || { drop: 0, pitch: 0, roll: 0 };
    this.group.rotation.set(
      PHYSICS.pitchVisual * cb.pitch + sus.pitch * PHYSICS.suspensionPitchGain,
      PHYSICS.yawVisual * cb.drift,
      -PHYSICS.rollVisual * cb.roll - sus.roll * PHYSICS.suspensionRollGain,
    );
    /* And the shell settles on its springs. A car dives onto its nose under
     * braking and squats on its tail under power; moving the wheels instead,
     * which is what this did before, is the same numbers applied to the wrong
     * half of the car. */
    this.group.position.y = damp(this.group.position.y, -sus.drop, 18, dt);

    /* --- the wheels ------------------------------------------------------
     * Three separate things, and they have to stay separate or they fight:
     * the steering pivot yaws, the wheel inside it spins about its axle, and
     * the whole assembly rides up and down on its spring. All three come
     * straight from the physics — none of it is animation.
     *
     * The model was authored nose +Z and the fit turns it around, so the axle
     * axis and the steering sense are both mirrored; `WHEEL_SPIN_SIGN` and
     * `WHEEL_STEER_SIGN` carry that correction in one place. */
    if (this.wheels && state.wheels) {
      for (let i = 0; i < this.wheels.length; i++) {
        const vw = this.wheels[i], pw = state.wheels[i];
        if (!vw || !pw) continue;
        if (vw.steerNode) {
          vw.steerNode.rotation.y = WHEEL_STEER_SIGN
            * clamp(pw.steer * PHYSICS.steerVisualGain, -PHYSICS.steerLock, PHYSICS.steerLock);
        }
        vw.node.rotation.x = WHEEL_SPIN_SIGN * pw.angle;
        /* The tyres stay on the road. What moves is the shell above them —
         * see the body block below. Only the DIFFERENCE between this corner
         * and the body's mean settle shows up here, which is the bit of
         * travel that is genuinely this wheel's rather than the whole car's. */
        vw.node.position.y = vw.localRest.y
          + ((pw.travel || 0) - (state.body?.drop || 0)) / vw.scale;
      }
    }
    // A little suspension travel, so a landing lands.
    this.group.position.y = clamp(-(state.landing || 0) * 0.22, -0.30, 0)
      * (state.airborne ? 0 : 1);

    // Exhaust plumes: idle glow under power, nitrous flame on the bottle.
    const burn = state.alive ? clamp01((state.throttle || 0) * 0.55 + (state.boost || 0) * 0.9) : 0;
    for (const b of this.burners) b.update(dt, burn, state.boost || 0);

    // Exhaust trails. Length and weight follow speed, and they wash nitrous
    // green the moment the bottle opens.
    const boost01 = clamp01(state.boost || 0);
    const speed01n = clamp01(state.speed01n ?? state.speed01 ?? 0);
    const hot = clamp01(state.speedExtreme ?? 0);
    const trailOpacity = state.alive
      ? clamp01((state.speed01 - 0.18) * 1.6)
        * (0.05 + speed01n * 0.07 + boost01 * 0.28 + hot * 0.20) : 0;
    for (const t of this.engineTrails) {
      this._wp.copy(t.anchor).applyQuaternion(state.quaternion).add(state.position);
      t.push(this._wp);
      t.setOpacity(damp(t.material.uniforms.uOpacity.value, trailOpacity, 6, dt));
      t.setWidth(this.engineRadius * (2.2 + speed01n * 1.6 + boost01 * 3.4 + hot * 2.6));
      /* Nitrous burns green — in the CORE. The shader keeps the tint to the
       * first fraction of the ribbon, so opening the bottle turns the flame
       * green without painting a green stripe down the road behind it. */
      t.material.uniforms.uColor.value.lerpColors(t.baseColor, NITROUS_GREEN, boost01);
      t.material.uniforms.uHeat.value = 1 + boost01 * 1.7 + hot * 1.2;
    }

    /* --- tyre smoke --------------------------------------------------------
     * Off the rear contact patches, and only while the tyres are genuinely
     * sliding. A car that smokes all the time is a car that never looks like
     * it is on the edge of anything. */
    const slide = clamp01(state.drift || 0);
    for (const t of this.tipTrails) {
      this._wp.copy(t.anchor).applyQuaternion(state.quaternion).add(state.position);
      t.push(this._wp);
      t.setOpacity(damp(t.material.uniforms.uOpacity.value,
        state.alive ? clamp01((slide - 0.22) * 1.8) * 0.42 : 0, 6, dt));
    }
    if (state.alive && slide > 0.35 && !state.airborne) {
      this.smokeTimer = (this.smokeTimer || 0) - dt;
      if (this.smokeTimer <= 0) {
        this.smokeTimer = lerp(0.10, 0.03, slide);
        for (const w of this.wingTips) {
          this._wp.copy(w).applyQuaternion(state.quaternion).add(state.position);
          this.render.vfx.smokePuff(this._wp, 1, 1.5 + slide * 1.6, 0xd8d4cc);
        }
      }
    }

    // Damage smoke, out of the engine bay.
    if (state.alive && (state.damage01 || 0) > 0.55) {
      this.damageSmokeTimer -= dt;
      if (this.damageSmokeTimer <= 0) {
        this.damageSmokeTimer = lerp(0.16, 0.04, (state.damage01 - 0.55) / 0.45);
        this._wp.set(0, 0.4, this.length * 0.22).applyQuaternion(state.quaternion).add(state.position);
        this.render.vfx.smokePuff(this._wp, 2, 1.1, state.damage01 > 0.85 ? 0x2a2a2a : 0x6a6a6a);
        if (state.damage01 > 0.85) this.render.vfx.sparkBurst(this._wp, null, 3, 0xff7a2a);
      }
    }

    // Power shell: shield > phase > turbo, whichever is live.
    const shellKind = state.shield ? 'shield' : state.phase ? 'phase'
      : state.turbo ? 'turbo' : state.powerFlight ? 'lift' : null;
    if (shellKind) {
      this.shell.visible = true;
      this.shell.material = this._shellMats[shellKind];
      const pulse = 1 + Math.sin(performance.now() * 0.006) * 0.03;
      this.shell.scale.setScalar(pulse);
    } else {
      this.shell.visible = false;
    }
  }
  dispose() {
    for (const b of this.burners) b.dispose();
    for (const t of this.engineTrails) this.render.vfx.removeTrail(t);
    for (const t of this.tipTrails) this.render.vfx.removeTrail(t);
    // Only materials this instance cloned for its livery — the template's are
    // shared and outlive it.
    if (this._ownMaterials) for (const m of this._ownMaterials) m.dispose();
    this.shell.geometry.dispose();
    this.render.scene.remove(this.root);
    // Geometry/materials belong to the cached factory template — not ours to free.
  }
}

/* ===========================================================================
 * POWER SYSTEM
 * ======================================================================== */

export class PowerSystem {
  constructor(owner) {
    this.owner = owner;
    this.slots = POWERS.map((p) => ({
      def: p, cooldown: 0, active: 0, uses: 0, ready: true,
    }));
    this.cooldownScale = 1;
    this.durationScale = { phase: 1 };
  }

  reset() {
    for (const s of this.slots) { s.cooldown = 0; s.active = 0; s.uses = 0; s.ready = true; }
  }

  get(id) { return this.slots.find((s) => s.def.id === id); }
  isActive(id) { return (this.get(id)?.active || 0) > 0; }

  activate(index) {
    const s = this.slots[index];
    if (!s || s.cooldown > 0 || s.active > 0) return null;
    let dur = s.def.duration;
    if (s.def.id === 'phase') dur *= this.durationScale.phase || 1;
    s.active = dur;
    s.cooldown = s.def.cooldown * this.cooldownScale + dur;
    s.uses++;
    s.ready = false;
    return s;
  }

  update(dt) {
    for (const s of this.slots) {
      if (s.active > 0) {
        s.active = Math.max(0, s.active - dt);
        if (s.active === 0) this.onExpire?.(s);
      }
      if (s.cooldown > 0) {
        s.cooldown = Math.max(0, s.cooldown - dt);
        if (s.cooldown === 0 && !s.ready) { s.ready = true; this.onReady?.(s); }
      }
    }
  }
}

/* ===========================================================================
 * PLAYER
 * ======================================================================== */

export class Player {
  constructor(render, world, spec, settings = {}) {
    this.render = render;
    this.world = world;
    this.spec = spec;
    this.settings = settings;

    this.position = new THREE.Vector3();
    this.quaternion = new THREE.Quaternion();
    this.velocity = new THREE.Vector3();
    this.prevPosition = new THREE.Vector3();
    this.forward = new THREE.Vector3(0, 0, -1);
    this.upVec = new THREE.Vector3(0, 1, 0);
    this.rightVec = new THREE.Vector3(1, 0, 0);

    this.applySpec(spec);
    /** Marks rounds fired from this car as friendly to the combat system. */
    this.isPlayerSide = true;

    /* ---- track-space state -------------------------------------------
     * The authoritative position of the car. Everything in `position` and
     * `quaternion` is derived from these three numbers and the road frame. */
    this.distanceAlong = 0;      // metres along the deck
    this.lateral = 0;            // metres across it, right positive
    this.height = 0;             // metres above the driving surface
    this.lateralVel = 0;         // m/s across the deck
    this.vertVel = 0;            // m/s off it
    this.airborne = false;
    this.airTime = 0;
    this.landing = 0;            // how hard the last touchdown was, 0..1
    this.drift = 0;              // 0..1, how far past the grip limit the tyres are
    this.driftHold = 0;          // seconds the current slide has been held
    /** Where the nose points, in radians off the deck's own direction.
     *  This is a STATE now, integrated from the yaw rate, not a slip angle
     *  read back off the lateral velocity — see the bicycle model in update. */
    this.heading = 0;
    /** Sideways velocity the tyres could not hold: a slide down a bank. */
    this.slideVel = 0;
    this.yawOffset = 0;          // rad the body is drawn turned out of its line
    this.fell = false;           // over the rail and on the way down
    this.fallTime = 0;

    this.speed = 0;
    this.thrustBuild = 0;
    this.overheat = 0;           // seconds of accumulated time above the redline
    this.throttle = 0;
    this.throttleTarget = 0;
    this.boostMeter = 100;
    this.boosting = false;
    this.boostBlend = 0;
    /** How far the Turbo Speed stage has lit, 0..1. See PHYSICS.turboSpool. */
    this.turboBlend = 0;
    this.boostCooldown = 0;
    this.burner = 0;             // nitrous spool state, 0..1
    this.accel01 = 0;            // signed, damped: how hard speed is changing
    this.health = this.maxHealth;
    this.alive = true;
    this.gLoad = 1;
    this.lateralG = 0;           // signed, in g, across the deck — drives body roll
    this.vertG = 1;              // what the suspension is carrying, in g
    this.stunned = 0;
    this.invulnerable = 1.5;

    this.powers = new PowerSystem(this);
    this.visual = new CarVisual(render, spec, 2);
    this._syncRig();
    /* Ride height: half the body plus a little suspension travel, so the tyres
     * sit ON the deck rather than through it. */
    this.rideHeight = Math.max(0.35, this.visual.groundOffset || this.visual.length * 0.14);

    this.pathHint = 0;
    this.distanceTravelled = 0;
    this.lastCheckpointId = -1;
    this.nearMissCache = new Map();
    this.events = [];
    this.controls = { throttle: 0, brake: 0, steer: 0, lean: 0, handbrake: 0, boost: false };
    this.smoothControls = { steer: 0, lean: 0, throttle: 0, brake: 0 };

    this.bankAngle = 0;
    this.pitchAngle = 0;
    this.headingDeg = 0;
    this.altitude = 0;
    this.agl = 0;
    this.clearance = 0;          // metres of clear air under the deck
    this.terrainWarning = 0;
    this.collisionCooldown = 0;
    this.damageFlashTimer = 0;
    this.speed01 = 0;
    this.corridorOut = 0;
    this.pathOffset = 0;
    this.pathRadius = WORLD.corridorRadius;
    this._sample = {};
  }

  applySpec(spec) {
    const st = spec.stats;
    this.topSpeed = PHYSICS.maxSpeed * lerp(0.82, 1.10, st.speed);
    this.accelPower = PHYSICS.baseThrust * lerp(0.74, 1.26, st.accel);
    this.agility = lerp(0.70, 1.30, st.handling);
    this.gripPower = lerp(0.78, 1.24, st.handling);
    this.boostPower = lerp(0.80, 1.22, st.boost);
    this.maxHealth = PHYSICS.maxHealth * lerp(0.74, 1.38, st.durability);
    this.mass = lerp(0.82, 1.32, st.durability);

    // Car abilities.
    const ab = spec.abilityKey;
    this.ability = ab;
    this.boostCapacity = ab === 'reserves' ? 130 : 100;
    this.damageScale = ab === 'ablative' ? 0.6 : 1;
    this.nearMissBonus = ab === 'predator' ? 1.4 : 1;
    this.scanRangeScale = ab === 'deepscan' ? 1.6 : 1;
    /* Overcharge raises the nitrous thrust FLOOR — the thrust left at the top
     * of the envelope, where it is scarcest — rather than the ceiling, which
     * Turbo Speed already takes every car to. It buys you the last 50 km/h
     * sooner instead of a number nothing else can reach. */
    this.turboBonus = ab === 'overcharge' ? 1.35 : 1;
    /** Active Aero: more grip while the bottle is open. */
    this.aeroGrip = ab === 'aero' ? 1.25 : 1;
    /** Snap Rotation: a harder, faster-settling drift trim. */
    this.trimScale = ab === 'trim' ? 1.3 : 1;
    this.ramAir = ab === 'ramair';

    /* The mechanical layer. Its rig is measured off the model that will be
     * drawn where one exists, so the physics and the visual can never disagree
     * about where a wheel is; the procedural car falls back to its own shape
     * block. See js/vehicle.js. */
    this.vehicle = new VehicleModel(spec, buildRig(spec, this.visual?.wheels || null));
    this.wheelVisuals = [];

    if (this.powers) {
      this.powers.cooldownScale = ab === 'tuning' ? 0.85 : 1;
      this.powers.durationScale.phase = ab === 'ghost' ? 1.5 : 1;
    }
  }

  /**
   * Rebuild the mechanical rig from the model that is actually being drawn.
   *
   * `applySpec` runs before there is a visual, so the vehicle starts on the
   * spec's parametric shape and is re-measured here the moment a mesh exists.
   * Doing it this way is what stops the physics and the visual disagreeing
   * about where a wheel is — the wheel positions, radii and widths all come
   * from the same geometry the player can see.
   */
  _syncRig() {
    const measured = this.visual?.wheels || null;
    if (!measured) return;
    this.vehicle = new VehicleModel(this.spec, buildRig(this.spec, measured));
  }

  /** Place the car at a distance along the deck. */
  placeOnPath(distance, lateralOffset = 0, verticalOffset = 0) {
    this.distanceAlong = distance;
    this.lateral = lateralOffset;
    this.height = this.rideHeight + Math.max(0, verticalOffset);
    this.lateralVel = 0;
    this.vertVel = 0;
    this.airborne = false;
    this.fell = false;
    this.fallTime = 0;
    const s = this.world.path.sample(distance, this._sample);
    this.pathHint = s.index;
    this._composeTransform(s, 0);
    this.prevPosition.copy(this.position);
    this.velocity.copy(s.tangent).multiplyScalar(this.speed);
    this.visual.resetTrails();
    this.render.rig.reset();
  }

  reset(spec, distance = 0) {
    if (spec && spec !== this.spec) {
      this.visual.dispose();
      this.spec = spec;
      this.applySpec(spec);
      this.visual = new CarVisual(this.render, spec, 2);
      this._syncRig();
      this.rideHeight = Math.max(0.35, this.visual.groundOffset || this.visual.length * 0.14);
    }
    // Standing start. A race that begins at cruise is a race with no launch.
    this.speed = 0;
    this.thrustBuild = 0;
    this.overheat = 0;
    this.throttle = this.throttleTarget = 0;
    this.burner = 0;
    this.turboBlend = 0;
    this.accel01 = 0;
    this.drift = 0;
    this.driftHold = 0;
    this.yawOffset = 0;
    this.heading = 0;
    this.slideVel = 0;
    this.lateralVel = 0;
    this.vertVel = 0;
    this.airTime = 0;
    this.landing = 0;
    this.boostMeter = this.boostCapacity;
    this.health = this.maxHealth;
    this.alive = true;
    this.stunned = 0;
    this.invulnerable = 1.5;
    this.distanceTravelled = 0;
    this.lastCheckpointId = -1;
    this.nearMissCache.clear();
    this.events.length = 0;
    this.powers.reset();
    this.visual.setVisible(true);
    this.placeOnPath(distance);
  }

  /* ---------------------------------------------------------------------
   * THE DRIVING MODEL
   * ------------------------------------------------------------------ */

  /**
   * Signed lateral curvature of the deck at a node, in radians per metre.
   * Positive curves toward +right. This is the number the whole grip budget is
   * built on: following the road at speed v costs v²κ of lateral acceleration,
   * and the tyres only have so much.
   */
  /**
   * The angle the FRONT ROAD WHEELS are actually sitting at, in radians.
   *
   * Averaged across the steered pair, because Ackermann gives them different
   * angles and the single-track model wants the one in the middle. Falls back
   * to the rack position against the mechanical lock if a car has no steered
   * wheels measured off its model — the procedural body, or a GLB whose front
   * pair could not be identified.
   */
  _frontRoadAngle() {
    const ws = this.vehicle?.wheels;
    if (!ws) return 0;
    let sum = 0, n = 0;
    for (const w of ws) if (w.steered) { sum += w.steer; n++; }
    return n ? sum / n : (this.vehicle.rack || 0) * PHYSICS.steerLock;
  }

  _curvature(index, axis) {
    const nodes = this.world.path.nodes;
    const a = nodes[clamp(index, 0, nodes.length - 1)];
    const b = nodes[clamp(index + 1, 0, nodes.length - 1)];
    if (!a || !b || a === b) return 0;
    const ds = Math.max(1, b.dist - a.dist);
    return (_v3.subVectors(b.tangent, a.tangent).dot(axis)) / ds;
  }

  /** Build `position`, `quaternion` and the body axes from the track state. */
  _composeTransform(s, dt) {
    /* Where the nose points. `heading` is the real thing — the state the
     * bicycle model integrates — and a slide hangs the tail out further still
     * on top of it. Reading the angle back off the lateral velocity, which is
     * what this used to do, gave a car that pointed almost straight ahead
     * while travelling sideways. */
    const want = clamp(this.heading + this.drift * PHYSICS.driftYaw
      * Math.sign(this.slideVel || this.heading || 1), -1.0, 1.0);
    this.yawOffset = dt > 0 ? damp(this.yawOffset, want, 14, dt) : want;

    _v.copy(s.tangent).multiplyScalar(Math.cos(this.yawOffset))
      .addScaledVector(s.right, Math.sin(this.yawOffset)).normalize();
    // Airborne, the nose follows the actual trajectory rather than the deck.
    if (this.airborne) {
      _v.addScaledVector(s.up, clamp(this.vertVel / Math.max(20, this.speed), -0.5, 0.5)).normalize();
    }

    this.position.copy(s.pos)
      .addScaledVector(s.right, this.lateral)
      .addScaledVector(s.up, this.height);

    /* --- PIVOT ABOUT THE REAR AXLE ----------------------------------------
     * A car turns by pointing its front wheels somewhere and letting the rear
     * follow. The rear axle traces the driving line; the nose swings off it.
     *
     * Rotating the body about its own CENTRE — which is what placing the car
     * at the path point and then yawing it does — swings the nose one way and
     * the tail the other by equal and opposite amounts. That is a boat
     * pivoting on the spot. It is why the car read as a stationary object
     * being slewed sideways rather than as something driving round a corner,
     * and no amount of roll or steering-wheel animation on top of it helps,
     * because the thing the eye is reading is the tail going the wrong way.
     *
     * So the REAR AXLE is what sits on the line, and the body hangs off it.
     * `lateral` and `distanceAlong` still describe the rear axle's path, so
     * the physics is untouched; this only decides which part of the car that
     * path belongs to. The nose now leads into every corner and the tail
     * follows it through, which is the entire difference.
     * ------------------------------------------------------------------- */
    const rearArm = Math.max(0.6, (this.vehicle?.wheelbase || 2.4) * 0.5);
    this.position.addScaledVector(_v, rearArm).addScaledVector(s.tangent, -rearArm);

    _m4.lookAt(_v3.set(0, 0, 0), _v, s.up);
    this.quaternion.setFromRotationMatrix(_m4);
    this.quaternion.normalize();

    this.forward.set(0, 0, -1).applyQuaternion(this.quaternion);
    this.upVec.set(0, 1, 0).applyQuaternion(this.quaternion);
    this.rightVec.set(1, 0, 0).applyQuaternion(this.quaternion);
  }

  update(dt, input, world, difficulty) {
    if (!this.alive) { this._updateDead(); return; }
    if (this.fell) { this._updateFall(dt, world); return; }
    this.prevPosition.copy(this.position);
    const c = this.controls;
    Object.assign(c, input);

    /* --- powers ------------------------------------------------------ */
    for (let i = 0; i < 5; i++) {
      if (input.powers?.[i]) {
        const s = this.powers.activate(i);
        if (s) this.events.push({ type: 'power', power: s.def, index: i });
        else this.events.push({ type: 'powerBlocked', index: i });
      }
    }
    this.powers.update(dt);
    const turbo = this.powers.isActive('turbo');
    const shield = this.powers.isActive('shield');
    const phase = this.powers.isActive('phase');
    const magLock = this.powers.isActive('maglock');
    const trim = this.powers.isActive('maneuver');

    /* --- where the deck is ---------------------------------------------- */
    const s = world.path.sample(this.distanceAlong, this._sample);
    this.pathHint = s.index;
    const kLat = this._curvature(s.index, s.right);
    const kVert = this._curvature(s.index, s.up);
    const deckW = s.radius * WORLD.deckFraction;

    /* --- pedals ---------------------------------------------------------- */
    const stunScale = this.stunned > 0 ? 0.30 : 1;
    const sc = this.smoothControls;
    sc.steer = damp(sc.steer, c.steer || 0, 1 / PHYSICS.steerTau, dt);
    sc.lean = damp(sc.lean, c.lean || 0, 9, dt);
    sc.throttle = damp(sc.throttle, c.throttle || 0, 12, dt);
    sc.brake = damp(sc.brake, c.brake || 0, 16, dt);

    this.throttleTarget = clamp01(sc.throttle - sc.brake * 0.9);
    this.throttle = damp(this.throttle, this.throttleTarget,
      1 / (this.throttleTarget > this.throttle ? PHYSICS.spoolUp : PHYSICS.spoolDown), dt);

    /* --- nitrous ---------------------------------------------------------- */
    this.boostCooldown = Math.max(0, this.boostCooldown - dt);
    const wantBoost = c.boost && this.boostMeter > 1 && !this.stunned;
    this.boosting = wantBoost;
    if (wantBoost) {
      this.boostMeter = Math.max(0, this.boostMeter - PHYSICS.boostDrain * dt);
      this.boostCooldown = PHYSICS.boostRegenDelay;
    } else if (this.boostCooldown <= 0) {
      // Ram Intake: the bottle refills faster once the car is genuinely moving.
      const regenBonus = (this.ramAir && this.speed > SPEED.ms(300)) ? 1.35 : 1;
      this.boostMeter = Math.min(this.boostCapacity, this.boostMeter + PHYSICS.boostRegen * regenBonus * dt);
    }
    this.burner = damp(this.burner, wantBoost ? 1 : 0, wantBoost ? 1 / PHYSICS.burnerLight : 4.5, dt);
    /* The Turbo stage LIGHTS, it does not switch on. Pressing NUM 2 used to
     * put the whole extra stage into the equation on that single frame, which
     * is most of why the car appeared to teleport to its ceiling. */
    this.turboBlend = damp(this.turboBlend, turbo ? 1 : 0,
      1 / (turbo ? PHYSICS.turboSpool : 1.2), dt);
    this.boostBlend = damp(this.boostBlend, this.burner * 0.7 + this.turboBlend * 0.3, 5, dt);

    /* --- the speed ceiling ----------------------------------------------
     * Dry is the car's own. Nitrous adds a margin on top of it. Turbo alone is
     * worth `turboSoloMargin` of that margin. The 500 ceiling belongs to the
     * two of them together, in proportion to how fully each is lit — so a
     * stage still spooling is a ceiling still climbing. */
    const scale = this.topSpeed / PHYSICS.maxSpeed;
    const margin = PHYSICS.boostSpeed - PHYSICS.maxSpeed;
    const combo = this.burner * this.turboBlend;
    let cap = this.topSpeed;
    /* The ceiling RISES WITH THE STAGE, not with the key. Reading `boosting`
     * as a boolean handed the car its whole nitrous ceiling on the frame the
     * button went down, and the only thing left between it and 445 km/h was
     * drag — which is most of why the top of the envelope arrived so early.
     * Lerping on `burner` and `turboBlend` means a stage still spooling is a
     * ceiling still climbing, and both stages now take seconds to light. */
    if (this.burner > 0) {
      cap = lerp(cap, (PHYSICS.maxSpeed + margin * 0.94) * scale, this.burner);
    }
    if (this.turboBlend > 0) {
      cap = Math.max(cap, lerp(this.topSpeed,
        (PHYSICS.maxSpeed + margin * PHYSICS.turboSoloMargin) * scale, this.turboBlend));
    }
    if (turbo && this.boosting) cap = lerp(cap, SPEED.maxMs, combo);

    /* --- sustained-throttle build ----------------------------------------
     * Holding it flat charges the build; lifting bleeds it away much faster
     * than it charged. Speed is something the car works up to over distance
     * rather than something the throttle switches on, and backing off for a
     * corner genuinely costs you on the way out. */
    const holding = this.throttle > 0.86 && !c.brake ? 1 : 0;
    this.thrustBuild = clamp01(this.thrustBuild + (holding
      ? dt / PHYSICS.thrustBuildTime
      : -dt / PHYSICS.thrustBuildDecay));
    const build = lerp(PHYSICS.thrustBuildLow, PHYSICS.thrustBuildHigh, this.thrustBuild);

    /* --- the mechanical layer -------------------------------------------
     * Suspension, tyre loads, engine and gearbox all resolve here, in the
     * deck's frame. What comes back is a tractive acceleration and a lateral
     * grip budget split front and rear; the integration below is unchanged,
     * which is what keeps inversions working. */
    const v2pre = this.speed * this.speed;
    const aExt = -v2pre * kLat - PHYSICS.gravity * s.right.y;
    const holdDown = (PHYSICS.deckGravity * (magLock ? 3.2 : 0.62))
      + PHYSICS.gravity * s.up.y;

    const weatherGrip = (WEATHER[world.weatherId]?.grip ?? 1)
      * (world.biome?.coaster?.grip ?? 1);
    /* One μ, carrying everything that changes how much the tyres can do:
     * surface, weather, the car's own rubber, the difficulty setting and the
     * two powers that touch grip. `PHYSICS.gripBase / deckGravity` is the
     * conversion that keeps this model landing on the same numbers the
     * hand-tuned one did. */
    const surfaceGrip = (PHYSICS.gripBase / PHYSICS.deckGravity)
      * this.gripPower * weatherGrip
      * (difficulty?.gripBonus ?? 1)
      * (this.boosting ? this.aeroGrip : 1)
      * (trim ? 1.8 * this.trimScale : 1)
      * (magLock ? 2.6 : 1);
    /* No downforce term here: the vehicle model applies it as aerodynamic LOAD
     * on the wheels, which is where it belongs. Multiplying μ as well would
     * count it twice. */

    /* Steering lock, and it is a function of speed rather than a constant.
     *
     * The angle needed for a given cornering acceleration is δ = a·L/v², so
     * the lock that puts the car exactly on its grip limit falls off as the
     * square of speed. Full stick therefore means the same thing at every
     * speed — right at the edge — instead of meaning "thirty degrees", which
     * at 100 km/h is a spin and at 400 is a crash. Low speed still gets the
     * full mechanical lock, because that is a car park.
     *
     * The margin lets full lock ask for slightly more than the tyres have, so
     * a deliberate slide is still available to anyone who wants one. */
    const gripNow = Math.max(4, this.vehicle.lastGrip || PHYSICS.gripBase);
    const steerLock = Math.min(PHYSICS.steerLock,
      gripNow * Math.max(1.2, this.vehicle.wheelbase) * PHYSICS.steerMargin
        / Math.max(30, this.speed * this.speed));
    /* Nitrous is torque, not a separate shove: it multiplies what the engine
     * makes, so it arrives through the same gearbox and the same tyres and can
     * still be wasted as wheelspin. */
    const torqueScale = (1 + this.burner * 0.46 + this.turboBlend * 0.42
      + combo * PHYSICS.comboThrust * 0.10)
      * lerp(1, 0.72, 1 - this.health / this.maxHealth) * stunScale * build
      * PHYSICS.accelScale;

    const veh = this.vehicle.update(dt, {
      speed: this.speed,
      longAccel: this._lastLongAccel || 0,
      lateralAccel: aExt,
      throttle: this.throttle,
      brake: clamp01(sc.brake),
      handbrake: c.handbrake ? 1 : 0,
      steer: sc.steer,
      steerMax: steerLock,
      surfaceGrip,
      deckGravity: Math.max(5, holdDown),
      airborne: this.airborne,
      torqueScale,
    });
    this.vehicle.visualState(this.wheelVisuals);

    let thrust = veh.tractiveAccel;

    /* Gravity along the deck. A drop is free speed and a lift hill costs it,
     * and on a rollercoaster that is not a detail — it is the ride. Mag-Lock
     * all but cancels it, which is what makes it a save button. */
    thrust += -s.tangent.y * PHYSICS.pathGravity * (magLock ? 0.20 : 1);

    /* Aerodynamic and rolling drag only: the brakes are a wheel torque now
     * and their retardation already arrived in `tractiveAccel`, so adding
     * `brakeForce` here as well would stop the car twice. */
    const brakeInput = clamp01(sc.brake + (c.handbrake || 0) * 0.55);
    const drag = PHYSICS.dragCoefficient * this.speed * this.speed
      + PHYSICS.rollingDrag * (this.airborne ? 0.12 : 1);
    // A slide scrubs speed. That is what makes a drift a decision.
    const scrub = this.drift * PHYSICS.driftBleed * this.speed;
    const wasSpeed = this.speed;
    this.speed += (thrust - drag - scrub) * dt;
    if (this.speed > cap) this.speed = damp(this.speed, cap, 2.4, dt);
    // Held brake at a standstill backs the car off a barrier rather than
    // leaving it stuck against one.
    const floorSpeed = brakeInput > 0.5 ? -7 : 0;
    this.speed = clamp(this.speed, floorSpeed, SPEED.maxMs);

    const dv = (this.speed - wasSpeed) / Math.max(1e-4, dt);
    this._lastLongAccel = dv;
    this.accel01 = damp(this.accel01, clamp(dv / PHYSICS.accelRef, -1, 1), 3.5, dt);

    /* --- cornering --------------------------------------------------------
     * `aExt` is what the car feels sideways without doing anything: the
     * centrifugal push of following a curved deck, plus whatever component of
     * gravity runs across a banked one. `aWant` is what the driver is asking
     * for, plus the self-centring that stops the car wandering. The tyres make
     * up the difference and can only supply what the loads allow — ask for
     * more and the shortfall is a slide.
     *
     * The budget now comes from the wheels rather than from a constant, which
     * is what makes weight transfer matter: brake into a corner and the front
     * axle gains grip while the rear gives it up, and the car rotates. A
     * front-limited car understeers and loses steering authority; a
     * rear-limited one steps out. Neither is scripted — both fall out of which
     * end ran out of friction circle first.
     * ------------------------------------------------------------------ */
    const steerAuth = this.agility * stunScale
      * (trim ? 1.9 * this.trimScale : 1) * (turbo ? 0.80 : 1)
      * (this.airborne ? PHYSICS.airControl : 1)
      * (1 - this.vehicle.understeer * 0.34);

    /* Airborne, the wheels carry no load and the model correctly returns no
     * grip — but a car with literally zero authority in the air is unflyable
     * over a crest, so air control keeps a sliver of it. */
    const grip = this.airborne
      ? PHYSICS.gripBase * 0.05
      : Math.max(0.4, veh.gripTotal);

    /* --- steering: a bicycle model ----------------------------------------
     * The front wheels turn, that gives the car a yaw rate, the yaw rate
     * rotates the whole car, and the car travels WHERE ITS NOSE POINTS.
     *
     * That ordering is the entire difference between driving and strafing.
     * The model this replaces applied a lateral acceleration straight to the
     * car and then pointed the nose along the resulting slip angle — which at
     * 300 km/h is about seven degrees for ten metres a second of sideways
     * movement. The car crabbed across the deck almost square to its own
     * direction of travel, which is exactly why it read as something sliding
     * rather than something driving.
     *
     * Here lateral velocity is not a state at all. It is v·sin(heading): the
     * car cannot move sideways without first turning, and turning takes time
     * and grip. Countersteering works, the nose leads the corner, and a lane
     * change is a pair of inputs rather than a slide.
     * ------------------------------------------------------------------ */
    const wb = Math.max(1.2, this.vehicle.wheelbase);
    /* THE ROAD WHEELS TURN THE CAR — not the key that was pressed.
     *
     * `delta` is now read back off the FRONT WHEELS the vehicle model actually
     * steered: the rack-smoothed, Ackermann-split angle those two meshes are
     * sitting at this frame. So what the car does and what you can see the
     * wheels doing are the same number, which is the whole difference between
     * a car turning and a model being rotated while its wheels happen to be
     * animated nearby. It also means every property of the steering — the
     * rack's rate limit, the geometry, the speed-scaled lock — reaches the
     * body for free, because the body is downstream of the wheels now.
     *
     * The two front angles differ under Ackermann, so the mean is the effective
     * single-track angle, which is exactly what the bicycle model wants. */
    const delta = this._frontRoadAngle() * steerAuth;

    /* The kinematic yaw rate the steering geometry asks for, and the most the
     * tyres can actually support — cornering acceleration is v·ψ̇, so the grip
     * budget caps the yaw rate directly, and harder the faster you go. */
    const yawWant = this.speed * Math.tan(delta) / wb;
    const yawCap = grip / Math.max(7, this.speed);
    let yawRate = clamp(yawWant, -yawCap, yawCap);
    let slide = Math.max(0, Math.abs(yawWant) - yawCap) / Math.max(0.05, yawCap);

    /* The deck turns underneath the car, so simply holding a line through a
     * corner means out-turning it. Doing all of that by hand at 500 km/h is
     * not driving, it is typing — so the assist supplies most of the deck's
     * own rotation and leaves the driver the part that matters. It scales
     * down with difficulty: on Legendary you are steering nearly all of it. */
    const deckYaw = kLat * this.speed;
    yawRate += deckYaw * PHYSICS.steerAssist * (difficulty?.steerAssist ?? 1);

    // Yaw damping: the rear tyres resist the car being turned across its own
    // path, which is what stops a nudge of steering spinning it.
    yawRate -= this.heading * PHYSICS.yawDamp * clamp01(this.speed / 40);

    this.heading = clamp(this.heading + (yawRate - deckYaw) * dt,
      -PHYSICS.headingMax, PHYSICS.headingMax);

    /* --- camber, and sliding down it --------------------------------------
     * Gravity running across a banked deck moves the car without turning it,
     * so it is a translation and not a yaw. The tyres hold it out of whatever
     * is left of the budget after the cornering force is paid for; the rest
     * is a slide down the bank, scrubbed off as the tyres bite again. */
    const aCorner = Math.abs(yawRate) * this.speed;
    const gripLeft = Math.max(0, grip - aCorner);
    const aCamber = -PHYSICS.gravity * s.right.y;
    const heldCamber = clamp(aCamber, -gripLeft, gripLeft);
    const spill = aCamber - heldCamber;
    if (Math.abs(spill) > 0.1) slide = Math.max(slide, Math.abs(spill) / Math.max(1, grip));

    // Lean is a weight shift across the car, not a steering input: it moves
    // the line without changing where the nose points.
    this.slideVel += (spill + sc.lean * PHYSICS.leanAccel * steerAuth) * dt;
    this.slideVel = damp(this.slideVel, 0, this.airborne ? 0.5 : PHYSICS.slideScrub, dt);
    this.slideVel = clamp(this.slideVel, -PHYSICS.steerMax, PHYSICS.steerMax);

    this.lateralVel = clamp(this.speed * Math.sin(this.heading) + this.slideVel,
      -PHYSICS.steerMax, PHYSICS.steerMax);
    this.lateral += this.lateralVel * dt;
    this.lateralG = clamp((yawRate * this.speed + heldCamber) / PHYSICS.gravity, -4, 4);

    /* Drift bookkeeping: how far past the limit, how long it has been held,
     * and one banked drift on the exit when a long one is finally caught. */
    const wasDrift = this.drift;
    this.drift = damp(this.drift, clamp01(slide * 0.55 + (c.handbrake ? 0.45 : 0)), 8, dt);
    if (this.drift > 0.30 && !this.airborne) {
      this.driftHold += dt;
      if (wasDrift <= 0.30) this.events.push({ type: 'driftStart' });
    } else if (this.driftHold > 0) {
      if (this.driftHold > 0.9) {
        this.events.push({ type: 'drift', seconds: this.driftHold });
      }
      this.driftHold = 0;
    }

    /* --- leaving the deck ------------------------------------------------
     * Vertical curvature is what throws the car off a crest: a road curving
     * downward under you subtracts from whatever is holding you on, and past a
     * point there is nothing left. Mag-Lock puts it all back, which is why it
     * is the power you reach for when a line has gone wrong. `holdDown` is the
     * same figure the suspension is loaded with, computed once above. */

    /* A ramp raises the ground under the car. Nothing special happens at the
     * lip: the surface simply stops being there, the car keeps the vertical
     * speed the climb gave it, and it flies. That is what a ramp does, and
     * doing it this way means the launch angle always matches the wedge the
     * player can actually see. */
    const rampNow = world.path.rampLift(this.distanceAlong);
    const floor = this.rideHeight + rampNow;
    const rampRate = (rampNow - (this._rampWas || 0)) / Math.max(1e-4, dt);
    this._rampWas = rampNow;

    const aVert = -holdDown - v2pre * kVert;
    this.vertG = clamp(-aVert / PHYSICS.gravity, -4, 8);
    this.vertVel += aVert * dt;
    this.height += this.vertVel * dt;
    if (rampNow > 0 && !this.airborne && this.height <= floor + 0.15) {
      // Riding up the wedge: the surface carries the car and hands it the
      // climb rate, which becomes the launch the moment the ramp runs out.
      this.height = floor;
      this.vertVel = Math.max(this.vertVel, rampRate);
    }

    if (this.height <= floor) {
      if (this.airborne) {
        const impact = Math.abs(this.vertVel);
        this.landing = clamp01(impact / PHYSICS.landingHarsh);
        if (this.airTime > 0.35) {
          this.events.push({ type: 'landed', airTime: this.airTime, harsh: this.landing });
          if (this.landing > 0.85) {
            this.applyDamage(6 + this.landing * 14, 'landing');
            this.render.rig.addShake(0.5 + this.landing * 0.5, 26);
            this.speed *= 0.90;
          }
        }
        this.airborne = false;
        this.airTime = 0;
      }
      this.height = floor;
      this.vertVel = Math.max(0, this.vertVel);
      this.landing = damp(this.landing, 0, 4, dt);
    } else {
      if (!this.airborne && this.height > floor + 0.25) {
        this.airborne = true;
        this.events.push({ type: 'airborne' });
      }
      if (this.airborne) this.airTime += dt;
    }

    /* --- over the rail ---------------------------------------------------
     * The one failure state that only exists because the road is in the sky.
     * Past the shoulder plus the run-off there is nothing under the car, and
     * everything below is a very long way down. */
    /* The guard rail is a BARRIER, not a suggestion.
     *
     * It used to push back with a soft spring, which a car arriving at four
     * hundred with any lateral speed simply drove through — so the failure
     * mode of every mistake was falling off the road. Now the rail holds: on
     * the deck the car is stopped at the barrier line, scrubbed and scraped
     * along it, and the only way past it is OVER it, which needs the wheels
     * off the ground. That keeps the long drop as a real failure state — get
     * it wrong on a ramp or a crest and you can still clear the rail — while
     * ordinary contact costs you a corner instead of the run. */
    const railLine = s.radius - PHYSICS.railInset;
    const railTop = this.rideHeight + PHYSICS.railHeight;
    const overRail = Math.abs(this.lateral) - railLine;
    const canClear = this.airborne && this.height > railTop;

    if (canClear) {
      // Airborne above the rail: past the run-off there is nothing under you.
      if (Math.abs(this.lateral) > s.radius + WORLD.runoff) { this._leaveRoad(s); return; }
    } else if (overRail > 0) {
      const side = Math.sign(this.lateral) || 1;
      // Hard stop at the barrier, and the sideways speed dies against it.
      this.lateral = side * railLine;
      this.slideVel *= 0.10;
      // Scraping along a wall turns the nose back down the road.
      this.heading = damp(this.heading, 0, 9, dt);
      if (this.collisionCooldown <= 0 && overRail > 0.35) {
        this.collisionCooldown = 0.25;
        this.speed *= 0.94;
        this.applyDamage(4 * (difficulty?.damageScale ?? 1) * this.damageScale, 'barrier');
        this.render.vfx.sparkBurst(this.position, this.forward, 16, 0xffcc66);
        this.render.rig.addShake(0.35, 30);
        this.events.push({ type: 'railScrape' });
      } else if (this.collisionCooldown <= 0) {
        this.events.push({ type: 'railScrape' });
        this.collisionCooldown = 0.18;
      }
    }

    /* --- advance along the deck ------------------------------------------ */
    this.distanceAlong += this.speed * dt;
    if (this.distanceAlong < 0) this.distanceAlong = 0;
    const travelled = Math.hypot(this.speed, this.lateralVel) * dt;
    this.distanceTravelled += travelled;

    /* --- weather shove ---------------------------------------------------
     * Crosswind on an exposed span. Nothing dramatic, but on a narrow deck in
     * a storm it is the difference between the middle of the road and the
     * rail — and it is why the wet venue is the hard one. */
    const turb = world.turbulence;
    if (turb > 0.01 && !this.airborne) {
      const t = performance.now() * 0.001;
      const gust = Math.sin(t * 1.7) * Math.sin(t * 0.53) + Math.sin(t * 3.9) * 0.35;
      this.lateralVel += gust * turb * 5.2 * dt;
    }

    /* --- compose the world transform -------------------------------------
     * RE-SAMPLE FIRST. The physics above ran against the deck frame at the
     * START of the step, which is correct — that is where the car was when
     * those forces acted. The transform is the other end of the step, and
     * composing it from the old sample left `position` a full step behind
     * `distanceAlong`: two metres at 500 km/h and sixty frames a second, and
     * far worse on a slow frame. Everything downstream reads `position` —
     * collisions, gates, checkpoints, the camera — so that lag was a car
     * being drawn, and tested, where it no longer is. */
    const sEnd = world.path.sample(this.distanceAlong, this._sample);
    // The search hint follows the car, not the frame it started in.
    this.pathHint = sEnd.index;
    this._composeTransform(sEnd, dt);
    this.velocity.copy(sEnd.tangent).multiplyScalar(this.speed)
      .addScaledVector(sEnd.right, this.lateralVel)
      .addScaledVector(sEnd.up, this.vertVel);

    /* --- readouts --------------------------------------------------------- */
    this.pathOffset = Math.abs(this.lateral);
    this.pathOffsetLateral = this.lateral;
    this.pathOffsetVertical = this.height;
    this.pathRadius = s.radius;
    this.corridorOut = this.pathOffset / Math.max(1, deckW);

    const ground = world.terrainHeight(this.position.x, this.position.z);
    this.altitude = this.position.y;
    this.agl = this.position.y - ground;
    this.clearance = this.agl;
    this.terrainWarning = clamp01(1 - this.agl / 90);

    this.bankAngle = Math.atan2(this.rightVec.y, this.upVec.y);
    this.pitchAngle = Math.asin(clamp(this.forward.y, -1, 1));
    this.headingDeg = (Math.atan2(this.forward.x, this.forward.z) * 180 / Math.PI + 360) % 360;
    // The G-meter shows what the suspension is carrying plus the side load.
    this.gLoad = Math.hypot(this.vertG, this.lateralG);

    /* --- collisions, gates, checkpoints ----------------------------------- */
    this.collisionCooldown = Math.max(0, this.collisionCooldown - dt);
    this.invulnerable = Math.max(0, this.invulnerable - dt);
    this.stunned = Math.max(0, this.stunned - dt);
    this._checkColliders(dt, world, phase, shield, difficulty);
    this._checkRings(world);
    this._checkCheckpoints(world);

    /* --- visual ----------------------------------------------------------- */
    this.speed01 = clamp01(this.speed / this.topSpeed);
    this.visual.update(dt, {
      wheels: this.wheelVisuals,
      body: this.vehicle.bodyState(),
      position: this.position, quaternion: this.quaternion,
      throttle: this.throttle, boost: this.boostBlend, speed01: this.speed01,
      speed01n: this.speed01n, speedExtreme: this.speedExtreme,
      steer: sc.steer, lean: sc.lean, drift: this.drift, alive: true,
      accel: clamp(this.accel01, 0, 1), brake: brakeInput,
      lateralG: this.lateralG / 3, airborne: this.airborne, landing: this.landing,
      gLoad: this.gLoad, damage01: 1 - this.health / this.maxHealth,
      phase, shield, turbo, powerFlight: magLock,
    });

    this.powerFlightActive = magLock;
    this.shieldActive = shield;
    this.phaseActive = phase;
    this.maneuverActive = trim;
    this.turboActive = turbo;

    this._sanitise();
  }

  /**
   * Over the rail.
   *
   * The car stops being a track-space object and becomes a world-space one:
   * real gravity, no grip, no steering, and a terrain surface a long way
   * underneath. There is no recovery from this — the run ends when it lands —
   * and that is exactly the weight the drop off a sky road should carry.
   */
  _leaveRoad(s) {
    if (this.fell) return;
    this.fell = true;
    this.fallTime = 0;
    this.airborne = true;
    this.velocity.copy(s.tangent).multiplyScalar(this.speed)
      .addScaledVector(s.right, this.lateralVel + Math.sign(this.lateral) * 6)
      .addScaledVector(s.up, this.vertVel + 2);
    this.render.rig.addShake(0.9, 18);
    this.events.push({ type: 'offRoad' });
  }

  /**
   * Free fall after leaving the deck.
   *
   * It does not last until the ground: from four hundred metres up that is
   * the better part of ten seconds of watching a box tumble, long after the
   * run is decided. The chassis breaks up in MID-AIR instead, a beat after it
   * clears the rail — the moment the mistake becomes irreversible is the
   * moment it should read as over. The ground is still there as a backstop
   * for a fall that starts from low enough to beat the timer.
   */
  _updateFall(dt, world) {
    this.prevPosition.copy(this.position);
    this.velocity.y -= PHYSICS.gravity * dt;
    this.position.addScaledVector(this.velocity, dt);
    this.speed = Math.max(0, this.speed - 6 * dt);
    this.fallTime = (this.fallTime || 0) + dt;
    // Tumble on the way down, and shed pieces of the car while doing it.
    _q.setFromAxisAngle(_tumble.set(0.3, 0.6, 0.2).normalize(), 2.4 * dt);
    this.quaternion.premultiply(_q).normalize();
    this._fallSpark = (this._fallSpark || 0) - dt;
    if (this._fallSpark <= 0) {
      this._fallSpark = 0.12;
      // No direction: a tumbling wreck sheds in every direction at once.
      this.render.vfx.sparkBurst(this.position, null, 9, 0xffb066);
    }
    this.forward.set(0, 0, -1).applyQuaternion(this.quaternion);
    this.upVec.set(0, 1, 0).applyQuaternion(this.quaternion);
    this.rightVec.set(1, 0, 0).applyQuaternion(this.quaternion);

    const ground = world.terrainHeight(this.position.x, this.position.z);
    this.altitude = this.position.y;
    this.agl = this.position.y - ground;
    this.terrainWarning = 1;
    this.visual.update(dt, {
      wheels: this.wheelVisuals,
      body: this.vehicle.bodyState(),
      position: this.position, quaternion: this.quaternion,
      throttle: 0, boost: 0, speed01: 0, speed01n: 0, speedExtreme: 0,
      steer: 0, lean: 0, drift: 0, alive: true, accel: 0, brake: 0,
      lateralG: 0, airborne: true, landing: 0, gLoad: 0,
      damage01: 1 - this.health / this.maxHealth,
    });
    /* Whichever comes first: the chassis letting go, or the ground. */
    if (this.fallTime >= PHYSICS.fallBreakupTime) {
      this.destroy('fell');
    } else if (this.agl <= 2) {
      this.position.y = ground;
      this.destroy('fell');
    }
    this._sanitise();
  }

  /**
   * Last line of defence for the driving state.
   *
   * A single non-finite number anywhere in the physics would otherwise
   * propagate into the track projection, the AI (which reads the player's
   * distance for rubber-banding) and the renderer, turning one bad frame into
   * a dead run. Keep a rolling snapshot of the last good state and roll back
   * to it instead, reporting once so the cause is still visible.
   */
  _sanitise() {
    const p = this.position, q = this.quaternion, v = this.velocity;
    const ok = Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
      && Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z) && Number.isFinite(q.w)
      && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)
      && Number.isFinite(this.speed) && Number.isFinite(this.distanceAlong)
      && Number.isFinite(this.lateral) && Number.isFinite(this.height);

    if (ok) {
      if (!this._safe) this._safe = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
      this._safe.pos.copy(p);
      this._safe.quat.copy(q);
      this._safe.speed = this.speed;
      this._safe.distance = this.distanceAlong;
      this._safe.lateral = this.lateral;
      this._safe.height = this.height;
      return false;
    }

    if (!this._nanReported) {
      this._nanReported = true;
      console.warn('[Player] non-finite driving state recovered', {
        position: [p.x, p.y, p.z],
        quaternion: [q.x, q.y, q.z, q.w],
        velocity: [v.x, v.y, v.z],
        speed: this.speed, throttle: this.throttle,
        distanceAlong: this.distanceAlong, lateral: this.lateral, height: this.height,
        pathHint: this.pathHint,
        controls: { ...this.smoothControls },
        agl: this.agl, altitude: this.altitude, health: this.health,
      });
    }
    if (this._safe) {
      p.copy(this._safe.pos);
      q.copy(this._safe.quat);
      this.speed = this._safe.speed;
      this.distanceAlong = this._safe.distance;
      this.lateral = this._safe.lateral;
      this.height = this._safe.height;
    } else {
      this.speed = PHYSICS.cruiseSpeed;
      this.distanceAlong = 0;
      this.lateral = 0;
      this.height = this.rideHeight;
      p.set(0, 1000, 0);
      q.identity();
    }
    this.prevPosition.copy(p);
    this.velocity.set(0, 0, -1).applyQuaternion(q).multiplyScalar(this.speed);
    this.lateralVel = 0;
    this.vertVel = 0;
    this.drift = 0;
    this.yawOffset = 0;
    this.heading = 0;
    this.slideVel = 0;
    this.smoothControls.steer = this.smoothControls.lean = 0;
    return true;
  }

  _updateDead() {
    // Nothing to simulate — the car is already gone and the results screen is
    // up. The position is kept so the results camera has a subject.
    this.speed = 0;
  }

  _checkColliders(dt, world, phase, shield, difficulty) {
    const near = world.queryColliders(this.position, 60);
    const myR = Math.max(1.0, this.visual.bodyRadius);
    const segStart = this._segStart || (this._segStart = new THREE.Vector3());
    const segDir = this._segDir || (this._segDir = new THREE.Vector3());
    segStart.copy(this.prevPosition);
    /* Dedicated vectors, not the shared module scratch: _impact() reuses _v,
     * which would corrupt the sweep for every remaining collider this frame. */
    segDir.subVectors(this.position, segStart);
    const segLen = segDir.length();
    if (segLen > 0.0001) segDir.divideScalar(segLen);

    for (const cbox of near) {
      /* Narrow phase against the collider's real shape, not its bounding
       * sphere. A gantry is something you drive under and a tower pair has a
       * plaza between them; only actually touching the structure is a hit. */
      const t = sweepCollider(cbox, segStart, segDir, segLen, myR, _v3);
      if (t >= 0) {
        if (phase && cbox.soft) continue;
        if (this.collisionCooldown > 0) continue;
        this._impact(cbox, _v3, shield, difficulty);
        continue;
      }
      // Near miss — scored once per obstacle, and only when genuinely close.
      _v3.copy(segStart).addScaledVector(segDir, segLen * 0.5);
      const gap = colliderDistance(cbox, _v3) - myR;
      if (gap < 6.5) {
        if (this.nearMissCache.has(cbox)) continue;
        this.nearMissCache.set(cbox, true);
        const closeness = clamp01(1 - gap / 6.5);
        this.events.push({
          type: 'nearMiss',
          closeness,
          score: (closeness > 0.6 ? SCORE.nearMissClose : SCORE.nearMiss) * this.nearMissBonus,
          position: _v3.clone(),
        });
        this.render.rig.addShake(0.08 + closeness * 0.14, 34);
      }
    }
    // Forget obstacles left well behind so they can score again if the road
    // ever brings the car back past them.
    if (this.nearMissCache.size > 220) {
      for (const [k] of this.nearMissCache) {
        if (k.pos.distanceToSquared(this.position) > 4e4) this.nearMissCache.delete(k);
      }
    }
  }

  /**
   * Hitting something.
   *
   * The car is a track-space object, so a collision cannot simply displace
   * `position` — that is a derived value and the next frame would overwrite
   * it. The escape vector is resolved onto the deck's own axes instead and
   * applied to `lateral` and `height`, which is where the car actually lives.
   */
  _impact(cbox, point, shield, difficulty) {
    this.collisionCooldown = 0.35;
    const dmgScale = (difficulty?.damageScale ?? 1) * this.damageScale;
    const damage = cbox.damage * dmgScale * (0.55 + this.speed / PHYSICS.maxSpeed * 1.1);
    const isTraffic = cbox.type === 'traffic';

    // Push out along the face actually struck, not away from the centre.
    const depth = colliderEscape(cbox, this.position, this.visual.bodyRadius, _v);
    if (!isFinite(_v.x)) _v.set(0, 1, 0);
    const s = this._sample.right ? this._sample : this.world.path.sample(this.distanceAlong, {});
    const lat = _v.dot(s.right), vert = _v.dot(s.up);

    /* ---- how hard was it, really? ---------------------------------------
     * CLOSING speed, not road speed. Everything else on this deck is moving,
     * and a crash only ever cares about the difference: tucking in behind a
     * hauler at 380 and touching its tailgate is a scrape, while catching a
     * stationary drone at the same 380 is the end of the car. Static scenery
     * has no speed of its own, so for a barrier this is just road speed and
     * nothing about the old behaviour changes.
     *
     * `square` is how square-on the hit was. An escape normal pointing across
     * the road means the car went down the SIDE of something and only a
     * fraction of that closing speed ever became a crash; one pointing back
     * down the road means it drove into the back of it, and all of it did. */
    const theirSpeed = isTraffic ? (cbox.speed || 0) : 0;
    const closing = Math.abs(this.speed - theirSpeed);
    const square = lerp(PHYSICS.trafficGlanceScale, 1, clamp01(1 - Math.abs(lat)));

    this.lateral += lat * (depth + 0.4);
    this.height = Math.max(this.rideHeight, this.height + vert * (depth + 0.4));
    this.lateralVel += lat * this.speed * PHYSICS.collisionBounce * 0.35;
    if (isTraffic) {
      /* Momentum, roughly. The car sheds a share of the closing speed rather
       * than a flat fraction of its own, so rolling gently into the back of a
       * van costs almost nothing and arriving at three times its speed nearly
       * stops you. It never drops below the speed of the thing it hit — you
       * have, after all, just pushed it. */
      this.speed = Math.max(theirSpeed * 0.6,
        this.speed - closing * PHYSICS.trafficSpeedLoss * square * (cbox.heft ?? 1));
    } else {
      this.speed *= cbox.soft ? 0.90 : 0.58;
    }

    if (shield) {
      this.render.vfx.explode(point, 3, 0x5fe4ff);
      this.render.postfx.flash(0.22, 0x5fe4ff);
      this.render.rig.addShake(0.3, 26);
      this.events.push({ type: 'shielded', position: point.clone() });
      return;
    }

    /* --- driving into a building ------------------------------------------
     * A tower block is not something to bounce off. Above about 100 km/h the
     * car is gone, full stop, and the run ends there — anything softer makes
     * the whole structure layer read as scenery you can shrug through, which
     * is exactly the problem it exists to fix. Slower than that it is
     * survivable and very expensive. */
    /* ---- hitting other traffic ------------------------------------------
     * Damage goes as the SQUARE of closing speed, because energy does.
     * Halving the closing speed is a quarter of the crash, which is the whole
     * reason lifting off before an overtake is worth doing rather than a
     * thing racing games tell you to do.
     *
     * Past `trafficFatalMs` of closing speed there is nothing left to
     * negotiate. The chassis is written off where it stands and the run ends
     * on that frame — a fatal accident, not a health bar that happens to
     * reach zero. */
    if (isTraffic) {
      /* Mass matters. A collision between two bodies shares the energy in
       * proportion to what each weighs, so clipping a maintenance drone at
       * the speed that would write the car off against an articulated hauler
       * has to be survivable — otherwise the lightest thing on the road ends
       * up the most lethal, which is neither true nor readable. */
      const heft = cbox.heft ?? 1;
      const effective = closing * square * heft;
      // Whatever we hit goes off the road: forward along the deck, and out
      // to the side the car came past on.
      _v2.copy(s.tangent).addScaledVector(s.right, lat * 0.7).normalize();
      // Anything lighter than the car goes; a loaded hauler takes more.
      if (closing > 9 * heft) cbox.manager?.wreck(cbox, _v2);

      if (effective >= PHYSICS.trafficFatalMs) {
        this.render.vfx.explode(point, 15, 0xffb063);
        this.render.postfx.flash(0.95, 0xffd0a0);
        this.render.rig.addShake(1.8, 17);
        this.events.push({
          type: 'collision', damage: this.maxHealth, soft: false,
          fatal: true, structure: cbox.kind || 'traffic', position: point.clone(),
        });
        this.applyDamage(this.maxHealth, 'traffic');
        return;
      }

      const energy = (effective * effective)
        / (PHYSICS.trafficDamageRef * PHYSICS.trafficDamageRef);
      const dmg = cbox.damage * dmgScale * clamp(energy, 0.05, 3.2);
      const bite = clamp01(energy);
      this.applyDamage(dmg, 'traffic');
      this.stunned = Math.max(this.stunned,
        (difficulty?.recoveryWindow ?? 1.5) * 0.24 * bite);
      this.render.vfx.explode(point, 5, 0xffa040);
      this.render.vfx.sparkBurst(point, _v, 30, 0xffcc66);
      this.render.postfx.flash(0.14 + bite * 0.3, 0xffd0a0);
      this.render.rig.addShake(0.3 + bite * 0.9, 21);
      this.events.push({
        type: 'collision', damage: dmg, soft: false,
        traffic: cbox.kind, position: point.clone(),
      });
      return;
    }

    if (cbox.kind === 'structure' && this.kmh > 100) {
      this.render.vfx.explode(point, 12, 0xffb063);
      this.render.postfx.flash(0.9, 0xffd0a0);
      this.render.rig.addShake(1.7, 18);
      this.events.push({
        type: 'collision', damage: this.maxHealth, soft: false,
        fatal: true, structure: cbox.type, position: point.clone(),
      });
      this.applyDamage(this.maxHealth, cbox.type || 'structure');
      return;
    }

    this.applyDamage(damage, cbox.type);
    this.stunned = Math.max(this.stunned, cbox.soft ? 0.18 : (difficulty?.recoveryWindow ?? 1.5) * 0.28);
    this.render.vfx.explode(point, cbox.soft ? 2 : 5, 0xffa040);
    this.render.vfx.sparkBurst(point, _v, 26, 0xffcc66);
    this.render.postfx.flash(cbox.soft ? 0.18 : 0.34, 0xffd0a0);
    this.render.rig.addShake(cbox.soft ? 0.4 : 0.85, 22);
    this.events.push({ type: 'collision', damage, soft: cbox.soft, position: point.clone() });
  }

  _checkRings(world) {
    const rings = world.ringsNear(this.position, 60);
    for (const r of rings) {
      const d0 = _v.subVectors(this.prevPosition, r.pos).dot(r.normal);
      const d1 = _v2.subVectors(this.position, r.pos).dot(r.normal);
      if (d0 > 0 || d1 < 0) continue;                    // not crossing forward
      const denom = d0 - d1;
      const t = Math.abs(denom) < 1e-6 ? 0 : clamp01(d0 / denom);
      _v3.lerpVectors(this.prevPosition, this.position, t);
      /* Where in the APERTURE the car crossed. The gates are rectangles
       * standing on the road, so this is a box test in the gate's own frame
       * rather than a radius: being low and central is a clean pass, and a
       * radial test would have called that a near miss simply because the
       * middle of a tall gate is above the roof of a car. */
      _v.copy(_v3).sub(r.pos);
      const dx = Math.abs(_v.dot(r.right)), dy = Math.abs(_v.dot(r.upAxis));
      if (dx > r.halfW * 1.03 || dy > r.halfH * 1.03) continue;
      r.collected = true;
      r.object.visible = false;
      this.events.push({
        type: 'ring', ring: r,
        // Precision is how centred ACROSS the gate you were — the axis a car
        // can actually choose. Height is not a decision it gets to make.
        precision: clamp01(1 - dx / r.halfW),
      });
      if (r.kind === 'boost') this.boostMeter = Math.min(this.boostCapacity, this.boostMeter + 28);
      if (r.kind === 'bonus') this.boostMeter = Math.min(this.boostCapacity, this.boostMeter + 14);
      this.render.vfx.sparkBurst(r.pos, this.forward, 14, r.color);
      this.render.postfx.flash(0.10, r.color);
    }
  }

  _checkCheckpoints(world) {
    for (const cp of world.checkpointList) {
      if (cp.passed || cp.missed) continue;
      if (cp.id < this.lastCheckpointId) continue;
      // Driven past it entirely — that is a miss even though the plane was
      // never crossed anywhere near the middle of the hoop.
      if (this.distanceAlong > cp.node.dist + 160) {
        cp.missed = true;
        this.lastCheckpointId = cp.id;
        this.events.push({ type: 'checkpointMissed', checkpoint: cp });
        continue;
      }
      const n = cp.normal;
      const d0 = _v.subVectors(this.prevPosition, cp.pos).dot(n);
      const d1 = _v2.subVectors(this.position, cp.pos).dot(n);
      if (d0 > 0 || d1 < 0) continue;
      const denom = d0 - d1;
      const t = Math.abs(denom) < 1e-6 ? 0 : clamp01(d0 / denom);
      _v3.lerpVectors(this.prevPosition, this.position, t);
      _v.copy(_v3).sub(cp.pos);
      /* The gantry is a rectangle standing on the deck. What decides a pass
       * is being BETWEEN THE POSTS — the lateral axis — so that is what the
       * test and the precision bonus both read. Height is checked, loosely,
       * only to catch a car that cleared the whole gate off a ramp. */
      const across = Math.abs(_v.dot(cp.right));
      if (Math.abs(_v.dot(cp.upAxis)) > cp.halfH * 1.15) continue;
      const radial = across;
      if (radial <= cp.radius) {
        cp.passed = true;
        this.lastCheckpointId = cp.id;
        const precision = 1 - radial / cp.radius;
        cp.object.visible = false;
        this.events.push({ type: 'checkpoint', checkpoint: cp, precision });
        this.render.postfx.flash(0.14, world.biome.accent);
      } else if (radial < cp.radius * 2.4) {
        cp.missed = true;
        this.lastCheckpointId = cp.id;
        this.events.push({ type: 'checkpointMissed', checkpoint: cp });
      }
    }
  }
  applyDamage(amount, source) {
    if (this.invulnerable > 0 || !this.alive) return;
    this.health = Math.max(0, this.health - amount);
    this.damageFlashTimer = 0.4;
    if (this.health <= 0) this.destroy(source);
  }

  heal(amount) { this.health = Math.min(this.maxHealth, this.health + amount); }

  /**
   * Incoming fire. Separate from applyDamage so a hit reads differently from a
   * collision: the shield eats it outright, and what gets through shakes the
   * camera and flashes the frame from the direction it arrived.
   */
  applyCombatDamage(amount, from) {
    if (!this.alive) return;
    if (this.shieldActive) {
      this.render.vfx.explode(from || this.position, 5, 0x5fe4ff);
      this.render.postfx.flash(0.16, 0x5fe4ff);
      this.events.push({ type: 'shielded', position: (from || this.position).clone() });
      return;
    }
    this.applyDamage(amount, 'enemyFire');
    this.render.vfx.sparkBurst(from || this.position, null, 14, 0xffcc66);
    this.render.postfx.flash(clamp01(amount / 60) * 0.32, 0xff8a6a);
    this.render.rig.addShake(clamp01(amount / 50) * 0.7, 28);
    this.events.push({ type: 'tookFire', amount });
  }

  /**
   * The run is over the instant the car is destroyed. There is no wreck to sit
   * through — the results screen comes up on the frame it happens.
   */
  destroy(reason = 'collision') {
    if (!this.alive) return;
    this.alive = false;
    this.impacted = true;
    this.velocity.set(0, 0, 0);
    this.lateralVel = 0;
    this.vertVel = 0;
    this.render.vfx.explode(this.position, 14, 0xffa040);
    this.render.postfx.flash(0.66, 0xffb063);
    this.render.rig.addShake(1.35, 22);
    this.visual.setVisible(false);
    this.events.push({ type: 'destroyed', reason });
  }

  /**
   * Thermal state, 0..1. Charges in real time above the 425 km/h redline and
   * bleeds off slowly below it, so a driver cannot dip under for a second and
   * reset the clock. At 1 the engine is gone.
   */
  updateHeat(dt) {
    const over = this.kmh > SPEED.redline;
    this.overheat = clamp(this.overheat
      + (over ? dt : -dt * SPEED.coolRate), 0, SPEED.overheatTime);
    return this.overheat / SPEED.overheatTime;
  }
  get heat01() { return this.overheat / SPEED.overheatTime; }
  /** Seconds left before the engine lets go, or Infinity below the redline. */
  get heatSecondsLeft() {
    return this.kmh > SPEED.redline ? Math.max(0, SPEED.overheatTime - this.overheat) : Infinity;
  }

  get damage01() { return 1 - this.health / this.maxHealth; }
  /** True road speed in km/h. The number on the tape. */
  get kmh() { return SPEED.of(this.speed); }
  get speedKmh() { return SPEED.kmhOf(this.speed); }
  /** 0..1 across the blur ramp — a crawl is nothing, 300 km/h is saturated. */
  get speed01n() { return clamp01(this.kmh / SPEED.blurKmh); }
  /**
   * How far into the EXTREME band the car is: 0 below `shakeKmh`, 1 at
   * `extremeKmh` and above. A separate channel from `speed01n`, which
   * saturates at the blur speed and then has nothing left to say — and the top
   * of this envelope is exactly where the presentation needs something left to
   * say. Drives shake, the heavy blur, speed lines, chroma and the lens.
   */
  get speedExtreme() {
    return clamp01((this.kmh - SPEED.shakeKmh)
      / Math.max(0.001, SPEED.extremeKmh - SPEED.shakeKmh));
  }
  /**
   * The shake channel — a BAND, not a ramp, and it closes at 400 km/h.
   *
   * It rises from `shakeKmh`, peaks at `shakePeakKmh` where the car is
   * fighting air it was not shaped for, and falls back to exactly ZERO by
   * `shakeCutKmh` as the aero loads up and the chassis plants. Above that
   * this returns 0 and the camera does not move at all — the picture is
   * still degrading up there, but blur, chroma and the lens do that job
   * without costing you sight of the road.
   *
   * Separate from `speedExtreme`, which keeps climbing to `extremeKmh` and
   * drives everything else.
   */
  get shakeIntensity() {
    const kmh = this.kmh;
    if (kmh >= SPEED.shakeCutKmh) return 0;
    if (kmh <= SPEED.shakeKmh) return 0;
    return kmh < SPEED.shakePeakKmh
      ? clamp01((kmh - SPEED.shakeKmh) / Math.max(0.001, SPEED.shakePeakKmh - SPEED.shakeKmh))
      : clamp01((SPEED.shakeCutKmh - kmh) / Math.max(0.001, SPEED.shakeCutKmh - SPEED.shakePeakKmh));
  }
  /** 1 while the camera may shake at all, 0 at and above `shakeCutKmh`. */
  get shakeAllowed() { return this.kmh < SPEED.shakeCutKmh ? 1 : 0; }
  get boost01() { return this.boostMeter / this.boostCapacity; }

  drainEvents() {
    const e = this.events.slice();
    this.events.length = 0;
    return e;
  }

  dispose() { this.visual.dispose(); }
}
