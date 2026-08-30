/**
 * ALPHA SKY CAR RACE 3D — config.js
 * ---------------------------------------------------------------------------
 * Immutable game data: constants, tunables, content tables (cars, venues,
 * weather, coaster segments, powers, difficulty, achievements) plus the seeded
 * deterministic RNG / noise utilities every procedural system is built on.
 *
 * The only import is the venue roster in ./locations.js, which imports nothing
 * itself and is therefore the true root of the graph.
 */

import { LOCATIONS, LOCATIONS_BY_ID } from './locations.js';

export const VERSION = '2.0.0';
export const GAME_NAME = 'ALPHA SKY CAR RACE 3D';

/* ===========================================================================
 * MATH
 * ======================================================================== */

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;
export const TAU = Math.PI * 2;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => (b - a === 0 ? 0 : (v - a) / (b - a));
export const remap = (v, a, b, c, d) => lerp(c, d, clamp01(invLerp(a, b, v)));
export const smoothstep = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
export const smootherstep = (t) => { t = clamp01(t); return t * t * t * (t * (t * 6 - 15) + 10); };

/** Framerate-independent exponential smoothing. `l` = higher is snappier. */
export const damp = (a, b, l, dt) => lerp(a, b, 1 - Math.exp(-l * dt));

/** Shortest signed angular difference (radians). */
export function angleDelta(a, b) {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

/** Deadzone + expo curve used for every analogue axis in the game. */
export function shapeAxis(v, deadzone = 0.06, expo = 0.35) {
  const s = Math.sign(v);
  const a = Math.abs(v);
  if (a < deadzone) return 0;
  const n = (a - deadzone) / (1 - deadzone);
  return s * lerp(n, n * n * n, expo);
}

/* ===========================================================================
 * DETERMINISTIC RNG + NOISE
 * ------------------------------------------------------------------------
 * Every procedural system takes an explicit seed so any run can be replayed
 * bit-for-bit from its `runSeed` (surfaced in the debug overlay).
 * ======================================================================== */

/** xmur3 string hash → 32-bit seed. */
export function hashSeed(str) {
  str = String(str);
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return (h ^= h >>> 16) >>> 0;
}

/** Integer hash — fast, well-distributed, used for per-cell noise lookups. */
export function hashInt(x) {
  x = (x ^ 61) ^ (x >>> 16);
  x = x + (x << 3);
  x = x ^ (x >>> 4);
  x = Math.imul(x, 0x27d4eb2d);
  x = x ^ (x >>> 15);
  return x >>> 0;
}

export function hash2(x, y) { return hashInt(Math.imul(x, 374761393) + Math.imul(y, 668265263) + 1442695040); }
export function hash3(x, y, z) { return hashInt(Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2246822519)); }

/** mulberry32 — small, fast, statistically fine for content generation. */
export class RNG {
  constructor(seed) { this.seed = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed); this.state = this.seed; }
  /** float [0,1) */
  next() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  float(a = 0, b = 1) { return a + (b - a) * this.next(); }
  int(a, b) { return Math.floor(this.float(a, b + 1)); }
  bool(p = 0.5) { return this.next() < p; }
  sign() { return this.next() < 0.5 ? -1 : 1; }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  /** Weighted pick. `items` = [{ w, ... }] or parallel weights array. */
  weighted(items, weightOf = (i) => i.w ?? 1) {
    let total = 0;
    for (const it of items) total += weightOf(it);
    let r = this.next() * total;
    for (const it of items) { r -= weightOf(it); if (r <= 0) return it; }
    return items[items.length - 1];
  }
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  /** Gaussian-ish via sum of uniforms — cheaper than Box–Muller, plenty good. */
  gauss(mean = 0, sd = 1) {
    return mean + sd * ((this.next() + this.next() + this.next() + this.next() - 2) * 1.1);
  }
  fork(salt) { return new RNG(hashSeed(`${this.seed}:${salt}`)); }
}

/** Smooth 2D value noise on an infinite lattice (seeded, allocation-free). */
export function valueNoise2(x, y, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const s = seed | 0;
  const n00 = hash3(xi, yi, s) / 4294967296;
  const n10 = hash3(xi + 1, yi, s) / 4294967296;
  const n01 = hash3(xi, yi + 1, s) / 4294967296;
  const n11 = hash3(xi + 1, yi + 1, s) / 4294967296;
  return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v) * 2 - 1;
}

/** Fractal Brownian motion over valueNoise2. Returns roughly [-1, 1]. */
export function fbm2(x, y, seed = 0, octaves = 5, lacunarity = 2.03, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2(x * freq, y * freq, seed + i * 131);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm;
}

/** Ridged multifractal — produces mountain ridges rather than rolling hills. */
export function ridged2(x, y, seed = 0, octaves = 5, lacunarity = 2.07, gain = 0.5) {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise2(x * freq, y * freq, seed + i * 977));
    sum += amp * n * n;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return (sum / norm) * 2 - 1;
}

/* ===========================================================================
 * WORLD / TRACK CONSTANTS  (1 unit = 1 metre, and this time it really is)
 * ------------------------------------------------------------------------
 * The whole game is at TRUE HUMAN SCALE. A car is 4.6 m long, the deck it
 * drives on is fifty metres across, the towns underneath are the size of towns
 * and the mountains are the size of mountains. Nothing is inflated to make an
 * car look right any more, which is what lets the road read as a road and
 * the drop off the side of it read as a drop.
 * ======================================================================== */

export const WORLD = {
  pathNodeSpacing: 78,         // metres between track spline nodes
  nodesPerSegment: 11,         // path nodes contributed by one coaster segment
  checkpointEvery: 8,          // path nodes between checkpoints (~624 m)
  /* `corridorRadius` is the HALF-WIDTH of the driveable deck plus its
   * shoulder. Everything that used to be a tube radius around a flight
   * corridor now measures the road: obstacle placement, ring size, the
   * off-track warning and the clearance the generator reserves. */
  corridorRadius: 16,          // m — nominal half-width of the deck
  corridorRadiusMin: 10,       // m — the narrowest the road ever gets
  corridorRadiusMax: 27,       // m — the widest
  /** Fraction of the half-width that is actually tarmac; the rest is shoulder. */
  deckFraction: 0.86,
  /** How far past the rail a car can be flung before it is off the road. */
  runoff: 6,
  terrainChunkSize: 3072,      // metres per terrain tile
  terrainGrid: 48,             // vertices per tile edge (LOD0)
  /** Least clear air the road ever has under it. Below this it is on pylons. */
  minAltitude: 90,
  maxAltitude: 4200,           // absolute ceiling the road is built below
  softCeiling: 3100,
  seaLevel: 0,
  streamAhead: 4,              // chunks kept ahead of the car (~9 km)
  streamBehind: 1,
  farPlane: 46000,
  gravity: 9.81,
};

/* ===========================================================================
 * SPEED
 * ------------------------------------------------------------------------
 * The car is simulated in metres per second and reported in km/h, and the
 * conversion is the real one — 3.6 km/h per m/s — because at car scale there
 * is no reason for it not to be. Every threshold in the game is written in
 * km/h, so the whole envelope moves together if this is ever retuned.
 *
 *   crawl  ~40 km/h    cruise ~220 km/h    dry max 380 km/h
 *   nitrous 445 km/h   nitrous + TURBO SPEED  500 km/h (hard ceiling)
 *
 * THE REDLINE IS 425 km/h. Above it the block soaks heat faster than the
 * coolant can carry it away and the engine has fifteen seconds of that before
 * it lets go. Dropping back below cools it again, but slowly — a dozen short
 * excursions add up the same way one long one does. That puts the redline
 * BETWEEN the nitrous ceiling and the combined one, so the top of the envelope
 * is somewhere you visit on purpose and pay for.
 * ======================================================================== */
export const SPEED = {
  kmhPerUnit: 3.6,             // km/h per simulated m/s — the real conversion
  max: 500,                    // km/h — absolute ceiling, car and rival alike
  blurKmh: 400,                // km/h at which motion blur and streaks saturate
  /* Chassis shake. Past this the whole picture starts trembling — a purely
   * presentational cue that the car is past what its aero was signed off for,
   * and it lands just under the 425 redline. */
  shakeKmh: 330,
  /* ---- the extreme band -------------------------------------------------
   * Everything presentational — shake, motion blur, speed lines, chromatic
   * aberration, the vignette, the lens — ramps in from `shakeKmh` and is at
   * MAXIMUM by `extremeKmh`, then stays there. Above 445 the picture is
   * supposed to be barely holding together: that band is where the engine is
   * past its thermal redline, and it should not look like cruising with a
   * bigger number on the tape. */
  extremeKmh: 475,
  /* ---- the shake band, and where it ENDS ---------------------------------
   * Shake is a BAND the car passes through, not a state it sits in. It comes
   * in around 330, peaks at 375 where the chassis is working hardest against
   * air it was not shaped for, and is GONE by 400 — as the aero finally loads
   * up, the car plants and the picture goes still.
   *
   * Above 400 there is NO camera shake of any kind. Not a smaller one: none.
   * Past a certain amplitude a trembling camera stops reading as speed and
   * starts reading as a fault in the game — you cannot see the road, you
   * cannot place the car — and the top of this envelope is exactly where you
   * can least afford either. Blur, chroma, speed lines and the lens carry the
   * whole job from there, all the way to `extremeKmh`, and they carry it
   * without moving the camera a millimetre.
   *
   * `shakeCutKmh` is a HARD gate, applied to every shake source the rig has,
   * weather turbulence included. Nothing shakes the camera above it. */
  shakePeakKmh: 375,
  shakeCutKmh: 400,
  /* Peak amplitude at `shakePeakKmh`, in world units of camera offset. Held
   * rather than accumulated (see CameraRig.holdShake), so this is the real
   * number on screen and not a rate that climbs to a clamp. */
  shakeAmount: 0.34,
  redline: 425,                // km/h — sustained above this and the engine cooks
  overheatTime: 15,            // s above the redline before the engine lets go
  coolRate: 0.85,              // heat bled per second below the redline, relative
  /** Simulated m/s at the ceiling. */
  get maxMs() { return this.max / this.kmhPerUnit; },
  /** Simulated speed → km/h. Both names exist because both read well at a call site. */
  of(ms) { return ms * this.kmhPerUnit; },
  kmhOf(ms) { return ms * this.kmhPerUnit; },
  /** km/h → simulated speed. */
  ms(kmh) { return kmh / this.kmhPerUnit; },
};

export const PHYSICS = {
  gravity: 9.81,               // m/s² — real gravity, used everywhere
  /* Speeds are stored in game units (m/s); SPEED converts them for display.
   * 500 / 3.6 = 138.9, and that is the number at the top of this ladder. */
  minSpeed: 11,                // 40 km/h — the crawl the engine idles you at
  cruiseSpeed: 61,             // 220 km/h
  maxSpeed: 105.6,             // 380 km/h — dry ceiling
  boostSpeed: 123.6,           // 445 km/h — nitrous alone
  /* ---- TURBO SPEED (NUM 2) ----------------------------------------------
   * The power doubles the nitrous, and it does it in both places nitrous acts:
   * twice the shove out of the boost stage, and twice the margin it adds on
   * top of the dry ceiling. Dry 380 + 2 × the 65 km/h nitrous margin is the
   * 500 km/h ceiling, so the top of the envelope is exactly what this
   * multiplier says it is rather than a separate number to keep in step. */
  turboBoost: 2.0,
  /* ---- the two stages, and what each one is worth alone -----------------
   * 500 km/h is the top of the envelope and NEITHER button reaches it on its
   * own. Nitrous alone is worth the boost margin — 445. Turbo alone is worth
   * `turboSoloMargin` of that same margin, which puts it around 474: a real
   * step up, and still short. The ceiling only opens when BOTH are in and both
   * are fully spooled, and it opens in proportion to how fully — so a stage
   * still lighting is a ceiling still climbing. */
  turboSoloMargin: 1.45,
  /** Extra thrust stage that exists ONLY with both lit. */
  comboThrust: 0.42,
  /** Lapse floor raised with both lit, so the last 50 km/h is not a wait. */
  comboLapse: 1.30,
  /* ---- acceleration -----------------------------------------------------
   * A hypercar, not a car. `baseThrust` at full throttle and a built
   * engine is a little over 16 m/s², which is 0-100 km/h in under two seconds
   * — and then v² drag takes over and the top of the range has to be worked
   * for over distance. Terminal speed is sqrt(thrust / k), so `drag` is what
   * pins the dry ceiling rather than the thrust number.
   * -------------------------------------------------------------------- */
  baseThrust: 15,              // m/s² at full throttle
  /* ---- the longitudinal time-scale -------------------------------------
   * Halving the tractive force alone would drop the top speed with it:
   * terminal speed is sqrt(thrust / drag), so less thrust is a lower ceiling,
   * not a longer road to the same one. Halving BOTH sides leaves that square
   * root untouched while every acceleration on the way up is exactly half
   * what it was — the car ends up in the same place and takes twice as long
   * to get there, which is the whole point.
   *
   * So these three move together. Change one and the ceiling moves. */
  accelScale: 0.5,             // engine torque multiplier — the 0.5x
  dragCoefficient: 0.00074,    // v² drag — halved to hold the ceiling
  /* Rolling resistance. Unlike a plane a car is always touching something,
   * and this is what makes coasting bleed speed and the brakes bite. Halved
   * with the rest: it is a constant term, so leaving it would have eaten a
   * bigger share of a smaller thrust and pulled the ceiling down. */
  rollingDrag: 0.675,          // m/s² of constant retardation on the deck
  brakeForce: 34,              // m/s² under full braking
  /* Gravity along the track. A drop is free speed, a climb costs it — and on a
   * rollercoaster that is not a detail, it is the whole ride. */
  pathGravity: 9.81,
  /* Sustained-throttle build. Holding it flat lets the turbos and the
   * intercooler settle into their range, and the last third of the speed range
   * only opens up once they have. */
  thrustBuildTime: 20,         // s of held throttle to full authority
  thrustBuildDecay: 4.0,       // s to bleed it back once the throttle comes off
  /** Reference acceleration for the SOUND of gaining speed, not the physics. */
  accelRef: 12,                // m/s² that reads as "pulling hard"
  thrustBuildLow: 0.58,        // thrust multiplier from cold
  thrustBuildHigh: 1.10,       // thrust multiplier fully built
  /* ---- steering ---------------------------------------------------------
   * The car is BOUND TO THE DECK. Steering is a lateral acceleration across
   * the road, not a heading rate: the road decides where you are going and the
   * only question is which part of it you are on. That is what makes a
   * rollercoaster a rollercoaster rather than an open field, and it is why the
   * car can go through a full inversion without any special case — the deck
   * rolls, the car rolls with it.
   * -------------------------------------------------------------------- */
  steerAccel: 62,              // m/s² of lateral acceleration at full lock
  /* Road-wheel steering lock, radians. Speed-sensitive: full lock is about
   * thirty degrees at walking pace and under ten at the top of the envelope,
   * because a car that can apply thirty degrees at 500 km/h is a car that
   * spins the moment you breathe on it. */
  steerLock: 0.52,
  /** How far past the grip limit full lock is allowed to ask. Slightly over
   *  one, so a deliberate slide is available without every corner being one. */
  steerMargin: 1.14,
  /** Visual gain on the road-wheel angle. The honest angle at 300 km/h is
   *  under a degree — correct, and invisible — so the drawn wheels exaggerate
   *  it. Physics uses the real number; only the model is amplified. */
  /* 1.0 — the wheels show EXACTLY the angle they are steering at, because the
   * body is now driven by that same angle. Any exaggeration here would put the
   * wheels at four times the angle the car is actually turning through, which
   * is the precise thing this was asked to stop looking like.
   *
   * The consequence is honest and worth stating: at 400 km/h the front wheels
   * are visibly almost straight. That is what a car at 400 km/h does — the
   * angle needed for a given cornering force falls as the SQUARE of speed, so
   * a committed high-speed corner is under a degree of lock. The wheels turn
   * properly where a car's wheels turn properly: on the grid, out of a
   * hairpin, and anywhere the speed is low enough for the lock to open up. */
  steerVisualGain: 1.0,
  /* --- the bicycle model ------------------------------------------------
   * Steering turns the car and the car goes where it points, so these govern
   * how quickly it rotates rather than how quickly it slides. */
  /** How much of the deck's own rotation the car supplies for you, 0..1.
   *  Holding a 500 km/h line through a banked corner entirely by hand is
   *  typing, not driving; this leaves the driver the part that matters. */
  steerAssist: 0.74,
  /** Rear-tyre yaw damping, rad/s per rad of heading. Stops a nudge spinning it. */
  yawDamp: 1.7,
  /* Furthest the nose may hang off the direction of the deck, radians.
   *
   * 0.62 was 35 degrees, and a car sitting at 35 degrees to the road while
   * travelling down it is not cornering — it is crabbing. A hard corner in a
   * real car is under twenty; anything past that is a slide, and a slide is
   * supposed to look like one. 0.34 is 19.5 degrees, and `driftYaw` still
   * hangs the tail out on top of it when the car is genuinely sideways, so a
   * drift reaches about fifty and reads as a completely different event. */
  headingMax: 0.34,
  /** How fast the tyres scrub a camber slide back off, 1/s. */
  slideScrub: 3.2,
  /** Lean is a weight shift across the car, m/s². It moves the line without
   *  turning the car, which is what separates it from steering. */
  leanAccel: 9,
  /** How far inside the deck edge the guard rail stands, metres. */
  /** How much of the suspension's own pitch and roll reaches the model. Over
   *  one, because a stiff race car's real angles are a fraction of a degree
   *  and the screen needs to see them. */
  suspensionPitchGain: 2.6,
  suspensionRollGain: 2.2,
  railInset: 0.55,
  /** Rail height above the driving surface. Clear it and you are off the road;
   *  on the ground it holds the car in. */
  railHeight: 1.5,
  steerMax: 40,                // m/s — the fastest the car crosses the deck
  /* Input smoothing on the way to the rack. Shorter than it was, because the
   * RACK now does the smoothing that matters (see VehicleModel, which rate-
   * limits it and tightens that limit with speed). Two lags in series on the
   * same signal is just latency: the driver presses a key and the car does
   * something a quarter of a second later, which reads as a heavy car and
   * feels like a broken one. This is now only enough to take the step edge
   * off a digital key. */
  steerTau: 0.055,             // s for the input to reach the steering rack
  /** Steering authority falls off with speed the way a real car's does. */
  steerSpeedFalloff: 0.46,
  /** How much of the lateral velocity survives when you let go of the wheel. */
  lateralDamp: 2.6,
  /* ---- grip, and losing it ---------------------------------------------
   * `gripBase` is the lateral acceleration the tyres can hold before the car
   * starts sliding. Corner harder than that and the excess becomes a slide,
   * which is scored as a drift and costs you speed. Ice and rain scale it.
   * -------------------------------------------------------------------- */
  gripBase: 30,                // m/s² of lateral grip before the tyres let go
  driftBleed: 0.42,            // how much speed a full slide costs, per second
  driftYaw: 0.52,              // rad the body hangs out at a full slide
  /* ---- leaving the deck --------------------------------------------------
   * Over a crest the car goes light and then leaves the road entirely, and
   * while it is off it there is no grip, weak steering, and `deckGravity`
   * pulling it back onto the surface it came off. Land badly and it costs
   * you; land flat and it is free speed on the exit. */
  deckGravity: 30,             // m/s² pulling an airborne car back to the deck
  airControl: 0.30,            // fraction of steering authority while airborne
  jumpImpulse: 15,             // m/s the car pops off a crest at full speed
  landingHarsh: 16,            // m/s of closing speed that counts as a bad landing
  /* ---- visual attitude ---------------------------------------------------
   * None of these move the car. They are what the body does on top of where it
   * actually is: yaw into the slide, roll under lateral load, squat under
   * power and dive under brakes. Take them out and the car reads as a decal
   * sliding along a spline. */
  yawVisual: 0.40,             // rad of body yaw at a full slide
  /* Body roll under lateral load. Raised, because roll is the cue that says
   * the mass is being asked to change direction — a car that corners flat
   * reads as a sprite being moved rather than as a car being driven. */
  rollVisual: 0.36,            // rad of body roll at full lateral load
  pitchVisual: 0.11,           // rad of squat/dive
  bodyTau: 0.15,               // s for the body to reach its attitude
  /* ---- engine response --------------------------------------------------- */
  spoolUp: 0.85,               // s — turbo lag on the way up
  spoolDown: 0.65,
  /* Nitrous is a solenoid and then a chemistry lesson. 0.22 s was the
   * solenoid alone, which made the button a switch: full extra torque inside
   * a quarter-second of pressing it. This is the whole event — the bottle
   * opens, the charge cools, the engine works it through — and it is what
   * makes holding the button a commitment rather than a toggle. */
  burnerLight: 0.95,           // s — nitrous solenoid and charge build
  boostAccel: 30,              // m/s² of nitrous shove at full spool
  /* Nitrous thrust falls off as the car closes on its own ceiling, toward
   * `reheatLapseFloor` of its full value. That single term is what turns
   * "press boost, arrive at top speed" into an acceleration you can feel. */
  reheatLapsePower: 5.0,
  reheatLapseFloor: 0.18,
  /** The Turbo stage's own thrust, as a multiple of `boostAccel`. */
  turboThrust: 1.2,
  turboSpool: 3.6,             // s for the TURBO SPEED stage to light fully
  /* ---- nitrous economy ---------------------------------------------------
   * Unchanged from the ladder this game has always used: a full 100-unit
   * bottle is a little under eight seconds of continuous nitrous, and TURBO
   * SPEED does NOT burn it faster — the power doubles what the nitrous does,
   * not what it costs. */
  boostDrain: 13,              // nitrous units per second (meter is 0..100)
  boostRegen: 11,
  boostRegenDelay: 0.85,
  turbulenceScale: 1.0,
  collisionBounce: 0.42,
  maxHealth: 100,

  /* ---- hitting other traffic --------------------------------------------
   * The deck is a public road, so most of what you hit is moving. What
   * matters in a collision is therefore never how fast YOU are going — it is
   * how fast you are going RELATIVE to the thing you hit. Sitting at 380 in a
   * hauler's slipstream and easing into its tailgate is a scrape; arriving at
   * its tailgate 150 km/h faster than it is travelling is the end of the car,
   * at any road speed at all. Reading the absolute speedometer, as the
   * structure path does, cannot tell those two apart, and it made every
   * overtake a lottery.
   *
   * Damage goes as the SQUARE of closing speed because energy does. Halving
   * the closing speed is a quarter of the damage, which is what makes lifting
   * off before an overtake worth doing.
   *
   * The thresholds below are then scaled by what was hit (`TRAFFIC_HEFT` in
   * ai.js): fourteen tonnes of articulated freight at 1.45, a maintenance
   * drone at 0.34. That is what stops the lightest object on the road being
   * the most lethal one — a drone can cost you the race but never the car.
   * -------------------------------------------------------------------- */
  /** Closing speed, m/s, that reads as a full-value hit for the collider. */
  trafficDamageRef: 42,
  /** Closing speed, m/s, beyond which the chassis does not survive it —
   *  before heft, so square-on into a hauler this is 151 km/h of closing
   *  speed and into a compact it is 268. */
  trafficFatalMs: 61,          // 220 km/h of CLOSING speed, not road speed
  /** A glancing blow across the road is worth this share of a square-on one. */
  trafficGlanceScale: 0.34,
  /* What the car loses in the impact, as a fraction of closing speed. A hauler
   * is 14 tonnes and does not move; the car does. */
  trafficSpeedLoss: 0.55,

  /* ---- going over the side ----------------------------------------------
   * Off the deck there is nothing but air for four hundred metres. The car
   * does not survive the trip down, and it does not need to reach the ground
   * to prove it: the chassis lets go in mid-air, which ends the run at the
   * moment the mistake becomes irreversible rather than half a minute later
   * while the camera watches a box tumble. */
  fallBreakupTime: 1.35,       // s of free fall before the chassis lets go
};

/* ===========================================================================
 * GRAPHICS QUALITY PRESETS
 * ------------------------------------------------------------------------
 * The shipping defaults are EXTREME on a phone held in landscape and HIGH on a
 * desktop — see DEFAULTS.graphicsFor. The adaptive ladder moves within the
 * chosen preset and, once it runs out of things to shed, the governor steps
 * whole presets down rather than dropping frames.
 * ======================================================================== */

export const QUALITY_PRESETS = {
  low: {
    label: 'LOW', pixelRatio: 0.72, shadows: false, shadowMapSize: 1024, shadowDistance: 900,
    bloom: true, bloomStrength: 0.5, motionBlur: false, chromatic: false, grain: false, blurTaps: 8,
    reflections: false, envMapSize: 64, envUpdateInterval: 999,
    cloudQuality: 0.35, cloudLayers: 2, weatherParticles: 500, particleBudget: 400,
    viewDistance: 0.55, terrainLOD: 2, propDensity: 0.35, trafficDensity: 0.4,
    trailSegments: 22, anisotropy: 2, carDetail: 0, ssaa: 1, glassTransmission: false,
  },
  medium: {
    label: 'MEDIUM', pixelRatio: 1.0, shadows: true, shadowMapSize: 2048, shadowDistance: 1800,
    bloom: true, bloomStrength: 0.72, motionBlur: true, chromatic: true, grain: true, blurTaps: 16,
    reflections: true, envMapSize: 192, envUpdateInterval: 5,
    cloudQuality: 0.85, cloudLayers: 4, weatherParticles: 1900, particleBudget: 1700,
    viewDistance: 0.88, terrainLOD: 3, propDensity: 0.85, trafficDensity: 0.85,
    trailSegments: 40, anisotropy: 8, carDetail: 2, ssaa: 1, glassTransmission: true,
  },
  high: {
    label: 'HIGH', pixelRatio: 1.0, shadows: true, shadowMapSize: 2048, shadowDistance: 2200,
    bloom: true, bloomStrength: 0.74, motionBlur: true, chromatic: true, grain: true, blurTaps: 20,
    reflections: true, envMapSize: 256, envUpdateInterval: 4,
    cloudQuality: 1.0, cloudLayers: 4, weatherParticles: 2600, particleBudget: 2200,
    viewDistance: 1.0, terrainLOD: 3, propDensity: 1.0, trafficDensity: 1.0,
    trailSegments: 56, anisotropy: 8, carDetail: 2, ssaa: 1, glassTransmission: true,
  },
  ultra: {
    label: 'ULTRA', pixelRatio: 1.25, shadows: true, shadowMapSize: 3072, shadowDistance: 3200,
    bloom: true, bloomStrength: 0.8, motionBlur: true, chromatic: true, grain: true, blurTaps: 26,
    reflections: true, envMapSize: 384, envUpdateInterval: 3,
    cloudQuality: 1.35, cloudLayers: 5, weatherParticles: 4200, particleBudget: 3600,
    viewDistance: 1.25, terrainLOD: 4, propDensity: 1.35, trafficDensity: 1.2,
    trailSegments: 72, anisotropy: 16, carDetail: 2, ssaa: 1, glassTransmission: true,
  },
  extreme: {
    label: 'EXTREME', pixelRatio: 1.6, shadows: true, shadowMapSize: 4096, shadowDistance: 4200,
    bloom: true, bloomStrength: 0.86, motionBlur: true, chromatic: true, grain: true, blurTaps: 32,
    reflections: true, envMapSize: 512, envUpdateInterval: 2,
    cloudQuality: 1.7, cloudLayers: 6, weatherParticles: 6000, particleBudget: 5200,
    viewDistance: 1.5, terrainLOD: 4, propDensity: 1.7, trafficDensity: 1.4,
    trailSegments: 90, anisotropy: 16, carDetail: 2, ssaa: 1, glassTransmission: true,
  },
};
export const QUALITY_ORDER = ['low', 'medium', 'high', 'ultra', 'extreme'];

/* ===========================================================================
 * RADAR
 * ------------------------------------------------------------------------
 * The radar is HEADING-UP: the car's nose always points at the top of the disc
 * and the world turns underneath it. What is ahead is up, what is on your left
 * is on the left, and the compass letters ride round the rim to their true
 * bearings — which is what makes them worth having rather than decoration.
 *
 * `range` is a radius in metres, and at car scale it is a fraction of what an
 * car needed: rivals are on the same ribbon of road you are, a few hundred
 * metres either side, and a disc that showed ten kilometres would draw the
 * entire field as one dot in the middle.
 * ======================================================================== */
export const RADAR = {
  raceRange: 900,              // m — road racing, where the field is the point
  combatRange: 3600,           // m — pursuit, where hostiles arrive from further out
  /** Contacts past the edge are pinned to the rim rather than dropped. */
  edgePin: true,
  maxContacts: 90,             // drawn per frame; nearest first
};

/**
 * Project a world-space offset onto the heading-up radar disc.
 *
 * @param dx        contact east of the car, in metres (world +X)
 * @param dz        contact north of the car, in metres (world +Z)
 * @param headingRad the car's heading, atan2(forward.x, forward.z)
 * @param range     disc radius in metres
 * @param R         disc radius in pixels
 * @param out       receives {x, y, clamped} relative to the disc centre
 */
export function radarProject(dx, dz, headingRad, range, R, out = {}) {
  /* Resolve the offset onto the car's own axes rather than rotating the plot
   * by an angle whose sign is easy to get backwards. Heading is
   * atan2(forward.x, forward.z), so the nose points along (sin h, cos h) in
   * world (east, north) and the right-hand side along (cos h, -sin h).
   * Project onto both and the answer is unambiguous: how far AHEAD the contact
   * is, and how far to the RIGHT. */
  const sh = Math.sin(headingRad), ch = Math.cos(headingRad);
  const ahead = dx * sh + dz * ch;
  const right = dx * ch - dz * sh;
  let px = (right / range) * R;
  let py = -(ahead / range) * R;      // screen +y is down, so ahead is -y
  const d = Math.hypot(px, py);
  out.clamped = d > R;
  if (out.clamped && d > 0.0001) { px = (px / d) * R; py = (py / d) * R; }
  out.x = px;
  out.y = py;
  out.dist = Math.hypot(dx, dz);
  return out;
}

/**
 * Where a compass bearing sits on the rim of a heading-up disc.
 * Returns the on-screen angle in radians, measured from straight up, positive
 * clockwise — which is what canvas rotation wants.
 */
export function radarBearing(bearingDeg, headingRad) {
  return (bearingDeg * Math.PI / 180) - headingRad;
}

/* ===========================================================================
 * THE FRAME BAND
 * ------------------------------------------------------------------------
 * On desktop the game runs between 60 and 120 FPS at every quality level,
 * including maximum, and it is the GOVERNOR that guarantees that rather than
 * the preset. `min` is the floor the adaptive quality ladder defends — and,
 * once the ladder has nothing left to shed, the floor the preset governor
 * steps whole presets down to protect. `max` is the presentation ceiling.
 * ======================================================================== */
export const FRAME_BAND = {
  min: 60,                     // FPS — the floor the governor defends
  max: 120,                    // FPS — the presentation ceiling
  desktopFloor: 'medium',      // the lowest preset the governor will hold at
};

/* ===========================================================================
 * THE GARAGE
 * ------------------------------------------------------------------------
 * FIVE cars: TWO unlocked from the first launch, THREE earned.
 *
 * A garage of eleven is a list, not a choice — most of them differ by a few
 * points on one stat and a paint job, and the ones that matter get buried.
 * Five cars with genuinely different jobs is a decision the player can hold in
 * their head, and every locked one is a target rather than a row to scroll
 * past:
 *
 *   VX-9 APEX      default      the obedient one — turns in better than
 *                               anything on the grid and forgives a bad line
 *   RS-7 VULCAN    default      the missile — enormous top end, needs room
 *   GT-4 VENOM     12 000 cr    the scalpel — mid-engine, brutal through a
 *                               corkscrew, punishing if you get it wrong
 *   XR-1 PHANTOM   28 000 cr    the nitrous car — a bottle that will not empty
 *   OM-X OMEGA     achievement  the reward — no weak axis, absurd boost
 *
 * The first four are real modelled meshes loaded from `Assets/3d/vehicles/`,
 * and they are also the cars the rival grid and the hostile pack drive, so the
 * field keeps its full silhouette variety whatever the player has unlocked.
 *
 * `model.quat` puts each one into the game's frame (nose = -Z, up = +Y, right
 * = +X). All four are authored nose +Z, so the correction is a half turn about
 * Y and nothing else — they arrived clean, unlike the car this roster
 * replaces. `model.length` is the bumper-to-bumper length in metres; the mesh
 * is scaled uniformly to it and dropped so the tyres sit ON the deck rather
 * than through it. `exhausts` are in those same metres, in the corrected frame.
 *
 * `shape` still drives the procedural body builder in renderer.js, so every
 * car has a silhouette in the garage even before its GLB has loaded, and the
 * one car with no mesh at all is built entirely from it.
 * Stats are 0..1 and are mapped onto real physics numbers in player.js.
 * ======================================================================== */

/**
 * The car.
 *
 * One car, and it is the model that ships: `red_sports_car_game_ready.glb`,
 * authored to the html5-racing-vehicle-v1 schema. Its own embedded metadata is
 * the source of everything below that is not geometry — mass, centre of mass,
 * suspension rates, gear ratios, brake torque, steering range, drive layout.
 *
 * Where the metadata and the mesh disagree, the MESH wins. The schema declares
 * a generic 0.33 m wheel radius; the wheels actually modelled on this body
 * measure 0.53 m at the front and 0.69 m at the rear. Trusting the declaration
 * would put the physics somewhere the player cannot see, so the rig is
 * measured off the geometry at load time (see `CarFactory._measureWheels`) and
 * only the non-geometric tuning is read from here.
 */
export const CARS = [
  {
    /* 2022 Porsche 911 GT3 (992). Model by Ddiaz Design, CC-BY-4.0 — the
     * attribution is on the credits screen, which the licence requires.
     *
     * Unlike the other car this one arrived properly built: 1630 meshes across
     * 20 materials with the wheels as their own objects, collected under a
     * single group. Nothing had to be cut out of it — the wheels only needed
     * splitting into four by quadrant and re-parenting, which is why the rims,
     * calipers and tyres all survive intact. `tools/rig-porsche.mjs` does that.
     *
     * The declared figures below are the real car's. As with the other one,
     * peak torque is the single override: a 4.0 flat-six makes 470 Nm and tops
     * out near 320 km/h, and this game's ceiling is 500. */
    id: 'gt3', name: '911 GT3 (992)', class: 'Track Weapon',
    desc: 'Naturally aspirated 4.0 flat-six behind the rear axle, nine thousand on the dial and a wing you could serve dinner on. The weight is in the wrong place and it does not care — it rotates on the way in and fires off the corner, and it will tell you exactly what the rear tyres are thinking the whole way round.',
    stats: { speed: 0.94, accel: 0.93, handling: 0.96, boost: 0.86, durability: 0.80 },
    ability: 'Active Aero — 25% more grip while the nitrous is lit.',
    abilityKey: 'aero',
    unlock: { type: 'default' },
    colors: { primary: 0x2ea8dd, secondary: 0x14161a, accent: 0xff5a3c, emissive: 0xff8a4a, trail: 0x9fdcff },
    model: {
      file: 'Assets/3d/vehicles/porsche.glb',
      lod1: 'Assets/3d/vehicles/porsche.lod1.glb',
      // Authored nose +Z / roof +Y. A half turn about Y puts the nose on -Z.
      quat: [0, 1, 0, 0],
      length: 4.57,
      exhausts: [[0.26, -0.34, 2.10], [-0.26, -0.34, 2.10]],
      exhaustRadius: 0.075,
    },
    /* The real 992 GT3, as published. */
    declared: {
      massKg: 1435,
      centreOfMassM: [0, 0.46, -0.50],        // rear-engined: behind the rear axle
      chassisHalfExtentsM: [0.90, 0.64, 2.29],
      suspensionRestM: 0.24,
      suspensionStiffnessNPerM: 42000,
      suspensionDampingNPerMS: 5200,
      frictionSlip: 1.25,
      maxSteeringRad: 0.52,
      maxBrakeTorqueNm: 4800,
      enginePeakTorqueNm: 470,
      finalDrive: 3.96,
      gearRatios: [3.91, 2.29, 1.58, 1.19, 0.97, 0.83, 0.67],
      drive: 'rwd',
    },
    shape: {
      length: 4.57, width: 1.85, height: 1.28, wheelbase: 2.46, trackWidth: 1.58,
      wheelR: 0.35, wheelW: 0.30, noseDrop: 0.26, tailRise: 0.06, cabin: 0.42,
      cabinBack: -0.04, roofDrop: 0.28, wing: 0.80, wingH: 0.44, diffuser: 0.7,
      splitter: 0.8, sideScoop: 0.6, livery: 'blade',
    },
  },
  {
    id: 'apex', name: 'RS-1 APEX', class: 'Sports Prototype',
    desc: 'The car. Front-mid layout, rear-wheel drive, and a chassis that tells you what the tyres are doing before they do it — long wheelbase, wide rear track and the most progressive breakaway you will find at this speed.',
    stats: { speed: 0.92, accel: 0.90, handling: 0.90, boost: 0.88, durability: 0.82 },
    ability: 'Active Aero — 25% more grip while the nitrous is lit.',
    abilityKey: 'aero',
    unlock: { type: 'default' },
    colors: { primary: 0xd42027, secondary: 0x15161a, accent: 0xff6a52, emissive: 0xff3a2a, trail: 0xff8a6a },
    model: {
      file: 'Assets/3d/vehicles/apex.glb',
      lod1: 'Assets/3d/vehicles/apex.lod1.glb',
      /* The schema says up +Y, forward +Z, right +X. The game drives down −Z,
       * so a half turn about Y is the whole correction. */
      quat: [0, 1, 0, 0],
      // recommendedLengthMeters, straight from the model's own metadata.
      length: 4.6,
      exhausts: [[0.40, -0.40, 2.15], [-0.40, -0.40, 2.15]],
      exhaustRadius: 0.09,
    },
    /* Declared by the model, and used verbatim by the powertrain below. The
     * one exception is peak torque: the schema's 320 Nm is a real road-car
     * figure and this game's drag needs about eighteen times that to reach
     * 500 km/h, so the game's own number stands and the honest one is recorded
     * here beside it. */
    declared: {
      massKg: 1500,
      centreOfMassM: [0, 0.52, -0.05],
      chassisHalfExtentsM: [0.9, 0.42, 2.05],
      suspensionRestM: 0.28,
      suspensionStiffnessNPerM: 35000,
      suspensionDampingNPerMS: 4500,
      frictionSlip: 1.15,
      maxSteeringRad: 0.5,
      maxBrakeTorqueNm: 4200,
      enginePeakTorqueNm: 320,
      finalDrive: 3.42,
      gearRatios: [3.6, 2.19, 1.52, 1.15, 0.91, 0.72],
      drive: 'rwd',
    },
    /* The parametric fallback body, used only if the .glb fails to load. Its
     * numbers track the real model's so the two are interchangeable. */
    shape: {
      length: 4.6, width: 2.06, height: 1.62, wheelbase: 2.39, trackWidth: 1.92,
      wheelR: 0.53, wheelW: 0.30, noseDrop: 0.30, tailRise: 0.10, cabin: 0.46,
      cabinBack: 0.06, roofDrop: 0.30, wing: 0.35, wingH: 0.28, diffuser: 0.5,
      splitter: 0.7, sideScoop: 0.5, livery: 'blade',
    },
  },
];


/* ===========================================================================
 * POWERTRAIN
 * ------------------------------------------------------------------------
 * What `js/vehicle.js` needs to turn a throttle into a tractive force: an
 * engine, a gearbox, brakes and four springs. SI throughout — newtons, metres,
 * kilograms, seconds.
 *
 * The torque figure is a fantasy one and openly so. Sizing it is arithmetic
 * rather than taste: at the dry ceiling the tractive force has to equal the
 * drag, and `PHYSICS.dragCoefficient` puts that at about 29 kN. Divide by the
 * wheel radius, the top gear and the final drive and roughly six thousand
 * newton-metres comes out. A real hypercar makes an eighth of that; a real
 * hypercar also does not do five hundred.
 *
 * The springs look stiff for the same reason. The deck is magnetised — the car
 * is held down at `PHYSICS.deckGravity` rather than at 9.81 — so every corner
 * carries close to three times its real-world weight and the rates have to
 * match, or the car would sit on its bump stops from the moment it landed.
 * ======================================================================== */
export const POWERTRAIN = {
  mass: 1500,                  // kg
  cgHeight: 0.46,              // m above the deck — sets how much weight moves
  frontBias: 0.45,             // fraction of static weight on the front axle

  peakTorque: 5900,            // Nm at the crank, before nitrous
  idleRpm: 800,
  redlineRpm: 8200,
  /* Seven ratios. First is tall because the car has to pull to 500, and the
   * spread is geometric so every shift drops the same distance down the curve
   * — which is what makes the note reset feel even all the way up. */
  gears: [3.60, 2.55, 1.95, 1.52, 1.22, 0.98, 0.775],
  finalDrive: 3.30,
  efficiency: 0.92,
  shiftUp: 0.94,               // fraction of redline that triggers an upshift
  shiftDown: 0.46,
  shiftTime: 0.13,             // s of torque interrupt

  brakeTorque: 26000,          // Nm across all four, at full pedal
  brakeBias: 0.66,             // fraction to the front

  suspensionRest: 0.28,        // m of spring at full droop
  suspensionTravel: 0.22,      // m from droop to the bump stop
  frontSpring: 80000,          // N/m
  rearSpring: 95000,
  frontDamping: 4900,          // Ns/m
  rearDamping: 5400,

  /* Downforce, newtons per (m/s)². Sized so the aero is carrying about one and
   * a half times the car's own weight at the 500 ceiling and essentially
   * nothing at a standing start — which is the difference between a car that
   * can put 7000 Nm down at the top of seventh and one that cannot. */
  aeroLoad: 3.2,
  aeroBalance: 0.44,           // fraction of the downforce over the front axle

  drive: 'rwd',
};

/**
 * Give every car its powertrain, derived from the stats the garage already
 * shows so the two can never disagree: the car billed as the quickest IS the
 * one with the most torque. `powertrainOver` on a spec wins over all of it.
 */
for (const car of CARS) {
  const st = car.stats;
  /* A model authored to the vehicle schema carries its own tuning. Prefer it
   * over anything derived: these are the numbers the person who prepared the
   * asset chose, and reading them here means the asset and the game cannot
   * drift apart.
   *
   * Peak torque is the one deliberate override. The declared 320 Nm is what a
   * real car of this size makes; against `PHYSICS.dragCoefficient` it tops out
   * somewhere near 190 km/h, and this game's ceiling is 500. Everything else —
   * mass, centre of mass, spring and damper rates, brake torque, steering
   * range, ratios, final drive, drive layout — is used exactly as declared. */
  const d = car.declared || {};
  const springScale = PHYSICS.deckGravity / 9.81;   // the deck is magnetised

  car.powertrain = {
    ...POWERTRAIN,
    mass: d.massKg ?? POWERTRAIN.mass,
    cgHeight: d.centreOfMassM ? d.centreOfMassM[1] : POWERTRAIN.cgHeight,
    /* Front bias from the declared centre of mass along the car. The models are
     * authored nose +Z, so a NEGATIVE z puts the mass behind the midpoint and
     * must take weight OFF the front axle — which is what makes the 911 a 911.
     * The sign here was the wrong way round and handed a rear-engined car a
     * front-heavy bias, so it understeered when it should rotate. */
    frontBias: d.centreOfMassM
      ? clamp(0.5 + (d.centreOfMassM[2] / Math.max(1, (d.chassisHalfExtentsM?.[2] ?? 2) * 2)), 0.33, 0.62)
      : POWERTRAIN.frontBias,
    gears: d.gearRatios ?? POWERTRAIN.gears,
    finalDrive: d.finalDrive ?? POWERTRAIN.finalDrive,
    drive: d.drive ?? POWERTRAIN.drive,
    /* Brake torque and spring rates are declared for 1 g. The deck holds the
     * car down at `PHYSICS.deckGravity`, so both are scaled by the same factor
     * — otherwise the car would sit on its bump stops and refuse to stop. */
    brakeTorque: Math.round((d.maxBrakeTorqueNm ?? POWERTRAIN.brakeTorque) * springScale * 2.0),
    suspensionRest: d.suspensionRestM ?? POWERTRAIN.suspensionRest,
    frontSpring: Math.round((d.suspensionStiffnessNPerM ?? 35000) * springScale * 0.78),
    rearSpring: Math.round((d.suspensionStiffnessNPerM ?? 35000) * springScale * 0.92),
    frontDamping: Math.round((d.suspensionDampingNPerMS ?? 4500) * springScale * 0.36),
    rearDamping: Math.round((d.suspensionDampingNPerMS ?? 4500) * springScale * 0.40),

    // The game's figure, for the reason in the comment above.
    peakTorque: Math.round(POWERTRAIN.peakTorque * (0.80 + st.accel * 0.42)),
    redlineRpm: Math.round(POWERTRAIN.redlineRpm * (0.92 + st.speed * 0.12)),
    ...(car.powertrainOver || {}),
  };
}


export const CARS_BY_ID = Object.fromEntries(CARS.map((c) => [c.id, c]));

/* ===========================================================================
 * VENUES / LOCATIONS
 * ------------------------------------------------------------------------
 * The roster lives in ./locations.js, which is the root of the graph. A
 * location decides what is UNDER the road, what is built on it, what grows on
 * it, what the air looks like and what the road itself is made of.
 *
 * A LOCATION IS A WORLD TYPE, NOT A FIXED MAP — every field over there is a
 * constraint the seeded generators in world.js grow a fresh world inside.
 *
 * `BIOMES` is the historical name and stays as the alias every other module
 * already imports; here a biome and a location are the same record, so the
 * alias is honest rather than a shim.
 * ======================================================================== */

export {
  LOCATIONS, LOCATIONS_BY_ID, LOCATION_MENU, RANDOM_LOCATION,
  STRUCTURE_KINDS, VENUE_KINDS, VEHICLE_KINDS, TREE_SPECIES, FLOWER_KINDS,
  COASTER_STYLES,
} from './locations.js';

export const BIOMES = LOCATIONS;
export const BIOMES_BY_ID = LOCATIONS_BY_ID;

/* ===========================================================================
 * WEATHER + TIME OF DAY
 * ------------------------------------------------------------------------
 * Every state below is selectable from the main menu. A location publishes a
 * `weather` pool of the states that make sense for it — you cannot race a dust
 * storm across a glacier — and the menu greys out anything outside that pool.
 *
 * CLEAR is the shipping default and it flies at every venue on the roster, so
 * a first launch always shows the road, the drop and the land under it.
 * `Random` draws from the location's own pool at the countdown using the run
 * seed.
 *
 * `cloud`/`fog`/`vis` drive the sky shader and fog density, `precip` picks the
 * particle field, `wind`/`turb` shove the car around and feed the crosswind on
 * an exposed span, `grip` scales what the tyres can hold, and `sat`/`exposure`
 * grade the final image. `time` pins the sun where a state implies one.
 * ======================================================================== */

export const WEATHER = {
  /* ---- clear family ---- */
  clear:        { name: 'Clear',          cloud: 0.22, fog: 0.32, vis: 1.00, precip: null,  precipRate: 0,    wind: 0.22, turb: 0.18, lightning: 0,    sat: 1.06, exposure: 1.00, grip: 1.00 },
  brightSun:    { name: 'Bright Sun',     cloud: 0.10, fog: 0.20, vis: 1.00, precip: null,  precipRate: 0,    wind: 0.16, turb: 0.12, lightning: 0,    sat: 1.12, exposure: 1.06, grip: 1.00 },
  partlyCloudy: { name: 'Partly Cloudy',  cloud: 0.42, fog: 0.40, vis: 0.94, precip: null,  precipRate: 0,    wind: 0.30, turb: 0.24, lightning: 0,    sat: 1.02, exposure: 0.98, grip: 1.00 },
  cloudy:       { name: 'Cloudy',         cloud: 0.68, fog: 0.52, vis: 0.86, precip: null,  precipRate: 0,    wind: 0.38, turb: 0.33, lightning: 0,    sat: 0.94, exposure: 0.94, grip: 0.99 },
  overcast:     { name: 'Overcast',       cloud: 0.88, fog: 0.60, vis: 0.80, precip: null,  precipRate: 0,    wind: 0.44, turb: 0.38, lightning: 0,    sat: 0.86, exposure: 0.88, grip: 0.98 },
  darkClouds:   { name: 'Dark Clouds',    cloud: 1.05, fog: 0.72, vis: 0.68, precip: null,  precipRate: 0,    wind: 0.60, turb: 0.54, lightning: 0.02, sat: 0.78, exposure: 0.80, grip: 0.96 },
  heatHaze:     { name: 'Heat Haze',      cloud: 0.14, fog: 0.46, vis: 0.90, precip: null,  precipRate: 0,    wind: 0.34, turb: 0.42, lightning: 0,    sat: 1.14, exposure: 1.08, grip: 0.94, shimmer: 1 },
  /* ---- cloud-structure states — the sky itself is the terrain ---- */
  floatingClouds:  { name: 'Floating Clouds',  cloud: 0.58, fog: 0.38, vis: 0.92, precip: null, precipRate: 0, wind: 0.26, turb: 0.28, lightning: 0, sat: 1.04, exposure: 1.00, banks: 1.3, grip: 1.00 },
  suspendedClouds: { name: 'Suspended Clouds', cloud: 0.75, fog: 0.48, vis: 0.88, precip: null, precipRate: 0, wind: 0.20, turb: 0.32, lightning: 0, sat: 1.02, exposure: 0.98, banks: 1.8, grip: 1.00 },
  denseCloud:   { name: 'Dense Cloud',    cloud: 1.20, fog: 0.85, vis: 0.46, precip: null,  precipRate: 0,    wind: 0.52, turb: 0.52, lightning: 0,    sat: 0.88, exposure: 0.90, grip: 0.97 },
  /* ---- obscuration ---- */
  fog:          { name: 'Fog',            cloud: 0.60, fog: 0.95, vis: 0.46, precip: null,  precipRate: 0,    wind: 0.16, turb: 0.22, lightning: 0,    sat: 0.86, exposure: 0.94, grip: 0.95 },
  fogBank:      { name: 'Fog Bank',       cloud: 0.72, fog: 1.20, vis: 0.34, precip: null,  precipRate: 0,    wind: 0.18, turb: 0.26, lightning: 0,    sat: 0.82, exposure: 0.92, grip: 0.94 },
  frozenFog:    { name: 'Frozen Fog',     cloud: 0.78, fog: 1.15, vis: 0.36, precip: 'snow', precipRate: 0.25, wind: 0.32, turb: 0.32, lightning: 0,    sat: 0.80, exposure: 1.00, grip: 0.74 },
  dustStorm:    { name: 'Dust Storm',     cloud: 0.55, fog: 1.10, vis: 0.38, precip: 'dust', precipRate: 0.9,  wind: 0.85, turb: 0.78, lightning: 0,    sat: 0.92, exposure: 0.94, tint: 0xd9a463, grip: 0.86 },
  /* ---- precipitation ---- */
  mistRain:     { name: 'Drizzle',        cloud: 0.72, fog: 0.78, vis: 0.68, precip: 'rain', precipRate: 0.22, wind: 0.40, turb: 0.36, lightning: 0,    sat: 0.90, exposure: 0.90, wet: 0.40, grip: 0.88 },
  lightRain:    { name: 'Light Rain',     cloud: 0.78, fog: 0.70, vis: 0.72, precip: 'rain', precipRate: 0.35, wind: 0.48, turb: 0.44, lightning: 0,    sat: 0.90, exposure: 0.88, wet: 0.55, grip: 0.82 },
  heavyRain:    { name: 'Heavy Rain',     cloud: 0.92, fog: 0.88, vis: 0.54, precip: 'rain', precipRate: 1.00, wind: 0.70, turb: 0.66, lightning: 0.05, sat: 0.84, exposure: 0.80, wet: 1.00, grip: 0.70 },
  snow:         { name: 'Snow',           cloud: 0.80, fog: 0.78, vis: 0.66, precip: 'snow', precipRate: 0.45, wind: 0.44, turb: 0.40, lightning: 0,    sat: 0.86, exposure: 1.02, grip: 0.72 },
  heavySnow:    { name: 'Heavy Snow',     cloud: 0.95, fog: 0.95, vis: 0.40, precip: 'snow', precipRate: 1.10, wind: 0.78, turb: 0.70, lightning: 0,    sat: 0.78, exposure: 0.98, grip: 0.62 },
  blizzard:     { name: 'Blizzard',       cloud: 1.10, fog: 1.10, vis: 0.28, precip: 'snow', precipRate: 1.40, wind: 1.00, turb: 0.92, lightning: 0,    sat: 0.72, exposure: 0.94, grip: 0.54 },
  storm:        { name: 'Storm',          cloud: 0.96, fog: 0.92, vis: 0.48, precip: 'rain', precipRate: 0.80, wind: 0.92, turb: 0.90, lightning: 0.25, sat: 0.80, exposure: 0.76, wet: 0.90, grip: 0.66 },
  thunderstorm: { name: 'Thunderstorm',   cloud: 1.00, fog: 0.95, vis: 0.42, precip: 'rain', precipRate: 1.15, wind: 1.00, turb: 1.00, lightning: 1.00, sat: 0.78, exposure: 0.72, wet: 1.00, grip: 0.60 },
  /* ---- times of day that carry their own light ---- */
  dawn:         { name: 'Dawn',           cloud: 0.44, fog: 0.74, vis: 0.84, precip: null,  precipRate: 0,    wind: 0.20, turb: 0.18, lightning: 0,    sat: 1.06, exposure: 1.04, time: 'dawn', grip: 0.98 },
  sunrise:      { name: 'Sunrise',        cloud: 0.50, fog: 0.68, vis: 0.86, precip: null,  precipRate: 0,    wind: 0.26, turb: 0.22, lightning: 0,    sat: 1.10, exposure: 1.00, time: 'sunrise', grip: 0.99 },
  goldenHour:   { name: 'Golden Hour',    cloud: 0.38, fog: 0.48, vis: 0.92, precip: null,  precipRate: 0,    wind: 0.24, turb: 0.20, lightning: 0,    sat: 1.18, exposure: 1.04, time: 'goldenHour', grip: 1.00 },
  sunset:       { name: 'Sunset',         cloud: 0.45, fog: 0.52, vis: 0.90, precip: null,  precipRate: 0,    wind: 0.28, turb: 0.23, lightning: 0,    sat: 1.14, exposure: 1.02, time: 'sunset', grip: 1.00 },
  dusk:         { name: 'Dusk',           cloud: 0.52, fog: 0.60, vis: 0.84, precip: null,  precipRate: 0,    wind: 0.28, turb: 0.26, lightning: 0,    sat: 1.02, exposure: 1.10, time: 'dusk', grip: 0.98 },
  night:        { name: 'Night',          cloud: 0.42, fog: 0.52, vis: 0.80, precip: null,  precipRate: 0,    wind: 0.30, turb: 0.28, lightning: 0,    sat: 0.94, exposure: 1.18, time: 'night', grip: 0.96 },
  neonNight:    { name: 'Neon Night',     cloud: 0.62, fog: 0.84, vis: 0.64, precip: null,  precipRate: 0,    wind: 0.38, turb: 0.36, lightning: 0,    sat: 1.22, exposure: 1.22, time: 'night', tint: 0x5a3aff, wet: 0.25, neon: 1, grip: 0.94 },
};
export const WEATHER_IDS = Object.keys(WEATHER);

/**
 * The order the WEATHER tab lists states in. CLEAR leads because it is the
 * shipping default; `random` is not a weather state — it is the instruction to
 * draw one from the location's pool.
 */
export const WEATHER_MENU = [
  'clear', 'brightSun', 'partlyCloudy', 'cloudy', 'overcast', 'darkClouds', 'heatHaze',
  'floatingClouds', 'suspendedClouds', 'fog', 'fogBank',
  'dawn', 'sunrise', 'goldenHour', 'sunset', 'dusk', 'night', 'neonNight',
  'mistRain', 'lightRain', 'heavyRain', 'storm', 'thunderstorm',
  'snow', 'heavySnow', 'blizzard', 'frozenFog', 'dustStorm',
  'random',
];

/** Sun elevation/azimuth + colour identity per time of day. */
export const TIME_OF_DAY = {
  dawn:      { name: 'Dawn',      elev: -2,  azim: 88,  sun: 0xff9a6a, ambient: 0x46557e, ground: 0x4a4438, intensity: 1.25, sky: 0.24, stars: 0.42 },
  sunrise:   { name: 'Sunrise',   elev: 5,   azim: 96,  sun: 0xffb072, ambient: 0x5a6b8c, ground: 0x6b5a48, intensity: 2.4, sky: 0.42, stars: 0.15 },
  morning:   { name: 'Morning',   elev: 32,  azim: 118, sun: 0xfff0d8, ambient: 0x8aa4c8, ground: 0x6b7264, intensity: 3.5, sky: 0.9,  stars: 0 },
  noon:      { name: 'Noon',      elev: 72,  azim: 176, sun: 0xffffff, ambient: 0x9dbbe0, ground: 0x76806f, intensity: 4.1, sky: 1.0,  stars: 0 },
  afternoon: { name: 'Afternoon', elev: 40,  azim: 232, sun: 0xffeccb, ambient: 0x8fabd0, ground: 0x726f5f, intensity: 3.3, sky: 0.86, stars: 0 },
  goldenHour:{ name: 'Golden Hour',elev: 12, azim: 256, sun: 0xffb466, ambient: 0x7a6f96, ground: 0x6a5a44, intensity: 2.9, sky: 0.56, stars: 0.04 },
  sunset:    { name: 'Sunset',    elev: 4,   azim: 268, sun: 0xff9a4d, ambient: 0x6a5f86, ground: 0x5c4a3c, intensity: 2.6, sky: 0.38, stars: 0.2 },
  dusk:      { name: 'Dusk',      elev: -4,  azim: 282, sun: 0xff6a3c, ambient: 0x3f4a72, ground: 0x2e3040, intensity: 1.1, sky: 0.2,  stars: 0.55 },
  night:     { name: 'Night',     elev: -16, azim: 310, sun: 0x9fc0ff, ambient: 0x1d2740, ground: 0x14181f, intensity: 0.45, sky: 0.06, stars: 1.0 },
};

/* ===========================================================================
 * COASTER SEGMENTS
 * ------------------------------------------------------------------------
 * The procedural road is a sequence of these. Each describes how heading,
 * gradient, BANK, deck width and content density evolve over its length. The
 * generator samples the terrain heightfield while it builds and enforces
 * clearance, curvature limits and a reserved racing line, so an impossible
 * road can never be produced — every one of them is driveable, and the hard
 * ones are hard because of the speed they want, not because they are broken.
 *
 * `turn` is radians of heading change over the whole segment, and it is
 * DELIBERATELY LARGE: this is a rollercoaster, and a road you can see the end
 * of is a road with nothing on it. `roll` is full barrel rotations — a value
 * of 1 is a complete inversion, which the car drives through without any
 * special case because it is bound to the deck rather than to gravity.
 * `bank` is how hard the deck leans into its own corner.
 * ======================================================================== */

export const SEGMENTS = [
  { id: 'straight',    name: 'Sky Straight',        w: 8,  turn: [0.0, 0.092],   pitch: [-0.02, 0.02], radius: [1.05, 1.30], nodes: 9,  speed: 1.15, rings: 1.2, risk: 0.35, bank: 0.1 },
  { id: 'highway',     name: 'Elevated Highway',    w: 7,  turn: [0.0, 0.144],   pitch: [-0.016, 0.016], radius: [1.45, 1.80], nodes: 11, speed: 1.22, rings: 1.5, risk: 0.22, bank: 0.2 },
  { id: 'sweeper',     name: 'Banked Sweeper',      w: 11, turn: [0.36, 0.688],pitch: [-0.028, 0.028], radius: [1.0, 1.25],  nodes: 12, speed: 1.02, rings: 1.1, risk: 0.5,  bank: 1.0 },
  { id: 'hairpin',     name: 'Sky Hairpin',         w: 8,  turn: [1.245, 1.802], pitch: [-0.032, 0.024], radius: [0.72, 0.92], nodes: 13, speed: 0.68, rings: 0.9, risk: 0.95, bank: 1.3 },
  { id: 'chicane',     name: 'Chicane',             w: 9,  turn: [0.524, 0.885], pitch: [-0.028, 0.028], radius: [0.78, 0.98], nodes: 10, speed: 0.84, rings: 0.9, risk: 0.75, bank: 0.8, snake: 1 },
  { id: 'esses',       name: 'Sky Esses',           w: 8,  turn: [0.721, 1.245],  pitch: [-0.036, 0.036], radius: [0.80, 1.02], nodes: 14, speed: 0.86, rings: 1.0, risk: 0.85, bank: 1.1, snake: 2 },
  { id: 'canyonRun',   name: 'Canyon Run',          w: 7,  turn: [0.393, 0.852],  pitch: [-0.04, 0.012], radius: [0.55, 0.72], nodes: 11, speed: 0.90, rings: 0.8, risk: 1.0,  bank: 0.9, lowAlt: true },
  { id: 'climb',       name: 'Lift Hill',           w: 7,  turn: [0.0, 0.223],   pitch: [0.172, 0.298],  radius: [0.92, 1.15], nodes: 9,  speed: 0.86, rings: 1.3, risk: 0.5,  bank: 0.2, lift: true },
  { id: 'drop',        name: 'Vertical Drop',       w: 8,  turn: [0.0, 0.197],   pitch: [-0.413, -0.241],radius: [0.92, 1.15], nodes: 8,  speed: 1.40, rings: 1.3, risk: 0.8,  bank: 0.2, drop: true },
  { id: 'camelback',   name: 'Camelback',           w: 7,  turn: [0.066, 0.262], pitch: [-0.119, 0.119], radius: [1.0, 1.25],  nodes: 12, speed: 1.10, rings: 1.4, risk: 0.6,  bank: 0.3, humps: 3 },
  { id: 'spiral',      name: 'Helix',               w: 7,  turn: [1.704, 2.555],  pitch: [-0.063, 0.087],  radius: [0.72, 0.92], nodes: 16, speed: 0.80, rings: 1.4, risk: 0.9,  bank: 1.5, roll: 0.25 },
  { id: 'corkscrew',   name: 'Corkscrew',           w: 6,  turn: [0.786, 1.376],  pitch: [-0.071, 0.103], radius: [0.68, 0.88], nodes: 15, speed: 0.86, rings: 1.6, risk: 1.0,  bank: 1.2, roll: 1.0 },
  { id: 'barrelRoll',  name: 'Barrel Roll',         w: 5,  turn: [0.197, 0.59],  pitch: [-0.04, 0.055], radius: [0.72, 0.92], nodes: 13, speed: 1.0,  rings: 1.5, risk: 0.95, bank: 0.6, roll: 1.0, invert: true },
  { id: 'loop',        name: 'Vertical Loop',       w: 4,  turn: [0.033, 0.197],pitch: [-0.048, 0.055], radius: [0.78, 0.96], nodes: 14, speed: 1.05,rings: 1.8, risk: 1.05, bank: 0.4, roll: 2.0, invert: true },
  { id: 'tunnel',      name: 'Sky Tunnel',          w: 6,  turn: [0.164, 0.459], pitch: [-0.028, 0.028], radius: [0.50, 0.66], nodes: 10, speed: 1.05, rings: 1.0, risk: 0.95, bank: 0.7, tunnel: true },
  { id: 'cloudTunnel', name: 'Cloud Bank Run',      w: 6,  turn: [0.229, 0.59], pitch: [-0.04, 0.048], radius: [0.72, 0.98], nodes: 11, speed: 1.0,  rings: 1.2, risk: 0.7,  bank: 0.9, cloudDense: true },
  { id: 'cityRun',     name: 'City Weave',          w: 7,  turn: [0.459, 0.983],  pitch: [-0.032, 0.032], radius: [0.58, 0.80], nodes: 12, speed: 0.92, rings: 0.9, risk: 1.0,  bank: 1.0, lowAlt: true, urban: true },
  { id: 'towerWeave',  name: 'Tower Weave',         w: 6,  turn: [0.786, 1.376],  pitch: [-0.048, 0.063], radius: [0.60, 0.82], nodes: 13, speed: 0.86, rings: 1.0, risk: 1.10, bank: 1.2, urban: true, snake: 2 },
  { id: 'bridgeSpan',  name: 'Long Span',           w: 6,  turn: [0.033, 0.197],pitch: [-0.024, 0.024], radius: [0.82, 1.02], nodes: 9,  speed: 1.10, rings: 1.1, risk: 0.7,  bank: 0.2, structure: 'bridge' },
  { id: 'gateArray',   name: 'Boost Gate Array',    w: 7,  turn: [0.131, 0.393],  pitch: [-0.04, 0.048], radius: [0.88, 1.12], nodes: 10, speed: 1.0,  rings: 2.2, risk: 0.55, bank: 0.6, gates: true },
  { id: 'islandField', name: 'Floating Islands',    w: 6,  turn: [0.393, 0.917],  pitch: [-0.055, 0.063], radius: [0.75, 1.0],  nodes: 12, speed: 0.95,rings: 1.1, risk: 0.9,  bank: 1.0, islands: true },
  { id: 'stormCell',   name: 'Storm Cell',          w: 4,  turn: [0.459, 0.983],  pitch: [-0.063, 0.071], radius: [0.70, 0.95], nodes: 12, speed: 0.9,  rings: 1.0, risk: 1.15, bank: 1.1, storm: true },
  { id: 'lowPass',     name: 'Low Deck Run',        w: 5,  turn: [0.295, 0.721], pitch: [-0.055, 0.032], radius: [0.62, 0.85], nodes: 11, speed: 1.05,rings: 1.0, risk: 1.1,  bank: 1.0, lowAlt: true, forceLow: true },
  { id: 'highSpeed',   name: 'High Deck Sprint',    w: 6,  turn: [0.0, 0.118],   pitch: [0.008, 0.063],  radius: [1.25, 1.65], nodes: 10, speed: 1.38, rings: 1.4, risk: 0.32, bank: 0.15, forceHigh: true },
  { id: 'splitRoute',  name: 'Deck Split',          w: 6,  turn: [0.197, 0.59],  pitch: [-0.04, 0.048], radius: [1.10, 1.45], nodes: 10, speed: 1.0,  rings: 1.2, risk: 0.7,  bank: 0.7, split: true },
  { id: 'shortcut',    name: 'High-Risk Shortcut',  w: 3,  turn: [0.59, 1.179],  pitch: [-0.079, 0.055], radius: [0.44, 0.60], nodes: 9,  speed: 1.1,  rings: 1.3, risk: 1.4,  bank: 1.3, shortcut: true },
  { id: 'debrisField', name: 'Debris Field',        w: 4,  turn: [0.262, 0.655],  pitch: [-0.048, 0.048], radius: [0.80, 1.05], nodes: 11, speed: 0.95, rings: 0.8, risk: 1.25, bank: 0.8 },
];
export const SEGMENTS_BY_ID = Object.fromEntries(SEGMENTS.map((s) => [s.id, s]));

/* ===========================================================================
 * SPECIAL POWERS  (NUM 1 .. NUM 5)
 * ------------------------------------------------------------------------
 * The same five powers on the same five keys with the same cooldowns and
 * durations they have always had. What each one does to a car is what has
 * changed, not when you reach for it.
 * ======================================================================== */

export const POWERS = [
  {
    id: 'maglock', slot: 1, name: 'MAG-LOCK', short: 'MAG', icon: 'maglock',
    desc: 'Energises the deck plates under the car. Gravity stops pulling you off the outside of a corner, hard direction changes stop costing speed and the road ahead lights up. The recovery button when a line has gone wrong.',
    cooldown: 20, duration: 7.0, color: 0xff2233,
  },
  {
    id: 'turbo', slot: 2, name: 'TURBO SPEED', short: 'TRB', icon: 'turbo',
    desc: 'Dumps the reserve into the nitrous stage. Extreme acceleration and a raised speed ceiling, at the cost of steering authority — it will take you to 500 km/h and it will not help you turn there.',
    cooldown: 25, duration: 6.0, color: 0xff8a3a,
  },
  {
    id: 'maneuver', slot: 3, name: 'DRIFT TRIM', short: 'DFT', icon: 'drift',
    desc: 'Competition trim: near-instant steering response, far higher grip and slide limits, and the road seems to slow down while you thread it.',
    cooldown: 30, duration: 5.0, color: 0xffd34a,
  },
  {
    id: 'shield', slot: 4, name: 'IMPACT SHIELD', short: 'SHD', icon: 'shield',
    desc: 'Projects a hardened collision envelope around the chassis. Barriers, debris and rival contact are absorbed instead of damaging the car.',
    cooldown: 40, duration: 8.0, color: 0xffa38f,
  },
  {
    id: 'phase', slot: 5, name: 'PHASE SHIFT', short: 'PHS', icon: 'phase',
    desc: 'Desynchronises the chassis so it passes cleanly through traffic and debris instead of hitting it.',
    cooldown: 45, duration: 5.0, color: 0xb478ff,
  },
];
export const POWERS_BY_ID = Object.fromEntries(POWERS.map((p) => [p.id, p]));

/* ===========================================================================
 * DIFFICULTY
 * ------------------------------------------------------------------------
 * Difficulty changes *behaviour*, not just rival top speed: traffic density,
 * road complexity, recovery windows, weather severity and traffic all move.
 * HARD is the shipping default.
 *
 * PACK SIZE is one of those behaviours. It is a per-difficulty number — thirty
 * on Hard — and the count climbs with the setting rather than with nothing at
 * all. `COMBAT.minEnemies` is the fallback for a caller that has no difficulty
 * to hand; the director prefers this.
 * ======================================================================== */

export const DIFFICULTIES = {
  normal: {
    name: 'NORMAL', order: 0, desc: 'Forgiving lines, patient rivals, generous recovery.',
    aiSkill: 0.52, aiAggression: 0.30, aiSpeed: 0.86, aiMistake: 0.22, aiPowerUse: 0.3, aiRubberband: 0.5,
    trafficDensity: 0.5, routeComplexity: 0.4, weatherSeverity: 0.5,
    turbulence: 0.5, damageScale: 0.6, recoveryWindow: 2.2, rewardMult: 1.0, aiCount: 5, timeBonus: 1.35,
    pack: 16, gripBonus: 1.10,
    steerAssist: 1.00,
  },
  hard: {
    name: 'HARD', order: 1, desc: 'Rivals defend position and the road stops being polite.',
    aiSkill: 0.66, aiAggression: 0.48, aiSpeed: 0.93, aiMistake: 0.14, aiPowerUse: 0.5, aiRubberband: 0.42,
    trafficDensity: 0.72, routeComplexity: 0.62, weatherSeverity: 0.72,
    turbulence: 0.72, damageScale: 0.8, recoveryWindow: 1.8, rewardMult: 1.35, aiCount: 6, timeBonus: 1.18,
    pack: 30, gripBonus: 1.0,
    steerAssist: 0.86,
  },
  elite: {
    name: 'ELITE', order: 2, desc: 'The championship standard. Intelligent rivals, dense road, real consequences.',
    aiSkill: 0.79, aiAggression: 0.62, aiSpeed: 1.0, aiMistake: 0.08, aiPowerUse: 0.7, aiRubberband: 0.34,
    trafficDensity: 0.95, routeComplexity: 0.82, weatherSeverity: 0.9,
    turbulence: 0.9, damageScale: 1.0, recoveryWindow: 1.5, rewardMult: 1.75, aiCount: 7, timeBonus: 1.0,
    pack: 46, gripBonus: 0.96,
    steerAssist: 0.70,
  },
  master: {
    name: 'MASTER', order: 3, desc: 'Rivals read your line and close the door before you commit to it.',
    aiSkill: 0.89, aiAggression: 0.76, aiSpeed: 1.06, aiMistake: 0.04, aiPowerUse: 0.85, aiRubberband: 0.24,
    trafficDensity: 1.15, routeComplexity: 0.94, weatherSeverity: 1.05,
    turbulence: 1.05, damageScale: 1.25, recoveryWindow: 1.2, rewardMult: 2.3, aiCount: 7, timeBonus: 0.9,
    pack: 64, gripBonus: 0.92,
    steerAssist: 0.60,
  },
  legendary: {
    name: 'LEGENDARY', order: 4, desc: 'No mistakes, no mercy, no clean deck. Very few drivers finish.',
    aiSkill: 0.97, aiAggression: 0.92, aiSpeed: 1.12, aiMistake: 0.015, aiPowerUse: 1.0, aiRubberband: 0.16,
    trafficDensity: 1.35, routeComplexity: 1.0, weatherSeverity: 1.2,
    turbulence: 1.2, damageScale: 1.5, recoveryWindow: 0.95, rewardMult: 3.2, aiCount: 7, timeBonus: 0.82,
    pack: 84, gripBonus: 0.88,
    steerAssist: 0.52,
  },
};
export const DIFFICULTY_ORDER = ['normal', 'hard', 'elite', 'master', 'legendary'];

/**
 * How many hostile cars a pursuit fields.
 *
 * The pursuit director and the Story briefing card both need this number, and
 * a briefing that promises thirty while the director drives fifty is worse
 * than no briefing at all — so both call this rather than each doing the
 * arithmetic.
 *
 * @param diff    a DIFFICULTIES key, or the preset object itself
 * @param pressure a Story chapter's pressure multiplier; 1 everywhere else
 * @returns {{min: number, max: number}} the floor the road is topped back up
 *   to, and the ceiling waves may grow it to
 */
export function packSize(diff, pressure = 1) {
  const d = typeof diff === 'string' ? DIFFICULTIES[diff] : diff;
  const base = d?.pack ?? COMBAT.minEnemies;
  const push = 1 + (pressure - 1) * COMBAT.pressureCount;
  const min = Math.max(1, Math.min(COMBAT.hardCap, Math.round(base * push)));
  const max = Math.max(min, Math.min(COMBAT.hardCap, Math.round(base * COMBAT.headroom * push)));
  return { min, max };
}

/* ===========================================================================
 * GAME MODES
 * ------------------------------------------------------------------------
 * Eleven of them, and they are genuinely different shapes rather than the same
 * race with a different number attached: an endless run, a story, a race, a
 * championship, a knockout, a stunt board, a survival clock, a time attack, a
 * pursuit, a top-speed run and a free roam.
 * ======================================================================== */

/* ===========================================================================
 * WIN GOALS
 * ------------------------------------------------------------------------
 * Every mode states what winning IS, as a list of measurable targets, and the
 * HUD ticks them off live. A mode without one of these is a mode you play
 * until you die and then find out how you did — which is fine for a score
 * attack and useless for everything else.
 *
 * Each goal is:
 *   metric   a key the game can read a live number from (see Game._goalValue)
 *   target   the number that satisfies it
 *   cmp      'gte' (reach it) or 'lte' (stay under it) — default 'gte'
 *   label    what the player is being asked to do, in the imperative
 *   unit     how to format the pair: 'km' | 'n' | 'kmh' | 's' | 'pos' | 'x'
 *   win      true if clearing this one clears the RUN; goals without it are
 *            targets worth hitting on the way
 *
 * The numbers are the mode's own difficulty curve and are deliberately
 * reachable: a goal nobody clears is a decoration, not a target.
 * ======================================================================== */
const G = (metric, target, label, unit = 'n', opts = {}) =>
  ({ metric, target, label, unit, cmp: opts.cmp || 'gte', win: !!opts.win });

export const MODES = {
  endless: {
    id: 'endless', name: 'ENDLESS SKY RUN', tag: 'DEFAULT',
    goals: [
      G('distance', 8000, 'Cover 8 km without falling', 'km'),
      G('checkpoints', 12, 'Clear 12 checkpoints', 'n'),
      G('rings', 20, 'Drive through 20 boost gates', 'n'),
      G('maxCombo', 5, 'Hold a x5 multiplier', 'x'),
      G('distance', 25000, 'REACH 25 KM — the run is cleared', 'km', { win: true }),
    ],
    desc: 'An infinite procedurally generated rollercoaster road that escalates for as long as you stay on it. New corners, new drops, new inversions and a new landscape underneath, every single launch. Distance and score are everything.',
    hasLaps: false, hasRivals: true, hasTimer: false, escalates: true, failOnDamage: true, primary: 'distance',
    objectives: [
      'Stay on the deck — the drop off either rail is the run',
      'Chain checkpoints and boost gates to hold the multiplier',
      'The road gets tighter, faster and more inverted the further you get',
      'Nitrous regenerates; the chassis does not',
    ],
    gameOver: [
      'Chassis destroyed',
      'Going over a rail — the chassis breaks up on the way down',
      'Engine overheat — 15 seconds above 425 km/h',
      'Head-on impact with a barrier or a structure',
      'Running into traffic — what matters is the closing speed, not yours',
    ],
  },
  story: {
    id: 'story', name: 'STORY MODE', tag: 'NEW',
    goals: [
      G('phase', 5, 'Clear all five chapter phases', 'n', { win: true }),
      G('kills', 18, 'Wreck 18 hostiles', 'n'),
      G('damageTaken', 60, 'Take under 60 damage', 'n', { cmp: 'lte' }),
    ],
    desc: 'Fifteen chapters in three acts, driven in order. Each one is a full sortie — a transit, a first contact, a skill phase and a hold — of about half an hour, over a venue and a weather system chosen for the chapter rather than drawn at random. Objectives are briefed before you launch and advance one phase at a time on the HUD.',
    hasLaps: false, hasRivals: false, hasTimer: false, escalates: true, failOnDamage: true,
    combat: true, noRings: false, story: true, primary: 'kills',
    mandatory: ['kills'],
    objectives: [
      'Drive the chapter phases in order — each one unlocks the next',
      'The phase objective and its progress are always on the HUD',
      'Hold a target lock before launching; guided rounds need it',
      'Clearing the last phase clears the chapter and unlocks the next',
    ],
    gameOver: [
      'Chassis destroyed by enemy fire',
      'Falling off the road, or a head-on with a structure',
      'Engine overheat — 15 seconds above 425 km/h',
      'Stopped dead on the deck under fire',
    ],
  },
  quick: {
    id: 'quick', name: 'QUICK RACE', tag: null,
    goals: [
      G('laps', 2, 'Complete both laps', 'n'),
      G('position', 3, 'Finish on the podium', 'pos', { cmp: 'lte' }),
      G('position', 1, 'WIN THE RACE', 'pos', { cmp: 'lte', win: true }),
      G('collisions', 3, 'Finish with under 3 contacts', 'n', { cmp: 'lte' }),
    ],
    objectives: [
      'Two laps of a road nobody — including the rivals — has driven before',
      'The grid learns the corners at the same rate you do',
      'Slipstream down the straights; the pack runs close',
      'A clean race beats a fast one you have to recover from',
    ],
    gameOver: [
      'Chassis destroyed',
      'Going over a rail — the chassis breaks up on the way down',
      'Engine overheat — 15 seconds above 425 km/h',
      'Running into traffic — what matters is the closing speed, not yours',
    ],
    desc: 'One standalone race against a full grid over a freshly generated road. Two laps of a circuit nobody has ever driven before, including the rivals. Finish as high up the order as you can.',
    hasLaps: true, laps: 2, hasRivals: true, hasTimer: false, escalates: false, failOnDamage: true, primary: 'position',
  },
  championship: {
    id: 'championship', name: 'CHAMPIONSHIP', tag: null,
    goals: [
      G('laps', 2, 'Complete both laps', 'n'),
      G('position', 3, 'Meet the round target — top 3', 'pos', { cmp: 'lte', win: true }),
      G('position', 1, 'Take the round win', 'pos', { cmp: 'lte' }),
      G('overtakes', 4, 'Make 4 overtakes', 'n'),
    ],
    objectives: [
      'Nine rounds, each with its own venue, weather and grid',
      'Meet the round target to unlock the next one',
      'Points carry; a bad round is recoverable, a retirement is not',
      'The venue changes every round — so does what the road does to you',
    ],
    gameOver: [
      'Chassis destroyed — the round is lost, not the championship',
      'Going over a rail — the chassis breaks up on the way down',
      'Engine overheat — 15 seconds above 425 km/h',
      'Finishing outside the round target',
    ],
    desc: 'Nine rounds across the whole circuit, each with its own venue, weather, grid and target finish. Beat the round to unlock the next.',
    hasLaps: true, laps: 2, hasRivals: true, hasTimer: false, escalates: false, failOnDamage: true, primary: 'position',
  },
  elimination: {
    id: 'elimination', name: 'ELIMINATION', tag: 'NEW',
    goals: [
      G('survivedKnockouts', 3, 'Survive 3 knockouts', 'n'),
      G('position', 3, 'Hold a top-3 place', 'pos', { cmp: 'lte' }),
      G('rivalsLeft', 0, 'OUTLAST THE WHOLE GRID', 'n', { cmp: 'lte', win: true }),
    ],
    desc: 'Every thirty seconds the car at the back of the field is out. Then the clock resets and it happens again. There is no finish line — there is only not being last when the horn goes.',
    hasLaps: false, hasRivals: true, hasTimer: true, startTime: 30, escalates: true, failOnDamage: true,
    elimination: true, eliminationInterval: 30, primary: 'position',
    objectives: [
      'Do not be last when the horn sounds',
      'The interval resets after every knockout — it does not get longer',
      'The field shrinks; the road does not get easier',
      'Outlast every rival on the grid to clear it',
    ],
    gameOver: [
      'Eliminated at the back of the field',
      'Chassis destroyed, or a fall from the road',
      'Engine overheat — 15 seconds above 425 km/h',
    ],
  },
  stunt: {
    id: 'stunt', name: 'STUNT RUN', tag: 'NEW',
    goals: [
      G('stunts', 15, 'Land 15 stunts', 'n'),
      G('airTime', 20, 'Bank 20 seconds of air', 's'),
      G('drifts', 8, 'Hold 8 drifts', 'n'),
      G('maxCombo', 8, 'Reach a x8 multiplier', 'x'),
      G('score', 150000, 'SCORE 150 000', 'n', { win: true }),
    ],
    desc: 'No rivals and no finish line — just the road and a scoreboard. Inversions, corkscrews, air time, held drifts and passes close enough to take paint all feed one multiplier, and touching anything at all resets it.',
    hasLaps: false, hasRivals: false, hasTimer: false, escalates: true, failOnDamage: true,
    stunt: true, primary: 'stunts',
    mandatory: ['stunts'],
    objectives: [
      'Score inversions, air time, held drifts and near misses',
      'Everything feeds one multiplier — contact resets it to x1',
      'A stunt is only banked once you land clean',
      'The road escalates: more to hit, and more to hit it with',
    ],
    gameOver: [
      'Chassis destroyed',
      'Going over a rail — the chassis breaks up on the way down',
      'Engine overheat — 15 seconds above 425 km/h',
    ],
  },
  survival: {
    id: 'survival', name: 'SURVIVAL', tag: null,
    goals: [
      G('time', 120, 'Survive two minutes', 's'),
      G('time', 300, 'Survive five minutes', 's'),
      G('distance', 15000, 'Cover 15 km while it closes in', 'km'),
      G('time', 600, 'SURVIVE TEN MINUTES', 's', { win: true }),
    ],
    objectives: [
      'Stay alive — that is the entire scoreboard',
      'The deck narrows, the weather worsens and the rivals get braver',
      'Nothing you clear makes the next minute easier',
      'Every minute survived is worth more than the one before it',
    ],
    gameOver: [
      'Chassis destroyed',
      'Going over a rail — the chassis breaks up on the way down',
      'Engine overheat — 15 seconds above 425 km/h',
      'Running into traffic — what matters is the closing speed, not yours',
    ],
    desc: 'The road closes in around you. Deck width, traffic, weather and rival pressure climb until the car gives out.',
    hasLaps: false, hasRivals: true, hasTimer: false, escalates: true, aggressive: true, failOnDamage: true, primary: 'time',
  },
  timeattack: {
    id: 'timeattack', name: 'TIME ATTACK', tag: null,
    goals: [
      G('checkpoints', 15, 'Bank 15 checkpoints', 'n'),
      G('perfectCheckpoints', 8, 'Take 8 gates dead centre', 'n'),
      G('checkpoints', 40, 'REACH 40 CHECKPOINTS', 'n', { win: true }),
    ],
    objectives: [
      'Every checkpoint buys seconds; the clock never stops',
      'Dead centre through a gate is worth more time than clipping it',
      'A missed gate costs the time it would have paid',
      'The road escalates while the clock keeps counting',
    ],
    gameOver: [
      'The clock reaching zero',
      'Chassis destroyed, or a fall from the road',
      'Engine overheat — 15 seconds above 425 km/h',
    ],
    desc: 'A countdown you extend by hitting checkpoints. Every gate buys seconds, every mistake costs them.',
    hasLaps: false, hasRivals: false, hasTimer: true, startTime: 45, escalates: true, failOnDamage: true, primary: 'checkpoints',
  },
  pursuit: {
    id: 'pursuit', name: 'ENDLESS PURSUIT', tag: null,
    goals: [
      G('kills', 10, 'Wreck 10 hostiles', 'n'),
      G('cleanKills', 5, 'Take 5 without being hit back', 'n'),
      G('time', 240, 'Hold the road for four minutes', 's'),
      G('kills', 40, 'WRECK 40 HOSTILES', 'n', { win: true }),
    ],
    desc: 'Open road and a hostile pack. Bolt cannons, rail slugs, seeker rockets, cluster charges and heavy rockets, with unlimited ammunition. Enemy waves get faster, sharper and better organised the longer you last.',
    hasLaps: false, hasRivals: false, hasTimer: false, escalates: true, failOnDamage: true,
    combat: true, noRings: true, primary: 'kills',
    mandatory: ['kills'],
    objectives: [
      'Wreck hostile cars — every kill escalates the next wave',
      'Hold a target lock before launching; guided rounds need it',
      'Stay alive: your chassis does not repair between waves',
      'Waves grow in size, accuracy and formation discipline',
    ],
    gameOver: [
      'Chassis destroyed by enemy fire',
      'Falling off the road, or a head-on with a structure',
      'Engine overheat — 15 seconds above 425 km/h',
      'Stopped dead on the deck under fire',
      'Leaving the pursuit corridor for more than 20 seconds',
    ],
  },
  topspeed: {
    id: 'topspeed', name: 'TOP SPEED RUN', tag: null,
    goals: [
      G('topSpeedKmh', 425, 'Touch 425 km/h', 'kmh'),
      G('speedTime', 60, 'Hold 300+ km/h for a minute', 's'),
      G('rolls', 2, 'Complete 2 inversions', 'n'),
      G('loops', 1, 'Complete a loop', 'n'),
      G('position', 1, 'RUN DOWN THE PACK', 'pos', { cmp: 'lte', win: true }),
    ],
    desc: 'A hostile top-speed run. The same full weapon set as Pursuit, but the pack is the enemy — it starts ahead of you and holds 445 km/h. Dry you lose ground, on nitrous you hold station, and only nitrous and Turbo together will take you past them.',
    hasLaps: false, hasRivals: true, hasTimer: false, escalates: true, failOnDamage: true,
    combat: true, speedFocus: true, primary: 'distance',
    // Stunt work is not optional here — these are dealt before the random draw.
    mandatory: ['rolls', 'loops', 'drifts', 'speedhold'],
    objectives: [
      'Hold 300 km/h or above — speed is scored every second',
      'Complete the mandatory stunt set: inversions, loops and held drifts',
      'Run the pack down — it starts 1.4-2.2 km ahead and holds 445 km/h',
      'Wreck pursuers that close inside gun range',
    ],
    gameOver: [
      'Chassis destroyed by enemy fire',
      'Falling off the road, or a head-on with a structure',
      'Engine overheat — 15 seconds above 425 km/h',
      'Dropping below 80 km/h for more than 12 seconds',
      'Falling 4.6 km behind the lead car for more than 15 seconds',
    ],
  },
  free: {
    id: 'free', name: 'FREE ROAM', tag: null,
    goals: [
      G('distance', 5000, 'Explore 5 km of road', 'km'),
      G('topSpeedKmh', 400, 'See 400 km/h', 'kmh'),
      G('rolls', 1, 'Survive an inversion', 'n'),
      G('jumps', 5, 'Land 5 jumps', 'n'),
    ],
    objectives: [
      'No timer, no rivals, no failure state — the road and the car',
      'Learn what an inversion feels like at four hundred',
      'Find the ramps; they are the best part of any venue',
      'Nothing here is scored, and nothing here can end the run',
    ],
    gameOver: [
      'Nothing. Free Roam has no failure state — the chassis repairs, the',
      'engine will not cook, and going over a rail puts you back on the deck.',
    ],
    desc: 'No timer, no rivals, no failure state. Explore the generated venue, learn a car, learn what an inversion feels like at four hundred.',
    hasLaps: false, hasRivals: false, hasTimer: false, escalates: false, failOnDamage: false, primary: 'distance',
  },
};
export const MODE_ORDER = [
  'endless', 'story', 'quick', 'championship', 'elimination', 'stunt',
  'survival', 'timeattack', 'pursuit', 'topspeed', 'free',
];

/* ===========================================================================
 * WEAPONS
 * ------------------------------------------------------------------------
 * Every car carries the full set with unlimited ammunition — the limit is the
 * reload timer, not a magazine. `guided` rounds need a target lock before they
 * will launch; unguided ones fly the pipper.
 *
 * REACH is at car scale. The pack runs a kilometre or two up the road, not
 * fifty, so a gun ladder of 2-4 km and a heavy ladder of 5-9 km is the whole
 * fight rather than a rounding error in it. `range` is the distance the round
 * is credited to cross and `life` is derived from it against the muzzle
 * velocity, so the two can never disagree.
 *
 * ACCURACY. The hit test is a swept segment rather than a point sample: a bolt
 * covering thirty metres in a frame can no longer step straight over the car
 * it was aimed at.
 * ======================================================================== */

export const WEAPONS = [
  /* ---- guns ---- */
  {
    id: 'gun', name: 'Bolt Cannon', short: 'BLT', icon: 'gun', heavy: false,
    damage: 20, speed: 900, life: 3.2, cooldown: 0.075, spread: 0.005,
    guided: false, radius: 7, color: 0xfff0a8, tracer: true, barrels: 2,
    range: 2800,
    desc: '25 mm bolt cannon. 2.8 km. Balanced rate and punch.',
  },
  {
    id: 'minigun', name: 'Spitfire Repeater', short: 'SPT', icon: 'gun', heavy: false,
    damage: 9, speed: 820, life: 2.6, cooldown: 0.030, spread: 0.010,
    guided: false, radius: 6, color: 0xffd070, tracer: true, barrels: 2,
    range: 2100,
    desc: 'Rotary repeater. 2.1 km. Enormous rate, wide cone, low damage per round.',
  },
  {
    id: 'heavygun', name: 'Rail Slug', short: 'RAI', icon: 'gun', heavy: false,
    damage: 58, speed: 1250, life: 3.2, cooldown: 0.24, spread: 0.0022,
    guided: false, radius: 9, color: 0xffa03c, tracer: true, barrels: 1,
    range: 4000,
    desc: '40 mm rail slug. 4.0 km. Slow, tight, and it hurts.',
  },
  {
    id: 'plasma', name: 'Plasma Repeater', short: 'PLS', icon: 'gun', heavy: false,
    damage: 34, speed: 1600, life: 2.2, cooldown: 0.13, spread: 0.0011,
    guided: false, radius: 8, color: 0x7ff0ff, tracer: true, barrels: 2,
    range: 3400,
    desc: 'Charged bolts. 3.4 km, and almost no lead required at this velocity.',
  },
  /* ---- heavy weapons ----------------------------------------------------
   * A RANGE LADDER: 5 / 6.5 / 7.5 / 9 km. `range` is the launch authority and
   * it is what the lock gate in combat.js measures against before it will let
   * the weapon off the rail. Damage and blast are decisive — a hit from any of
   * these ends a hostile car — because at this reload a heavy is a committed
   * decision rather than chip damage. Hostile-launched rounds are scaled back
   * by `COMBAT.enemyWeaponScale`.
   * -------------------------------------------------------------------- */
  {
    id: 'missile', name: 'Seeker Rocket', short: 'SKR', icon: 'missile', heavy: true,
    damage: 364, speed: 620, life: 10.0, cooldown: 1.5, spread: 0,
    guided: true, turnRate: 3.4, radius: 16, blast: 120, color: 0xff9a4a,
    range: 5000, precision: 0.80,
    desc: 'Heat-seeking rocket. 5.0 km. Needs a lock.',
  },
  {
    id: 'laser', name: 'Lance Beam', short: 'LNC', icon: 'missile', heavy: true,
    damage: 532, speed: 980, life: 11.0, cooldown: 2.6, spread: 0,
    guided: true, turnRate: 6.2, radius: 15, blast: 110, color: 0x66e8ff, beam: true,
    range: 9000, precision: 1.00,
    desc: 'Beam-riding lance. 9.0 km, laser-guided precision.',
  },
  {
    id: 'grenade', name: 'Cluster Charge', short: 'CLU', icon: 'missile', heavy: true,
    damage: 434, speed: 480, life: 15.0, cooldown: 1.9, spread: 0.012,
    guided: true, turnRate: 2.2, radius: 22, blast: 210, color: 0x9dff6a,
    range: 6500, precision: 0.62,
    desc: 'Guided cluster charge. 6.5 km, widest blast on the rack.',
  },
  {
    id: 'rpg', name: 'Heavy Rocket', short: 'HVR', icon: 'missile', heavy: true,
    damage: 644, speed: 700, life: 12.0, cooldown: 2.8, spread: 0.004,
    guided: true, turnRate: 2.8, radius: 19, blast: 175, color: 0xff5a3c, smoke: true,
    range: 7500, precision: 0.72,
    desc: 'Heavy guided rocket. 7.5 km, enormous damage.',
  },
];
export const WEAPONS_BY_ID = Object.fromEntries(WEAPONS.map((w) => [w.id, w]));
/** The order the heavy-weapon selector cycles through. */
export const HEAVY_ORDER = ['missile', 'laser', 'grenade', 'rpg'];
/** The order the gun selector cycles through. */
export const GUN_ORDER = ['gun', 'minigun', 'heavygun', 'plasma'];

export const COMBAT = {
  /* ---- targeting --------------------------------------------------------
   * The seeker is deliberately generous. The road bends, so a target three
   * hundred metres ahead can be forty degrees off the nose while still being
   * directly in front of you along the deck — and a lock you cannot hold is a
   * weapon you cannot use. The cone is wide, and once acquired the lock is
   * *sticky*: it keeps tracking through a much wider cone than it needed to
   * acquire, so a hairpin no longer throws it.
   * -------------------------------------------------------------------- */
  lockConeDeg: 44,             // half-angle to ACQUIRE a lock
  lockHoldDeg: 72,             // half-angle to KEEP one — hysteresis
  lockRange: 9600,             // m — furthest a lock will hold
  lockTime: 0.55,              // s of continuous tracking to acquire
  lockDecay: 0.8,              // how fast a broken lock bleeds away
  /* ---- gunnery ---- */
  gunAssist: 0.94,             // how far the burst is bent toward the solution
  gunAssistDeg: 26,            // half-angle in which the assist applies at all
  /** Furthest the pipper will take a gun solution. Follows the belt's reach. */
  gunRange: 2600,
  enemyHealth: 100,
  playerHitFlash: 0.35,
  waveInterval: 26,            // s between reinforcement waves
  /* ---- hostile weapon scaling -------------------------------------------
   * The WEAPONS table is the PLAYER's rack. Hostiles fire from the same table,
   * and a pack of thirty cars each throwing a 644-damage rocket at a 100-chassis
   * chassis is not a fight, it is a coin flip on the first contact. Rounds NOT
   * launched by the player are scaled by this on the way in.
   * -------------------------------------------------------------------- */
  enemyWeaponScale: 0.14,
  /** Hostile splash reach, as a fraction of the round's rated blast. */
  enemyBlastScale: 0.30,
  /* ---- pack size ---- */
  minEnemies: 46,
  headroom: 1.3,
  hardCap: 120,
  pressureCount: 0.5,
  /* ---- drawing a big pack -----------------------------------------------
   * The simulation is cheap: a hostile is a few dozen scalars advanced in path
   * space. The MESH is not. Beyond this range the visual is switched off
   * entirely while the car keeps driving, keeps shooting and keeps showing on
   * the radar. The count on the HUD is the real count; the draw budget is not.
   * -------------------------------------------------------------------- */
  enemyDrawRange: 4200,        // m — beyond this a hostile is simulated, not drawn
  enemyDrawBudget: 28,         // hard cap on hostile meshes drawn at once
  /* ---- keeping the pack a pack -------------------------------------------
   * The formation lays out where they START; this is what stops them ending up
   * in the same cubic metre. Every hostile is chasing the same car, so without
   * a separation term the whole pack converges on the player's offsets and
   * arrives as one point. The band is matched to the formation's own `lane`
   * spacing, so separation holds the line the formation drew rather than
   * pulling it wider than it was laid out.
   * -------------------------------------------------------------------- */
  formationRanks: 6,
  formationStack: 42,          // m of vertical stacking between blocks
  spreadMin: 26,               // m — closer than this and they push apart
  spreadMax: 130,              // m — past this a neighbour is not a neighbour
  spreadForce: 2.2,            // how hard the push is, in offset metres/second
  spreadSamples: 14,           // peers each car checks per frame
  /** Seconds after a kill before that slot is refilled. */
  respawnDelay: 3.5,
  /* ---- approach geometry ------------------------------------------------
   * Hostiles ALWAYS arrive ahead of the player, never behind, and always
   * between `spawnAheadMin` and `spawnAheadMax` along the road. Being bounced
   * from behind before you have built any speed is not a hard merge, it is a
   * coin flip you lose.
   *
   * The OPENING wave is placed at exactly `spawnAheadMin` — the whole pack on
   * one front, so the player can see what they are driving into.
   * Reinforcements draw from the full window.
   * -------------------------------------------------------------------- */
  approach: { head: 0.34, side: 0.26, diagonal: 0.24, vertical: 0.16 },
  spawnAheadMin: 1400,         // m — closest a hostile may ever appear
  spawnAheadMax: 2200,         // m — furthest
  /* ---- the settle-in window ---- */
  engageDelay: 22,             // s of held fire at the start of a run
  /** Pursuit is this fraction of normal while the hold is running. */
  engageHoldPursuit: 0.35,
  /** Hard ceiling on where a hostile may be placed along the road. */
  spawnAheadCeil: 3000,
  /* ---- TOP SPEED RUN: being out-run ---------------------------------------
   * The pack spawns AHEAD — that is the premise of the mode — so the gap that
   * counts as losing has to be measured from where the game itself puts them.
   * `outrunGap` is DERIVED rather than written down: whatever the spawn
   * envelope becomes, the fail distance stays clear of it by `outrunMargin`.
   * -------------------------------------------------------------------- */
  outrunMargin: 1600,          // m clear of the furthest legal spawn
  outrunGrace: 20,             // s before the rule arms at all
  outrunTime: 15,              // s beyond the gap before the run ends
  outrunClear: 0.72,           // fraction of the gap that clears the warning
  /** The gap, in metres, at which the pack has genuinely out-run you. */
  get outrunGap() { return this.spawnAheadCeil + this.outrunMargin; },
  /* ---- TOP SPEED RUN: the pace of the pack --------------------------------
   * The pack is capped at the player's NITROUS ceiling. That turns the speed
   * ladder into the gameplay of the mode: dry you lose ground, on nitrous you
   * hold station, and on nitrous AND Turbo together — the only route to 500 —
   * you close. Slower cars stay slower; this is a ceiling on the leader, not a
   * speed everyone is given.
   * -------------------------------------------------------------------- */
  paceKmh: 445,
  /* ---- resupply ----------------------------------------------------------
   * A chassis that only ever goes down turns a long run into a countdown you
   * cannot influence. A repair pod is the one lever the player has over that,
   * and it is deliberately not generous: kill `podStreak` hostiles and one is
   * released, otherwise one comes anyway every `podInterval` seconds. Either
   * way it drops ahead on the deck and lives for `podLife`.
   * -------------------------------------------------------------------- */
  podStreak: 4,                // kills that release one
  podInterval: 115,            // s — one arrives anyway on this cadence
  podLife: 30,                 // s the pod stays on the deck before it is gone
  podHeal: 34,                 // chassis points restored, as a percentage
  podAhead: 700,               // m ahead of the player it materialises
  podRadius: 26,               // m — how close you have to drive to take it
  podWarn: 10,                 // s left at which the HUD starts counting down
  /** Enemy liveries — the recolours the same four bodies are issued in. */
  liveries: [
    0x2fd96b, 0x3aa0ff, 0xff5fb0, 0xffd63a, 0xff8a26, 0x1b1d22,
    0x9b5cff, 0x00d6c4, 0xd63a3a, 0xc9d2dc,
  ],
};

/* ===========================================================================
 * STORY MODE
 * ------------------------------------------------------------------------
 * Fifteen chapters, in three acts, driven in order. This is the only mode with
 * a fixed shape: every other mode is a generator with a scoreboard attached,
 * and none of them can build a run that ESCALATES — that opens quietly, turns,
 * and finishes somewhere you did not expect to be.
 *
 * HOW A CHAPTER IS BUILT
 *
 * A chapter is a list of PHASES driven back to back without a loading screen.
 * Each phase is one measurable goal against the same `metrics` object every
 * other mode already fills in, so nothing here needs a bespoke tracker:
 *
 *   kills       hostiles wrecked            time      seconds survived
 *   distance    metres driven               speedTime seconds held above 300
 *   stunts      stunts banked               rolls     full inversions driven
 *   turns       hard corners taken flat     loops     vertical loops cleared
 *   nearMisses  close passes                topKmh    highest speed reached
 *   drifts      held drifts banked          airTime   seconds off the deck
 *
 * Phase goals are CUMULATIVE within a chapter — a phase that asks for 40 kills
 * after one that asked for 25 wants 40 total, not 65 more — because that is
 * what the HUD can honestly show as one bar filling.
 *
 * LENGTH. The brief is 25-30 minutes per chapter and the numbers are sized for
 * it rather than guessed. `estMinutes` records the intent so the menu can state
 * it and so anyone retuning the numbers can see what they were aimed at.
 *
 * DIFFICULTY comes from three places and all three climb across the fifteen:
 * the difficulty preset, the venue (Green Valley is forgiving, Dense Ice
 * Mountains is not), and `pressure` — a multiplier on the pack floor applied at
 * `COMBAT.pressureCount` strength. See `packSize`.
 * ======================================================================== */

/** One phase of a chapter. `text` is what the HUD shows while it is live. */
const P = (id, text, metric, value, hint = '') => ({ id, text, metric, value, hint });

export const STORY = [
  /* ================= ACT I — THE VALLEY ==================================
   * Learning the car and the circuit, over the friendliest road on it. The
   * threat is real from the first chapter but the deck is wide, the weather is
   * clear and the ground is a long way down.
   * =================================================================== */
  {
    id: 1, act: 1, actName: 'THE VALLEY', name: 'FIRST LIGHT',
    biome: 'valley', weather: 'sunrise', time: 'sunrise', diff: 'normal',
    pressure: 0.55, reward: 2400, estMinutes: 26,
    tagline: 'A convoy that stopped answering.',
    situation: 'Valley Control lost the dawn convoy ninety minutes ago somewhere on the eastern span, out over the channel beds. You are the nearest car on the network. Go and find out what happened to it.',
    intel: 'Expect nothing. That is what the last three runs expected.',
    orders: 'Drive the eastern span, hold the road when it turns, and come home.',
    phases: [
      P(1, 'Drive the eastern span and make contact', 'distance', 14000,
        'The car drives itself. The span runs east — follow the deck.'),
      P(2, 'Engage the hostiles that find you', 'kills', 18,
        'Left mouse is the guns. Right mouse launches, and needs a lock first.'),
      P(3, 'Hold the span for four minutes', 'time', 600,
        'They will keep coming. Keep your chassis.'),
      P(4, 'Break the first pack — 45 confirmed', 'kills', 45,
        'Use the rockets. At this reach you can kill before they are alongside.'),
      P(5, 'Clear the span — 70 confirmed', 'kills', 70,
        'Finish it. Nothing hostile leaves the beds.'),
    ],
  },
  {
    id: 2, act: 1, actName: 'THE VALLEY', name: 'THE TERRACES',
    biome: 'valley', weather: 'overcast', time: 'morning', diff: 'normal',
    pressure: 0.70, reward: 3000, estMinutes: 27,
    tagline: 'They are not raiding. They are surveying.',
    situation: 'The wreck you found was not run off the road in a fight — it was shot from behind, at range, by something that knew exactly where the deck would put it. Somebody is mapping this valley.',
    intel: 'Hostile pairs are working the terrace viaduct section. They break the moment they are engaged.',
    orders: 'Work the terraces. Do not let a single pair finish its run.',
    phases: [
      P(1, 'Reach the terrace viaducts', 'distance', 12000,
        'The viaducts are the tall pylon runs on the hill shoulders.'),
      P(2, 'Break up the survey pairs — 30 confirmed', 'kills', 30,
        'Kill the leader and the rest scatter. Take them while they are scattered.'),
      P(3, 'Bank 12 stunts while engaged', 'stunts', 12,
        'Inversions, air time and held drifts all count. Land clean to bank one.'),
      P(4, 'Survive the response — six minutes', 'time', 900,
        'They know you are here now.'),
      P(5, 'Clear the terraces — 75 confirmed', 'kills', 75,
        'All of them.'),
    ],
  },
  {
    id: 3, act: 1, actName: 'THE VALLEY', name: 'HOLLOW VALE',
    biome: 'village', weather: 'goldenHour', time: 'goldenHour', diff: 'normal',
    pressure: 0.85, reward: 3600, estMinutes: 28,
    tagline: 'Low, fast, and over somebody\'s house.',
    situation: 'The survey pairs were mapping the approach spans into the Vale. Whatever is coming is coming in over farmland, and there are people underneath it.',
    intel: 'You will be fighting on the low deck. The ground is close and it does not move.',
    orders: 'Hold the Vale. Stay on the road while you do it.',
    phases: [
      P(1, 'Take up station over the Vale', 'distance', 10000,
        'The windmill ridge is the marker.'),
      P(2, 'Intercept the first push — 25 confirmed', 'kills', 25,
        'They are coming in under the deck. Look down.'),
      P(3, 'Thread 20 close passes on the structures', 'nearMisses', 20,
        'Drive close to the buildings without touching them. Close is the point.'),
      P(4, 'Hold for six minutes', 'time', 900,
        'Do not chase them out of the valley. Hold.'),
      P(5, 'Break the push — 80 confirmed', 'kills', 80,
        'Send the rest home without a car.'),
    ],
  },
  {
    id: 4, act: 1, actName: 'THE VALLEY', name: 'THE LONG CHASE',
    biome: 'desert', weather: 'brightSun', time: 'noon', diff: 'hard',
    pressure: 0.95, reward: 4400, estMinutes: 29,
    tagline: 'One of them ran. Follow it.',
    situation: 'A single hostile broke west across the Delta flats on full nitrous. It is going somewhere. Follow it, and try not to lose it in the dust.',
    intel: 'Nothing out there but mesa and dry bed. Sightlines are enormous, and so are theirs.',
    orders: 'Stay with it. Whatever it leads you to, engage.',
    phases: [
      P(1, 'Run it down — 30 km across the flats', 'distance', 30000,
        'Nitrous is Space. TURBO SPEED on NUM 2 doubles it.'),
      P(2, 'Hold 300 km/h or better for two minutes', 'speedTime', 120,
        'Keep it pinned. Watch the heat above 425.'),
      P(3, 'Engage what it led you to — 35 confirmed', 'kills', 35,
        'That is a lot more than one car.'),
      P(4, 'Survive the ambush — five minutes', 'time', 780,
        'They knew you were following. Of course they did.'),
      P(5, 'Fight clear — 85 confirmed', 'kills', 85,
        'Out the other side.'),
    ],
  },
  {
    id: 5, act: 1, actName: 'THE VALLEY', name: 'ASHFALL',
    biome: 'desert', weather: 'dustStorm', time: 'afternoon', diff: 'hard',
    pressure: 1.10, reward: 5200, estMinutes: 30,
    tagline: 'A staging yard, and a storm on top of it.',
    situation: 'The chase ended at a deck yard under a rolling dust front. This is where the survey cars were coming from. Take it apart before the storm closes it to you as well.',
    intel: 'Visibility will be almost nothing. Your radar is not affected. Use it.',
    orders: 'Destroy the yard\'s escort. Act One ends here.',
    phases: [
      P(1, 'Penetrate the dust front', 'distance', 12000,
        'Drive the instruments. The radar is bottom left.'),
      P(2, 'Suppress the alert pack — 30 confirmed', 'kills', 30,
        'They are already rolling.'),
      P(3, 'Bank 18 stunts inside the storm', 'stunts', 18,
        'Crosswind is worse in here. Drive through it.'),
      P(4, 'Hold the yard for eight minutes', 'time', 1140,
        'The whole depot is scrambling now.'),
      P(5, 'Destroy the escort — 95 confirmed', 'kills', 95,
        'Every car on this yard.'),
    ],
  },

  /* ================= ACT II — THE HIGH DECK =============================
   * The war stops being a mystery and becomes a campaign. Harder venues,
   * worse weather, and a pack that has clearly been told about you.
   * =================================================================== */
  {
    id: 6, act: 2, actName: 'THE HIGH DECK', name: 'THE CANOPY',
    biome: 'forest', weather: 'fogBank', time: 'morning', diff: 'hard',
    pressure: 1.20, reward: 6000, estMinutes: 28,
    tagline: 'Karst towers, fog, and no horizon.',
    situation: 'The deck yard was resupplied through the Forest Basin. The road runs between limestone towers barely a deck-width apart, under cloud that sits on the canopy all morning.',
    intel: 'The towers are solid and they are taller than you think. The gaps between them are real.',
    orders: 'Follow the supply road through the karst and cut it.',
    phases: [
      P(1, 'Enter the karst field', 'distance', 10000,
        'Between the towers, not over them. Over them is where they are watching.'),
      P(2, 'Thread 30 close passes between the towers', 'nearMisses', 30,
        'Arches and gaps are driveable. Solid rock is not.'),
      P(3, 'Cut the supply runs — 40 confirmed', 'kills', 40,
        'They cannot change direction in here either.'),
      P(4, 'Hold the road for seven minutes', 'time', 1020,
        'Nothing gets through.'),
      P(5, 'Close the road — 90 confirmed', 'kills', 90,
        'Permanently.'),
    ],
  },
  {
    id: 7, act: 2, actName: 'THE HIGH DECK', name: 'SILT AND SALT',
    biome: 'desert', weather: 'clear', time: 'afternoon', diff: 'hard',
    pressure: 1.30, reward: 6800, estMinutes: 29,
    tagline: 'Nowhere to hide on a deck this straight.',
    situation: 'Their forward radar sits out on the pans, strung along the barrage walls under a road with a fifteen kilometre sightline in both directions.',
    intel: 'You will be visible from the moment you arrive. So will they.',
    orders: 'Break the radar picket and everything defending it.',
    phases: [
      P(1, 'Cross the pans to the barrage line', 'distance', 16000,
        'Flat out. It will not help, but flat out anyway.'),
      P(2, 'Break the picket — 35 confirmed', 'kills', 35,
        'Long-range work. The Lance Beam reaches 9 km.'),
      P(3, 'Hold 300 km/h for three minutes under fire', 'speedTime', 180,
        'Speed is the only cover out here.'),
      P(4, 'Survive the counter-sweep — eight minutes', 'time', 1140,
        'They have nothing else to do today.'),
      P(5, 'Clear the pans — 100 confirmed', 'kills', 100,
        'Leave nothing on this floor.'),
    ],
  },
  {
    id: 8, act: 2, actName: 'THE HIGH DECK', name: 'WHITE SILENCE',
    biome: 'ice', weather: 'heavySnow', time: 'noon', diff: 'elite',
    pressure: 1.40, reward: 8000, estMinutes: 30,
    tagline: 'The only cold place on the circuit, and they chose it.',
    situation: 'The Ice Mountains. A whiteout, a shelf wall a kilometre high, and a hostile pack that has been waiting up here since before any of this started.',
    intel: 'The deck is glazed. Everything you know about braking is wrong up here.',
    orders: 'Find the pack and destroy it. All of it.',
    phases: [
      P(1, 'Reach the shelf wall', 'distance', 13000,
        'The wall runs across your road. Do not drive into it.'),
      P(2, 'First contact — 30 confirmed', 'kills', 30,
        'They are above you. They are always above you up here.'),
      P(3, 'Drive 12 full inversions in the engagement', 'rolls', 12,
        'The barrel rolls and corkscrews on this section. All the way round.'),
      P(4, 'Hold the shelf for nine minutes', 'time', 1320,
        'Watch your chassis. Nothing repairs.'),
      P(5, 'Destroy the pack — 105 confirmed', 'kills', 105,
        'This is the one that has been killing convoys.'),
    ],
  },
  {
    id: 9, act: 2, actName: 'THE HIGH DECK', name: 'TITAN PASS',
    biome: 'ice', weather: 'frozenFog', time: 'morning', diff: 'elite',
    pressure: 1.50, reward: 9200, estMinutes: 30,
    tagline: 'A pass barely wider than the deck.',
    situation: 'Their reinforcement road crosses the range through a single pass. Two and a half kilometres of vertical relief on both sides and frozen fog filling the bottom of it.',
    intel: 'The pass is driveable. The mountain is not. There is no third option.',
    orders: 'Hold the pass. Nothing crosses it while you are alive.',
    phases: [
      P(1, 'Climb to the pass', 'distance', 12000,
        'Up. Then keep going up.'),
      P(2, 'Meet the first crossing — 35 confirmed', 'kills', 35,
        'They will come through in single file. Take the queue apart.'),
      P(3, 'Thread 35 close passes in the pass itself', 'nearMisses', 35,
        'The walls are the difficulty here, not the enemy.'),
      P(4, 'Hold the pass for nine minutes', 'time', 1320,
        'They cannot go round.'),
      P(5, 'Close the pass — 110 confirmed', 'kills', 110,
        'Close it.'),
    ],
  },
  {
    id: 10, act: 2, actName: 'THE HIGH DECK', name: 'THE STORM ROUND',
    biome: 'village', weather: 'thunderstorm', time: 'dusk', diff: 'elite',
    pressure: 1.65, reward: 11000, estMinutes: 30,
    tagline: 'The only place on the circuit that rains, at its worst.',
    situation: 'Everything you have destroyed since the Valley was staged out of the village yards. The stone spans are three hundred years old, the storm sitting on them is the only weather on this circuit that can genuinely hurt you, and the pack inside is their best.',
    intel: 'Lightning, wind shear, standing water and flying debris. The storm is a participant.',
    orders: 'Break the village pack. Act Two ends here.',
    phases: [
      P(1, 'Fight into the storm cell', 'distance', 11000,
        'It gets worse the further in you go. The deck stops giving anything back.'),
      P(2, 'Engage the yard runs — 40 confirmed', 'kills', 40,
        'They know where the grip is. You do not, yet.'),
      P(3, 'Bank 25 stunts inside the cell', 'stunts', 25,
        'Inversions, air, drifts. All of them count.'),
      P(4, 'Hold inside the yards for ten minutes', 'time', 1500,
        'This is their ground and they are not leaving it.'),
      P(5, 'Break the pack — 120 confirmed', 'kills', 120,
        'Then get out before the storm closes the spans.'),
    ],
  },

  /* ================= ACT III — TERMINAL VELOCITY =========================
   * The last five. Maximum difficulty, maximum pressure, and the fights
   * finally happen at the top of the envelope where the car was always meant
   * to live.
   * =================================================================== */
  {
    id: 11, act: 3, actName: 'TERMINAL VELOCITY', name: 'MERIDIAN',
    biome: 'city', weather: 'sunset', time: 'sunset', diff: 'master',
    pressure: 1.80, reward: 13000, estMinutes: 29,
    tagline: 'The road runs between the buildings, not over them.',
    situation: 'They have reached the city. Twelve million people underneath a fight that is now happening at 450 km/h between glass towers.',
    intel: 'Twin-tower pairs have a plaza span between them wide enough to take. Most other things do not.',
    orders: 'Clear the sprawl. Keep it between the towers.',
    phases: [
      P(1, 'Enter the downtown weave', 'distance', 10000,
        'Down among them. The high deck is what they are watching.'),
      P(2, 'Break the first sweep — 40 confirmed', 'kills', 40,
        'Use the buildings. They will not follow you through a gap.'),
      P(3, 'Thread 40 close passes between the towers', 'nearMisses', 40,
        'The gaps are real. The glass is not a suggestion.'),
      P(4, 'Hold the sprawl for ten minutes', 'time', 1500,
        'Every car they have left is coming here.'),
      P(5, 'Clear the sprawl — 125 confirmed', 'kills', 125,
        'Over the city. Do it cleanly.'),
    ],
  },
  {
    id: 12, act: 3, actName: 'TERMINAL VELOCITY', name: 'REDLINE',
    biome: 'desert', weather: 'goldenHour', time: 'goldenHour', diff: 'master',
    pressure: 1.90, reward: 14500, estMinutes: 28,
    tagline: 'Above 425 the engine is on a clock.',
    situation: 'Their last transport run is going for open road at the top of its envelope. You cannot catch it without going past the redline, and past the redline you have fifteen seconds before the block lets go.',
    intel: '425 km/h is the thermal limit. Backing off cools it — slowly. Budget it.',
    orders: 'Catch the run. Spend the heat carefully.',
    phases: [
      P(1, 'Open the pursuit — 40 km', 'distance', 40000,
        'TURBO SPEED doubles the nitrous. NUM 2.'),
      P(2, 'Hold 300 km/h or better for five minutes', 'speedTime', 300,
        'This is the phase the engine hates.'),
      P(3, 'Reach 480 km/h', 'topKmh', 480,
        'The ceiling is 500. Go and touch it.'),
      P(4, 'Destroy the escort — 60 confirmed', 'kills', 60,
        'They are as fast as you are. They cannot turn like you.'),
      P(5, 'Destroy the run — 115 confirmed', 'kills', 115,
        'Nothing arrives.'),
    ],
  },
  {
    id: 13, act: 3, actName: 'TERMINAL VELOCITY', name: 'NIGHT OVER NEON',
    biome: 'city', weather: 'neonNight', time: 'night', diff: 'master',
    pressure: 2.00, reward: 16000, estMinutes: 30,
    tagline: 'Every surface is a light source and every reflection lies.',
    situation: 'The city at night, in the wet-light that passes for weather down there. Their command element is somewhere in the middle of it and is not going to announce itself.',
    intel: 'You will not be able to trust your eyes. Trust the radar and the lock tone.',
    orders: 'Find the command element. Destroy everything around it first.',
    phases: [
      P(1, 'Enter the neon grid', 'distance', 11000,
        'Follow the arterial spans. They glow for a reason.'),
      P(2, 'Strip the escort — 45 confirmed', 'kills', 45,
        'The command element does not move without one.'),
      P(3, 'Drive 20 full inversions in the grid', 'rolls', 20,
        'Rolling through the corkscrews is how you break a lock in here.'),
      P(4, 'Hold the grid for eleven minutes', 'time', 1620,
        'They will spend everything to protect this.'),
      P(5, 'Destroy the command element — 130 confirmed', 'kills', 130,
        'It is in there. Take the rest apart until it is not.'),
    ],
  },
  {
    id: 14, act: 3, actName: 'TERMINAL VELOCITY', name: 'THE LAST YARD',
    biome: 'village', weather: 'storm', time: 'dawn', diff: 'legendary',
    pressure: 2.15, reward: 19000, estMinutes: 30,
    tagline: 'Everything they have left, in one place.',
    situation: 'What is left of their fleet has consolidated back at the village yards. Every car that survived the Valley, the Canopy, the Pans, the Ice, the Pass, Meridian and Neon is on that deck or heading for it.',
    intel: 'There is no clever way to do this one.',
    orders: 'Destroy it.',
    phases: [
      P(1, 'Fight your way in', 'distance', 12000,
        'They are expecting you this time.'),
      P(2, 'Break the outer screen — 45 confirmed', 'kills', 45,
        'The screen is thick. Go through it, not round.'),
      P(3, 'Bank 30 stunts in the fight', 'stunts', 30,
        'Everything you have learned.'),
      P(4, 'Hold over the yards for twelve minutes', 'time', 1740,
        'The longest hold of the war.'),
      P(5, 'Destroy the fleet — 140 confirmed', 'kills', 140,
        'All of it.'),
    ],
  },
  {
    id: 15, act: 3, actName: 'TERMINAL VELOCITY', name: 'ALPHA',
    biome: 'city', weather: 'darkClouds', time: 'night', diff: 'legendary',
    pressure: 2.35, reward: 30000, estMinutes: 30,
    tagline: 'The last one. Everything, at the top of the envelope.',
    situation: 'One car left on their side, and it is the same class as yours. Same ceiling, same bottle, same reach. It has been driving against you since the Valley and it has learned everything you did.',
    intel: 'It will brake later than you. It will take the inside on the inversions. It will not make a mistake.',
    orders: 'End it.',
    phases: [
      P(1, 'Make the merge', 'distance', 9000,
        'It is coming to you. Do not turn in early.'),
      P(2, 'Survive the first pass — 40 confirmed', 'kills', 40,
        'It did not come alone.'),
      P(3, 'Reach 500 km/h', 'topKmh', 500,
        'The ceiling. Nothing above this.'),
      P(4, 'Hold for twelve minutes', 'time', 1740,
        'It is waiting for your chassis to run out.'),
      P(5, 'Finish it — 150 confirmed', 'kills', 150,
        'Everything, at the top of the envelope.'),
    ],
  },
];

export const STORY_BY_ID = Object.fromEntries(STORY.map((m) => [m.id, m]));
/** The three acts, for the menu's section headers. */
export const STORY_ACTS = [
  { act: 1, name: 'THE VALLEY', desc: 'Learning the car, and the war.' },
  { act: 2, name: 'THE HIGH DECK', desc: 'It stops being a mystery and becomes a campaign.' },
  { act: 3, name: 'TERMINAL VELOCITY', desc: 'The last five, at the top of the envelope.' },
];

/* ===========================================================================
 * CHAMPIONSHIP
 * ======================================================================== */

export const CAMPAIGN = [
  { id: 1, name: 'VALLEY OPENER',    biome: 'valley',  weather: 'sunrise',      diff: 'normal', laps: 1, goal: { type: 'position', value: 3 }, reward: 1200, desc: 'A shakedown round down the length of the basin. Finish on the podium.' },
  { id: 2, name: 'CHANNEL RUN',      biome: 'valley',  weather: 'overcast',     diff: 'normal', laps: 2, goal: { type: 'position', value: 2 }, reward: 1600, desc: 'The low deck over the dry channels under a flat ceiling. Second or better.' },
  { id: 3, name: 'GLASS CANYONS',    biome: 'city',    weather: 'sunset',       diff: 'hard',   laps: 2, goal: { type: 'position', value: 2 }, reward: 2200, desc: 'Between the towers at golden hour.' },
  { id: 4, name: 'DRY THUNDER',      biome: 'desert',  weather: 'dustStorm',    diff: 'hard',   laps: 2, goal: { type: 'position', value: 1 }, reward: 3000, desc: 'Zero visibility across the flats. Win it.' },
  { id: 5, name: 'WHITE SILENCE',    biome: 'ice',     weather: 'heavySnow',    diff: 'elite',  laps: 2, goal: { type: 'position', value: 2 }, reward: 3800, desc: 'Whiteout on a glazed deck over the glacier shelf.' },
  { id: 6, name: 'THE STORM ROUND',  biome: 'village', weather: 'thunderstorm', diff: 'elite',  laps: 2, goal: { type: 'position', value: 1 }, reward: 5000, desc: 'Boss round. The only rain on the circuit, at its worst.', boss: true },
  { id: 7, name: 'BASIN CUT',        biome: 'forest',  weather: 'fogBank',      diff: 'master', laps: 2, goal: { type: 'position', value: 1 }, reward: 6400, desc: 'Karst towers, fog and a deck you cannot see the end of.' },
  { id: 8, name: 'SUMMIT ASCENT',    biome: 'ice',     weather: 'frozenFog',    diff: 'master', laps: 2, goal: { type: 'position', value: 1 }, reward: 8000, desc: 'Vertical racing through kilometre-deep passes on no grip at all.' },
  { id: 9, name: 'ALPHA FINAL',      biome: 'city',    weather: 'neonNight',    diff: 'legendary', laps: 3, goal: { type: 'position', value: 1 }, reward: 15000, desc: 'The championship decider. Everything you have.', boss: true },
];

/* ===========================================================================
 * OBJECTIVES  (dynamically drawn per run)
 * ======================================================================== */

export const OBJECTIVE_POOL = [
  { id: 'dist',      text: (v) => `Drive ${(v / 1000).toFixed(0)} km`,               metric: 'distance',   values: [4000, 8000, 14000, 22000],  reward: 1.0, modes: ['endless', 'survival', 'free', 'timeattack', 'stunt'] },
  { id: 'checks',    text: (v) => `Clear ${v} checkpoints`,                          metric: 'checkpoints', values: [10, 18, 28, 40],           reward: 1.0, modes: ['endless', 'survival', 'timeattack', 'quick', 'championship', 'elimination'] },
  { id: 'rings',     text: (v) => `Pass through ${v} boost gates`,                   metric: 'rings',      values: [25, 45, 70, 100],           reward: 0.9, modes: ['endless', 'survival', 'free', 'timeattack', 'quick', 'stunt'] },
  { id: 'nearmiss',  text: (v) => `Score ${v} near misses`,                          metric: 'nearMisses', values: [10, 20, 35, 55],            reward: 1.2, modes: ['endless', 'survival', 'quick', 'championship', 'stunt', 'elimination'] },
  { id: 'overtake',  text: (v) => `Overtake ${v} rival cars`,                        metric: 'overtakes',  values: [5, 10, 18, 28],             reward: 1.3, modes: ['endless', 'survival', 'quick', 'championship', 'elimination'] },
  { id: 'topspeed',  text: (v) => `Reach ${v} km/h`,                                 metric: 'topKmh',     values: [280, 360, 430, 490],        reward: 1.1, modes: ['endless', 'survival', 'free', 'timeattack', 'quick', 'topspeed'] },
  /* ---- stunt work ---- */
  { id: 'rolls',     text: (v) => `Drive ${v} full inversions`,                      metric: 'rolls',      values: [3, 6, 11, 18],              reward: 1.2, modes: ['topspeed', 'pursuit', 'free', 'stunt', 'endless'] },
  { id: 'loops',     text: (v) => `Clear ${v} vertical loops`,                       metric: 'loops',      values: [2, 4, 7, 11],               reward: 1.4, modes: ['topspeed', 'pursuit', 'free', 'stunt', 'endless'] },
  { id: 'drifts',    text: (v) => `Bank ${v} held drifts`,                           metric: 'drifts',     values: [6, 12, 20, 32],             reward: 1.2, modes: ['topspeed', 'pursuit', 'stunt', 'endless', 'quick'] },
  { id: 'airtime',   text: (v) => `Spend ${v} seconds off the deck`,                 metric: 'airTime',    values: [8, 16, 28, 45],             reward: 1.35, modes: ['stunt', 'endless', 'free', 'survival'] },
  { id: 'stunts',    text: (v) => `Bank ${v} stunts`,                                metric: 'stunts',     values: [12, 25, 45, 70],            reward: 1.4, modes: ['stunt', 'endless', 'free'] },
  { id: 'speedhold', text: (v) => `Hold 300 km/h+ for ${v} seconds`,                 metric: 'speedTime',  values: [20, 45, 80, 130],           reward: 1.5, modes: ['topspeed', 'endless'] },
  /* ---- combat (Endless Pursuit / Top Speed Run) ---- */
  { id: 'kills',     text: (v) => `Wreck ${v} hostile cars`,                         metric: 'kills',      values: [4, 9, 16, 26],              reward: 1.5, modes: ['pursuit', 'topspeed'] },
  { id: 'missiles',  text: (v) => `Land ${v} guided-weapon hits`,                    metric: 'missiles',   values: [3, 7, 12, 20],              reward: 1.4, modes: ['pursuit', 'topspeed'] },
  { id: 'gunhits',   text: (v) => `Score ${v} cannon hits`,                          metric: 'hits',       values: [30, 70, 120, 200],          reward: 1.1, modes: ['pursuit', 'topspeed'] },
  { id: 'nodamage',  text: (v) => `Wreck ${v} hostiles without taking a hit`,        metric: 'cleanKills', values: [2, 4, 7, 11],               reward: 1.9, modes: ['pursuit'] },
  { id: 'survive',   text: (v) => `Survive ${Math.round(v / 60)} minutes`,           metric: 'time',       values: [180, 300, 480, 720],        reward: 1.25, modes: ['endless', 'survival', 'elimination', 'stunt'] },
  { id: 'combo',     text: (v) => `Build a x${v} combo`,                             metric: 'maxCombo',   values: [8, 14, 22, 32],             reward: 1.15, modes: ['endless', 'survival', 'quick', 'stunt'] },
  { id: 'clean',     text: (v) => `Clear ${v} checkpoints without contact`,          metric: 'cleanStreak', values: [6, 10, 16, 24],            reward: 1.4, modes: ['endless', 'survival', 'timeattack', 'quick', 'championship'] },
  { id: 'powers',    text: (v) => `Land ${v} effective power activations`,           metric: 'powerUses',  values: [4, 8, 14, 20],              reward: 1.0, modes: ['endless', 'survival', 'quick', 'championship', 'elimination'] },
  { id: 'shortcut',  text: (v) => `Commit to ${v} high-risk shortcuts`,              metric: 'shortcuts',  values: [2, 4, 7, 11],               reward: 1.5, modes: ['endless', 'survival', 'quick', 'stunt'] },
  { id: 'highalt',   text: (v) => `Hold above 1500 m for ${v} seconds`,              metric: 'highAltTime', values: [20, 45, 80, 130],          reward: 1.1, modes: ['endless', 'free', 'survival'] },
  { id: 'lowalt',    text: (v) => `Hold below 300 m of clear air for ${v} seconds`,  metric: 'lowAltTime', values: [15, 32, 60, 95],            reward: 1.45, modes: ['endless', 'survival', 'free'] },
  { id: 'podium',    text: () => 'Finish on the podium',                             metric: 'positionInv', values: [3],                        reward: 1.3, modes: ['quick', 'championship'] },
  { id: 'win',       text: () => 'Win the race',                                     metric: 'positionInv', values: [1],                        reward: 1.8, modes: ['quick', 'championship'] },
];

/* ===========================================================================
 * ACHIEVEMENTS
 * ======================================================================== */

export const ACHIEVEMENTS = [
  { id: 'firstrun',    name: 'Green Light',        desc: 'Complete your first run.',                       check: (s) => s.totalRuns >= 1,             reward: 500 },
  { id: 'centurion',   name: 'Centurion',          desc: 'Clear 100 checkpoints in total.',                check: (s) => s.totalCheckpoints >= 100,    reward: 800 },
  { id: 'marathon',    name: 'Long Haul',          desc: 'Drive 250 km across all runs.',                  check: (s) => s.totalDistance >= 250000,    reward: 1200 },
  { id: 'fourhundred', name: 'Four Hundred',       desc: 'Reach 400 km/h.',                                check: (s) => (s.bestKmh || 0) >= 400,      reward: 1000 },
  { id: 'terminal',    name: 'Terminal Velocity',  desc: 'Touch the 500 km/h ceiling.',                    check: (s) => (s.bestKmh || 0) >= 499,      reward: 3000 },
  { id: 'inverted',    name: 'Inverted',           desc: 'Drive 50 full inversions.',                      check: (s) => (s.totalRolls || 0) >= 50,    reward: 1400 },
  { id: 'acesuit',     name: 'Ace',                desc: 'Wreck 5 hostile cars in one run.',               check: (s) => (s.bestKills || 0) >= 5,      reward: 1500 },
  { id: 'topgun',      name: 'Enforcer',           desc: 'Wreck 100 hostile cars in total.',               check: (s) => (s.totalKills || 0) >= 100,   reward: 4000 },
  { id: 'threader',    name: 'Needle Threader',    desc: 'Record 250 near misses.',                        check: (s) => s.totalNearMisses >= 250,     reward: 1400 },
  { id: 'untouchable', name: 'Untouchable',        desc: 'Clear 20 checkpoints in one run without contact.',check: (s) => s.bestCleanStreak >= 20,      reward: 2000 },
  { id: 'overtaker',   name: 'Overtaker',          desc: 'Overtake 100 rival cars.',                       check: (s) => s.totalOvertakes >= 100,      reward: 1600 },
  { id: 'combolord',   name: 'Chain Reaction',     desc: 'Build a x30 combo.',                             check: (s) => s.bestCombo >= 30,            reward: 2200 },
  { id: 'survivor',    name: 'Survivor',           desc: 'Survive 10 minutes in a single run.',            check: (s) => s.bestSurvivalTime >= 600,    reward: 2500 },
  { id: 'tourist',     name: 'Circuit Tourist',    desc: 'Race at every venue on the roster.',             check: (s) => Object.keys(s.biomesVisited || {}).length >= 6, reward: 1800 },
  { id: 'podiumist',   name: 'Podium Regular',     desc: 'Finish on the podium 10 times.',                 check: (s) => s.podiums >= 10,              reward: 2000 },
  { id: 'legend',      name: 'Legend',             desc: 'Win a race on Legendary difficulty.',            check: (s) => s.legendaryWins >= 1,         reward: 6000 },
  { id: 'collector',   name: 'Garage Complete',    desc: 'Unlock every car.',                              check: (s, save) => CARS.every((c) => c.unlock.type === 'default' || (save.unlocked || []).includes(c.id)), reward: 5000 },
  { id: 'champion',    name: 'Circuit Champion',   desc: 'Win the championship.',                          check: (s, save) => (save.campaignProgress || 0) >= CAMPAIGN.length, reward: 10000 },
  { id: 'actone',      name: 'The Valley',         desc: 'Clear Act I of Story Mode.',                     check: (s, save) => (save.storyProgress || 0) >= 5,  reward: 4000 },
  { id: 'acttwo',      name: 'The High Deck',      desc: 'Clear Act II of Story Mode.',                    check: (s, save) => (save.storyProgress || 0) >= 10, reward: 9000 },
  { id: 'storydone',   name: 'Terminal Velocity',  desc: 'Clear all fifteen Story chapters.',              check: (s, save) => (save.storyProgress || 0) >= STORY.length, reward: 25000 },
];

/* ===========================================================================
 * INPUT
 * ------------------------------------------------------------------------
 * A car, not a car. W and S are the throttle and the brake, A and D are
 * the steering, Q and E lean the body into a manual drift, Space is the
 * nitrous and F is the handbrake. Everything is rebindable.
 * ======================================================================== */

export const DEFAULT_BINDINGS = {
  accelerate: ['KeyW', 'ArrowUp'],
  brake:      ['KeyS', 'ArrowDown'],
  steerLeft:  ['KeyA', 'ArrowLeft'],
  steerRight: ['KeyD', 'ArrowRight'],
  leanLeft:   ['KeyQ'],
  leanRight:  ['KeyE'],
  handbrake:  ['KeyF', 'ControlLeft'],
  boost:      ['Space'],
  power1:     ['Numpad1', 'Digit1'],
  power2:     ['Numpad2', 'Digit2'],
  power3:     ['Numpad3', 'Digit3'],
  power4:     ['Numpad4', 'Digit4'],
  power5:     ['Numpad5', 'Digit5'],
  // Guns and rockets are on the mouse; the keys stay bound as an alternative.
  fireGun:      ['KeyG'],
  fireWeapon:   ['KeyR'],
  cycleGun:     ['Numpad8', 'Digit8'],
  cycleWeapon:  ['Numpad9', 'Digit9'],
  cycleTarget:  ['KeyT'],
  // One key per heavy weapon. Pressing it selects that weapon AND fires it, so
  // picking a rocket and launching it is a single action rather than three.
  weaponMissile: ['KeyZ'],
  weaponLaser:   ['KeyX'],
  weaponGrenade: ['KeyV'],
  weaponRpg:     ['KeyB'],
  pause:      ['Escape'],
  fullscreen: ['F11'],
  // One key, one press: C cycles Chase, Bonnet, Cockpit and Bird's Eye.
  camera:     ['KeyC'],
  lookBack:   ['KeyH'],
  debug:      ['F8'],
};

export const BINDING_LABELS = {
  accelerate: 'Throttle', brake: 'Brake / Reverse',
  steerLeft: 'Steer Left', steerRight: 'Steer Right',
  leanLeft: 'Lean / Drift Left', leanRight: 'Lean / Drift Right',
  handbrake: 'Handbrake', boost: 'Nitrous Boost',
  fireGun: 'Fire Guns (or Left Mouse)', fireWeapon: 'Launch Rocket (or Right Mouse)',
  cycleGun: 'Next Gun Type', cycleWeapon: 'Next Rocket Type',
  cycleTarget: 'Change Target',
  weaponMissile: 'Seeker Rocket — select and fire',
  weaponLaser: 'Lance Beam — select and fire',
  weaponGrenade: 'Cluster Charge — select and fire',
  weaponRpg: 'Heavy Rocket — select and fire',
  power1: 'Power 1 — Mag-Lock', power2: 'Power 2 — Turbo Speed',
  power3: 'Power 3 — Drift Trim', power4: 'Power 4 — Impact Shield',
  power5: 'Power 5 — Phase Shift',
  pause: 'Pause', fullscreen: 'Fullscreen', camera: 'Camera View',
  lookBack: 'Look Behind', debug: 'Debug Overlay',
};

/* ---------------------------------------------------------------------------
 * HUD CONTROL LEGEND
 * ------------------------------------------------------------------------
 * Three groups rather than one long strip: DRIVE (red), COMBAT (amber) and
 * SYSTEM (steel). Colour-coding by purpose is what makes an eighteen-key
 * legend scannable — the eye goes to the right box before it reads a single
 * cap. `icon` names resolve against the ICONS table in ui.js.
 * ------------------------------------------------------------------------ */
export const CONTROL_GROUPS = [
  {
    id: 'drive', name: 'DRIVE', tone: 'red',
    items: [
      /* The throttle holds itself down — see PlayerInput.autoThrottle. The
       * key stays bound because a driver who reaches for it should find
       * something there, but it has nothing left to add. */
      { action: 'accelerate', short: 'Throttle (auto)', icon: 'throttle' },
      { action: 'brake', short: 'Brake', icon: 'brake' },
      { action: 'steerLeft', short: 'Left', icon: 'steerL' },
      { action: 'steerRight', short: 'Right', icon: 'steerR' },
      { action: 'leanLeft', short: 'Drift L', icon: 'driftL' },
      { action: 'leanRight', short: 'Drift R', icon: 'driftR' },
      { action: 'handbrake', short: 'Handbrake', icon: 'handbrake' },
      { action: 'boost', short: 'Nitrous', icon: 'turbo' },
    ],
  },
  {
    id: 'combat', name: 'COMBAT', tone: 'amber', combat: true,
    items: [
      { action: 'fireGun', short: 'Guns', icon: 'gun', keyOverride: 'LMB' },
      { action: 'fireWeapon', short: 'Launch', icon: 'launch', keyOverride: 'RMB' },
      { action: 'cycleGun', short: 'Gun', icon: 'gun' },
      { action: 'cycleWeapon', short: 'Rocket', icon: 'missile' },
      { action: 'weaponMissile', short: 'SKR', icon: 'missile' },
      { action: 'weaponLaser', short: 'LNC', icon: 'laser' },
      { action: 'weaponGrenade', short: 'CLU', icon: 'grenade' },
      { action: 'weaponRpg', short: 'HVR', icon: 'rpg' },
      { action: 'cycleTarget', short: 'Target', icon: 'lock' },
    ],
  },
  {
    id: 'system', name: 'SYSTEM', tone: 'steel',
    items: [
      { action: 'power1', short: 'Powers', icon: 'maglock', keyOverride: '1-5' },
      { action: 'camera', short: 'Camera', icon: 'camera' },
      { action: 'lookBack', short: 'Look Back', icon: 'lookback' },
      { action: 'fullscreen', short: 'Full', icon: 'expand' },
      { action: 'pause', short: 'Pause', icon: 'pause' },
    ],
  },
];

/* ===========================================================================
 * SCORING
 * ======================================================================== */

export const SCORE = {
  checkpoint: 250,
  ring: 60,
  ringBoost: 90,
  ringPrecision: 180,
  nearMiss: 45,
  nearMissClose: 120,
  overtake: 400,
  shortcut: 750,
  perfectCheckpoint: 150,     // dead-centre bonus
  distancePerKm: 240,
  speedBonusPerSec: 14,       // awarded above 90% of top speed
  comboStep: 0.06,            // multiplier gained per combo tick
  comboMax: 4.0,
  comboDecay: 4.5,            // seconds of no scoring before combo drops
  collisionPenalty: -300,
  missedCheckpoint: -500,
  /* ---- stunts ---- */
  inversion: 420,             // a full barrel roll or corkscrew, landed clean
  loopClear: 640,             // a vertical loop
  driftBank: 180,             // a held drift, banked on exit
  airPerSec: 220,             // seconds off the deck
  /* ---- combat ---- */
  gunHit: 25,
  weaponHit: 90,
  kill: 1400,
  killAssist: 300,
  speedHoldPerSec: 45,        // scored per second above 300 km/h
};

export const CREDITS = { perScore: 0.045, perObjective: 350, dailyBonus: 900, podium: [900, 550, 320] };

/* ===========================================================================
 * DEFAULTS / STORAGE
 * ======================================================================== */

export const STORAGE_KEY = 'alpha_sky_car_race_3d_save_v1';

export const DEFAULT_SAVE = {
  version: 1,
  onboarded: false,
  credits: 0,
  /** TWO cars unlocked, THREE earned. */
  unlocked: ['gt3', 'apex'],
  selectedCar: 'gt3',
  selectedMode: 'endless',
  /** Highest story chapter cleared. 0 means only chapter 1 is available. */
  storyProgress: 0,
  selectedDifficulty: 'hard',
  selectedLocation: 'valley',
  selectedWeather: 'clear',
  campaignProgress: 0,
  achievements: [],
  dailyState: { date: null, completed: false, best: 0 },
  settings: {
    /* null means "never chosen". The opening preset is then resolved per device
       by DEFAULTS.graphicsFor() — Extreme on a landscape phone, High on a
       desktop. A stored string is an explicit choice and is never overridden. */
    graphics: null,
    resolutionScale: 1.0,
    shadows: true,
    reflections: true,
    effects: true,
    bloom: true,
    motionBlur: true,
    particles: 1.0,
    viewDistance: 1.0,
    cloudQuality: 1.0,
    weatherQuality: 1.0,
    masterVolume: 0.85,
    musicVolume: 0.55,
    sfxVolume: 0.9,
    environmentVolume: 0.8,
    cameraSensitivity: 1.0,
    steerSensitivity: 1.0,
    vibration: true,
    guidance: true,
    reducedMotion: false,
    invertPitch: false,
    showDebug: false,
    hudScale: 1.0,
    /* Reference panels, both CLOSED out of the box on every device. The
     * control legend and the weapons/objective block are worth reading for the
     * first few runs and then permanently in front of the road; each has its
     * own dial on the HUD, and this remembers what the driver chose. */
    panelDrive: false,
    panelCombat: false,
    touchControls: true,
    cameraZoom: 1,
    bindings: null,
  },
  stats: {
    totalRuns: 0, totalDistance: 0, totalCheckpoints: 0, totalNearMisses: 0, totalOvertakes: 0,
    totalRings: 0, totalScore: 0, totalTime: 0, podiums: 0, wins: 0, legendaryWins: 0, crashes: 0,
    bestScore: 0, bestDistance: 0, bestSpeedKmh: 0, bestKmh: 0, bestCombo: 0, bestCleanStreak: 0,
    bestSurvivalTime: 0, bestLapTime: 0, biomesVisited: {}, modeRuns: {},
    totalKills: 0, bestKills: 0, totalStunts: 0, totalRolls: 0, totalDrifts: 0, totalAirTime: 0,
  },
  records: {},
};

export const DEFAULTS = {
  /** ENDLESS SKY RUN — the mode that shows what this game is in one launch. */
  mode: 'endless',
  /** HARD by default. Rivals defend position and the road stops being polite. */
  difficulty: 'hard',
  /* GREEN VALLEY is the shipping venue: the widest deck, the softest terrain
   * and the only weather pool with no state that takes the horizon away, so a
   * first launch shows the game at its most readable.
   *
   * These are the defaults for every mode that drives the menu loadout.
   * Championship rounds and Story chapters carry their OWN venue and weather,
   * because a championship where all nine rounds are the same place at the
   * same time of day is not a championship. */
  location: 'valley',
  /** CLEAR. Every venue can drive it, and it is the state that shows the road,
   * the drop and the land underneath without qualification. */
  weather: 'clear',
  car: 'gt3',
  /* ---- graphics ---------------------------------------------------------
   * The default quality is PLATFORM-DEPENDENT, so it is resolved rather than
   * fixed. A phone held in landscape is a deliberate, committed play session on
   * a panel with a high pixel density and a GPU that handles this scene well,
   * so it opens at EXTREME. Desktop opens at HIGH: the frame governor holds the
   * 60-120 FPS band by moving the ladder underneath the preset, so a desktop no
   * longer has to be defended against with a conservative default — if the
   * machine cannot hold High, the governor sheds detail rather than the player
   * having to. Portrait gets Extreme as well: the game is landscape-only and
   * portrait shows a rotate prompt, so the preset chosen there is really the
   * one the first landscape frame will be drawn at. */
  graphics: 'high',
  graphicsMobileLandscape: 'extreme',
  graphicsMobilePortrait: 'extreme',
  graphicsDesktop: 'high',
  /**
   * Resolve the opening graphics preset for the device that is actually running
   * the game. Kept here beside the values it chooses between so there is one
   * place to reason about the policy.
   * @param {{mobile:boolean, landscape:boolean}} device
   * @returns {string} a key of QUALITY_PRESETS
   */
  graphicsFor({ mobile, landscape }) {
    if (!mobile) return this.graphicsDesktop;
    return landscape ? this.graphicsMobileLandscape : this.graphicsMobilePortrait;
  },
};

/* ===========================================================================
 * MISC PRESENTATION DATA
 * ======================================================================== */

export const LOADING_STAGES = [
  'Booting drive systems',
  'Surveying the valley floor',
  'Raising terrain',
  'Casting support pylons',
  'Laying the coaster deck',
  'Painting lane markings',
  'Seeding environment',
  'Building cloud layers',
  'Rolling out the garage',
  'Briefing rival drivers',
  'Calibrating weather',
  'Warming tyres',
  'Priming effects',
  'Compiling shaders',
  'Arming HUD',
  'Grid ready',
];

export const TIPS = [
  'A and D move you ACROSS the deck. The road decides where you are going — you decide which part of it you are on.',
  'The chevrons ahead are the racing line. Green means you are on it; red means you are about to be off the road.',
  'Brake BEFORE the banking, not in it. A hairpin at 400 is a hairpin you leave over the rail.',
  'Mag-Lock (NUM 1) clamps you to the deck and kills the cost of changing direction. Use it to save a line, not to go faster.',
  'Drift Trim (NUM 3) doubles your steering authority for five seconds. Worth saving for a corner you cannot make.',
  'Impact Shield (NUM 4) before a debris field is worth more than nitrous through it.',
  'Boost gates top the bottle back up. Chain them through the long sweepers.',
  'A corkscrew is driven flat. Lift halfway round and gravity finishes the job for you.',
  'Near misses feed the combo multiplier. Risk pays, right up until it does not.',
  'Cutting a checkpoint dead-centre awards a precision bonus.',
  'C cycles the camera. The bonnet view is the fastest one once you trust the chevrons.',
  'High-risk shortcuts are always narrower than they look. Commit early or not at all.',
  'Damage does not repair mid-run. Trade paint sparingly.',
  'Nitrous alone reaches 445. Only nitrous AND Turbo Speed together reach 500.',
  'Above 425 km/h the engine is on a fifteen-second clock. Back off and it cools — slowly.',
];
