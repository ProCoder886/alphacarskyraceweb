/**
 * ALPHA SKY CAR RACE 3D — vehicle.js
 * ---------------------------------------------------------------------------
 * The car's mechanical layer: four wheels on real suspension, load-sensitive
 * tyres, and an engine driving them through a gearbox.
 *
 * WHY THIS IS NOT A WORLD-SPACE RIGID BODY
 *
 * The standard way to build this — a rigid-body chassis with four downward
 * ray-casts, the way Rapier's vehicle controller does it — assumes gravity
 * points one way for the whole race. This road does not co-operate: it banks
 * to vertical walls, corkscrews, barrel-rolls and closes full vertical loops.
 * A loop is survivable under real gravity (these are ~174 m across, so they
 * need 149 km/h and the car does four times that), but a barrel roll is not:
 * the deck rotates about the direction of travel while going essentially
 * straight, so there is no centripetal term holding the car on, and world
 * gravity drops it every time.
 *
 * So the vehicle is solved in the DECK'S frame. "Down" is the deck's own −up,
 * which means every equation below is the ordinary one and inversions need no
 * special case anywhere. The ray-cast is closed form rather than a scene
 * query: in track space the deck IS the h = 0 surface, so a wheel's height
 * above it falls out of the car's own transform. That is both exact and far
 * cheaper than a broadphase, which is what lets a full grid of rivals share
 * the road.
 *
 * WHAT IT PRODUCES
 *
 *   • per-wheel contact, suspension travel and load
 *   • weight transfer — dive, squat and roll — from those loads
 *   • a friction circle per tyre, so longitudinal and lateral grip compete
 *   • understeer and oversteer as a CONSEQUENCE of the load split
 *   • wheel angular velocity, so wheelspin and lock-up are visible
 *   • engine torque through a gearbox, so the note resets at every shift
 *
 * The caller integrates the results in track space; see `Player.update`.
 */

import { clamp, clamp01, lerp, damp } from './config.js';

/**
 * Normalised engine torque against normalised RPM.
 *
 * Shaped like a big forced-induction petrol engine: torque is already strong
 * off idle, peaks a little past the middle, and falls away toward the limiter
 * so that revving it out is a choice with a cost. Both axes are 0..1 so one
 * curve serves every car in the roster and the spec only has to name its peak.
 */
const TORQUE_CURVE = [
  [0.00, 0.42], [0.12, 0.62], [0.22, 0.78], [0.34, 0.90], [0.46, 0.97],
  [0.58, 1.00], [0.70, 0.98], [0.82, 0.91], [0.92, 0.80], [1.00, 0.68],
];

/** Linear interpolation through the curve above. */
function torqueAt(rpm01) {
  const x = clamp01(rpm01);
  for (let i = 1; i < TORQUE_CURVE.length; i++) {
    const [x1, y1] = TORQUE_CURVE[i];
    if (x <= x1) {
      const [x0, y0] = TORQUE_CURVE[i - 1];
      return lerp(y0, y1, (x - x0) / Math.max(1e-6, x1 - x0));
    }
  }
  return TORQUE_CURVE[TORQUE_CURVE.length - 1][1];
}

/**
 * The tyre.
 *
 * A cut-down Pacejka: force rises steeply with slip, peaks, then falls back to
 * a lower sliding plateau. The fall-off past the peak is the important part —
 * it is what makes a slide something you have to catch rather than a state the
 * car sits in comfortably, and it is why lifting mid-corner has consequences.
 */
function tyreCurve(slip) {
  const s = Math.abs(slip);
  // Peak at s = 1 (slip already normalised against the tyre's peak-slip point).
  const f = s <= 1 ? Math.sin(1.35 * Math.atan(2.4 * s)) / Math.sin(1.35 * Math.atan(2.4))
    : lerp(1, 0.76, clamp01((s - 1) / 2.2));
  return Math.sign(slip) * f;
}

/** One corner: geometry, suspension state, tyre state. */
class Wheel {
  constructor(def) {
    this.name = def.name;
    this.steered = !!def.steered;
    this.driven = !!def.driven;
    /** Position in the car's own frame, metres: +x right, +y up, +z back. */
    this.x = def.x; this.y = def.y; this.z = def.z;
    this.radius = def.radius;
    this.width = def.width;

    this.restLength = def.restLength;
    this.travel = def.travel;
    this.spring = def.spring;
    this.damping = def.damping;

    this.reset();
  }

  reset() {
    /** Suspension compression, metres. 0 = fully extended, `travel` = bump stop. */
    this.compression = this.restLength * 0.42;
    this.compressionVel = 0;
    /** Vertical load through this corner, newtons. */
    this.load = 0;
    /** Wheel angular velocity, rad/s. Positive drives the car forward. */
    this.omega = 0;
    /** Accumulated angle, for the visual. */
    this.angle = 0;
    /** Road-wheel steer angle, radians. */
    this.steer = 0;
    this.contact = true;
    this.slipRatio = 0;
    this.slipAngle = 0;
    /** 0..1, how far past the friction circle this corner is. */
    this.saturation = 0;
  }
}

/**
 * The gearbox.
 *
 * Automatic, with hysteresis and a torque interrupt on the change. Revs are
 * derived from the DRIVEN WHEELS rather than from road speed, so a spinning
 * wheel raises the revs exactly as it should, and the note resets at every
 * shift instead of climbing once across the whole run.
 */
class Gearbox {
  constructor(spec) {
    this.ratios = spec.gears;
    this.final = spec.finalDrive;
    this.efficiency = spec.efficiency ?? 0.92;
    this.idleRpm = spec.idleRpm;
    this.redlineRpm = spec.redlineRpm;
    this.shiftUp = spec.shiftUp ?? 0.94;
    this.shiftDown = spec.shiftDown ?? 0.46;
    this.shiftTime = spec.shiftTime ?? 0.13;
    this.reset();
  }

  reset() {
    this.gear = 0;                 // index into ratios
    this.shiftTimer = 0;
    this.rpm = this.idleRpm;
    this.rpm01 = 0;
    this.justShifted = false;
  }

  get ratio() { return this.ratios[this.gear] * this.final; }
  /** True while the clutch is out and no torque is reaching the wheels. */
  get shifting() { return this.shiftTimer > 0; }

  /**
   * @param dt        seconds
   * @param wheelOmega driven-wheel angular velocity, rad/s
   * @param throttle  0..1
   */
  update(dt, wheelOmega, throttle) {
    this.justShifted = false;
    if (this.shiftTimer > 0) this.shiftTimer = Math.max(0, this.shiftTimer - dt);

    const engineRad = Math.abs(wheelOmega) * this.ratio;
    const raw = engineRad * 60 / (2 * Math.PI);
    // Idle is a floor, not a target: the engine never stalls in this game.
    this.rpm = clamp(Math.max(raw, this.idleRpm * (0.72 + throttle * 0.28)),
      this.idleRpm * 0.6, this.redlineRpm * 1.04);
    this.rpm01 = clamp01((this.rpm - this.idleRpm) / (this.redlineRpm - this.idleRpm));

    if (this.shiftTimer > 0) return;
    const up = this.rpm >= this.redlineRpm * this.shiftUp;
    const down = this.rpm <= this.redlineRpm * this.shiftDown;
    if (up && this.gear < this.ratios.length - 1) {
      this.gear++; this.shiftTimer = this.shiftTime; this.justShifted = true;
    } else if (down && this.gear > 0) {
      this.gear--; this.shiftTimer = this.shiftTime * 0.6;
    }
  }
}

/**
 * The whole car, mechanically.
 *
 * Everything here is in SI: metres, seconds, newtons, kilograms. The caller
 * works in track space and hands in the deck's shape; what comes back is a
 * longitudinal acceleration, a lateral grip budget split front and rear, and
 * the per-wheel state the renderer needs.
 */
export class VehicleModel {
  /**
   * @param spec  a CARS entry
   * @param rig   {wheels:[{x,y,z,radius,width,steered,driven}], wheelbase, track}
   *              in metres, measured off the model that will be drawn
   */
  constructor(spec, rig) {
    this.spec = spec;
    const p = spec.powertrain;

    this.mass = p.mass;
    this.wheelbase = rig.wheelbase;
    this.track = rig.track;
    /** Centre of gravity height above the deck, metres. Drives weight transfer. */
    this.cgHeight = p.cgHeight;
    /** Fraction of the static weight carried by the front axle. */
    this.frontBias = p.frontBias;

    this.gearbox = new Gearbox(p);
    this.peakTorque = p.peakTorque;
    this.brakeTorque = p.brakeTorque;
    this.brakeBias = p.brakeBias;
    this.driveWheels = p.drive;                 // 'rwd' | 'awd' | 'fwd'
    /* Aerodynamic load, N per (m/s)². Downforce is modelled as LOAD, not as a
     * grip multiplier, because that is what it is — and because it then does
     * the two things it does on a real car for free: nothing at all at a
     * standing start, where the car is still traction-limited and will light
     * its tyres up, and enough at the top of the envelope to put the power
     * down at all. Without it the car is grip-limited to about 400 km/h no
     * matter how much torque the engine makes. */
    this.aeroLoad = p.aeroLoad;
    this.aeroBalance = p.aeroBalance;

    this.wheels = rig.wheels.map((w) => new Wheel({
      ...w,
      driven: this.driveWheels === 'awd'
        || (this.driveWheels === 'rwd' ? w.z > 0 : w.z <= 0),
      restLength: p.suspensionRest,
      travel: p.suspensionTravel,
      spring: w.z <= 0 ? p.frontSpring : p.rearSpring,
      damping: w.z <= 0 ? p.frontDamping : p.rearDamping,
    }));
    this.front = this.wheels.filter((w) => w.z <= 0);
    this.rear = this.wheels.filter((w) => w.z > 0);

    this.reset();
  }

  reset() {
    for (const w of this.wheels) w.reset();
    this.gearbox.reset();
    this.rideHeight = this.spec.powertrain.suspensionRest * 0.58;
    this.pitch = 0;
    this.roll = 0;
    this.wheelSpin = 0;
    this.lockUp = 0;
    /* Steering-rack position, −1..1. A physical rack has mass and cannot snap
     * to lock; this is where the driver's input is smoothed, which is where a
     * real car smooths it. See the steering block in update(). */
    this.rack = 0;
    this.understeer = 0;
    this.oversteer = 0;
    this._axLag = 0;
    this._ayLag = 0;
    this.lastGrip = 0;
  }

  get gear() { return this.gearbox.gear + 1; }
  get rpm() { return this.gearbox.rpm; }
  get rpm01() { return this.gearbox.rpm01; }
  get shifting() { return this.gearbox.shifting; }
  get justShifted() { return this.gearbox.justShifted; }

  /** Mean angular velocity of the driven wheels. */
  _drivenOmega() {
    let sum = 0, n = 0;
    for (const w of this.wheels) if (w.driven) { sum += w.omega; n++; }
    return n ? sum / n : 0;
  }

  /**
   * One step.
   *
   * @param dt   seconds
   * @param c    {
   *   speed,          m/s along the car's heading
   *   lateralVel,     m/s across the deck
   *   throttle,       0..1
   *   brake,          0..1
   *   handbrake,      0..1
   *   steer,          −1..1 driver input
   *   steerMax,       radians at full lock, already speed-scaled by the caller
   *   surfaceGrip,    μ multiplier from weather, venue and powers
   *   deckGravity,    m/s² pressing the car onto the deck (deck-relative)
   *   lateralAccel,   m/s² the deck is applying sideways (camber + curvature)
   *   airborne,       bool — no wheel is on the deck
   *   torqueScale,    multiplies engine torque (nitrous, turbo, damage)
   * }
   * @returns {{tractiveAccel, gripFront, gripRear, gripTotal}}
   */
  update(dt, c) {
    /* A long frame must not be able to blow the springs up. Explicit
     * integration of a stiff spring is only stable while dt is small, and one
     * dropped frame was enough to throw every corner onto its bump stop and
     * leave it there — which looked exactly like having no suspension at all.
     * The step is capped and the springs below are integrated implicitly. */
    dt = Math.min(dt, 1 / 30);
    const g = c.deckGravity;
    const W = this.mass * g;                       // static weight, newtons
    const downN = this.aeroLoad * c.speed * c.speed;
    this.downforce = downN;

    /* ---- weight transfer ------------------------------------------------
     * Quasi-static, and lagged: a real body takes a moment to take a set, and
     * feeding the instantaneous acceleration straight in makes the car twitch
     * on every input. The lag is what you see as dive, squat and roll. */
    this._axLag = damp(this._axLag, c.longAccel ?? 0, 9, dt);
    this._ayLag = damp(this._ayLag, c.lateralAccel ?? 0, 9, dt);
    const dLong = this.mass * this._axLag * this.cgHeight / Math.max(0.5, this.wheelbase);
    const dLat = this.mass * this._ayLag * this.cgHeight / Math.max(0.5, this.track);

    const staticFront = (W * this.frontBias + downN * this.aeroBalance) * 0.5;
    const staticRear = (W * (1 - this.frontBias) + downN * (1 - this.aeroBalance)) * 0.5;

    /* ---- per-wheel suspension and load --------------------------------- */
    let loadFront = 0, loadRear = 0;
    for (const w of this.wheels) {
      const isFront = w.z <= 0;
      const isLeft = w.x < 0;
      // Accelerating unloads the front; cornering unloads the inside.
      let target = (isFront ? staticFront : staticRear)
        + (isFront ? -dLong : dLong) * 0.5
        + (isLeft ? -dLat : dLat) * 0.5;
      target = Math.max(0, target);

      if (c.airborne) target = 0;
      w.contact = !c.airborne && target > 1;

      /* The spring carries the load, so its compression IS the ride height at
       * that corner — which is what makes dive, squat and roll fall out of the
       * load split rather than being animated on top of it.
       *
       * Integrated as a first-order approach at the spring's own natural
       * frequency rather than as an explicit mass-spring-damper. That is
       * unconditionally stable at any frame time, which a stiff explicit
       * spring is not, and the response it gives — a fast, slightly damped
       * settle — is what a road car's suspension actually does. */
      const cornerMass = Math.max(1, this.mass * 0.25);
      const wanted = w.contact ? clamp(target / w.spring, 0, w.travel) : 0;
      const omegaN = Math.sqrt(w.spring / cornerMass);
      const zeta = w.damping / (2 * Math.sqrt(w.spring * cornerMass));
      const prev = w.compression;
      w.compression = clamp(damp(w.compression, wanted, omegaN / Math.max(0.35, zeta * 2), dt),
        0, w.travel);
      w.compressionVel = (w.compression - prev) / Math.max(1e-4, dt);

      w.load = target;
      if (isFront) loadFront += target; else loadRear += target;
    }

    // Body attitude, straight off the corner heights. Front-minus-rear is
    // pitch; left-minus-right is roll.
    const cf = (this.front[0].compression + this.front[1].compression) * 0.5;
    const cr = (this.rear[0].compression + this.rear[1].compression) * 0.5;
    const cl = this.wheels.filter((w) => w.x < 0).reduce((s, w) => s + w.compression, 0) * 0.5;
    const crt = this.wheels.filter((w) => w.x >= 0).reduce((s, w) => s + w.compression, 0) * 0.5;
    this.pitch = Math.atan2(cr - cf, Math.max(0.5, this.wheelbase));
    this.roll = Math.atan2(crt - cl, Math.max(0.5, this.track));
    this.rideHeight = this.spec.powertrain.suspensionRest
      - (cf + cr) * 0.5 + this.wheels[0].radius;

    /* ---- steering, with ACKERMANN ----------------------------------------
     * The two front wheels do NOT point the same way. They are tracing circles
     * about a common centre, and the inner wheel's circle is smaller by half
     * the track — so it has to turn further. Steer them in parallel and the
     * inner tyre spends the whole corner scrubbing sideways, which is both
     * slower and, on a model this close to the camera, visibly wrong: the two
     * wheels sit at the same angle like a shopping trolley.
     *
     * The geometry is exact. For a turn radius R measured at the centre line,
     * the inner wheel runs at R − t/2 and the outer at R + t/2, and each wheel
     * angle is atan(L / R∓). R comes straight back out of the steer angle the
     * driver asked for: R = L / tan(δ).
     *
     * The rack also has a RATE LIMIT. A steering wheel is a physical object
     * with mass on the end of it; it cannot go from centre to full lock in one
     * frame, and at speed a driver would not ask it to. This is most of what
     * makes the car feel planted rather than twitchy — the input is smoothed
     * where a real car smooths it, at the rack, rather than by damping the
     * result afterwards. */
    const rackRate = lerp(5.2, 1.9, clamp01(c.speed / 90));
    this.rack = damp(this.rack, clamp(c.steer, -1, 1), rackRate, dt);
    const steerAngle = this.rack * c.steerMax;
    const halfTrack = Math.max(0.1, this.track * 0.5);
    if (Math.abs(steerAngle) > 1e-4) {
      const R = this.wheelbase / Math.tan(Math.abs(steerAngle));
      const sign = Math.sign(steerAngle);
      // Turning right (+): the RIGHT wheel is the inner one.
      const inner = Math.atan(this.wheelbase / Math.max(0.35, R - halfTrack)) * sign;
      const outer = Math.atan(this.wheelbase / (R + halfTrack)) * sign;
      for (const w of this.wheels) {
        if (!w.steered) { w.steer = 0; continue; }
        const isInner = (w.x > 0) === (sign > 0);
        w.steer = isInner ? inner : outer;
      }
    } else {
      for (const w of this.wheels) w.steer = 0;
    }

    /* ---- grip available, per axle --------------------------------------
     * Load-sensitive: a tyre's grip rises with load but LESS than linearly, so
     * transferring weight onto one end costs the pair more than it gains. That
     * single non-linearity is where understeer and oversteer come from. */
    const mu = c.surfaceGrip;
    const ref = (W + downN) * 0.25;
    const axleGrip = (load) => {
      if (load <= 0) return 0;
      const perWheel = load * 0.5;
      // μ falls as load^-0.14 — the classic load sensitivity exponent.
      const eff = mu * Math.pow(Math.max(perWheel, 1) / Math.max(ref, 1), -0.14);
      return eff * load;
    };
    const handbrakeCut = 1 - (c.handbrake || 0) * 0.62;
    const gripFrontN = axleGrip(loadFront);
    const gripRearN = axleGrip(loadRear) * handbrakeCut;

    /* ---- engine, gearbox, driven wheels --------------------------------- */
    const drivenOmega = this._drivenOmega();
    this.gearbox.update(dt, drivenOmega, c.throttle);

    const shiftCut = this.gearbox.shifting ? 0 : 1;
    const engineTorque = this.peakTorque * torqueAt(this.gearbox.rpm01)
      * c.throttle * shiftCut * (c.torqueScale ?? 1);
    const wheelTorque = engineTorque * this.gearbox.ratio * this.gearbox.efficiency;

    const drivenCount = this.wheels.reduce((n, w) => n + (w.driven ? 1 : 0), 0) || 1;
    const meanRadius = this.wheels.reduce((s, w) => s + w.radius, 0) / this.wheels.length;

    /* Tractive force, limited by what the driven tyres can actually put down.
     * Exceeding it is wheelspin, and wheelspin is a loss — which is what makes
     * a standing start something you can get wrong. */
    const drivenGripN = this.driveWheels === 'awd' ? gripFrontN + gripRearN
      : this.driveWheels === 'rwd' ? gripRearN : gripFrontN;
    const demand = wheelTorque / Math.max(0.05, meanRadius);
    this.wheelSpin = demand > 1 ? clamp01((demand - drivenGripN) / Math.max(1, drivenGripN)) : 0;
    /* Past the peak a tyre carries LESS, not the same: spinning them up costs
     * you grip as well as wasting the torque, which is what makes a clumsy
     * launch genuinely slower than a clean one. This is the tyre curve's own
     * sliding plateau, read off it rather than guessed at — a wheel doing
     * three times its rolling speed is well past the peak. */
    const spinLoss = tyreCurve(1 + this.wheelSpin * 2);
    const tractive = c.airborne ? 0 : Math.min(demand, drivenGripN * spinLoss);

    /* ---- brakes ---------------------------------------------------------- */
    const brakeDemandF = (c.brake || 0) * this.brakeTorque * this.brakeBias / Math.max(0.05, meanRadius);
    const brakeDemandR = (c.brake || 0) * this.brakeTorque * (1 - this.brakeBias) / Math.max(0.05, meanRadius)
      + (c.handbrake || 0) * this.brakeTorque * 0.55 / Math.max(0.05, meanRadius);
    const brakeF = Math.min(brakeDemandF, gripFrontN);
    const brakeR = Math.min(brakeDemandR, gripRearN);
    this.lockUp = clamp01(((brakeDemandF - gripFrontN) + (brakeDemandR - gripRearN))
      / Math.max(1, gripFrontN + gripRearN));

    /* ---- wheel angular velocity ------------------------------------------
     * What the renderer spins, and what the gearbox reads its revs from. A
     * free wheel matches road speed; a driven one past the limit runs fast; a
     * locked one stops. All three are visible on the model. */
    /* Each wheel rolls at ITS OWN speed, on ITS OWN radius.
     *
     * Through a corner the four wheels trace four different circles, so the
     * OUTSIDE pair travels further in the same time and must turn faster —
     * that difference is what a differential exists to allow, and on a model
     * this close it is plainly visible when it is missing.
     *
     * Geometrically, with turn radius R at the centre line and track t, the
     * inner wheel runs the arc of R − t/2 and the outer R + t/2 at the same
     * angular rate about the turn centre, so their speeds are v(1 ∓ t/2R).
     * Since R = v/ψ̇, that is v − ψ̇·x for a wheel at offset x, positive to the
     * right — MINUS, because a right turn (ψ̇ > 0 here) puts the turn centre
     * on the right and makes the right-hand wheels the slow ones. The yaw
     * rate itself comes free out of the bicycle model: v·tan(δ)/L.
     *
     * Radius is per wheel too. The 911 runs 315-section rears on 21s and
     * 255s on 20s — a 3 cm difference — so a single mean radius had the rear
     * pair visibly over-spinning relative to the fronts on every straight. */
    const yawRate = this.wheelbase > 0.1
      ? c.speed * Math.tan(steerAngle) / this.wheelbase : 0;
    for (const w of this.wheels) {
      const patchSpeed = c.speed - yawRate * w.x;
      const rollOmega = patchSpeed / Math.max(0.05, w.radius);
      let target = rollOmega;
      if (w.driven && this.wheelSpin > 0.01) target = rollOmega * (1 + this.wheelSpin * 1.6);
      if (this.lockUp > 0.02 && (c.brake > 0 || c.handbrake > 0)) {
        target = rollOmega * (1 - clamp01(this.lockUp * 1.3));
      }
      if (c.airborne) target = w.omega;            // nothing to slow it down
      w.omega = damp(w.omega, target, 12, dt);
      w.angle = (w.angle + w.omega * dt) % (Math.PI * 2);
      w.slipRatio = rollOmega > 0.5 ? (w.omega - rollOmega) / rollOmega : 0;
      w.saturation = clamp01(Math.abs(w.slipRatio) * 0.8
        + (w.load > 0 ? 0 : 1));
    }

    /* ---- what the caller integrates -------------------------------------
     * Longitudinal acceleration, and the lateral budget split by axle so the
     * caller can turn a front-limited car into understeer and a rear-limited
     * one into a slide. */
    const tractiveAccel = (tractive - brakeF - brakeR) / this.mass;

    /* The friction circle. Whatever each axle is already spending on going or
     * stopping is unavailable for cornering, so the lateral budget is what is
     * left on the circle after the longitudinal demand is taken out. */
    const usedFront = (brakeF + (this.driveWheels === 'fwd' ? tractive : 0)) / Math.max(1, gripFrontN);
    const usedRear = (brakeR + (this.driveWheels === 'fwd' ? 0 : tractive)) / Math.max(1, gripRearN);
    const latFront = gripFrontN * Math.sqrt(Math.max(0, 1 - clamp01(usedFront) ** 2));
    const latRear = gripRearN * Math.sqrt(Math.max(0, 1 - clamp01(usedRear) ** 2));

    /* Balance: how the lateral grip that is actually left compares with the
     * share each end has to carry. A front with less than its share pushes
     * wide; a rear with less than its share steps out. Both are read off the
     * loads, so braking into a corner rotates the car and power-on unsettles
     * it without either being scripted. */
    const total = Math.max(1, latFront + latRear);
    const haveFront = latFront / total;
    const balance = haveFront - this.frontBias;
    this.understeer = clamp01(-balance * 2.6);
    this.oversteer = clamp01(balance * 2.6);

    /* Kept for the caller's steering-lock calculation, which runs before this
     * does and therefore needs last frame's number. */
    this.lastGrip = (latFront + latRear) / this.mass;

    return {
      tractiveAccel,
      gripFront: latFront / this.mass,
      gripRear: latRear / this.mass,
      gripTotal: (latFront + latRear) / this.mass,
      wheelSpin: this.wheelSpin,
      lockUp: this.lockUp,
    };
  }

  /**
   * How the BODY sits on its springs, for the renderer.
   *
   * `drop` is how far the shell has settled from its static ride height, and
   * pitch and roll are the front-to-rear and side-to-side differences. Moving
   * the body and leaving the tyres on the road is the right way round: a car
   * dives onto its nose under braking, it does not lift its wheels.
   */
  bodyState() {
    const stat = this.spec.powertrain.suspensionRest * 0.42;
    let mean = 0;
    for (const w of this.wheels) mean += w.compression;
    mean /= this.wheels.length;
    return { drop: mean - stat, pitch: this.pitch, roll: this.roll };
  }

  /** Per-wheel state for the renderer: travel, spin and steer. */
  visualState(out = []) {
    for (let i = 0; i < this.wheels.length; i++) {
      const w = this.wheels[i];
      out[i] = out[i] || {};
      out[i].name = w.name;
      out[i].steer = w.steer;
      out[i].angle = w.angle;
      // Positive lifts the wheel INTO the arch, which is what compression does.
      out[i].travel = w.compression - this.spec.powertrain.suspensionRest * 0.42;
      out[i].contact = w.contact;
      out[i].load = w.load;
    }
    out.length = this.wheels.length;
    return out;
  }
}

/**
 * Build the wheel rig for a car.
 *
 * Prefers the geometry of the model that will actually be drawn — the loader
 * measures the four wheel nodes off the GLB — and falls back to the car's
 * parametric shape block for the one car with no mesh of its own. Either way
 * the physics and the visual agree about where the wheels are, which is the
 * whole point of measuring rather than declaring it twice.
 */
export function buildRig(spec, measured = null) {
  if (measured && measured.length === 4) {
    const front = measured.filter((w) => w.z <= 0);
    const rear = measured.filter((w) => w.z > 0);
    const wheelbase = Math.abs(
      (rear.reduce((s, w) => s + w.z, 0) / Math.max(1, rear.length))
      - (front.reduce((s, w) => s + w.z, 0) / Math.max(1, front.length)));
    const track = measured.reduce((s, w) => s + Math.abs(w.x), 0) / 2;
    return {
      wheelbase: wheelbase || spec.shape.wheelbase,
      track: track || spec.shape.trackWidth,
      wheels: measured.map((w) => ({
        name: w.name, x: w.x, y: w.y, z: w.z,
        radius: w.radius, width: w.width, steered: w.z <= 0,
      })),
    };
  }
  const s = spec.shape;
  const hx = s.trackWidth / 2, hz = s.wheelbase / 2;
  return {
    wheelbase: s.wheelbase,
    track: s.trackWidth,
    wheels: [
      { name: 'FL', x: -hx, y: s.wheelR, z: -hz, radius: s.wheelR, width: s.wheelW, steered: true },
      { name: 'FR', x: hx, y: s.wheelR, z: -hz, radius: s.wheelR, width: s.wheelW, steered: true },
      { name: 'RL', x: -hx, y: s.wheelR, z: hz, radius: s.wheelR, width: s.wheelW, steered: false },
      { name: 'RR', x: hx, y: s.wheelR, z: hz, radius: s.wheelR, width: s.wheelW, steered: false },
    ],
  };
}
