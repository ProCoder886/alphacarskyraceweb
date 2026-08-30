/**
 * ALPHA SKY CAR RACE 3D — ai.js
 * ---------------------------------------------------------------------------
 * Rival drivers, civilian traffic and the race director.
 *
 * Rivals drive in *track space* — distance along the deck, offset across it,
 * ride height above it — exactly like the player, and for the same reason.
 * They always know where the road goes, so all their intelligence goes into
 * choosing a line, defending it, avoiding what is on the deck and deciding
 * when to spend the bottle. Their world transform is reconstructed from the
 * road frame every tick, so a rival can no more leave the road than the player
 * can — and when one is wrecked, `freeVertical` is what finally lets it.
 */

import * as THREE from 'three';
import { CarVisual } from './player.js';
import { mergeGeometriesSafe } from './renderer.js';
import {
  CARS, CARS_BY_ID, PHYSICS, SPEED, WORLD, RNG,
  clamp, clamp01, lerp, damp, smoothstep, TAU,
} from './config.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();

/* ===========================================================================
 * ARCHETYPES
 * ======================================================================== */

export /* Rival body colours, in grid order. Racing greens, yellows and reds against
 * white, black and silver — the colours a real grid is painted in, chosen so
 * no two adjacent cars in the mirror can be confused and none of them is the
 * player's own blue. */
const RIVAL_PAINT = [
  0x1f9e4b,   // racing green
  0xf2c31a,   // signal yellow
  0xc42127,   // guards red
  0xeef1f4,   // carrara white
  0x14171a,   // jet black
  0xe07a1c,   // lava orange
  0x9aa3ad,   // GT silver
  0x7a3fb5,   // ultraviolet
];

const ARCHETYPES = [
  {
    id: 'balanced', name: 'Balanced Racer', tag: 'BAL',
    skill: 0.62, aggression: 0.45, risk: 0.45, speedBias: 1.00, agilityBias: 1.00,
    lineWander: 0.35, blockChance: 0.25, boostGreed: 0.5, mistakeBias: 1.0, drafting: 0.5,
    desc: 'Textbook lines, no drama.',
  },
  {
    id: 'aggressive', name: 'Aggressive Racer', tag: 'AGR',
    skill: 0.66, aggression: 0.95, risk: 0.85, speedBias: 1.03, agilityBias: 1.02,
    lineWander: 0.65, blockChance: 0.35, boostGreed: 0.85, mistakeBias: 1.5, drafting: 0.85,
    desc: 'Dives for gaps that are not there yet.',
  },
  {
    id: 'defensive', name: 'Defensive Racer', tag: 'DEF',
    skill: 0.70, aggression: 0.35, risk: 0.25, speedBias: 0.97, agilityBias: 1.05,
    lineWander: 0.20, blockChance: 0.95, boostGreed: 0.35, mistakeBias: 0.7, drafting: 0.3,
    desc: 'Owns the inside line and will not give it back.',
  },
  {
    id: 'speed', name: 'Speed Racer', tag: 'SPD',
    skill: 0.58, aggression: 0.55, risk: 0.60, speedBias: 1.12, agilityBias: 0.80,
    lineWander: 0.30, blockChance: 0.15, boostGreed: 1.0, mistakeBias: 1.35, drafting: 0.7,
    desc: 'Untouchable on the straights, ragged in the tight stuff.',
  },
  {
    id: 'agile', name: 'Agile Racer', tag: 'AGL',
    skill: 0.74, aggression: 0.50, risk: 0.55, speedBias: 0.95, agilityBias: 1.30,
    lineWander: 0.55, blockChance: 0.30, boostGreed: 0.55, mistakeBias: 0.75, drafting: 0.5,
    desc: 'Threads gate chains nobody else attempts at speed.',
  },
  {
    id: 'technical', name: 'Technical Racer', tag: 'TEC',
    skill: 0.80, aggression: 0.45, risk: 0.70, speedBias: 0.99, agilityBias: 1.12,
    lineWander: 0.45, blockChance: 0.35, boostGreed: 0.65, mistakeBias: 0.6, drafting: 0.75,
    desc: 'Takes every shortcut and makes them look easy.',
  },
  {
    id: 'elite', name: 'Elite Racer', tag: 'ELT',
    skill: 0.90, aggression: 0.70, risk: 0.65, speedBias: 1.05, agilityBias: 1.15,
    lineWander: 0.35, blockChance: 0.60, boostGreed: 0.80, mistakeBias: 0.35, drafting: 0.85,
    desc: 'Reads the route two segments ahead.',
  },
  {
    id: 'legendary', name: 'Legendary Racer', tag: 'LGD',
    skill: 0.99, aggression: 0.92, risk: 0.80, speedBias: 1.10, agilityBias: 1.25,
    lineWander: 0.30, blockChance: 0.80, boostGreed: 0.95, mistakeBias: 0.15, drafting: 0.95,
    desc: 'Closes the door before you have decided to go for it.',
  },
];
export const ARCHETYPES_BY_ID = Object.fromEntries(ARCHETYPES.map((a) => [a.id, a]));

const DRIVER_NAMES = [
  'K. VOSS', 'R. AMARI', 'T. LINDQVIST', 'M. OKONKWO', 'J. RIVERA', 'S. NAKAMURA',
  'D. HALVORSEN', 'A. PETROVA', 'L. MBEKI', 'C. FONTAINE', 'N. ARSLAN', 'P. DESAI',
  'E. KOWALCZYK', 'B. TANAKA', 'V. SOLIS', 'H. ERIKSEN', 'Z. HADDAD', 'G. MORETTI',
];

/* ===========================================================================
 * AI RACER
 * ======================================================================== */

export class AIRacer {
  constructor(render, world, spec, archetype, difficulty, index, seed, paint = null) {
    this.render = render;
    this.world = world;
    this.spec = spec;
    this.arch = archetype;
    this.difficulty = difficulty;
    this.index = index;
    this.rng = new RNG(`${seed}:ai:${index}`);
    this.name = DRIVER_NAMES[(index * 5 + (seed | 0)) % DRIVER_NAMES.length];
    this.number = 10 + ((index * 7 + 3) % 89);

    // Skill blends the archetype with the difficulty setting.
    const D = difficulty;
    this.skill = clamp01(lerp(archetype.skill, D.aiSkill, 0.55));
    this.aggression = clamp01(lerp(archetype.aggression, D.aiAggression, 0.45));
    this.mistakeRate = D.aiMistake * archetype.mistakeBias;
    this.powerUse = D.aiPowerUse;

    const st = spec.stats;
    this.topSpeed = PHYSICS.maxSpeed * lerp(0.82, 1.10, st.speed)
      * archetype.speedBias * D.aiSpeed * lerp(0.94, 1.02, this.skill);
    this.accel = PHYSICS.baseThrust * lerp(0.74, 1.26, st.accel) * archetype.speedBias;
    this.agility = lerp(0.70, 1.30, st.handling) * archetype.agilityBias;
    this.maxHealth = PHYSICS.maxHealth * lerp(0.72, 1.40, st.durability);
    this.health = this.maxHealth;

    // Path-space state.
    /* Which way along the route this car is flying. Racers are always +1
     * — a race has a direction. A hostile can set it to -1 and fly the route
     * BACKWARDS, which is the whole mechanism behind the U-turn: a car
     * that can only ever increase its distance-along can overshoot the player
     * and then never see them again. */
    this.pathDir = 1;
    this.distanceAlong = 0;
    this.lateral = 0;
    /* Rivals are ON the deck, exactly like the player. `vertical` is a ride
     * height rather than an altitude, and `freeVertical` is the one escape
     * hatch — a wrecked car leaving the road sets it and falls. */
    this.rideHeight = 0.7;
    this.vertical = this.rideHeight;
    this.freeVertical = false;
    this.targetLateral = 0;
    this.targetVertical = this.rideHeight;
    this.lateralVel = 0;
    this.verticalVel = 0;
    this.speed = PHYSICS.cruiseSpeed * 0.8;
    this.boost = 100;
    this.boosting = false;
    this.alive = true;
    this.finished = false;
    this.lap = 0;
    this.position3 = new THREE.Vector3();
    this.prevPosition = new THREE.Vector3();
    this.quaternion = new THREE.Quaternion();
    this.velocity = new THREE.Vector3();
    this.bank = 0;
    this.pitchVis = 0;
    this.racePosition = index + 1;
    this.recovering = 0;
    this.stunned = 0;

    // Personality timers.
    this.lineTimer = this.rng.float(0, 3);
    this.lineSeed = this.rng.float(0, TAU);
    this.mistakeTimer = this.rng.float(6, 18);
    this.mistakePenalty = 0;
    this.blockTimer = 0;
    this.powerTimer = this.rng.float(4, 14);
    this.shieldTime = 0;
    this.turboTime = 0;

    this.paint = paint;
    this.visual = new CarVisual(render, spec, 1, { trails: true, paint });
    this._sample = {};
    this.distanceToPlayer = 0;
    this.visible = true;
    /* How far off the route centre line this car may sit, and how far away
     * it is still worth drawing. Both are overridden by the combat subclass:
     * a racer belongs in the corridor and is only ever a few hundred metres
     * from it, while a hostile in open airspace belongs kilometres away and
     * has to stay drawn out there for the spread to read at all. `null` means
     * "derive it from the corridor", which is what a racer wants. */
    this.offsetCap = null;
    this.drawRange = 1600;
    /* Set false by the combat director when this car is over the mesh
     * budget for the frame. The car still flies, shoots and paints on the
     * radar; it is simply not worth six draw calls at this distance. */
    this.drawAllowed = true;
  }

  spawn(distance, lateral, vertical) {
    this.pathDir = 1;
    this.freeVertical = false;
    this.distanceAlong = distance;
    this.lateral = this.targetLateral = lateral;
    this.vertical = this.targetVertical = vertical || this.rideHeight;
    this.speed = PHYSICS.cruiseSpeed * 0.85;
    this.health = this.maxHealth;
    this.alive = true;
    this.finished = false;
    this.lap = 0;
    const s = this.world.path.sample(distance, this._sample);
    this.position3.copy(s.pos).addScaledVector(s.right, lateral).addScaledVector(s.up, vertical);
    this.prevPosition.copy(this.position3);
    this.visual.resetTrails();
    this.visual.setVisible(true);
  }

  /** Curvature of the route ahead — used to decide cornering speed. */
  _curvatureAhead(lookahead) {
    const p = this.world.path;
    const look = lookahead * this.pathDir;      // "ahead" is whichever way we fly
    const a = p.sample(this.distanceAlong + look * 0.25, {});
    const b = p.sample(this.distanceAlong + look, {});
    return 1 - clamp01(a.tangent.dot(b.tangent));
  }

  /** Choose the racing line: base wander + gates + obstacles + rivalry. */
  _chooseLine(dt, player, timeScale) {
    const arch = this.arch;
    const path = this.world.path;
    const look = (90 + this.speed * 1.1) * this.pathDir;
    const s = path.sample(this.distanceAlong + look, this._sample);
    const radius = s.radius;

    // 1. Base line — a slow sine wander, tighter for skilled pilots.
    this.lineTimer -= dt;
    if (this.lineTimer <= 0) {
      this.lineTimer = lerp(4.5, 1.6, arch.lineWander) * this.rng.float(0.7, 1.4);
      this.lineSeed = this.rng.float(0, TAU);
    }
    const wander = Math.sin(this.distanceAlong * 0.006 + this.lineSeed);
    let tl = wander * radius * lerp(0.12, 0.46, arch.lineWander) * (1 - this.skill * 0.35);
    let tv = this.rideHeight;

    /* Station keeping. A racer has none — it flies the corridor. A combat
     * car has a slot several kilometres off the centre line, and holding
     * it is the whole reason a formation is a formation: without this the
     * corridor clamp at the bottom of this method pulls a pack spread over
     * eight kilometres back onto the racing line within a second of spawning,
     * and the spread might as well not exist. */
    const station = this._station?.(dt, player);
    if (station) { tl = station.lateral; tv = station.vertical; }

    // 2. Aim for the next gate centre — good pilots line up early.
    const cp = station ? null
      : this.world.checkpointList.find((c) => c.node.dist > this.distanceAlong - 60);
    if (cp) {
      const d = cp.node.dist - this.distanceAlong;
      if (d > 0 && d < 400) {
        const w = smoothstep(1 - d / 400) * this.skill;
        const proj = path.project(cp.pos, cp.node.index, 3);
        tl = lerp(tl, proj.lateral, w * 0.85);
      }
    }

    // 3. Grab nearby rings when it is cheap to do so. A hostile has no interest
    //    in the race furniture — it is here for the player.
    if (!station && this.skill > 0.45) {
      const rings = this.world.ringsNear(this.position3, 120);
      let best = null, bestScore = -Infinity;
      for (const r of rings) {
        const proj = path.project(r.pos, this._nodeHint || 0, 8);
        const ahead = proj.along - this.distanceAlong;
        if (ahead < 14 || ahead > 220) continue;
        const cost = Math.abs(proj.lateral - tl) + Math.abs(proj.vertical - tv);
        const score = (r.kind === 'boost' ? 260 : 120) - cost;
        if (score > bestScore) { bestScore = score; best = proj; }
      }
      if (best && bestScore > 0) tl = lerp(tl, best.lateral, 0.5 * this.skill);
    }

    // 4. Obstacle avoidance — sample what is in the way of the intended line.
    const predict = _v.copy(s.pos).addScaledVector(s.right, tl).addScaledVector(s.up, tv);
    const near = this.world.queryColliders(predict, 34);
    for (const c of near) {
      const proj = path.project(c.pos, s.index, 6);
      const ahead = proj.along - this.distanceAlong;
      if (ahead < -14 || ahead > look * 1.6) continue;
      const dl = tl - proj.lateral, dv = tv - proj.vertical;
      const dist = Math.hypot(dl, dv);
      const clearance = c.radius + this.visual.span * 0.9;
      if (dist < clearance) {
        const push = (clearance - dist + 3.5) * lerp(0.5, 1.15, this.skill);
        if (dist < 1) { tl += push; }
        else { tl += (dl / dist) * push; tv += (dv / dist) * push * 0.7; }
      }
    }

    // 5. Rivalry: block if defending, or pick the opposite side to overtake.
    //    Racing behaviour; a hostile does its own pursuit in `_station`.
    if (!station && player && player.alive) {
      const gap = player.distanceAlong - this.distanceAlong;
      this.blockTimer -= dt;
      if (gap < -8 && gap > -160 && this.rng.next() < arch.blockChance * 0.02) {
        this.blockTimer = 2.4;  // player is behind and closing — cover the line
      }
      if (this.blockTimer > 0) {
        tl = lerp(tl, player.pathOffsetLateral ?? tl, 0.55 * this.aggression);
      } else if (gap > 8 && gap < 220) {
        // Player is ahead — take the other side and commit.
        const side = Math.sign((player.pathOffsetLateral ?? 0) || 1);
        tl = lerp(tl, -side * radius * 0.45, 0.35 * this.aggression);
      }
      // Keep clear of the player's car at close quarters (unless aggressive).
      const sep = this.position3.distanceTo(player.position);
      if (sep < 14) {
        const avoid = lerp(1.0, 0.25, this.aggression);
        _v2.subVectors(this.position3, player.position);
        const node = path.nodes[Math.min(path.nodes.length - 1, this._nodeHint || 0)];
        if (node) tl += _v2.dot(node.right) * 0.6 * avoid;
      }
    }

    // 6. Avoid other rivals.
    if (this.peers) {
      for (const o of this.peers) {
        if (o === this || !o.alive) continue;
        const gap = o.distanceAlong - this.distanceAlong;
        if (gap < -8 || gap > 30) continue;
        const dl = this.lateral - o.lateral;
        const d = Math.abs(dl);
        if (d < 3.4) tl += (d < 0.2 ? 1 : dl / d) * (3.4 - d) * 0.9;
      }
    }

    /* Clamp. A racer is held inside the corridor with a small margin; an
     * car with its own `offsetCap` — a hostile in open airspace — is held
     * inside that instead, because there is no corridor to respect in a fight. */
    const maxOff = this.offsetCap ?? radius * WORLD.deckFraction * 0.94;
    tl = clamp(tl, -maxOff, maxOff);
    // Rivals never leave the deck under their own steam.
    if (!this.freeVertical) tv = this.rideHeight;
    // Backstop. This class is subclassed from another module, so an archetype
    // arriving without a field it reads would otherwise turn into a NaN target
    // — and a NaN here does not throw, it silently teleports the car to
    // coordinates that fail every comparison it is ever tested against.
    this.targetLateral = Number.isFinite(tl) ? tl : 0;
    this.targetVertical = Number.isFinite(tv) ? tv : 0;
  }

  update(dt, player, timeScale = 1) {
    if (!this.alive) { this._updateDead(dt); return; }
    const sdt = dt * timeScale;
    this.prevPosition.copy(this.position3);
    const path = this.world.path;
    const D = this.difficulty;

    this.stunned = Math.max(0, this.stunned - dt);
    this.recovering = Math.max(0, this.recovering - dt);
    this._chooseLine(sdt, player, timeScale);

    /* --- speed decision ------------------------------------------------ */
    const curvature = this._curvatureAhead(130 + this.speed * 1.1);
    // Skilled pilots carry more speed through curvature; weak ones over-slow.
    const cornerFactor = lerp(
      lerp(0.55, 0.86, this.skill),
      1.0,
      1 - clamp01(curvature * lerp(4.5, 2.6, this.skill)),
    );

    // Rubber-banding — subtle, and always weaker on higher difficulties.
    let band = 1;
    if (player && player.alive) {
      const gap = player.distanceAlong - this.distanceAlong;
      band = 1 + clamp(gap / 700, -0.5, 0.5) * D.aiRubberband;
    }

    this.mistakeTimer -= sdt;
    if (this.mistakeTimer <= 0) {
      this.mistakeTimer = lerp(22, 7, this.mistakeRate) * this.rng.float(0.6, 1.6);
      if (this.rng.next() < this.mistakeRate) {
        // A real mistake: overshoot the line and bleed speed for a moment.
        this.mistakePenalty = this.rng.float(0.7, 2.2);
        this.targetLateral += this.rng.gauss(0, 12);
      }
    }
    this.mistakePenalty = Math.max(0, this.mistakePenalty - sdt);
    const mistakeScale = this.mistakePenalty > 0 ? 0.74 : 1;

    // Boost usage: on straights, when behind, or when the archetype is greedy.
    const straight = 1 - clamp01(curvature * 5);
    const wantBoost = this.boost > 22
      && (straight > 0.55 || (player && player.distanceAlong - this.distanceAlong > 70))
      && this.rng.next() < 0.03 + this.arch.boostGreed * 0.06;
    if (wantBoost) this.boosting = true;
    if (this.boosting) {
      this.boost -= PHYSICS.boostDrain * 0.85 * sdt;
      if (this.boost <= 4) this.boosting = false;
    } else {
      this.boost = Math.min(100, this.boost + PHYSICS.boostRegen * sdt);
    }

    // Powers: rivals use Turbo and Shield, gated by difficulty.
    this.powerTimer -= sdt;
    if (this.powerTimer <= 0 && this.rng.next() < this.powerUse) {
      this.powerTimer = lerp(26, 12, this.powerUse) * this.rng.float(0.7, 1.5);
      if (this.health < this.maxHealth * 0.55 || this.rng.bool(0.4)) this.shieldTime = 6;
      else this.turboTime = 4.5;
    } else if (this.powerTimer <= 0) {
      this.powerTimer = 6;
    }
    this.shieldTime = Math.max(0, this.shieldTime - sdt);
    this.turboTime = Math.max(0, this.turboTime - sdt);

    let cap = this.topSpeed * cornerFactor * band * mistakeScale;
    if (this.boosting) cap *= 1.22;
    if (this.turboTime > 0) cap *= 1.32;
    if (this.stunned > 0) cap *= 0.45;
    /* The ceiling is the envelope's, not the nitrous number's. Capping rivals
     * at 445 while the player can reach 500 means nothing on the grid can ever
     * catch you once both stages are lit, which turns every pursuit into a
     * formality. */
    cap = clamp(cap, PHYSICS.minSpeed, SPEED.maxMs);
    /* Approach the target speed at a rate set by the car's acceleration —
     * heavy cars visibly take longer to wind back up out of a corner.
     *
     * `accelScale` rides along because the player's longitudinal axis was
     * halved and the grid has to stay on the same clock: rivals winding up
     * twice as fast out of every corner is not a harder race, it is a
     * different game. Lifting off is not scaled — a car slowing down is not
     * a car accelerating. */
    const rate = this.speed < cap ? (this.accel / 22) * PHYSICS.accelScale : 2.2;
    this.speed = clamp(damp(this.speed, cap, rate, sdt), PHYSICS.minSpeed * 0.6, SPEED.maxMs);

    /* --- integrate along the route ------------------------------------- */
    this.distanceAlong += this.speed * sdt * this.pathDir;
    // Flying backwards off the start of the route is not a place; turn around.
    if (this.distanceAlong < 0) { this.distanceAlong = 0; this.pathDir = 1; }
    path.ensure(this.distanceAlong + 900);

    // Lateral/vertical tracking with a rate limit — this is what produces
    // believable weight instead of instant sidestepping.
    const maxRate = 26 * this.agility * lerp(0.7, 1.25, this.skill);
    const dl = this.targetLateral - this.lateral;
    const dv = this.targetVertical - this.vertical;
    this.lateralVel = damp(this.lateralVel, clamp(dl * 1.8, -maxRate, maxRate), 4.5, sdt);
    this.verticalVel = damp(this.verticalVel, clamp(dv * 1.6, -maxRate * 0.7, maxRate * 0.7), 4.0, sdt);
    this.lateral += this.lateralVel * sdt;
    this.vertical += this.verticalVel * sdt;

    /* Keep the track-space offsets bounded. A rival that ends up outside the
     * rails is a rival driving on thin air, and one whose offset ratchets is a
     * NaN two frames later. */
    const s0 = path.sample(this.distanceAlong, this._sample);
    const offCap = this.offsetCap ?? s0.radius + WORLD.runoff;
    this.lateral = clamp(this.lateral, -offCap, offCap);
    this.vertical = this.freeVertical
      ? clamp(this.vertical, -400, 400)
      : clamp(this.vertical, this.rideHeight - 0.1, this.rideHeight + 14);

    const s = s0;
    this._nodeHint = s.index;
    this.position3.copy(s.pos).addScaledVector(s.right, this.lateral).addScaledVector(s.up, this.vertical);

    /* --- orientation ---------------------------------------------------- */
    this.velocity.subVectors(this.position3, this.prevPosition).divideScalar(Math.max(1e-4, sdt));
    _v.copy(this.velocity);
    if (_v.lengthSq() < 1) _v.copy(s.tangent).multiplyScalar(this.speed * this.pathDir);
    _v.normalize();
    /* Attitude follows the DECK, not the world. A rival in a corkscrew has to
     * go round with the road exactly the way the player does, so `s.up` is the
     * reference and the only thing added on top of it is however far the body
     * is hung out of the direction of travel. */
    const slide = clamp(-this.lateralVel / Math.max(6, maxRate), -1, 1);
    this.bank = damp(this.bank, slide * 0.30, 5, sdt);
    const roll = this.bank + (this.rollBias || 0);
    _v2.copy(s.up).applyAxisAngle(_v, roll);
    _m.lookAt(_v3.set(0, 0, 0), _v, _v2);
    _q.setFromRotationMatrix(_m);
    this.quaternion.slerp(_q, clamp01(sdt * 11));

    this.pitchVis = damp(this.pitchVis, clamp(_v.y * 2, -1, 1), 4, sdt);
    this.distanceToPlayer = player ? this.position3.distanceTo(player.position) : 1e9;

    /* --- visual + LOD ---------------------------------------------------- */
    const show = this.drawAllowed && this.distanceToPlayer < this.drawRange;
    if (show !== this.visible) { this.visible = show; this.visual.setVisible(show); }
    if (show) {
      this.visual.update(sdt, {
        position: this.position3, quaternion: this.quaternion,
        throttle: 0.9, boost: (this.boosting ? 0.8 : 0) + (this.turboTime > 0 ? 0.5 : 0),
        speed01: clamp01(this.speed / PHYSICS.maxSpeed),
        speed01n: clamp01(SPEED.of(this.speed) / SPEED.blurKmh),
        steer: slide, lean: 0, drift: clamp01(Math.abs(slide) - 0.55),
        accel: 0.5, brake: 0, lateralG: slide * 0.8,
        airborne: false, landing: 0, alive: true,
        gLoad: 1 + Math.abs(this.lateralVel) / 12,
        damage01: 1 - this.health / this.maxHealth,
        shield: this.shieldTime > 0, phase: false, turbo: this.turboTime > 0,
      });
    }
  }

  _updateDead(dt) {
    this.velocity.y -= PHYSICS.gravity * 2 * dt;
    // Air resistance on a wreck with no thrust: it slows as it falls.
    this.velocity.multiplyScalar(Math.max(0, 1 - dt * 0.55));
    this.position3.addScaledVector(this.velocity, dt);
    _q.setFromAxisAngle(this._deathAxis || new THREE.Vector3(0, 1, 0), (this._tumble ?? 3) * dt);
    this.quaternion.premultiply(_q);

    // Burning all the way down, at a fixed rate rather than per frame so the
    // trail is the same density however fast the machine is running.
    if (!this._impacted) {
      this._wreckT = (this._wreckT || 0) - dt;
      if (this._wreckT <= 0) {
        this._wreckT = 0.05;
        this.render.vfx.wreckTrail(this.position3, clamp(this.visual.span / 2.2, 0.5, 1.3));
      }
    }

    const ground = this.world.terrainHeight(this.position3.x, this.position3.z);
    if (this.position3.y <= ground + 2 && !this._impacted) {
      this._impacted = true;
      // Ground impact: a second, bigger detonation with a flat shockwave.
      this.render.vfx.explode(this.position3, 9, 0xffb063, _v.set(0, 1, 0));
      this.render.vfx.carKill(this.position3, null, 0xff8a2a, 1.3);
      this.visual.setVisible(false);
    }
    if (this.visible) {
      this.visual.update(dt, {
        position: this.position3, quaternion: this.quaternion,
        throttle: 0, boost: 0, speed01: 0, speed01n: 0, steer: 0, lean: 0,
        drift: 0, accel: 0, brake: 0, lateralG: 0, airborne: true, landing: 0,
        alive: false, gLoad: 0, damage01: 1,
      });
    }
  }

  damage(amount) {
    if (!this.alive) return;
    if (this.shieldTime > 0) { this.render.vfx.explode(this.position3, 5, 0x5fe4ff); return; }
    this.health -= amount;
    this.stunned = 0.5;
    this.render.vfx.sparkBurst(this.position3, null, 18, 0xffcc66);
    if (this.health <= 0) this.destroy();
  }

  destroy() {
    this.alive = false;
    this._impacted = false;
    this._deathAxis = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();

    /* The kill sequence. The wreck keeps the velocity it died with — a car
     * hit at four hundred does not stop and drop straight off the rail, it
     * carries on and comes apart while it goes — plus a tumble it can no
     * longer arrest. From here it is a free body: `freeVertical` lets it leave
     * the deck, which is the only way anything ever does. */
    this.freeVertical = true;
    this.velocity.copy(this.quaternion ? _v.set(0, 0, -1).applyQuaternion(this.quaternion) : _v.set(0, 0, -1))
      .multiplyScalar(this.speed * 0.72);
    this.velocity.y += 4;
    this.render.vfx.carKill(this.position3, this.velocity,
      this.livery ?? 0xffa040, clamp(this.visual.span / 2.2, 0.7, 1.6));
    this._tumble = 3.4 + Math.random() * 4.5;
    this._wreckT = 0;
    // Rivals rejoin after a short recovery so the grid never empties out.
    this.respawnTimer = 6;
  }

  tryRespawn(dt, playerDistance) {
    if (this.alive) return;
    this.respawnTimer -= dt;
    if (this.respawnTimer > 0) return;
    this.spawn(Math.max(0, playerDistance - 900 + Math.random() * 400),
      (Math.random() - 0.5) * 200, (Math.random() - 0.5) * 90);
    this._impacted = false;
  }

  dispose() { this.visual.dispose(); }
}

/* ===========================================================================
 * TRAFFIC — civilian / cargo / drone car sharing the airspace
 * ======================================================================== */

/**
 * Civilian traffic on the sky road.
 *
 * The deck is a public road, not a closed circuit. Haulers, service vans and
 * maintenance drones use it too — slower than the field, in the outside lanes,
 * and entirely uninterested in getting out of the way. They are what turns a
 * long straight from a throttle-held pause into a decision, and they are the
 * one hazard in the game that is genuinely moving.
 */
function buildTrafficGeometry(kind) {
  const parts = [];
  if (kind === 'hauler') {
    // Long articulated freight rig.
    const cab = new THREE.BoxGeometry(2.5, 2.9, 5.4);
    cab.translate(0, 1.9, -4.6); parts.push(cab);
    const nose = new THREE.BoxGeometry(2.3, 1.2, 1.6);
    nose.translate(0, 0.9, -7.6); parts.push(nose);
    const trailer = new THREE.BoxGeometry(2.6, 3.2, 12.6);
    trailer.translate(0, 2.4, 3.2); parts.push(trailer);
    for (const z of [-5.4, 1.2, 4.2, 7.2]) {
      for (const x of [-1.25, 1.25]) {
        const w = new THREE.CylinderGeometry(0.52, 0.52, 0.4, 8);
        w.rotateZ(Math.PI / 2); w.translate(x, 0.52, z); parts.push(w);
      }
    }
  } else if (kind === 'van') {
    const body = new THREE.BoxGeometry(2.1, 2.2, 5.8);
    body.translate(0, 1.5, 0); parts.push(body);
    const cab = new THREE.BoxGeometry(2.0, 1.2, 1.9);
    cab.translate(0, 1.9, -2.6); parts.push(cab);
    for (const z of [-1.8, 2.0]) {
      for (const x of [-1.0, 1.0]) {
        const w = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 8);
        w.rotateZ(Math.PI / 2); w.translate(x, 0.42, z); parts.push(w);
      }
    }
  } else if (kind === 'coach') {
    // Long-distance passenger coach. Tall, wide and slow — the one piece of
    // traffic you cannot see past, which is what makes it interesting.
    const body = new THREE.BoxGeometry(2.7, 3.1, 11.4);
    body.translate(0, 2.0, 0); parts.push(body);
    const glass = new THREE.BoxGeometry(2.72, 1.0, 9.0);
    glass.translate(0, 2.9, -0.4); parts.push(glass);
    const nose = new THREE.BoxGeometry(2.5, 1.4, 1.2);
    nose.translate(0, 1.5, -6.0); parts.push(nose);
    for (const z of [-4.2, 3.4, 4.9]) {
      for (const x of [-1.32, 1.32]) {
        const w = new THREE.CylinderGeometry(0.5, 0.5, 0.36, 8);
        w.rotateZ(Math.PI / 2); w.translate(x, 0.5, z); parts.push(w);
      }
    }
  } else if (kind === 'compact') {
    // A small civilian hatchback. The most numerous thing on any road, and
    // the only traffic that moves fast enough to be worth slipstreaming.
    const body = new THREE.BoxGeometry(1.75, 0.86, 3.9);
    body.translate(0, 0.72, 0); parts.push(body);
    const cabin = new THREE.BoxGeometry(1.6, 0.72, 2.0);
    cabin.translate(0, 1.44, 0.15); parts.push(cabin);
    for (const z of [-1.32, 1.36]) {
      for (const x of [-0.82, 0.82]) {
        const w = new THREE.CylinderGeometry(0.32, 0.32, 0.26, 8);
        w.rotateZ(Math.PI / 2); w.translate(x, 0.32, z); parts.push(w);
      }
    }
  } else { // drone — maintenance quad, hovering just off the deck
    const body = new THREE.OctahedronGeometry(0.55, 0);
    body.scale(1, 0.6, 1.6); body.translate(0, 1.5, 0); parts.push(body);
    for (const [x, z] of [[-0.9, -0.9], [0.9, -0.9], [-0.9, 0.9], [0.9, 0.9]]) {
      const rotor = new THREE.CylinderGeometry(0.45, 0.45, 0.06, 8);
      rotor.translate(x, 1.7, z); parts.push(rotor);
    }
  }
  const merged = mergeGeometriesSafe(parts);
  merged?.computeBoundingSphere();
  return merged;
}

/* Collision radius per kind, which is HALF THE VEHICLE'S LENGTH — an
 * articulated hauler is eighteen metres of trailer and a compact is under
 * four. These were all sized off the width before, which made an articulated
 * rig a 3.6 m ball that a car could drive most of the way through. */
const TRAFFIC_RADIUS = { hauler: 6.4, coach: 5.4, van: 2.9, compact: 1.9, drone: 1.2 };
/* How much of the impact the car eats, per kind. Hitting fourteen tonnes of
 * articulated freight is not the same event as clipping a maintenance drone,
 * and a collision model that cannot tell them apart makes the drone the most
 * lethal object on the road. 1.0 is "as heavy as the car". */
const TRAFFIC_HEFT = { hauler: 1.45, coach: 1.30, van: 1.0, compact: 0.82, drone: 0.34 };
/** Cruise speed band per kind, m/s. A compact keeps up; a hauler does not. */
const TRAFFIC_SPEED = {
  hauler: [20, 34], coach: [24, 38], van: [26, 46], compact: [34, 58], drone: [8, 22],
};

class TrafficCar {
  constructor(mesh, kind, radius) {
    this.mesh = mesh;
    this.kind = kind;
    this.radius = radius;
    this.pos = mesh.position;
    this.vel = new THREE.Vector3();
    this.active = false;
    this.life = 0;
    this.damage = 22;
    this.heft = TRAFFIC_HEFT[kind] ?? 1;
    this.soft = false;
    this.type = 'traffic';
    /* Track-space state. Traffic drives the deck like everything else, so it
     * corners with the road instead of ploughing straight through the rail on
     * the first bend. */
    this.distanceAlong = 0;
    this.lateral = 0;
    this.speed = 0;
    /* Wreck state. A wrecked vehicle has left track space and is falling
     * through the world under its own velocity — it is scenery at that point,
     * not a hazard, so it is off the collider list the frame it is hit. */
    this.wrecked = false;
    this.spin = new THREE.Vector3();
    this.fall = new THREE.Vector3();
  }
}

export class TrafficManager {
  constructor(render, world, quality, difficulty) {
    this.render = render;
    this.world = world;
    this.quality = quality;
    this.difficulty = difficulty;
    this.rng = new RNG(world.seed + 991);
    this.pool = [];
    this.active = [];
    this.spawnTimer = 2;
    this.densityScale = 1;

    this.debris = [];

    this.geos = {
      hauler: buildTrafficGeometry('hauler'),
      coach: buildTrafficGeometry('coach'),
      van: buildTrafficGeometry('van'),
      compact: buildTrafficGeometry('compact'),
      drone: buildTrafficGeometry('drone'),
    };
    this.mats = {
      hauler: render.materials.structure(0xdbe0e4, 0.35, 0.52),
      coach: render.materials.structure(0xc4ccd2, 0.3, 0.46),
      van: render.materials.structure(0x8a9364, 0.4, 0.62),
      compact: render.materials.structure(0xb0473c, 0.42, 0.44),
      drone: render.materials.structure(0x2c3138, 0.75, 0.4),
    };
    this.lightMat = render.materials.emissiveBasic(0xff3b30);

    /* ---- how much traffic there is ---------------------------------------
     * Difficulty counts twice, deliberately. It sets how MANY vehicles can be
     * on the road at once (this pool) and, in update(), how often another one
     * joins — so a step up in difficulty is a visibly busier road rather than
     * the same handful of haulers arriving slightly more often. Casual runs a
     * near-empty deck; Extreme runs one you have to thread.
     *
     * Squaring the difficulty term is what makes the top of the range feel
     * like a different road: 1.35 becomes 1.82, while 0.5 becomes 0.25. */
    const diffWeight = difficulty.trafficDensity * difficulty.trafficDensity;
    const cap = clamp(Math.round(30 * quality.preset.trafficDensity * diffWeight), 4, 44);
    /* The mix, not a rotation. Compacts and vans are what a road is mostly
     * made of; haulers and coaches are the ones you have to plan around. */
    const MIX = ['compact', 'van', 'compact', 'hauler', 'compact', 'van',
      'coach', 'compact', 'drone', 'van', 'hauler', 'compact'];
    for (let i = 0; i < cap; i++) {
      const kind = MIX[i % MIX.length];
      const g = new THREE.Group();
      const body = new THREE.Mesh(this.geos[kind], this.mats[kind]);
      g.add(body);
      // Rear marker light, so a hauler at the end of a straight is a hauler
      // you saw rather than one you found.
      const light = new THREE.Mesh(new THREE.SphereGeometry(0.22, 5, 4), this.lightMat);
      light.position.set(0, kind === 'drone' ? 1.9 : 1.6,
        kind === 'hauler' ? 9.6 : kind === 'coach' ? 5.8 : kind === 'compact' ? 2.0 : 3.0);
      g.add(light);
      g.visible = false;
      render.scene.add(g);
      const car = new TrafficCar(g, kind, TRAFFIC_RADIUS[kind] || 2.2);
      /* The collider record IS the vehicle, and the player collides against
       * collider records without ever knowing where they came from. A back
       * reference is what lets an impact take the thing it hit off the road
       * rather than bouncing off it like a bollard. */
      car.manager = this;
      this.pool.push(car);
    }
    this._s = {};
  }

  spawn(playerDistance, atDistance = null) {
    const t = this.pool.find((x) => !x.active && !x.wrecked);
    if (!t) return null;
    const path = this.world.path;
    t.distanceAlong = atDistance ?? (playerDistance + this.rng.float(420, 1500));
    const s = path.sample(t.distanceAlong, this._s);
    const deckW = s.radius * WORLD.deckFraction;
    // Outside lanes. The racing line down the middle stays clear.
    t.lateral = this.rng.sign() * this.rng.float(deckW * 0.45, deckW * 0.88);
    const band = TRAFFIC_SPEED[t.kind] || [22, 46];
    t.speed = this.rng.float(band[0], band[1]);
    t.mesh.visible = true;
    t.active = true;
    t.wrecked = false;
    t.life = 70;
    this._place(t, s);
    this.active.push(t);
    return t;
  }

  /**
   * Spawn a convoy: several vehicles nose to tail in the same lane.
   *
   * Traffic that arrives one at a time is a slalom. Traffic that arrives in
   * threes is a decision — commit to the overtake before the gap closes, or
   * sit behind it and lose the position. This is the whole reason the higher
   * difficulties feel like a different road rather than the same one with the
   * spawn timer turned down.
   */
  spawnConvoy(playerDistance, n) {
    const base = playerDistance + this.rng.float(520, 1600);
    const lead = this.spawn(playerDistance, base);
    if (!lead) return;
    for (let i = 1; i < n; i++) {
      const follower = this.spawn(playerDistance, base - i * this.rng.float(26, 54));
      if (!follower) break;
      // Same lane, same pace: a convoy, not three cars that happen to be near.
      follower.lateral = lead.lateral + this.rng.float(-1.2, 1.2);
      follower.speed = lead.speed * this.rng.float(0.97, 1.03);
      this._place(follower, this.world.path.sample(follower.distanceAlong, this._s));
    }
  }

  /**
   * Something hit this vehicle hard enough to take it out of the game.
   *
   * It leaves the collider list immediately — a wreck in mid-air is not a
   * second obstacle to hit — and finishes its life as debris, thrown along
   * the impact direction and tumbling as it falls away from the deck.
   */
  wreck(t, dir) {
    if (t.wrecked) return;
    const i = this.active.indexOf(t);
    if (i >= 0) this.active.splice(i, 1);
    t.wrecked = true;
    t.life = 4.5;
    t.fall.copy(t.vel).addScaledVector(dir, 26 + this.rng.float(0, 18));
    t.fall.y += this.rng.float(4, 13);
    t.spin.set(this.rng.float(-5, 5), this.rng.float(-4, 4), this.rng.float(-7, 7));
    this.debris.push(t);
    this.render.vfx.explode(t.pos, t.kind === 'drone' ? 5 : 11, 0xffa040);
  }

  _place(t, s) {
    const lift = t.kind === 'drone' ? 1.2 : 0;
    t.pos.copy(s.pos).addScaledVector(s.right, t.lateral).addScaledVector(s.up, lift);
    _m.lookAt(_v3.set(0, 0, 0), s.tangent, s.up);
    t.mesh.quaternion.setFromRotationMatrix(_m);
    t.vel.copy(s.tangent).multiplyScalar(t.speed);
  }

  update(dt, playerDistance, playerPos, timeScale = 1) {
    const density = this.quality.preset.trafficDensity * this.difficulty.trafficDensity * this.densityScale;
    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      /* Both ends of this pulled down: a busy road is one where the next
       * vehicle is already there, not one where it turns up eventually. */
      this.spawnTimer = lerp(2.6, 0.42, clamp01(density)) * this.rng.float(0.65, 1.35);
      /* Convoys start appearing around Normal and are the rule by Extreme. */
      const convoyChance = clamp01((density - 0.55) * 0.9);
      if (this.rng.next() < convoyChance) {
        this.spawnConvoy(playerDistance, this.rng.int(2, density > 1.1 ? 4 : 3));
      } else {
        this.spawn(playerDistance);
      }
    }
    this._updateDebris(dt);
    const path = this.world.path;
    for (let i = this.active.length - 1; i >= 0; i--) {
      const t = this.active[i];
      t.distanceAlong += t.speed * dt * timeScale;
      t.life -= dt;
      const s = path.sample(t.distanceAlong, this._s);
      this._place(t, s);
      if (t.kind === 'drone') t.mesh.rotation.y += dt * 1.4;
      // Retire anything the field has left well behind, or that has run on
      // far enough ahead that nobody is going to reach it.
      const gap = t.distanceAlong - playerDistance;
      if (t.life <= 0 || gap < -260 || gap > 2600) {
        t.active = false; t.mesh.visible = false;
        this.active.splice(i, 1);
      }
    }
  }
  /** Wrecks falling away from the deck. Rendered, never collided with. */
  _updateDebris(dt) {
    for (let i = this.debris.length - 1; i >= 0; i--) {
      const t = this.debris[i];
      t.fall.y -= 9.81 * dt;
      t.pos.addScaledVector(t.fall, dt);
      t.mesh.rotation.x += t.spin.x * dt;
      t.mesh.rotation.y += t.spin.y * dt;
      t.mesh.rotation.z += t.spin.z * dt;
      t.life -= dt;
      if (t.life <= 0) {
        t.wrecked = false; t.active = false; t.mesh.visible = false;
        t.mesh.rotation.set(0, 0, 0);
        this.debris.splice(i, 1);
      }
    }
  }

  /** Exposed to the collision system as dynamic colliders. */
  colliders() { return this.active; }

  setDensity(v) { this.densityScale = v; }

  dispose() {
    for (const t of this.pool) this.render.scene.remove(t.mesh);
    for (const g of Object.values(this.geos)) g?.dispose();
    this.pool.length = 0; this.active.length = 0; this.debris.length = 0;
  }
}

/* ===========================================================================
 * RACE DIRECTOR — grid, standings, overtakes
 * ======================================================================== */

export class RaceDirector {
  constructor(render, world, quality, difficulty, opts = {}) {
    this.render = render;
    this.world = world;
    this.difficulty = difficulty;
    this.quality = quality;
    this.racers = [];
    this.events = [];
    this.playerPosition = 1;
    this.gridSize = 1;
    this.rng = new RNG(world.seed + 4242);
    this.enabled = opts.rivals !== false;
    this.traffic = new TrafficManager(render, world, quality, difficulty);
    // Traffic is collidable by the player and by rivals — register it with the
    // world so there is a single place collision queries have to look.
    world.dynamicColliders = this.traffic.active;
    this._prevPlayerPos = 1;
    this._standings = [];
  }

  /** Build the rival grid. Archetype spread widens with difficulty. */
  createGrid(playerSpec, count, startDistance = 0) {
    this.dispose(false);
    if (!this.enabled) { this.gridSize = 1; return; }
    const D = this.difficulty;
    // Pick archetypes weighted toward the harder end as difficulty rises.
    const pool = ARCHETYPES.slice();
    const chosen = [];
    for (let i = 0; i < count; i++) {
      const bias = clamp01(D.aiSkill + this.rng.float(-0.25, 0.25));
      pool.sort((a, b) => Math.abs(a.skill - bias) - Math.abs(b.skill - bias));
      const pick = pool[Math.min(pool.length - 1, Math.floor(Math.abs(this.rng.gauss(0, 1.6))))];
      chosen.push(pick);
    }
    /* Every rival drives the same car as the player — there is one in the
     * roster, and it is the right one. What separates them on the grid is the
     * archetype: skill, line, aggression and how greedily they spend nitrous,
     * which was always where the difference actually came from.
     *
     * What separates them on SCREEN is paint. A grid of eight identical cars
     * is a grid you cannot read — you lose track of which one you just passed
     * and whether the car ahead is the one that has been holding you up for a
     * lap. A colour each fixes that for the cost of one material per car, and
     * it costs nothing else: same model, same geometry, same everything.
     *
     * The palette is deliberately high-contrast against each other AND
     * against the player's own blue, and it walks in order so a full grid is
     * always eight different colours rather than eight rolls of a die. */
    const rivalSpec = CARS_BY_ID[playerSpec.id] || CARS[0];
    for (let i = 0; i < count; i++) {
      const arch = chosen[i];
      const paint = RIVAL_PAINT[i % RIVAL_PAINT.length];
      const r = new AIRacer(this.render, this.world, rivalSpec, arch, D, i, this.world.seed, paint);
      /* A staggered grid, two abreast down the deck. Rows are eight metres
       * apart and the lanes are three, which is a real starting grid rather
       * than a line of cars occupying the same metre of road. */
      const row = Math.floor(i / 2), col = (i % 2) ? 1 : -1;
      r.spawn(
        startDistance - 10 - row * 8 + this.rng.float(-1.2, 1.2),
        col * 3.2 + this.rng.float(-0.6, 0.6),
        r.rideHeight,
      );
      this.racers.push(r);
    }
    for (const r of this.racers) r.peers = this.racers;
    this.gridSize = this.racers.length + 1;
  }

  update(dt, player, timeScale = 1) {
    if (this.enabled) {
      for (const r of this.racers) {
        if (r.alive) r.update(dt, player, timeScale);
        else { r.update(dt, player, timeScale); r.tryRespawn(dt, player.distanceAlong); }
      }
      this._resolveContacts(dt, player);
      this._updateStandings(player);
    }
    this.traffic.update(dt, player.distanceAlong, player.position, timeScale);
  }

  /** Player↔rival contact and rival↔obstacle contact. */
  _resolveContacts(dt, player) {
    const pr = player.visual.span * 0.42;
    for (const r of this.racers) {
      if (!r.alive) continue;
      // Rival vs world obstacles.
      const near = this.world.queryColliders(r.position3, 24);
      for (const c of near) {
        const rr = c.radius + r.visual.span * 0.42;
        if (r.position3.distanceToSquared(c.pos) < rr * rr) {
          r.damage(c.soft ? 6 : 16);
          r.speed *= 0.72;
          r.targetLateral += (r.lateral > 0 ? 1 : -1) * 7;
          break;
        }
      }
      if (!player.alive) continue;
      // Player vs rival.
      const rr = pr + r.visual.span * 0.42;
      const d = r.position3.distanceTo(player.position);
      if (d < rr) {
        if (player.collisionCooldown <= 0 && player.invulnerable <= 0) {
          player.collisionCooldown = 0.4;
          _v.subVectors(player.position, r.position3).normalize();
          if (!isFinite(_v.x)) _v.set(0, 1, 0);
          /* Trading paint is resolved in TRACK space, because that is where
           * both cars live: the push goes into the player's lateral velocity
           * across the deck, not into a world-space position the next frame
           * would overwrite anyway. */
          const node = this.world.path.nodes[player.pathHint || 0];
          const lat = node ? _v.dot(node.right) : Math.sign(_v.x);
          player.lateral += lat * (rr - d + 0.3);
          player.lateralVel += lat * player.speed * 0.22;
          if (!player.shieldActive) {
            player.applyDamage(14 * this.difficulty.damageScale, 'rival');
            player.speed *= 0.86;
          }
          r.damage(10);
          r.targetLateral -= lat * 6;
          this.render.vfx.sparkBurst(r.position3, _v, 22, 0xffcc66);
          this.render.rig.addShake(0.6, 24);
          this.events.push({ type: 'rivalContact', racer: r });
        }
      } else if (d < rr + 5.5) {
        // Close pass — taking paint off a rival without touching them.
        if (!r._nearMissCooldown || r._nearMissCooldown <= 0) {
          r._nearMissCooldown = 1.2;
          this.events.push({ type: 'nearMiss', closeness: 1 - (d - rr) / 5.5, racer: r });
          this.render.rig.addShake(0.18, 30);
        }
      }
      if (r._nearMissCooldown > 0) r._nearMissCooldown -= dt;
    }
  }

  _updateStandings(player) {
    const list = this._standings;
    list.length = 0;
    list.push({ isPlayer: true, dist: player.distanceAlong, ref: player });
    for (const r of this.racers) list.push({ isPlayer: false, dist: r.distanceAlong, ref: r });
    list.sort((a, b) => b.dist - a.dist);
    for (let i = 0; i < list.length; i++) {
      if (list[i].isPlayer) this.playerPosition = i + 1;
      else list[i].ref.racePosition = i + 1;
    }
    if (this.playerPosition !== this._prevPlayerPos) {
      const gained = this.playerPosition < this._prevPlayerPos;
      this.events.push({
        type: gained ? 'overtake' : 'overtaken',
        position: this.playerPosition,
        from: this._prevPlayerPos,
      });
      this._prevPlayerPos = this.playerPosition;
    }
  }

  get standings() { return this._standings; }

  drainEvents() { const e = this.events.slice(); this.events.length = 0; return e; }

  dispose(full = true) {
    for (const r of this.racers) r.dispose();
    this.racers.length = 0;
    this._prevPlayerPos = 1;
    if (full) this.traffic.dispose();
  }
}
