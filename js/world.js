/**
 * ALPHA SKY CAR RACE 3D — world.js
 * ---------------------------------------------------------------------------
 * The procedural world: a suspended rollercoaster road, and the land it hangs
 * over.
 *
 *   TerrainField — analytic heightfield (a pure function of x,z + seed) so the
 *                  road generator, the mesh builder and the AI all agree on
 *                  where the ground is without sharing state.
 *   RacePath     — the seeded track spline, grown segment by segment from the
 *                  coaster segment table, guaranteed driveable.
 *   CoasterRoad  — the deck, curbs, guard rails and support pylons.
 *   TerrainMesh  — geo-clipmap tiles around the car (4 LOD rings).
 *   WorldChunk   — one streamed slice of track content: checkpoints, boost
 *                  gates, track furniture, clouds, landmarks, colliders.
 *   World        — orchestration, streaming, weather, events, queries.
 */

import * as THREE from 'three';
import { mergeGeometriesSafe } from './renderer.js';
import {
  WORLD, SEGMENTS, SEGMENTS_BY_ID, WEATHER, BIOMES_BY_ID, RNG, clamp, clamp01, lerp,
  smoothstep, fbm2, ridged2, hash2, TAU, damp,
} from './config.js';
import { disposeObject } from './performance.js';

/**
 * How much longer than the segment table every stretch of road is built.
 *
 * Curvature is turn over distance and grade is rise over distance, so the one
 * lever that makes the whole road gentler without changing a single segment's
 * character is to give each of them more road to do it in. At 2.15 a corner
 * that the table describes in 900 m is laid out over nearly two kilometres,
 * which is what turns a set of folds into a road somebody surveyed.
 */
const PATH_STRETCH = 2.15;

/** Nodes of flat, straight, level deck at the start of every road. */
const START_LINE_NODES = 6;

/** Odds a segment carries a jump ramp, and the least road between two. */
const RAMP_CHANCE = 0.30;
const RAMP_MIN_GAP = 1900;

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _m1 = new THREE.Matrix4();
const _c1 = new THREE.Color();

/* ===========================================================================
 * COLLIDER SHAPES
 * ------------------------------------------------------------------------
 * A collider used to be one thing: a sphere. That is the right primitive for a
 * boulder and completely the wrong one for architecture. A half-torus arch, a
 * gateway, a twin-tower pair with a plaza between them and a hollow curtain
 * wall all have a large, obvious hole in the middle, and a bounding sphere
 * fills that hole with solid air — which is why a car lined up perfectly
 * through the opening still died half a kilometre short of it.
 *
 * Every collider therefore now carries a *shape* alongside the bounding sphere
 * the broadphase still uses:
 *
 *   sphere  radius only               — rocks, debris, traffic, soft props
 *   box     half-extents + rotation   — every slab, shaft, deck and wall
 *
 * and anything that is genuinely a ring — a torus arch, an open cylinder —
 * is DECOMPOSED at build time into a chain of small boxes following the
 * material, so the hole in the middle is hole. `radius` stays on every record
 * as the broadphase bound, so chunk rejection, the radar and the forward
 * hazard scan keep working unchanged.
 *
 * The narrow phase is a slab test against the box expanded by the car's
 * own radius (a Minkowski sum, rounded corners squared off). That is exact
 * along the flight vector, needs no sampling, and therefore cannot tunnel
 * through a thin wall at Mach 30.
 * ======================================================================== */

const _cbA = new THREE.Vector3();
const _cbB = new THREE.Vector3();
const _cbQ = new THREE.Quaternion();

/**
 * Build a box collider from a world-space centre, half-extents and rotation.
 * `radius` is derived so the broadphase bound always encloses the box.
 */
export function boxCollider(pos, half, quat, props) {
  return {
    pos, radius: Math.hypot(half.x, half.y, half.z),
    half, quat: quat ? quat.clone() : new THREE.Quaternion(),
    object: null, spin: 0, hub: null, ...props,
  };
}

/**
 * Swept-sphere narrow phase.
 *
 * @param c        the collider record
 * @param from     segment start (last frame's position)
 * @param dir      normalised segment direction
 * @param len      segment length
 * @param r        the car's own collision radius
 * @param out      receives the contact point when a hit is reported
 * @returns distance along the segment to first contact, or -1 for a miss
 */
export function sweepCollider(c, from, dir, len, r, out) {
  if (!c.half) {
    // --- sphere -----------------------------------------------------------
    _cbA.subVectors(c.pos, from);
    const t = clamp(_cbA.dot(dir), 0, len);
    _cbB.copy(from).addScaledVector(dir, t);
    const hitR = c.radius + r;
    if (_cbB.distanceToSquared(c.pos) >= hitR * hitR) return -1;
    out.copy(_cbB);
    return t;
  }

  // --- oriented box, expanded by the car radius -----------------------
  _cbQ.copy(c.quat).invert();
  _cbA.subVectors(from, c.pos).applyQuaternion(_cbQ);      // start in box space
  _cbB.copy(dir).applyQuaternion(_cbQ);                    // direction in box space
  const ex = c.half.x + r, ey = c.half.y + r, ez = c.half.z + r;

  let tMin = 0, tMax = len;
  const axis = (p, d, e) => {
    if (Math.abs(d) < 1e-8) return p >= -e && p <= e;       // parallel: inside the slab?
    const inv = 1 / d;
    let t1 = (-e - p) * inv, t2 = (e - p) * inv;
    if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    return tMax >= tMin;
  };
  if (!axis(_cbA.x, _cbB.x, ex)) return -1;
  if (!axis(_cbA.y, _cbB.y, ey)) return -1;
  if (!axis(_cbA.z, _cbB.z, ez)) return -1;
  if (tMin > len || tMax < 0) return -1;

  const t = Math.max(0, tMin);
  out.copy(from).addScaledVector(dir, t);
  return t;
}

/**
 * Shortest distance from a point to the collider's surface. Negative inside.
 * Used for the near-miss ring and the forward hazard scan, both of which want
 * "how close did that actually come" rather than a yes/no.
 */
export function colliderDistance(c, point) {
  if (!c.half) return point.distanceTo(c.pos) - c.radius;
  _cbQ.copy(c.quat).invert();
  _cbA.subVectors(point, c.pos).applyQuaternion(_cbQ);
  const dx = Math.abs(_cbA.x) - c.half.x;
  const dy = Math.abs(_cbA.y) - c.half.y;
  const dz = Math.abs(_cbA.z) - c.half.z;
  if (dx <= 0 && dy <= 0 && dz <= 0) return Math.max(dx, Math.max(dy, dz));
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0));
}

/**
 * Separation vector that pushes a sphere of radius `r` out of the collider.
 * Writes a unit normal into `outNormal` and returns the depth to travel.
 */
export function colliderEscape(c, point, r, outNormal) {
  if (!c.half) {
    outNormal.subVectors(point, c.pos);
    const d = outNormal.length();
    if (d < 1e-4) { outNormal.set(0, 1, 0); return c.radius + r; }
    outNormal.divideScalar(d);
    return Math.max(0, c.radius + r - d);
  }
  _cbQ.copy(c.quat).invert();
  _cbA.subVectors(point, c.pos).applyQuaternion(_cbQ);
  // Penetration on each axis of the expanded box; the shallowest one is the
  // face the car actually came through.
  const px = c.half.x + r - Math.abs(_cbA.x);
  const py = c.half.y + r - Math.abs(_cbA.y);
  const pz = c.half.z + r - Math.abs(_cbA.z);
  if (px <= 0 || py <= 0 || pz <= 0) {
    // Already outside: push along the nearest-surface direction.
    outNormal.set(
      px <= 0 ? Math.sign(_cbA.x || 1) : 0,
      py <= 0 ? Math.sign(_cbA.y || 1) : 0,
      pz <= 0 ? Math.sign(_cbA.z || 1) : 0,
    ).normalize().applyQuaternion(c.quat);
    if (!Number.isFinite(outNormal.x)) outNormal.set(0, 1, 0);
    return 0;
  }
  let depth = px, nx = Math.sign(_cbA.x || 1), ny = 0, nz = 0;
  if (py < depth) { depth = py; nx = 0; ny = Math.sign(_cbA.y || 1); nz = 0; }
  if (pz < depth) { depth = pz; nx = 0; ny = 0; nz = Math.sign(_cbA.z || 1); }
  outNormal.set(nx, ny, nz).applyQuaternion(c.quat);
  return depth;
}

/* ===========================================================================
 * TERRAIN FIELD
 * ======================================================================== */

export class TerrainField {
  constructor(seed, biome) {
    this.seed = seed >>> 0;
    this.biome = biome;
    const r = biome.relief;
    this.scale = r.scale;
    this.maxHeight = r.height;
    this.ridgeAmt = r.ridge;
    this.roughness = r.roughness;
    this.plateau = r.plateau;
    this.waterLevel = r.water * r.height * 0.55;
    this.snowLine = biome.ground.snowLine;
    this.colors = {
      base: new THREE.Color(biome.ground.base),
      high: new THREE.Color(biome.ground.high),
      low: new THREE.Color(biome.ground.low),
      rock: new THREE.Color(biome.ground.rock),
      water: new THREE.Color(biome.ground.water),
      // Dry basin floor: the rock colour, drained of saturation and lifted,
      // which is what a bed looks like once the water has gone.
      bed: new THREE.Color(biome.ground.bed ?? biome.ground.rock),
    };
  }

  /**
   * Analytic terrain elevation in metres. Deterministic and side-effect free.
   * `lod` drops octaves for distant work — detail below a few metres is
   * invisible from 20 km away but costs the same to evaluate.
   */
  height(x, z, lod = 0) {
    const s = this.scale;
    const sx = x * s, sz = z * s;
    const oBase = lod >= 3 ? 3 : lod >= 2 ? 4 : 6;
    const oRidge = lod >= 3 ? 2 : lod >= 2 ? 3 : 5;
    const base = fbm2(sx, sz, this.seed, oBase, 2.03, 0.5);
    const ridge = this.ridgeAmt > 0.02 ? ridged2(sx * 0.72, sz * 0.72, this.seed + 7717, oRidge, 2.07, 0.52) : 0;
    let h = lerp(base, ridge, this.ridgeAmt);
    h = h * 0.5 + 0.5;                              // 0..1
    // Plateau/mesa shaping: push mid values toward flats and cliffs.
    const p = this.plateau;
    if (p > 0.01) h = lerp(h, smoothstep(clamp01((h - 0.22) / 0.34)) * 0.82 + h * 0.18, p);
    // Continental mask so the venue has genuine large-scale variety.
    const mask = fbm2(sx * 0.18, sz * 0.18, this.seed + 4241, lod >= 2 ? 2 : 3) * 0.5 + 0.5;
    h *= lerp(0.45, 1.25, mask);
    let out = Math.pow(clamp01(h), 1.35) * this.maxHeight;
    if (lod < 2) out += fbm2(sx * 5.3, sz * 5.3, this.seed + 313, 3) * this.maxHeight * 0.045 * this.roughness;
    if (lod < 1) out += fbm2(sx * 17.0, sz * 17.0, this.seed + 919, 2) * this.maxHeight * 0.012 * this.roughness;
    return out;
  }

  /** Height clamped at the water surface — what a car actually hits. */
  surface(x, z, lod = 0) {
    const h = this.height(x, z, lod);
    return h < this.waterLevel ? this.waterLevel : h;
  }

  slope(x, z, d = 40, lod = 2) {
    const hl = this.height(x - d, z, lod), hr = this.height(x + d, z, lod);
    const hd = this.height(x, z - d, lod), hu = this.height(x, z + d, lod);
    return Math.min(1, Math.hypot(hr - hl, hu - hd) / (d * 2.2));
  }

  /** Vertex colour: altitude ramp + slope rock + snow line + shoreline. */
  colorAt(h, slope, out = _c1) {
    const c = this.colors;
    const t = clamp01(h / (this.maxHeight * 0.95));
    out.copy(c.low).lerp(c.base, smoothstep(clamp01(t / 0.42)));
    out.lerp(c.high, smoothstep(clamp01((t - 0.42) / 0.5)));
    out.lerp(c.rock, clamp01((slope - 0.32) * 1.9));
    if (h > this.snowLine) {
      const snow = clamp01((h - this.snowLine) / Math.max(160, this.maxHeight * 0.20));
      out.r = lerp(out.r, 0.95, snow * (1 - slope * 0.55));
      out.g = lerp(out.g, 0.97, snow * (1 - slope * 0.55));
      out.b = lerp(out.b, 1.00, snow * (1 - slope * 0.55));
    }
    // Basin floors. There is no standing water anywhere in the game, so the
    // lowest ground reads as the dry bed it is — silt, gravel and pan salt —
    // rather than being tinted toward a shoreline that does not exist.
    if (h < this.waterLevel + 26) {
      out.lerp(c.bed, clamp01((this.waterLevel + 26 - h) / 60) * 0.7);
    }
    return out;
  }
}

/* ===========================================================================
/* ===========================================================================
 * THE COASTER ROAD — path generation
 * ------------------------------------------------------------------------
 * Grown lazily: `ensure(distance)` extends the node list by whole segments.
 * Every node carries its own deck half-width, bank angle and risk so
 * downstream systems (content placement, the road mesh, AI, HUD) never need to
 * re-derive them.
 *
 * WHAT MAKES IT A ROLLERCOASTER RATHER THAN A ROAD
 *
 * Three things, and all three are in `_buildSegment`:
 *
 *   BANK. A corner is not a flat corner. The deck rolls into its own turn by
 *   an angle proportional to how hard it is turning and to the segment's own
 *   `bank` weight, which is what lets a hairpin be taken at a speed a flat one
 *   never could — and what makes the horizon tip over when you enter it.
 *
 *   ROLL. `seg.roll` is measured in FULL ROTATIONS. A corkscrew rolls the deck
 *   all the way over and back; a barrel roll goes round once and stays the
 *   right way up on the exit. The car is bound to the deck rather than to
 *   gravity, so an inversion needs no special case anywhere in the physics —
 *   the road turns upside down and the car goes with it.
 *
 *   LOOPS. `seg.roll` on a `loop` segment builds a genuine vertical circle: an
 *   upward circular excursion off the baseline, laid out so its arc length is
 *   exactly the segment length. The frame rotates with it, so at the top of a
 *   loop the deck is inverted and the car is looking back down at the road it
 *   arrived on. Because the excursion only ever goes UP, a loop can never be
 *   generated into the ground.
 *
 * `snake` reverses the turn direction partway through, which is what turns a
 * sweeper into a chicane or a set of esses without a second segment type.
 * `humps` oscillates the gradient for camelbacks — the airtime crests.
 * ======================================================================== */

export class RacePath {
  constructor(seed, terrain, difficulty, opts = {}) {
    this.seed = seed;
    this.rng = new RNG(seed);
    this.terrain = terrain;
    this.difficulty = difficulty;
    this.biome = terrain.biome;
    /** Per-venue road rules: how high it is slung, how hard it turns, how wide. */
    this.coaster = this.biome?.coaster || {};
    this.nodes = [];
    this.segments = [];
    /** Jump ramps along the road: {dist, len, rise}. See `rampLift`. */
    this.ramps = [];
    this.spacing = WORLD.pathNodeSpacing;
    this.complexity = difficulty.routeComplexity;
    this.lastTypeId = null;
    /* Curvature, carried ACROSS segment joins. This is what makes the deck a
     * single road rather than a row of arcs — see the integration loop. */
    this.turnState = 0;
    this.repeatGuard = [];
    this.loop = opts.loop || false;

    // Generator cursor.
    this.cursor = {
      pos: new THREE.Vector3(0, 0, 0),
      heading: this.rng.float(0, TAU),
      pitch: 0,
      roll: 0,
      /* Metres climbed at the last node. The vertical curve is bounded
       * against this, which is what keeps a hill from arriving as a crease
       * however hard the clearance floor pushes. */
      rise: 0,
      radius: WORLD.corridorRadius * (this.coaster.width || 1),
      agl: this._defaultAGL(),
    };
    const startH = terrain.surface(0, 0);
    this.cursor.pos.set(0, startH + this.cursor.agl, 0);
    this._pushNode(this.cursor, SEGMENTS_BY_ID.straight, 0);
    /* THE START LINE.
     *
     * Every run opens on a genuinely flat, straight, level stretch — no
     * gradient, no turn, no bank — long enough to hold the whole grid and to
     * launch down. Leaving the first segment to the generator meant a race
     * could begin halfway up a lift hill or leaned over in a banked corner,
     * with the cars on the grid pointing at different pieces of sky.
     *
     * It is built here rather than weighted in `_pickSegment` because "the
     * first N metres are flat" is a guarantee, and a weighting is not. */
    this._buildStartLine();
    this.extendSegments(4);
  }

  /**
   * Lay a level straight at the start of the road.
   *
   * Pitch, roll and bank are all forced to zero and held there, and the
   * heading is left exactly as the cursor found it, so the grid sits square on
   * a flat deck whatever venue or mode is running.
   */
  _buildStartLine() {
    const seg = SEGMENTS_BY_ID.straight;
    const startIndex = this.nodes.length;
    const cur = this.cursor;
    cur.pitch = 0;
    cur.roll = 0;
    // Curvature starts at nothing, so the first corner eases in from straight
    // rather than the road opening mid-bend.
    this.turnState = 0;
    for (let i = 0; i < START_LINE_NODES; i++) {
      cur.radius = damp(cur.radius, WORLD.corridorRadius * (this.coaster.width || 1), 2.4, 0.2);
      cur.pos.x += Math.sin(cur.heading) * this.spacing;
      cur.pos.z += Math.cos(cur.heading) * this.spacing;
      // Level: the deck holds the height it opened at rather than following
      // the ground, so the first stretch is flat even over rolling terrain.
      this._pushNode(cur, seg, 0);
    }
    this.segments.push({
      seg, startIndex, endIndex: this.nodes.length - 1,
      startDist: this.nodes[startIndex].dist,
      endDist: this.nodes[this.nodes.length - 1].dist,
      shortcut: false, split: false, risk: 0, rngSeed: this.rng.int(0, 1e9),
    });
  }

  /** Mid-point of the venue's slung height, used for the opening node. */
  _defaultAGL() {
    const h = this.coaster.height || [520, 1150];
    return (h[0] + h[1]) * 0.5;
  }

  /**
   * Append one node from the cursor.
   *
   * `frame` optionally overrides the tangent/up derived from heading/pitch —
   * that is how the loop builder hands in a frame that has been rotated past
   * vertical, which heading/pitch cannot represent.
   */
  _pushNode(cur, seg, risk, frame = null) {
    const prev = this.nodes[this.nodes.length - 1];
    let tangent, up, right;
    if (frame) {
      tangent = frame.tangent.clone().normalize();
      up = frame.up.clone().normalize();
      right = new THREE.Vector3().crossVectors(tangent, up).normalize();
      // Re-orthogonalise: a long chain of small rotations drifts.
      up.crossVectors(right, tangent).normalize();
    } else {
      tangent = new THREE.Vector3(
        Math.cos(cur.pitch) * Math.sin(cur.heading),
        Math.sin(cur.pitch),
        Math.cos(cur.pitch) * Math.cos(cur.heading),
      ).normalize();
      /* right = tangent × worldUp (horizontal component), so that
       * up = right × tangent comes out pointing *up*. Getting this sign wrong
       * inverts the whole road frame and builds everything upside down. */
      const flat = _v1.set(-tangent.z, 0, tangent.x);
      if (!isFinite(flat.x) || flat.lengthSq() < 1e-6) flat.set(1, 0, 0);
      right = flat.clone().normalize();
      up = _v2.crossVectors(right, tangent).clone().normalize();
      if (up.y < 0) up.negate();      // belt and braces near-vertical tangents
    }
    // Bank: roll the frame about the direction of travel. This is the deck
    // leaning into its own corner, and on a corkscrew it is the whole trick.
    const cr = Math.cos(cur.roll), sr = Math.sin(cur.roll);
    const rRight = right.clone().multiplyScalar(cr).addScaledVector(up, sr).normalize();
    const rUp = up.clone().multiplyScalar(cr).addScaledVector(right, -sr).normalize();

    const node = {
      pos: cur.pos.clone(),
      tangent,
      right: rRight,
      up: rUp,
      /** The UNBANKED frame, which is what the pylons hang from. */
      flatRight: right.clone(),
      flatUp: up.clone(),
      radius: cur.radius,
      roll: cur.roll,
      bank: cur.roll,
      dist: prev ? prev.dist + prev.pos.distanceTo(cur.pos) : 0,
      seg,
      risk,
      index: this.nodes.length,
      terrainY: this.terrain.surface(cur.pos.x, cur.pos.z),
      /** Set by the loop builder so the road mesh knows not to hang a pylon. */
      inverted: Math.abs(Math.cos(cur.roll)) < 0.35 || !!(frame && frame.inLoop),
      inLoop: !!(frame && frame.inLoop),
    };
    this.nodes.push(node);
    return node;
  }

  /** Choose the next segment type, weighted by difficulty, venue and variety. */
  _pickSegment() {
    const c = this.complexity;
    const biome = this.biome;
    const co = this.coaster;
    const pool = SEGMENTS.filter((s) => {
      if (s.risk > 0.6 + c * 0.95) return false;                 // too spicy for this difficulty
      if (s.urban && (biome.props.buildings < 0.4)) return false; // no city weave over farmland
      if (s.islands && biome.ceiling) return false;
      if (s.tunnel && c < 0.30) return false;
      if (s.shortcut && c < 0.5) return false;
      if (s.invert && (co.loops ?? 0.6) <= 0.05) return false;
      return true;
    });
    const recent = this.repeatGuard;
    const seg = this.rng.weighted(pool, (s) => {
      let w = s.w;
      if (recent.includes(s.id)) w *= 0.12;                       // strong anti-repetition
      if (s.id === this.lastTypeId) w *= 0.05;
      w *= lerp(1.4, 0.55, c) ** (s.risk);                        // risk gated by difficulty
      w *= lerp(0.5, 1.5, clamp01(s.risk * 0.8 + 0.2)) ** (c * 1.4);
      if (s.urban) w *= 0.6 + biome.props.buildings;
      if (s.invert || s.roll) w *= 0.55 + (co.loops ?? 0.6) * 1.6;
      if (s.storm && biome.id === 'village') w *= 2.2;
      if (s.cloudDense && biome.props.trees > 0.6) w *= 1.3;
      if (s.lowAlt && biome.relief.height < 500) w *= 1.5;
      /* A lift hill wants to be followed by a drop, and a drop by something
       * that uses the speed. This is the only sequencing rule in the
       * generator and it is worth more than any amount of weighting. */
      if (this.lastTypeId === 'climb') w *= s.drop ? 9 : 0.5;
      if (this.lastTypeId === 'drop') w *= (s.id === 'sweeper' || s.id === 'spiral' || s.roll) ? 3.2 : 1;
      return Math.max(0.02, w);
    });
    this.lastTypeId = seg.id;
    recent.push(seg.id);
    if (recent.length > 4) recent.shift();
    return seg;
  }

  /**
   * Target height above ground for a given segment.
   *
   * Every number here is a fraction of the venue's own `coaster.height` band,
   * so the Ice Mountains hang the road two kilometres over a glacier and the
   * Forest Basin threads it through the tops of the karst, out of the same
   * generator and the same segment table.
   */
  _targetAGL(seg, rng) {
    const h = this.coaster.height || [520, 1150];
    const lo = h[0], hi = h[1];
    if (seg.forceLow || seg.lowAlt) return rng.float(lo * 0.42, lo * 0.80);
    if (seg.forceHigh) return rng.float(hi * 1.05, hi * 1.45);
    if (seg.tunnel) return rng.float(lo * 0.55, lo * 0.95);
    if (seg.lift) return rng.float(hi * 0.95, hi * 1.35);
    if (seg.drop) return rng.float(lo * 0.55, lo * 1.0);
    return rng.float(lo, hi);
  }

  /**
   * How high the ramp surface stands above the deck at this distance.
   *
   * One function, used by BOTH the car and the wedge that is drawn, so what
   * launches the car is exactly what the player can see. The profile eases in
   * and leaves at full height — a ramp ends, it does not taper away, and the
   * discontinuity at the lip is what throws the car into the air.
   */
  rampLift(dist) {
    const list = this.ramps;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (dist < r.dist) continue;
      if (dist > r.dist + r.len) break;
      const t = (dist - r.dist) / r.len;
      return r.rise * (t * t * (3 - 2 * t));
    }
    return 0;
  }

  extendSegments(count = 1) {
    for (let n = 0; n < count; n++) this._buildSegment();
  }

  _buildSegment() {
    const seg = this._pickSegment();
    const rng = this.rng;
    const cur = this.cursor;
    const co = this.coaster;
    const curveScale = (co.curve ?? 1) * lerp(0.82, 1.25, this.complexity);
    /* Longer segments than the shape table asks for. Curvature is turn over
     * distance, so stretching every segment is the cheapest way to make the
     * road read as something surveyed rather than something folded. */
    const nodes = Math.max(7, Math.round(seg.nodes * PATH_STRETCH
      * lerp(1.15, 0.95, this.complexity)));

    const turnMag = lerp(seg.turn[0], seg.turn[1], rng.next()) * rng.sign() * curveScale;
    const pitchTarget = lerp(seg.pitch[0], seg.pitch[1], rng.next());
    const radiusTarget = WORLD.corridorRadius * lerp(seg.radius[0], seg.radius[1], rng.next())
      * (co.width ?? 1) * lerp(1.12, 0.86, this.complexity);
    const aglTarget = this._targetAGL(seg, rng);
    const startIndex = this.nodes.length;
    /* Jump ramps. Rare and far apart on purpose: the point of one is that you
     * see it coming from a long way off, commit, and fly. Scattering them
     * about would turn the road into a skate park. Nothing is placed on a
     * loop, in a tunnel or on a lift hill, where being launched is either
     * impossible or fatal. */
    if (this.ramps && !seg.tunnel && !seg.lift && seg.id !== 'loop'
      && this.nodes.length && this.rng.next() < RAMP_CHANCE) {
      const last = this.ramps[this.ramps.length - 1];
      const here = this.nodes[this.nodes.length - 1].dist + this.spacing * 2;
      if (!last || here - last.dist > RAMP_MIN_GAP) {
        this.ramps.push({
          dist: here,
          /* Sized for the speeds this game runs at. The launch angle is
           * atan(rise/len), so a couple of metres over thirty gives about five
           * degrees — enough to get real air at 300 km/h without being a wall
           * to anything arriving slowly. */
          len: rng.float(30, 46),
          rise: rng.float(2.2, 3.4),
          half: 0,                       // filled in when the deck width is known
        });
      }
    }
    /* How hard the deck leans into its own turn. `bank` is the segment's own
     * weight, `banking` is the venue's, and the product is multiplied by the
     * instantaneous turn rate — so a straight never banks and a hairpin banks
     * hard, out of one expression. */
    const bankWeight = (seg.bank ?? 0.5) * (co.banking ?? 1);
    const rollTurns = (seg.roll || 0) * (seg.id === 'loop' ? 0 : rng.sign());
    const snake = seg.snake || 0;
    const humps = seg.humps || 0;

    /* ---- a genuine vertical loop ------------------------------------------
     * Laid out as a circle whose arc length is the segment length, so the
     * nodes stay evenly spaced and the road never stretches. The circle is in
     * the plane of the entry tangent and the entry up, and it only ever goes
     * UP — which is what makes it impossible to generate one into a mountain.
     * -------------------------------------------------------------------- */
    if (seg.id === 'loop') {
      const arc = nodes * this.spacing;
      const R = arc / TAU;
      const T0 = new THREE.Vector3(
        Math.cos(cur.pitch) * Math.sin(cur.heading),
        Math.sin(cur.pitch),
        Math.cos(cur.pitch) * Math.cos(cur.heading),
      ).normalize();
      const flat = new THREE.Vector3(-T0.z, 0, T0.x).normalize();
      const U0 = new THREE.Vector3().crossVectors(flat, T0).normalize();
      if (U0.y < 0) U0.negate();
      const P0 = cur.pos.clone();
      const frame = { tangent: new THREE.Vector3(), up: new THREE.Vector3(), inLoop: true };
      for (let i = 1; i <= nodes; i++) {
        const th = (i / nodes) * TAU;
        cur.pos.copy(P0).addScaledVector(T0, R * Math.sin(th)).addScaledVector(U0, R * (1 - Math.cos(th)));
        frame.tangent.copy(T0).multiplyScalar(Math.cos(th)).addScaledVector(U0, Math.sin(th));
        frame.up.copy(U0).multiplyScalar(Math.cos(th)).addScaledVector(T0, -Math.sin(th));
        cur.radius = damp(cur.radius, radiusTarget, 2.6, 4 / nodes);
        cur.roll = damp(cur.roll, 0, 3.4, 4 / nodes);
        this._pushNode(cur, seg, seg.risk, frame);
      }
      // The exit is the entry attitude: a loop returns you where it found you.
      this.segments.push({
        seg, startIndex, endIndex: this.nodes.length - 1,
        startDist: this.nodes[startIndex].dist,
        endDist: this.nodes[this.nodes.length - 1].dist,
        shortcut: false, split: false, risk: seg.risk, loop: true,
        rngSeed: rng.int(0, 1e9),
      });
      return;
    }

    /* ---- ONE ROAD, NOT A ROW OF BLOCKS ------------------------------------
     * Curvature is a STATE that lives on the path and survives the join
     * between segments. It used to be a function of the position WITHIN a
     * segment — `sin(f·π)`, forced to zero at both ends — which meant every
     * segment began straight, bent, and straightened again before the next
     * one started. Thirty of those in a row is not a road: it is thirty arcs
     * laid end to end, and the joins are exactly the "blocks" you can see.
     *
     * Now each segment sets a TARGET curvature and the road eases toward it.
     * A corner that follows a corner flows into it; a straight after a
     * sweeper unwinds over a hundred metres instead of snapping level at a
     * node boundary. The same applies to grade below. Nothing is discontinuous
     * anywhere, because nothing is ever assigned — only approached.
     * -------------------------------------------------------------------- */
    const targetTurn = (turnMag / nodes) * 1.12;
    const pitchCap = (seg.lift || seg.drop) ? 0.40 : 0.175;
    /* How fast the road may CHANGE what it is doing, per node. Low numbers
     * are long transitions, and long transitions are what a surveyed road is
     * made of. Loops and lift hills get to commit faster because they are
     * meant to read as deliberate structures. */
    const turnEase = (seg.lift || seg.drop) ? 3.4 : 2.2;

    for (let i = 0; i < nodes; i++) {
      const f = i / (nodes - 1);
      const pitchEntry = cur.pitch;
      /* Esses and chicanes: the same turn magnitude, reversed `snake` times
       * across the segment. One extra term, and it is the difference between
       * a road that only ever goes one way and one that changes its mind.
       * A plain corner just holds its target — the easing below does the
       * entry and exit, over a distance rather than at a boundary. */
      const dir = snake ? Math.sin(f * Math.PI * (snake + 1)) : 1;
      this.turnState = damp(this.turnState, targetTurn * dir, turnEase, 4 / nodes);
      cur.heading += this.turnState;

      /* Grade, and it carries across the join too. Camelback humps ride on
       * top of it as a local oscillation. The cap is a believable maximum:
       * fifty-four degrees — the clamp this once had — is not a road, it is a
       * wall; even a coaster lift hill tops out around thirty, and anything
       * that is not a lift or a drop stays gentler still so the deck reads as
       * an elevated highway that happens to have a rollercoaster in it. */
      const humpPitch = humps ? Math.sin(f * Math.PI * humps * 2) * 0.085 : 0;
      cur.pitch = damp(cur.pitch, pitchTarget + humpPitch, 1.15, 4 / nodes);
      cur.pitch = clamp(cur.pitch, -pitchCap, pitchCap);

      /* Bank follows the TURN RATE, not the segment: enter and exit flat,
       * fully committed in the middle. Corkscrew and barrel-roll segments add
       * their full rotations on top of it. */
      const bankFromTurn = clamp(this.turnState * 26 * bankWeight, -1.30, 1.30);
      const rollFromSpin = rollTurns * TAU * smoothstep(f);
      cur.roll = damp(cur.roll, bankFromTurn + rollFromSpin, 5.0, 4 / nodes);
      cur.radius = damp(cur.radius, radiusTarget, 2.6, 4 / nodes);
      cur.radius = clamp(cur.radius, WORLD.corridorRadiusMin, WORLD.corridorRadiusMax);

      /* THE VERTICAL-CURVE LIMIT. Grade may not change faster than this per
       * node, whatever asked for the change — a damped target, a hump, or the
       * clearance logic reacting to a hill. Height caps alone are not enough:
       * two nodes can both be inside their height limit and still describe a
       * ten-degree crest between them, and a crest is exactly the "block" the
       * eye picks out. A road is built to a vertical curve; this is it. */
      const maxPitchStep = (seg.lift || seg.drop) ? 0.075 : 0.042;
      cur.pitch = clamp(cur.pitch, pitchEntry - maxPitchStep, pitchEntry + maxPitchStep);

      // Step forward along the current heading/pitch.
      const step = this.spacing;
      const prevY = cur.pos.y;
      cur.pos.x += Math.cos(cur.pitch) * Math.sin(cur.heading) * step;
      cur.pos.z += Math.cos(cur.pitch) * Math.cos(cur.heading) * step;
      cur.pos.y += Math.sin(cur.pitch) * step;

      /* --- the clearance guarantee -----------------------------------------
       * Blend toward the target height above ground and hard-clamp, so the
       * deck can never be generated inside terrain or above the service
       * ceiling. A camelback or a drop is allowed to duck below the target —
       * that is the point of it — but never below the hard floor. */
      const ground = this.terrain.surface(cur.pos.x, cur.pos.z);
      const desiredY = ground + aglTarget;
      /* Follow the land by STEERING toward it, not by being dragged to it.
       * A 26%-per-node pull on the height fought the integrated grade and
       * left a visible kink at every node where the two disagreed — which,
       * over rolling ground, is all of them. Most of the correction now goes
       * into the pitch, so the road climbs and descends the way something
       * built to a survey does; the small direct term that remains is only
       * there to stop long-range drift accumulating. */
      const err = desiredY - cur.pos.y;
      const followRate = seg.drop || humps ? 0.030 : 0.075;
      cur.pitch = clamp(cur.pitch + clamp(err / (this.spacing * 26), -0.02, 0.02),
        -pitchCap, pitchCap);
      cur.pos.y += err * followRate;
      /* Anticipate rising ground by CLIMBING EARLIER, not by being yanked up
       * when you reach it. Sampling one point four nodes out and then setting
       * the height to clear it produced a single-node jump of whatever the
       * hill happened to be — a 27-degree kink in an otherwise 0.7-degree
       * road, and the most visible "block" left anywhere on the deck.
       *
       * Three samples out to fourteen nodes, the worst of them turned into a
       * demand on the GRADE, and the road starts climbing four hundred metres
       * before the hill the way a surveyed one does. */
      let need = 0;
      for (const look of [4, 9, 14]) {
        const ax = cur.pos.x + Math.sin(cur.heading) * step * look;
        const az = cur.pos.z + Math.cos(cur.heading) * step * look;
        const clearance = this.terrain.surface(ax, az) + WORLD.minAltitude - cur.pos.y;
        // Grade needed to clear it by the time we arrive.
        if (clearance > 0) need = Math.max(need, clearance / (step * look));
      }
      if (need > 0) cur.pitch = clamp(Math.max(cur.pitch, need * 0.9), -pitchCap, pitchCap);

      const minY = ground + Math.max(WORLD.minAltitude, cur.radius * 1.6);
      if (cur.pos.y < minY) { cur.pos.y = minY; cur.pitch = Math.max(cur.pitch, 0.02); }
      if (cur.pos.y > WORLD.softCeiling) { cur.pos.y = WORLD.softCeiling; cur.pitch = Math.min(cur.pitch, -0.01); }

      /* THE GRADE GUARANTEE, and it is the last word on this node.
       *
       * Every clamp above can move the height, and a height moved is a grade
       * whether anyone meant it or not — the tangent is nothing but the
       * difference between consecutive nodes. Limiting the pitch STATE is not
       * enough, because the clearance floor and the ceiling both write the
       * height directly and neither of them consults it.
       *
       * So this bounds the actual rise twice: against the absolute cap, and
       * against WHAT THE PREVIOUS NODE DID. The second is the one that
       * matters — it is the vertical curve, and it is what stops a hill
       * arriving as a crease. A road cannot change its mind about which way
       * it is going faster than this, no matter what is underneath it. */
      const maxRise = step * Math.tan(pitchCap);
      const maxBend = step * Math.tan(maxPitchStep);
      let rise = clamp(cur.pos.y - prevY, -maxRise, maxRise);
      rise = clamp(rise, cur.rise - maxBend, cur.rise + maxBend);
      cur.pos.y = prevY + rise;
      cur.rise = rise;

      this._pushNode(cur, seg, seg.risk);
    }
    // Never leave the deck rolled at the end of a segment unless the next one
    // asked for it: a residual bank on a straight reads as a broken road.
    cur.roll = cur.roll % TAU;
    if (Math.abs(cur.roll) > Math.PI) cur.roll -= Math.sign(cur.roll) * TAU;

    this.segments.push({
      seg, startIndex, endIndex: this.nodes.length - 1,
      startDist: this.nodes[startIndex].dist,
      endDist: this.nodes[this.nodes.length - 1].dist,
      shortcut: !!seg.shortcut, split: !!seg.split, risk: seg.risk,
      rngSeed: rng.int(0, 1e9),
    });
  }

  get length() { return this.nodes.length ? this.nodes[this.nodes.length - 1].dist : 0; }

  /** Grow the road so at least `distance` metres exist. */
  ensure(distance) {
    let guard = 0;
    while (this.length < distance && guard++ < 900) this._buildSegment();
  }

  nodeAtDistance(d) {
    const nodes = this.nodes;
    if (!nodes.length) return 0;
    // Nodes are roughly uniformly spaced — start from an estimate, then walk.
    let i = clamp(Math.floor(d / this.spacing), 0, nodes.length - 1);
    if (!Number.isFinite(i)) i = 0;
    while (i > 0 && nodes[i].dist > d) i--;
    while (i < nodes.length - 2 && nodes[i + 1].dist <= d) i++;
    return i;
  }

  /**
   * Interpolated frame at a distance along the road.
   * A non-finite distance is clamped to the start rather than allowed to index
   * the node array with NaN — one bad number upstream must never be able to
   * take down the whole frame loop.
   */
  sample(d, out = {}) {
    if (!Number.isFinite(d)) d = 0;
    else if (d < 0) d = 0;
    this.ensure(d + this.spacing * 2);
    const i = clamp(this.nodeAtDistance(d), 0, this.nodes.length - 1);
    const a = this.nodes[i];
    const b = this.nodes[Math.min(i + 1, this.nodes.length - 1)];
    const span = Math.max(1e-3, b.dist - a.dist);
    const t = clamp01((d - a.dist) / span);
    out.pos = (out.pos || new THREE.Vector3()).lerpVectors(a.pos, b.pos, t);
    out.tangent = (out.tangent || new THREE.Vector3()).lerpVectors(a.tangent, b.tangent, t).normalize();
    out.right = (out.right || new THREE.Vector3()).lerpVectors(a.right, b.right, t).normalize();
    out.up = (out.up || new THREE.Vector3()).lerpVectors(a.up, b.up, t).normalize();
    /* Re-orthogonalise after the lerp. Between two nodes a whole turn apart —
     * which is exactly what a corkscrew produces — the interpolated axes are
     * no longer perpendicular, and a car built from them shears. */
    out.right.crossVectors(out.tangent, out.up).normalize();
    out.up.crossVectors(out.right, out.tangent).normalize();
    out.radius = lerp(a.radius, b.radius, t);
    out.risk = lerp(a.risk, b.risk, t);
    out.bank = lerp(a.bank, b.bank, t);
    out.node = a;
    out.index = i;
    return out;
  }

  /**
   * Project a world position onto the road.
   * `hint` is the last known node index — searching outward from it keeps this
   * O(1) for objects that move continuously along the path.
   */
  project(pos, hint = 0, window = 26) {
    const nodes = this.nodes;
    const lo = clamp(hint - window, 0, nodes.length - 1);
    const hi = clamp(hint + window, 0, nodes.length - 1);
    let best = lo, bestD = Infinity;
    for (let i = lo; i <= hi; i++) {
      const d = nodes[i].pos.distanceToSquared(pos);
      if (d < bestD) { bestD = d; best = i; }
    }
    const n = nodes[best];
    // Refine using the segment toward the better neighbour.
    const prev = nodes[Math.max(0, best - 1)];
    const next = nodes[Math.min(nodes.length - 1, best + 1)];
    const useNext = next.pos.distanceToSquared(pos) < prev.pos.distanceToSquared(pos);
    const a = useNext ? n : prev;
    const b = useNext ? next : n;
    _v1.subVectors(b.pos, a.pos);
    const len2 = Math.max(1e-4, _v1.lengthSq());
    const t = clamp01(_v2.subVectors(pos, a.pos).dot(_v1) / len2);
    _v3.copy(a.pos).addScaledVector(_v1, t);
    const along = lerp(a.dist, b.dist, t);
    const offset = _v2.subVectors(pos, _v3);
    const lateral = offset.dot(n.right);
    const vertical = offset.dot(n.up);
    return {
      nodeIndex: best, node: n, along,
      lateral, vertical,
      offset: Math.hypot(lateral, vertical),
      radius: n.radius,
      outside: Math.hypot(lateral, vertical) > n.radius,
      point: _v3.clone(),
    };
  }
}


/* ===========================================================================
 * THE COASTER ROAD — geometry
 * ------------------------------------------------------------------------
 * The road is the game. Everything else — the terrain, the towns, the weather
 * — is what you see while you are on it, and the one thing that must read
 * instantly at three hundred and eighty km/h is where the deck goes and where
 * it stops.
 *
 * It is built as four merged meshes per chunk and no more, because this is the
 * geometry the camera is never not looking at:
 *
 *   DECK    one quad strip carrying the cross-section texture — hazard
 *           shoulders, edge lines, lane dashes, centre stripe. The texture is
 *           authored ACROSS the deck, so a wider road gets wider lanes rather
 *           than a second set of markings tiled through the middle of it.
 *   SHELL   the curbs, the side skirts and the underside box beam. This is
 *           what gives the road thickness, and thickness is what makes it read
 *           as a structure hanging in the air rather than a decal.
 *   RAIL    a continuous emissive fin along both curbs. Unlit and untone-
 *           mapped, so it crosses the bloom threshold and the road glows along
 *           its edges from kilometres away — which is how you see the next
 *           corner before you are in it.
 *   PYLONS  everything holding it up: a tapered column down to the ground and
 *           a pair of splayed struts up to the deck edges. Dropped wherever
 *           the deck is upright and the ground is far enough below to need
 *           one, which means a corkscrew and the top of a loop carry no
 *           supports and the long spans carry a forest of them.
 *
 * NONE OF IT IS A COLLIDER. The car is bound to the deck by the driving model
 * in player.js, so the surface it is standing on does not also need to be
 * tested against — and not testing it is worth more than every other
 * optimisation in this file put together.
 * ======================================================================== */

/** Where the underside of the deck sits, relative to the driving surface. */
const DECK_CURB_H = 0.62;
const DECK_SKIRT = 2.4;
const DECK_BEAM = 5.2;
const RAIL_H = 1.05;
const RAIL_T = 0.20;

/** Structural colours per deck style: [shell, pylon, footing]. */
/* Shell, pylon and footing colour per deck style — the structure UNDER the
 * road. Greyscale, like the surface above it: this is poured concrete and
 * painted steel, and it should read as the thing holding a road in the air
 * rather than as trim. Venue character is carried by value, not by hue. */
const ROAD_STRUCTURE = {
  tarmac:    [0x3b3f45, 0x5c626a, 0x4a4e54],
  sandstone: [0x4a4741, 0x6e6a62, 0x3c3934],
  timber:    [0x33312e, 0x54514c, 0x27251f],
  ice:       [0x8e969c, 0xb8c0c6, 0x757c82],
  neonSteel: [0x1c1f26, 0x2b3038, 0x14171c],
  stone:     [0x4e4c47, 0x6a6660, 0x3d3b37],
};

/**
 * A box between two points, `w` wide and `h` deep, as a geometry ready to be
 * merged. Used for every strut, leg and brace under the road.
 */
function beamGeometry(a, b, w, h = w) {
  const len = a.distanceTo(b);
  if (!(len > 0.01)) return null;
  const geo = new THREE.BoxGeometry(w, h, len);
  _v1.subVectors(b, a);
  _m1.lookAt(_v3.set(0, 0, 0), _v1.clone().normalize(), Math.abs(_v1.clone().normalize().y) > 0.98 ? _v2.set(0, 0, 1) : _v2.set(0, 1, 0));
  _q1.setFromRotationMatrix(_m1);
  geo.applyQuaternion(_q1);
  geo.translate((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5);
  return geo;
}

export class CoasterRoad {
  constructor(world) {
    this.world = world;
    this.path = world.path;
    const co = world.biome?.coaster || {};
    this.style = co.deck || 'tarmac';
    this.pylonStyle = co.pylon || 'lattice';
    this.railColor = co.rail ?? 0xff3a3a;
    const struct = ROAD_STRUCTURE[this.style] || ROAD_STRUCTURE.tarmac;
    this.mats = {
      deck: world.materials.roadDeck(this.style),
      shell: world.materials.roadShell(struct[0]),
      rail: world.materials.roadRail(this.railColor),
      pylon: world.materials.pylon(struct[1]),
      footing: world.materials.roadShell(struct[2]),
    };
    /* Cross-sections per node interval. Three is the difference between a
     * corkscrew that reads as a helix and one that reads as a folded ribbon;
     * past three the cost is real and the picture does not change. */
    this.sub = 3;
    /** Nodes between support pylons. */
    this.pylonEvery = 4;
  }

  /**
   * Build the road for one chunk. A generator, so the cooperative scheduler
   * can spread a chunk's worth of deck across several frames the same way it
   * spreads the terrain and the settlements.
   */
  *build(chunk, startNode, endNode, rng) {
    const path = this.path;
    // One node of overlap at each end so consecutive chunks meet without a seam.
    const n0 = Math.max(0, startNode);
    const n1 = Math.min(path.nodes.length - 1, endNode);
    if (n1 <= n0) return;

    const samples = [];
    const s = {};
    const d0 = path.nodes[n0].dist;
    const d1 = path.nodes[n1].dist;
    const steps = Math.max(2, (n1 - n0) * this.sub);
    for (let i = 0; i <= steps; i++) {
      const d = lerp(d0, d1, i / steps);
      path.sample(d, s);
      samples.push({
        pos: s.pos.clone(), tangent: s.tangent.clone(), right: s.right.clone(),
        up: s.up.clone(), radius: s.radius, dist: d,
      });
      if (i % 24 === 23) yield;
    }
    yield;

    const deckGeo = this._strip(samples, (r) => [-r * WORLD.deckFraction, 0], (r) => [r * WORLD.deckFraction, 0], true);
    yield;
    const shellGeo = this._shell(samples);
    yield;
    const railGeo = this._rails(samples);
    yield;

    const add = (geo, mat, name) => {
      if (!geo) return;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      chunk.group.add(mesh);
      chunk.disposables.push(geo);
    };
    add(deckGeo, this.mats.deck, 'road_deck');
    add(shellGeo, this.mats.shell, 'road_shell');
    if (railGeo) {
      const mesh = new THREE.Mesh(railGeo, this.mats.rail);
      mesh.name = 'road_rail';
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      chunk.group.add(mesh);
      chunk.disposables.push(railGeo);
    }
    yield;

    const { pylons, footings } = this._pylons(n0, n1, rng);
    add(pylons, this.mats.pylon, 'road_pylons');
    add(footings, this.mats.footing, 'road_footings');
  }

  /**
   * A quad strip between two cross-section edges. `edgeA`/`edgeB` return
   * `[lateral, vertical]` in the banked deck frame for a given half-width.
   * With `uv` the strip gets the deck's cross-section mapping; without it a
   * flat one, which is all the shell needs.
   */
  _strip(samples, edgeA, edgeB, uv = false, uRange = [0, 1]) {
    const n = samples.length;
    if (n < 2) return null;
    const pos = new Float32Array(n * 2 * 3);
    const uvs = new Float32Array(n * 2 * 2);
    const idx = new Uint32Array((n - 1) * 6);
    for (let i = 0; i < n; i++) {
      const sm = samples[i];
      const [al, av] = edgeA(sm.radius);
      const [bl, bv] = edgeB(sm.radius);
      const o = i * 6;
      pos[o] = sm.pos.x + sm.right.x * al + sm.up.x * av;
      pos[o + 1] = sm.pos.y + sm.right.y * al + sm.up.y * av;
      pos[o + 2] = sm.pos.z + sm.right.z * al + sm.up.z * av;
      pos[o + 3] = sm.pos.x + sm.right.x * bl + sm.up.x * bv;
      pos[o + 4] = sm.pos.y + sm.right.y * bl + sm.up.y * bv;
      pos[o + 5] = sm.pos.z + sm.right.z * bl + sm.up.z * bv;
      // v runs down the road in metres so the markings never stretch, whatever
      // the deck is doing.
      const v = sm.dist / 26;
      const u = i * 4;
      uvs[u] = uRange[0]; uvs[u + 1] = v;
      uvs[u + 2] = uRange[1]; uvs[u + 3] = v;
    }
    /* Winding matters here and it is easy to get backwards. Edge A is on the
     * left of the section and edge B on the right, and the samples advance
     * down the road, so (A, B, A') is the order whose face normal comes out
     * pointing UP out of the deck rather than down through it — which is the
     * difference between a road you can see from a car and one you can only
     * see from underneath. */
    for (let i = 0; i < n - 1; i++) {
      const a = i * 2, k = i * 6;
      idx[k] = a; idx[k + 1] = a + 1; idx[k + 2] = a + 2;
      idx[k + 3] = a + 1; idx[k + 4] = a + 3; idx[k + 5] = a + 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    return geo;
  }

  /**
   * Curbs, side skirts and the underside box beam, as one merged mesh.
   *
   * The profile is walked as a polyline and each pair of consecutive points
   * becomes a strip, which is why adding a step to the section — a deeper
   * beam, a wider curb — is one more entry in this array and nothing else.
   */
  _shell(samples) {
    const F = WORLD.deckFraction;
    const B = 0.66;
    const profile = [
      (r) => [-r * F, 0], (r) => [-r, DECK_CURB_H],
      (r) => [-r, -DECK_SKIRT], (r) => [-r * B, -DECK_BEAM],
      (r) => [r * B, -DECK_BEAM], (r) => [r, -DECK_SKIRT],
      (r) => [r, DECK_CURB_H], (r) => [r * F, 0],
    ];
    const parts = [];
    for (let i = 0; i < profile.length - 1; i++) {
      const g = this._strip(samples, profile[i], profile[i + 1]);
      if (g) parts.push(g);
    }
    return parts.length ? mergeGeometriesSafe(parts, true) : null;
  }

  /** The glowing guard fin along both curbs. */
  _rails(samples) {
    const parts = [];
    for (const side of [-1, 1]) {
      const inner = (r) => [side * (r - RAIL_T), DECK_CURB_H];
      const outer = (r) => [side * r, DECK_CURB_H];
      const innerTop = (r) => [side * (r - RAIL_T), DECK_CURB_H + RAIL_H];
      const outerTop = (r) => [side * r, DECK_CURB_H + RAIL_H];
      for (const [a, b] of [[inner, innerTop], [outerTop, outer], [innerTop, outerTop]]) {
        const g = this._strip(samples, a, b);
        if (g) parts.push(g);
      }
    }
    return parts.length ? mergeGeometriesSafe(parts, true) : null;
  }

  /**
   * Support pylons.
   *
   * One every `pylonEvery` nodes, and only where a support could physically
   * exist: the deck has to be roughly upright — no column from the underside
   * of an inverted corkscrew — and the ground has to be far enough below to be
   * worth carrying. The column is vertical in WORLD space rather than in the
   * deck frame, because a leaning pylon on a banked corner reads as a mistake
   * even when it is geometrically correct.
   */
  _pylons(n0, n1, rng) {
    const path = this.path;
    const terrain = this.world.terrain;
    const cols = [], foots = [];
    const lattice = this.pylonStyle === 'lattice' || this.pylonStyle === 'timberBent';
    for (let n = n0; n <= n1; n += this.pylonEvery) {
      const node = path.nodes[n];
      if (!node || node.inLoop) continue;
      // Upright enough to carry a column?
      if (node.up.y < 0.55) continue;
      const ground = terrain.surface(node.pos.x, node.pos.z);
      const underY = node.pos.y - DECK_BEAM;
      const height = underY - ground;
      if (height < 14) continue;
      const halfW = node.radius;

      const top = new THREE.Vector3(node.pos.x, underY, node.pos.z);
      const base = new THREE.Vector3(node.pos.x, ground - 3, node.pos.z);
      const colW = clamp(2.4 + height * 0.010, 2.4, 7.5);

      // The column, in two tapering stages so it does not read as a pipe.
      const mid = base.clone().lerp(top, 0.55);
      let g = beamGeometry(base, mid, colW * 1.55, colW * 1.55);
      if (g) cols.push(g);
      g = beamGeometry(mid, top, colW, colW);
      if (g) cols.push(g);

      // Splayed struts up to the deck edges: the bent that makes it a viaduct.
      const shoulder = base.clone().lerp(top, 0.74);
      for (const side of [-1, 1]) {
        const edge = node.pos.clone()
          .addScaledVector(node.right, side * halfW * 0.92)
          .addScaledVector(node.up, -DECK_SKIRT);
        g = beamGeometry(shoulder, edge, colW * 0.42, colW * 0.42);
        if (g) cols.push(g);
      }

      // Lattice bracing on the tall ones. Cheap, and the difference between a
      // support and a structure.
      if (lattice && height > 90) {
        const rungs = Math.min(7, Math.floor(height / 55));
        for (let k = 1; k <= rungs; k++) {
          const t = k / (rungs + 1);
          const a = base.clone().lerp(top, t);
          const bw = lerp(colW * 1.7, colW * 1.1, t);
          for (const side of [-1, 1]) {
            const outA = a.clone().addScaledVector(node.flatRight, side * bw);
            const outB = base.clone().lerp(top, t + 0.7 / (rungs + 1))
              .addScaledVector(node.flatRight, -side * bw);
            g = beamGeometry(outA, outB, colW * 0.22, colW * 0.22);
            if (g) cols.push(g);
          }
        }
      }

      // Footing: a wide plinth so the column meets the ground rather than
      // ending at it.
      const fw = colW * 3.1;
      const foot = new THREE.BoxGeometry(fw, 7, fw);
      foot.translate(base.x, ground + 1.4, base.z);
      foots.push(foot);
      if (rng && rng.bool(0.45)) {
        const pad = new THREE.BoxGeometry(fw * 1.7, 2.2, fw * 1.7);
        pad.translate(base.x, ground + 0.6, base.z);
        foots.push(pad);
      }
    }
    return {
      pylons: cols.length ? mergeGeometriesSafe(cols, true) : null,
      footings: foots.length ? mergeGeometriesSafe(foots, true) : null,
    };
  }
}

/* ===========================================================================
 * TERRAIN MESH — geo-clipmap rings
 * ======================================================================== */

class TerrainTile {
  constructor(level, size, res) {
    this.level = level; this.size = size; this.res = res;
    this.key = null;
    const geo = new THREE.PlaneGeometry(size, size, res, res);
    geo.rotateX(-Math.PI / 2);
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 3), 3));
    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, null);
    this.mesh.frustumCulled = true;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.visible = false;
  }
  dispose() { this.geometry.dispose(); }
}

export class TerrainMesh {
  constructor(scene, field, materials, quality) {
    this.scene = scene;
    this.field = field;
    this.materials = materials;
    this.quality = quality;
    this.group = new THREE.Group();
    this.group.name = 'terrain';
    scene.add(this.group);

    this.levels = Math.max(2, Math.min(4, quality.preset.terrainLOD));
    this.baseSize = WORLD.terrainChunkSize;
    // Vertex density per LOD ring. Level 0 is what you actually fly over.
    this.resForLevel = (L) => {
      const scale = clamp(quality.preset.viewDistance, 0.6, 1.4);
      return Math.max(10, Math.round((L === 0 ? 34 : L === 1 ? 24 : 16) * scale));
    };
    this.material = materials.terrain();
    this.tiles = [];
    this.pool = [];
    this.active = new Map();
    this.buildQueue = [];

    /* --- no open water ----------------------------------------------------
     * There are no seas, lakes, rivers or ponds anywhere in this build. The
     * `waterLevel` on the terrain field survives as a BASIN FLOOR — the height
     * the analytic heightfield is clamped at, which stops low ground running
     * away into deep negative pits and gives every placement pass one shared
     * "this is the bottom" line — but nothing is ever drawn on it. */
    this.waterEnabled = false;

    if (field.biome.ceiling) {
      const g = new THREE.PlaneGeometry(1, 1, 24, 24).rotateX(Math.PI / 2);
      this.ceiling = new THREE.Mesh(g, materials.rock(0x2a2520));
      this.ceiling.frustumCulled = false;
      this.group.add(this.ceiling);
    }
  }

  _acquire(level, size, res) {
    const idx = this.pool.findIndex((t) => t.level === level);
    if (idx >= 0) return this.pool.splice(idx, 1)[0];
    const t = new TerrainTile(level, size, res);
    t.mesh.material = this.material;
    t.mesh.receiveShadow = level === 0;
    this.group.add(t.mesh);
    this.tiles.push(t);
    return t;
  }

  /**
   * Fill a tile's vertex positions + colours from the analytic field.
   * Heights are sampled once into a scratch grid; slope comes from the grid's
   * own neighbours rather than four extra field evaluations per vertex, which
   * is the difference between a ~2 ms tile and a ~25 ms hitch.
   */
  _buildTile(tile, cx, cz) {
    const g = tile.geometry;
    const pos = g.attributes.position;
    const col = g.attributes.color;
    const f = this.field;
    const half = tile.size / 2;
    const step = tile.size / tile.res;
    const n = tile.res + 1;
    const lod = Math.min(3, tile.level);

    if (!this._scratch || this._scratch.length < n * n) this._scratch = new Float32Array(n * n);
    const H = this._scratch;
    for (let j = 0; j < n; j++) {
      const z = cz - half + j * step;
      for (let i = 0; i < n; i++) {
        H[j * n + i] = f.height(cx - half + i * step, z, lod);
      }
    }
    const inv = 1 / (step * 2.2);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const vi = j * n + i;
        const h = H[vi];
        pos.setY(vi, h);
        const l = H[j * n + Math.max(0, i - 1)], r = H[j * n + Math.min(n - 1, i + 1)];
        const d = H[Math.max(0, j - 1) * n + i], u = H[Math.min(n - 1, j + 1) * n + i];
        const slope = Math.min(1, Math.hypot(r - l, u - d) * inv);
        f.colorAt(h, slope, _c1);
        col.setXYZ(vi, _c1.r, _c1.g, _c1.b);
      }
    }
    pos.needsUpdate = true;
    col.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingSphere();
    tile.mesh.position.set(cx, 0, cz);
    tile.mesh.updateMatrix();
    tile.mesh.visible = true;
  }

  /** Clipmap update: 4×4 ring per level, inner 2×2 skipped (finer level covers it). */
  update(focus, budgetTiles = 2) {
    const wanted = new Set();
    for (let L = 0; L < this.levels; L++) {
      const size = this.baseSize * Math.pow(2, L);
      const cx = Math.floor(focus.x / size);
      const cz = Math.floor(focus.z / size);
      for (let dz = -2; dz <= 1; dz++) {
        for (let dx = -2; dx <= 1; dx++) {
          if (L > 0 && dx >= -1 && dx <= 0 && dz >= -1 && dz <= 0) continue;
          const tx = cx + dx, tz = cz + dz;
          wanted.add(`${L}:${tx}:${tz}`);
        }
      }
    }

    // Retire tiles that fell out of the wanted set.
    for (const [key, tile] of this.active) {
      if (!wanted.has(key)) {
        tile.mesh.visible = false;
        tile.key = null;
        this.active.delete(key);
        this.pool.push(tile);
      }
    }

    // Build missing tiles, at most `budgetTiles` per frame to avoid hitches.
    let built = 0;
    for (const key of wanted) {
      if (this.active.has(key)) continue;
      if (built >= budgetTiles) break;
      const [Ls, txs, tzs] = key.split(':');
      const L = +Ls, tx = +txs, tz = +tzs;
      const size = this.baseSize * Math.pow(2, L);
      const res = this.resForLevel(L);
      const tile = this._acquire(L, size, res);
      if (tile.size !== size || tile.res !== res) {
        // Pool entry was created for another level — rebuild its geometry.
        tile.geometry.dispose();
        const geo = new THREE.PlaneGeometry(size, size, res, res);
        geo.rotateX(-Math.PI / 2);
        geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 3), 3));
        tile.geometry = geo;
        tile.mesh.geometry = geo;
        tile.size = size; tile.res = res;
      }
      this._buildTile(tile, (tx + 0.5) * size, (tz + 0.5) * size);
      tile.key = key;
      this.active.set(key, tile);
      built++;
    }

    if (this.ceiling) {
      const s = this.baseSize * 6;
      this.ceiling.scale.set(s, 1, s);
      this.ceiling.position.set(focus.x, focus.y + 1200, focus.z);
    }
  }

  dispose() {
    for (const t of this.tiles) t.dispose();
    this.tiles.length = 0; this.pool.length = 0; this.active.clear();
    this.ceiling?.geometry.dispose();
    this.scene.remove(this.group);
  }
}

/* ===========================================================================
 * PROP LIBRARY — reusable instanced geometry for scatter content
 * ======================================================================== */

function makeTreeGeometry(kind) {
  const parts = [];
  if (kind === 'conifer' || kind === 'pine') {
    // Pine is the taller, sparser cousin: fewer, narrower tiers on a longer bole.
    const pine = kind === 'pine';
    const trunk = new THREE.CylinderGeometry(0.8, 1.3, pine ? 12 : 8, 5);
    trunk.translate(0, pine ? 6 : 4, 0);
    parts.push(trunk);
    const tiers = pine ? 3 : 3;
    for (let i = 0; i < tiers; i++) {
      const r = (pine ? 4.2 : 5.2) - i * (pine ? 1.1 : 1.4);
      const h = (pine ? 8 : 9) - i * 1.6;
      const c = new THREE.ConeGeometry(r, h, 7);
      c.translate(0, (pine ? 11 : 8) + i * (pine ? 4.4 : 5.2), 0);
      parts.push(c);
    }
  } else if (kind === 'broadleaf' || kind === 'rosewood' || kind === 'gulmohar') {
    // Rosewood is tall with a high narrow crown; gulmohar is the flame tree —
    // low, very wide and flat-topped. Same two primitives, different proportions,
    // and the species colour does the rest.
    const tall = kind === 'rosewood';
    const wide = kind === 'gulmohar';
    const th = tall ? 11 : wide ? 5 : 7;
    const trunk = new THREE.CylinderGeometry(tall ? 0.8 : 1.1, tall ? 1.3 : 1.8, th, 5);
    trunk.translate(0, th / 2, 0);
    parts.push(trunk);
    const crown = new THREE.IcosahedronGeometry(wide ? 8 : 6, 0);
    crown.scale(wide ? 1.25 : 1, wide ? 0.45 : tall ? 0.95 : 0.82, wide ? 1.25 : 1);
    crown.translate(0, th + (wide ? 2.4 : 4), 0);
    parts.push(crown);
    if (wide) {
      // A second, offset canopy layer so the flame tree reads as a spreading
      // umbrella rather than a squashed ball.
      const c2 = new THREE.IcosahedronGeometry(6, 0);
      c2.scale(1.1, 0.36, 1.1);
      c2.translate(1.4, th + 4.4, -1.1);
      parts.push(c2);
    }
  } else if (kind === 'dead') {
    // No canopy at all — bare forks. What is left after a burn or a flood.
    const trunk = new THREE.CylinderGeometry(0.35, 1.4, 13, 5);
    trunk.translate(0, 6.5, 0);
    parts.push(trunk);
    for (let i = 0; i < 4; i++) {
      const b = new THREE.CylinderGeometry(0.14, 0.45, 5.5, 4);
      b.translate(0, 2.75, 0);
      b.rotateZ(0.7 + (i % 2) * 0.25);
      b.rotateY((i / 4) * TAU);
      b.translate(0, 8 + i * 1.1, 0);
      parts.push(b);
    }
  } else { // palm / karst
    const trunk = new THREE.CylinderGeometry(0.6, 1.1, 14, 5);
    trunk.translate(0, 7, 0);
    parts.push(trunk);
    for (let i = 0; i < 5; i++) {
      const f = new THREE.ConeGeometry(1.2, 8, 4);
      f.rotateZ(Math.PI * 0.42);
      f.rotateY((i / 5) * TAU);
      f.translate(0, 14, 0);
      parts.push(f);
    }
  }
  return mergeGeometriesSafe(parts);
}

/**
 * Per-species foliage tint, derived from the location's base ground colour so a
 * pine in Emerald Basin and a pine in Titan Range are the same species in two
 * different lights rather than the same swatch pasted twice.
 */
const TREE_TINT = {
  pine:      { h: -0.02, s: 0.10, l: -0.14 },
  conifer:   { h: 0.00,  s: 0.08, l: -0.06 },
  broadleaf: { h: 0.03,  s: 0.14, l: 0.04 },
  rosewood:  { h: -0.05, s: 0.16, l: -0.02 },
  gulmohar:  { h: -0.32, s: 0.55, l: 0.16 },  // flame tree — red-orange canopy
  palm:      { h: 0.05,  s: 0.20, l: 0.02 },
  karst:     { h: 0.02,  s: 0.06, l: -0.10 },
  dead:      { h: 0.06,  s: -0.45, l: -0.04 },
};

/** Flower bed colours, by kind. */
const FLOWER_TINT = { daffodil: 0xf2d24b, whiteLily: 0xf3f1e6, wild: 0xc06fb4 };


function makeRockGeometry(seed) {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const pos = g.attributes.position;
  const rng = new RNG(seed);
  for (let i = 0; i < pos.count; i++) {
    const s = 0.62 + rng.next() * 0.7;
    pos.setXYZ(i, pos.getX(i) * s, pos.getY(i) * s * 0.8, pos.getZ(i) * s);
  }
  g.computeVertexNormals();
  return g;
}

/**
 * Low ground cover. Deliberately cheap — a handful of crossed, tilted quads —
 * because it is scattered in the thousands. Its job is to break up the bare
 * shaded terrain when the car is down in the weeds, which is where the
 * ground reads as flat geometry rather than landscape.
 */
function makeShrubGeometry() {
  const parts = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.PlaneGeometry(2.4, 1.9);
    p.translate(0, 0.95, 0);
    p.rotateY((i / 3) * Math.PI);
    p.rotateX(-0.12);
    parts.push(p);
  }
  return mergeGeometriesSafe(parts);
}

/** Masts, pylons and chimneys — vertical detail that gives scale from the air. */
function makeMastGeometry() {
  const parts = [];
  const shaft = new THREE.CylinderGeometry(0.5, 1.5, 26, 5);
  shaft.translate(0, 13, 0);
  parts.push(shaft);
  for (const y of [14, 20]) {
    const arm = new THREE.BoxGeometry(9, 0.8, 0.8);
    arm.translate(0, y, 0);
    parts.push(arm);
  }
  const cap = new THREE.ConeGeometry(1.1, 3, 5);
  cap.translate(0, 27.5, 0);
  parts.push(cap);
  return mergeGeometriesSafe(parts);
}

/* ===========================================================================
 * STRUCTURE LIBRARY — the built environment
 * ------------------------------------------------------------------------
 * `locations.js` names 45 structure kinds. Modelling 45 bespoke buildings would
 * be 45 things to keep in tune for very little gain at the altitude this game is
 * flown at, so each kind instead resolves to one of 17 archetype builders plus a
 * size and a colour. A church and a bank share no geometry; a bank and a
 * government office share a builder but differ in footprint, height and tone,
 * which is the whole of the difference you can see from 400 m up.
 *
 * Dimensions are metres, base sitting on y = 0, centred in XZ — so a placement
 * pass can scale by a jitter factor and derive a collider from w/h/d without
 * measuring the mesh.
 * ======================================================================== */

const S = (arch, w, h, d, color, opt = null) => ({ arch, w, h, d, color, ...(opt || {}) });

export const STRUCTURE_SPECS = {
  /* --- domestic + small commercial ----------------------------------- */
  house:         S('house',  17,  11,  15, 0xbfae94),
  neighbourhood: S('row',    52,  10,  16, 0xc3b39a),
  stiltHouse:    S('stilt',  16,  13,  14, 0xa89478),
  lodge:         S('house',  23,  14,  19, 0x8d7355),
  restaurant:    S('house',  21,   9,  19, 0xc9a26a),
  market:        S('hall',   38,  10,  28, 0xd0c3a4),
  gasStation:    S('hall',   30,   8,  22, 0xd9d2c4),
  truckStop:     S('hall',   40,   9,  27, 0xcfc8ba),
  well:          S('tank',    7,   6,   7, 0x7a7469),

  /* --- civic + institutional ----------------------------------------- */
  apartment:     S('block',  34,  46,  26, 0xb0a693),
  hotel:         S('block',  40,  62,  28, 0xcbbfa8),
  office:        S('block',  38,  54,  30, 0x9aa3ab),
  government:    S('block',  56,  34,  38, 0xd6d0c2),
  bank:          S('block',  36,  40,  30, 0xc4bda9),
  school:        S('block',  54,  18,  30, 0xd2c2a2),
  hospital:      S('block',  46,  34,  34, 0xe0ddd4),
  policeStation: S('block',  30,  16,  24, 0x8f9aa6),
  fireStation:   S('hall',   32,  14,  24, 0x9c3b33),
  cinema:        S('hall',   40,  16,  32, 0x7a5e72),
  mall:          S('hall',   66,  18,  48, 0xb8b2a6),

  /* --- industrial ----------------------------------------------------- */
  warehouse:     S('hall',   58,  15,  36, 0xa8a49a),
  industrial:    S('hall',   64,  20,  42, 0x8e8a82),
  factory:       S('hall',   70,  22,  46, 0x7d7a74),
  construction:  S('frame',  34,  44,  28, 0xb08a3e),
  powerStation:  S('tank',   26,  34,  26, 0x9a9690),
  waterTreatment:S('tank',   30,  14,  30, 0x8fa0a4),
  floodStation:  S('tank',   22,  18,  22, 0x7f8c94),
  miningRig:     S('frame',  26,  38,  22, 0x7a6a56),
  solarFarm:     S('panels', 70,   6,  50, 0x2c3648),
  waterTower:    S('tank',   14,  30,  14, 0xa2a8a4),
  dock:          S('dock',   46,   8,  20, 0x7d6a52),

  /* --- rural ---------------------------------------------------------- */
  farm:          S('farm',   40,  16,  26, 0x9c5f42),
  barn:          S('hall',   28,  15,  19, 0x8f4a3a),
  windmill:      S('windmill', 12, 30, 12, 0xd8d2c4),

  /* --- tall ----------------------------------------------------------- */
  skyscraper:    S('tower',  40, 190,  40, 0x8d939b),
  glassTower:    S('glass',  38, 240,  38, 0x4a6f86, { glass: true }),
  twinTowers:    S('twin',   86, 210,  36, 0x7f858d, { glass: true }),
  commsTower:    S('lattice',18,  96,  18, 0x9b6f5c),
  observatory:   S('dome',   30,  26,  30, 0xdcdcdc),
  researchStation:S('dome',  26,  18,  26, 0xc8ccd0),
  rescueStation: S('block',  26,  15,  20, 0xc2662f),
  skiResort:     S('house',  44,  20,  26, 0x7d6a58),

  /* --- monumental + sacred -------------------------------------------- */
  church:        S('spire',  26,  46,  38, 0xcfc7b4),
  statue:        S('statue', 14,  34,  14, 0x8a8f86),
  monument:      S('statue', 18,  54,  18, 0xb9b4a6),
};

/** Fallback so a typo in a location's `styles` list degrades to a building. */
const DEFAULT_SPEC = STRUCTURE_SPECS.house;

/**
 * Solid volumes per archetype, in the same normalised 1x1x1 space the geometry
 * is built in (centred in XZ, base on y = 0), as `[cx, cy, cz, hx, hy, hz]`.
 *
 * Instanced buildings have no per-instance Object3D to walk, so their colliders
 * come from this table rather than from the mesh. Anything not listed is solid
 * through its whole box; the entries that ARE here are the archetypes with a
 * genuine hole in them — the plaza between a twin-tower pair, the open corners
 * of a cruciform church — and listing them is what lets a car lined up on
 * the gap actually fly through it instead of dying on a bounding volume.
 */
const STRUCTURE_PARTS = {
  twin: [
    [0, 0.04, 0, 0.50, 0.04, 0.45],     // podium
    [-0.32, 0.54, 0, 0.18, 0.46, 0.45], // west shaft
    [0.32, 0.54, 0, 0.18, 0.46, 0.45],  // east shaft
    [0, 0.645, 0, 0.14, 0.03, 0.20],    // sky bridge
  ],
  spire: [
    [0, 0.21, 0, 0.25, 0.21, 0.50],     // nave
    [0, 0.17, 0, 0.50, 0.17, 0.21],     // transept
    [0, 0.35, -0.36, 0.15, 0.35, 0.15], // tower
    [0, 1.02, -0.36, 0.11, 0.17, 0.11], // steeple
  ],
};

/**
 * Build one structure archetype as a merged geometry, normalised to a 1×1×1 box
 * centred in XZ with its base on y = 0. Placement then scales by the spec's
 * w/h/d, so every archetype shares one instanced draw call per (kind, material)
 * pair and a collider can be derived from the spec alone.
 */
function makeStructureGeometry(arch) {
  const parts = [];
  const box = (w, h, d, x, y, z) => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y + h / 2, z);
    parts.push(g);
    return g;
  };
  switch (arch) {
    case 'house': {
      box(1, 0.62, 1, 0, 0, 0);
      // Pitched roof: a 4-sided cone reads as a hip roof and costs 6 triangles.
      const roof = new THREE.ConeGeometry(0.78, 0.42, 4);
      roof.rotateY(Math.PI / 4);
      roof.translate(0, 0.83, 0);
      parts.push(roof);
      break;
    }
    case 'row': {
      // A terrace: four narrow houses sharing party walls.
      for (let i = 0; i < 4; i++) {
        const x = -0.375 + i * 0.25;
        box(0.24, 0.55 + (i % 2) * 0.12, 1, x, 0, 0);
        const roof = new THREE.ConeGeometry(0.19, 0.3, 4);
        roof.rotateY(Math.PI / 4);
        roof.translate(x, 0.55 + (i % 2) * 0.12 + 0.15, 0);
        parts.push(roof);
      }
      break;
    }
    case 'stilt': {
      // Raised deck on piles — the delta and floodplain vernacular.
      for (const [sx, sz] of [[-0.36, -0.36], [0.36, -0.36], [-0.36, 0.36], [0.36, 0.36]]) {
        box(0.08, 0.4, 0.08, sx, 0, sz);
      }
      box(1, 0.42, 1, 0, 0.4, 0);
      const roof = new THREE.ConeGeometry(0.8, 0.3, 4);
      roof.rotateY(Math.PI / 4);
      roof.translate(0, 0.97, 0);
      parts.push(roof);
      break;
    }
    case 'block': {
      // Slab with a plinth and a set-back crown — the generic mid-rise.
      box(1, 0.06, 1, 0, 0, 0);
      box(0.92, 0.82, 0.92, 0, 0.06, 0);
      box(0.6, 0.12, 0.6, 0, 0.88, 0);
      break;
    }
    case 'hall': {
      // Wide shed with a shallow barrel roof and a service block on the end.
      box(1, 0.72, 1, 0, 0, 0);
      const roof = new THREE.CylinderGeometry(0.52, 0.52, 1, 9, 1, false, 0, Math.PI);
      roof.rotateZ(Math.PI / 2);
      roof.rotateY(Math.PI / 2);
      roof.scale(1, 1, 0.5);
      roof.translate(0, 0.72, 0);
      parts.push(roof);
      box(0.22, 0.34, 0.3, 0.5, 0.72, -0.28);
      break;
    }
    case 'tower': {
      // Stepped shaft: three set-backs so a skyline has silhouette variety.
      box(1, 0.5, 1, 0, 0, 0);
      box(0.78, 0.32, 0.78, 0, 0.5, 0);
      box(0.54, 0.16, 0.54, 0, 0.82, 0);
      box(0.1, 0.08, 0.1, 0, 0.98, 0);
      break;
    }
    case 'glass': {
      // Single clean prism, slightly tapered — reads as curtain wall.
      const g = new THREE.CylinderGeometry(0.62, 0.72, 1, 4, 1);
      g.rotateY(Math.PI / 4);
      g.translate(0, 0.5, 0);
      parts.push(g);
      box(0.1, 0.1, 0.1, 0, 1, 0);
      break;
    }
    case 'twin': {
      // Two shafts on a shared podium, joined by a sky bridge.
      box(1, 0.08, 0.9, 0, 0, 0);
      box(0.36, 0.92, 0.9, -0.32, 0.08, 0);
      box(0.36, 0.92, 0.9, 0.32, 0.08, 0);
      box(0.28, 0.05, 0.4, 0, 0.62, 0);
      break;
    }
    case 'spire': {
      // Nave, transept and steeple.
      box(0.5, 0.42, 1, 0, 0, 0);
      box(1, 0.34, 0.42, 0, 0, 0);
      box(0.3, 0.7, 0.3, 0, 0, -0.36);
      const steeple = new THREE.ConeGeometry(0.22, 0.34, 4);
      steeple.rotateY(Math.PI / 4);
      steeple.translate(0, 0.85, -0.36);
      parts.push(steeple);
      break;
    }
    case 'dome': {
      box(1, 0.42, 1, 0, 0, 0);
      const d = new THREE.SphereGeometry(0.44, 12, 7, 0, TAU, 0, Math.PI / 2);
      d.translate(0, 0.42, 0);
      parts.push(d);
      break;
    }
    case 'tank': {
      // Cylinder on legs — silo, water tower, digester, wellhead.
      for (const [sx, sz] of [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]]) {
        box(0.07, 0.62, 0.07, sx, 0, sz);
      }
      const t = new THREE.CylinderGeometry(0.5, 0.5, 0.34, 10);
      t.translate(0, 0.79, 0);
      parts.push(t);
      const cap = new THREE.ConeGeometry(0.5, 0.16, 10);
      cap.translate(0, 1.04, 0);
      parts.push(cap);
      break;
    }
    case 'frame': {
      // Open steelwork: crane mast, rig derrick, half-built floorplate.
      box(0.9, 0.05, 0.9, 0, 0, 0);
      for (const [sx, sz] of [[-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]]) {
        box(0.07, 1, 0.07, sx, 0, sz);
      }
      for (let i = 1; i <= 4; i++) box(0.9, 0.03, 0.9, 0, i * 0.2, 0);
      box(0.06, 0.4, 0.06, 0.4, 1, 0.4);   // crane mast
      box(0.7, 0.05, 0.06, 0.1, 1.36, 0.4); // jib
      break;
    }
    case 'lattice': {
      // Guyed comms mast: tapered lattice with dish arms.
      const shaft = new THREE.CylinderGeometry(0.06, 0.18, 1, 5);
      shaft.translate(0, 0.5, 0);
      parts.push(shaft);
      for (const y of [0.5, 0.7, 0.86]) box(0.7, 0.03, 0.03, 0, y, 0);
      for (const y of [0.5, 0.7, 0.86]) box(0.03, 0.03, 0.7, 0, y, 0);
      const dish = new THREE.SphereGeometry(0.12, 8, 5, 0, TAU, 0, Math.PI / 2);
      dish.rotateX(-Math.PI / 2.4);
      dish.translate(0.2, 0.76, 0);
      parts.push(dish);
      const cap = new THREE.ConeGeometry(0.05, 0.14, 5);
      cap.translate(0, 1.05, 0);
      parts.push(cap);
      break;
    }
    case 'panels': {
      // Solar array: rows of tilted planes over a low frame.
      for (let r = 0; r < 5; r++) {
        const p = new THREE.BoxGeometry(0.94, 0.02, 0.13);
        p.rotateX(-0.5);
        p.translate(0, 0.16, -0.4 + r * 0.2);
        parts.push(p);
        box(0.9, 0.09, 0.02, 0, 0, -0.4 + r * 0.2);
      }
      break;
    }
    case 'dock': {
      // Jetty and a shed — placed at the waterline.
      box(1, 0.14, 0.5, 0, 0, 0.2);
      for (let i = 0; i < 5; i++) box(0.05, 0.4, 0.05, -0.4 + i * 0.2, -0.3, 0.2);
      box(0.36, 0.6, 0.34, -0.26, 0.14, -0.2);
      const roof = new THREE.ConeGeometry(0.3, 0.26, 4);
      roof.rotateY(Math.PI / 4);
      roof.translate(-0.26, 0.83, -0.2);
      parts.push(roof);
      break;
    }
    case 'farm': {
      // Farmhouse plus a long open barn — the rural pair, one placement.
      box(0.42, 0.55, 0.6, -0.28, 0, 0);
      const roof = new THREE.ConeGeometry(0.36, 0.3, 4);
      roof.rotateY(Math.PI / 4);
      roof.translate(-0.28, 0.55, 0);
      parts.push(roof);
      box(0.46, 0.4, 0.9, 0.27, 0, 0);
      const barnRoof = new THREE.CylinderGeometry(0.26, 0.26, 0.9, 7, 1, false, 0, Math.PI);
      barnRoof.rotateZ(Math.PI / 2);
      barnRoof.rotateY(Math.PI / 2);
      barnRoof.translate(0.27, 0.4, 0);
      parts.push(barnRoof);
      break;
    }
    case 'windmill': {
      const body = new THREE.CylinderGeometry(0.28, 0.42, 0.82, 8);
      body.translate(0, 0.41, 0);
      parts.push(body);
      const cap = new THREE.ConeGeometry(0.3, 0.2, 8);
      cap.translate(0, 0.92, 0);
      parts.push(cap);
      // Sails are baked in rather than animated: this is an instanced kind, and
      // per-instance rotation would cost a draw call each. `windmillRidge` in the
      // landmark builder is the one that actually turns.
      for (let i = 0; i < 4; i++) {
        const s = new THREE.BoxGeometry(0.7, 0.11, 0.03);
        s.translate(0.35, 0, 0);
        s.rotateZ((i / 4) * TAU);
        s.translate(0, 0.78, 0.34);
        parts.push(s);
      }
      break;
    }
    case 'statue': {
      box(0.9, 0.16, 0.9, 0, 0, 0);
      box(0.6, 0.3, 0.6, 0, 0.16, 0);
      const figure = new THREE.CylinderGeometry(0.14, 0.22, 0.4, 7);
      figure.translate(0, 0.66, 0);
      parts.push(figure);
      const head = new THREE.SphereGeometry(0.12, 8, 6);
      head.translate(0, 0.92, 0);
      parts.push(head);
      box(0.5, 0.07, 0.07, 0, 0.78, 0);
      break;
    }
    default:
      box(1, 1, 1, 0, 0, 0);
  }
  return mergeGeometriesSafe(parts);
}

/**
 * Ground vehicle silhouettes. Tiny geometry — traffic is only ever read from the
 * air — but the proportions differ enough that a bus is not a car and a fuel
 * truck is not a van. Built 1 unit long, base on y = 0, nose toward +Z.
 */
function makeVehicleGeometry(kind) {
  const parts = [];
  const box = (w, h, d, x, y, z) => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y + h / 2, z);
    parts.push(g);
  };
  switch (kind) {
    case 'bus':
      box(2.5, 3.0, 12, 0, 0.5, 0);
      box(2.4, 0.4, 11, 0, 3.4, 0);
      break;
    case 'truck':
    case 'construction':
      box(2.6, 2.6, 4, 0, 0.6, 3.4);
      box(2.8, 3.2, 8, 0, 0.6, -2.2);
      break;
    case 'fuelTruck':
      box(2.6, 2.6, 4, 0, 0.6, 3.4);
      {
        const tank = new THREE.CylinderGeometry(1.5, 1.5, 8, 8);
        tank.rotateX(Math.PI / 2);
        tank.translate(0, 2.2, -2.2);
        parts.push(tank);
      }
      break;
    case 'fireTruck':
      box(2.6, 2.8, 4, 0, 0.6, 3.2);
      box(2.6, 2.2, 8, 0, 0.6, -2.4);
      box(0.5, 0.5, 9, 0, 2.9, -2);
      break;
    case 'ambulance':
    case 'van':
      box(2.3, 1.9, 2.6, 0, 0.5, 2.4);
      box(2.4, 2.8, 5, 0, 0.5, -1.2);
      break;
    case 'tractor':
      box(2.0, 2.2, 3.2, 0, 1.0, 0.4);
      {
        const w1 = new THREE.CylinderGeometry(1.5, 1.5, 0.6, 8);
        w1.rotateZ(Math.PI / 2);
        w1.translate(0, 1.5, -1.4);
        parts.push(w1);
      }
      break;
    default: // car / taxi / police — a saloon
      box(2.1, 1.1, 5.2, 0, 0.4, 0);
      box(1.9, 1.0, 2.6, 0, 1.5, -0.2);
      break;
  }
  // Wheels: one merged band per side rather than four cylinders.
  box(2.4, 0.7, kind === 'bus' ? 11 : 6, 0, 0, kind === 'bus' ? 0 : 0);
  return mergeGeometriesSafe(parts);
}

/**
 * A flower bed. Deliberately not individual flowers — a bed is one small patch
 * of crossed coloured quads over a darker base, scattered in the hundreds so the
 * grassland has colour breaking it up when you are down low.
 */
function makeFlowerGeometry() {
  const parts = [];
  for (let i = 0; i < 4; i++) {
    const p = new THREE.PlaneGeometry(1.6, 0.9);
    p.translate(0, 0.45, 0);
    p.rotateY((i / 4) * Math.PI);
    parts.push(p);
  }
  const cap = new THREE.PlaneGeometry(1.7, 1.7);
  cap.rotateX(-Math.PI / 2);
  cap.translate(0, 0.86, 0);
  parts.push(cap);
  return mergeGeometriesSafe(parts);
}

/* ===========================================================================
 * WORLD CHUNK — one streamed slice of route content
 * ======================================================================== */

let CHUNK_UID = 0;

class WorldChunk {
  constructor(world, index) {
    this.world = world;
    this.index = index;
    this.uid = ++CHUNK_UID;
    this.group = new THREE.Group();
    this.group.name = `chunk_${index}`;
    this.colliders = [];
    this.checkpoints = [];
    this.rings = [];
    this.animated = [];
    this.disposables = [];
    this.startNode = 0;
    this.endNode = 0;
    this.built = false;
    // Bounding sphere over this chunk's colliders, maintained as they are
    // added. Ground structures push the collider count into the thousands per
    // chunk, and a chunk-level reject turns the broadphase from "test every
    // collider in the world" into "test the two or three chunks the car
    // is actually inside".
    this.bMin = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.bMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  }

  addCollider(c) {
    this.colliders.push(c);
    this.bMin.set(Math.min(this.bMin.x, c.pos.x - c.radius),
      Math.min(this.bMin.y, c.pos.y - c.radius), Math.min(this.bMin.z, c.pos.z - c.radius));
    this.bMax.set(Math.max(this.bMax.x, c.pos.x + c.radius),
      Math.max(this.bMax.y, c.pos.y + c.radius), Math.max(this.bMax.z, c.pos.z + c.radius));
    return c;
  }

  /** Cheap AABB reject for a query sphere. */
  mayContain(pos, radius) {
    return pos.x + radius >= this.bMin.x && pos.x - radius <= this.bMax.x
      && pos.y + radius >= this.bMin.y && pos.y - radius <= this.bMax.y
      && pos.z + radius >= this.bMin.z && pos.z - radius <= this.bMax.z;
  }

  dispose(scene) {
    scene.remove(this.group);
    for (const g of this.disposables) g.dispose?.();
    this.group.traverse((n) => {
      if (n.geometry && !n.userData.shared) n.geometry.dispose();
    });
    this.group.clear();
    this.colliders.length = 0;
    this.bMin.set(Infinity, Infinity, Infinity);
    this.bMax.set(-Infinity, -Infinity, -Infinity);
    this.checkpoints.length = 0;
    this.rings.length = 0;
    this.animated.length = 0;
    this.disposables.length = 0;
    // Road, river and lake sample lists are rebuilt from scratch on every build,
    // so a recycled chunk must not inherit the previous one's geography — the
    // traffic pass would otherwise drive along roads that are no longer here.
    this.roadPaths = null;
    this.riverPaths = null;
    this.lakes = null;
    this.built = false;
  }
}

/* ===========================================================================
 * WORLD
 * ======================================================================== */

export class World {
  constructor(render, quality, opts = {}) {
    this.render = render;
    this.scene = render.scene;
    this.materials = render.materials;
    this.textures = render.textures;
    this.quality = quality;
    this.vfx = render.vfx;

    this.seed = opts.seed ?? (Math.random() * 1e9) | 0;
    this.rng = new RNG(this.seed);
    this.biome = opts.biome;
    this.weatherId = opts.weather;
    this.timeId = opts.time;
    this.difficulty = opts.difficulty;
    this.mode = opts.mode;

    this.terrain = new TerrainField(this.seed ^ 0x9e37, this.biome);
    this.path = new RacePath(this.seed, this.terrain, this.difficulty, { });
    this.terrainMesh = new TerrainMesh(this.scene, this.terrain, this.materials, quality);

    /* 30 nodes of 78 m is a 2.3 km chunk: about seventeen seconds of road at
     * the top of the envelope, which is short enough that a chunk build never
     * has to be rushed and long enough that the settlement under it is a
     * settlement rather than a hamlet. */
    this.nodesPerChunk = 30;
    /** The deck itself. Built per chunk, and the reason any of this exists. */
    this.road = new CoasterRoad(this);
    this.chunks = new Map();
    this.chunkPool = [];
    this._queued = new Set();
    this.currentChunk = 0;
    this.checkpointList = [];
    this.ringCounter = 0;

    this.time = 0;
    this.windVec = new THREE.Vector3();
    this.turbulence = 0;
    this.lightningTimer = this.rng.float(3, 12);
    this.events = [];
    this.activeEvent = null;
    this.eventTimer = this.rng.float(28, 55);
    this.weatherTransition = null;

    this._propGeos = null;
    this._sample = {};
    this._focus = new THREE.Vector3();
    this._colliderScratch = [];
    /** Moving colliders owned by other systems (traffic). Assigned by ai.js. */
    this.dynamicColliders = [];
    this.stats = { chunks: 0, colliders: 0, objects: 0 };

    this._initPropGeometries();
  }

  _initPropGeometries() {
    const b = this.biome;
    const treeKind = b.id === 'forest' ? 'palm' : (b.props.trees > 0.8 || b.id === 'ice') ? 'conifer' : 'broadleaf';
    this._propGeos = {
      tree: makeTreeGeometry(treeKind),
      // A second, visually different tree so a forest is not one silhouette
      // repeated ten thousand times.
      tree2: makeTreeGeometry(treeKind === 'conifer' ? 'broadleaf' : 'conifer'),
      rock: makeRockGeometry(this.seed + 5),
      rock2: makeRockGeometry(this.seed + 137),
      building: new THREE.BoxGeometry(1, 1, 1),
      // Ground cover: low scrub that fills the space between the big props and
      // stops the terrain reading as bare shaded geometry from low altitude.
      shrub: makeShrubGeometry(),
      // Vertical punctuation — masts, pylons and chimneys.
      mast: makeMastGeometry(),
    };
    const night = ['night', 'neonNight'].includes(this.weatherId) || this.timeId === 'night' || this.timeId === 'dusk';
    this._propMats = {
      tree: this.materials.foliage(new THREE.Color(b.ground.base).offsetHSL(0, 0.08, -0.06).getHex()),
      // A second foliage tone so mixed stands read as a real canopy.
      tree2: this.materials.foliage(new THREE.Color(b.ground.base).offsetHSL(0.03, 0.14, 0.04).getHex()),
      rock: this.materials.rock(b.ground.rock),
      rock2: this.materials.rock(new THREE.Color(b.ground.rock).offsetHSL(0, -0.05, -0.08).getHex()),
      shrub: this.materials.foliage(new THREE.Color(b.ground.base).offsetHSL(-0.02, 0.10, -0.12).getHex()),
      building: this.materials.building(night),
    };
    this.isNight = night;
    this._initStructureGeometries();
    this._initFloraGeometries();
  }

  /* ---------------------------------------------------------------------
   * SHARED LIBRARIES
   * ------------------------------------------------------------------
   * Structures, vehicles and flora are all instanced, so their geometry and
   * materials are built once per world and reused by every chunk. They are
   * marked `shared` on the instanced meshes so chunk disposal never frees them.
   * ------------------------------------------------------------------ */

  /**
   * Resolve this location's `civil.styles` list to the archetypes it actually
   * needs. Building all 17 archetypes for a village that only has houses and a
   * church would be 15 wasted geometries per race.
   */
  _initStructureGeometries() {
    const civil = this.biome.civil || {};
    const styles = civil.styles && civil.styles.length ? civil.styles : ['house', 'barn'];
    const night = this.isNight;
    const neon = (civil.neon || 0) > 0;

    this._structGeos = new Map();   // archetype -> geometry
    this._structMats = new Map();   // colour key -> material
    this._structKinds = [];         // resolved, de-duplicated build list

    for (const kind of styles) {
      const spec = STRUCTURE_SPECS[kind] || DEFAULT_SPEC;
      if (!this._structGeos.has(spec.arch)) {
        this._structGeos.set(spec.arch, makeStructureGeometry(spec.arch));
      }
      this._structKinds.push({ kind, spec });
    }

    // Materials. Facade-mapped for anything with occupied floors so windows light
    // up at night; flat structural for infrastructure that has no windows to lose.
    this._matFacade = this.materials.building(night);
    this._matGlass = this.materials.structure(neon ? 0x123044 : 0x2c4a5e, 0.9, 0.14);
    this._matConcrete = this.materials.structure(0x9a968e, 0.15, 0.78);
    this._matSteel = this.materials.structure(0x767b82, 0.72, 0.42);
    this._matNeon = this.materials.emissiveBasic(this.biome.accent);
    this._matRoad = this.materials.structure(
      { ice: 0xdfe9ef, wet: 0x2b2f33, flooded: 0x33383a, country: 0x6f6350,
        stone: 0x736c62, mountain: 0x4a4a4c, urban: 0x33363b, neon: 0x1b1f2a,
      }[this.biome.roads?.style] || 0x3a3d41, 0.05, 0.92);
    this._matDirt = this.materials.structure(
      new THREE.Color(this.biome.ground.low).offsetHSL(0.01, -0.14, 0.16).getHex(), 0.02, 0.95);
    this._matMarking = this.materials.emissiveBasic(neon ? this.biome.accent : 0xd8d2be);
  }

  /**
   * Species-resolved flora. `flora.trees` names between two and five species per
   * location; each gets its own geometry and its own tint, which is what stops
   * two green locations reading as the same forest.
   */
  _initFloraGeometries() {
    const flora = this.biome.flora || {};
    const species = flora.trees && flora.trees.length ? flora.trees : ['broadleaf'];
    const base = new THREE.Color(this.biome.ground.base);

    this._floraGeos = new Map();
    this._floraMats = new Map();
    this._floraSpecies = [];
    for (const sp of species) {
      if (!this._floraGeos.has(sp)) this._floraGeos.set(sp, makeTreeGeometry(sp));
      if (!this._floraMats.has(sp)) {
        const t = TREE_TINT[sp] || TREE_TINT.broadleaf;
        this._floraMats.set(sp, this.materials.foliage(
          base.clone().offsetHSL(t.h, t.s, t.l).getHex()));
      }
      this._floraSpecies.push(sp);
    }

    const flowers = flora.flowers || [];
    this._flowerGeo = flowers.length ? makeFlowerGeometry() : null;
    this._flowerMats = flowers.map((f) => this.materials.foliage(FLOWER_TINT[f] || 0xd0c060));

    this._vehicleGeos = new Map();
    this._vehicleMats = new Map();
  }

  /** Lazily build a vehicle silhouette + livery. Traffic mixes ~5 kinds a race. */
  _vehicle(kind) {
    if (!this._vehicleGeos.has(kind)) {
      this._vehicleGeos.set(kind, makeVehicleGeometry(kind));
    }
    if (!this._vehicleMats.has(kind)) {
      const colours = {
        car: 0xb8bcc2, taxi: 0xe0b32a, bus: 0x3f6fb0, truck: 0x8d9299, van: 0xd8d8d4,
        ambulance: 0xf0f0ee, police: 0x2b3a52, fireTruck: 0xa8302a,
        construction: 0xd39a2c, fuelTruck: 0x9aa2a8, tractor: 0x4e7a3a,
      };
      this._vehicleMats.set(kind, this.materials.structure(colours[kind] || 0xa0a4a8, 0.5, 0.5));
    }
    return { geo: this._vehicleGeos.get(kind), mat: this._vehicleMats.get(kind) };
  }

  /**
   * Shared instancing helper. Chunk content is placed in chunk-local space and
   * the mesh is offset to (centerX, centerZ), so `place` works in small numbers
   * and float precision holds out at the far end of a long route.
   *
   * `place(i, matrix)` returns false to reject a candidate — every generator
   * rejects against water, slope and altitude, so the requested count is an
   * upper bound and the surviving count is what actually gets drawn.
   */
  _addInstanced(chunk, centerX, centerZ, geo, mat, count, place) {
    if (!geo || !mat || count <= 0) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, count);
    mesh.userData.shared = true;
    mesh.frustumCulled = true;
    mesh.castShadow = false;
    let n = 0;
    for (let i = 0; i < count; i++) {
      if (place(i, _m1)) mesh.setMatrixAt(n++, _m1);
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (n <= 0) { mesh.dispose(); return null; }
    mesh.position.set(centerX, 0, centerZ);
    chunk.group.add(mesh);
    return mesh;
  }

  /* ---------------------------------------------------------------------
   * CONTENT BUILDERS
   * ------------------------------------------------------------------ */

  /**
   * A square gate frame: two posts, a head beam and a threshold plate.
   *
   * Every gate on this road is square and stands ON the deck. A hoop floating
   * over a road is a flying game's furniture — you aim an aircraft at the
   * middle of a circle, in two axes, because it can be anywhere. A car has
   * only one axis it can be wrong on, and a rectangle standing on the surface
   * says exactly that: drive between the posts. The threshold is a flat plate
   * rather than a fourth bar, because a bar across a road is something you
   * hit rather than something you pass.
   *
   * Built with the OPENING CENTRED ON THE LOCAL ORIGIN, so a caller that puts
   * the object `halfH` above the deck gets a frame standing on its feet.
   */
  _squareGateGeometry(halfW, halfH, bar) {
    const parts = [];
    const span = halfW * 2 + bar * 3;
    for (const x of [-1, 1]) {
      const post = new THREE.BoxGeometry(bar, halfH * 2 + bar, bar);
      post.translate(x * (halfW + bar * 0.5), 0, 0);
      parts.push(post);
    }
    const head = new THREE.BoxGeometry(span, bar, bar);
    head.translate(0, halfH + bar * 0.5, 0);
    parts.push(head);
    // Threshold: flat on the deck, driven over rather than into.
    const sill = new THREE.BoxGeometry(span, bar * 0.20, bar * 1.7);
    sill.translate(0, -halfH + bar * 0.10, 0);
    parts.push(sill);
    const geo = mergeGeometriesSafe(parts, false);
    for (const x of parts) x.dispose();
    return geo;
  }

  /** The lit trim that makes a gate read as live rather than as scaffolding. */
  _squareGateTrim(halfW, halfH, bar) {
    const parts = [];
    const span = halfW * 2 + bar * 0.4;
    for (const y of [-1, 1]) {
      const rail = new THREE.BoxGeometry(span, bar * 0.30, bar * 0.30);
      rail.translate(0, y * (halfH - bar * 0.22), 0);
      parts.push(rail);
    }
    for (const x of [-1, 1]) {
      const rail = new THREE.BoxGeometry(bar * 0.30, halfH * 2 - bar * 0.4, bar * 0.30);
      rail.translate(x * (halfW - bar * 0.22), 0, 0);
      parts.push(rail);
    }
    const geo = mergeGeometriesSafe(parts, false);
    for (const x of parts) x.dispose();
    return geo;
  }

  /** The big timing gantry the road runs under. */
  _buildCheckpoint(node, idx, rng, kind) {
    /* A gantry the ROAD runs under, standing on the deck on its own two feet.
     * Clearing a checkpoint is a matter of being on the road when you reach
     * it, and of being between the posts rather than scraping one if you want
     * the precision bonus. Square, because the car's only degree of freedom
     * here is across the road — a circle asks it to aim in an axis it does
     * not have. */
    const deckHalf = node.radius * WORLD.deckFraction;
    const halfW = clamp(deckHalf * 1.06, 9, 30);
    const halfH = clamp(halfW * 0.66, 7, 17);
    const bar = clamp(halfW * 0.11, 0.7, 2.4);
    const g = new THREE.Group();
    const color = this.biome.accent;
    const energy = this.materials.energy(color, { intensity: 0.75, hexScale: 4.0 });

    // Solid structural frame first — the gate should read as built hardware,
    // with the energy field as trim rather than the whole object.
    const frame = new THREE.Mesh(this._squareGateGeometry(halfW, halfH, bar),
      this.materials.structure(0x39424e, 0.9, 0.34));
    g.add(frame);

    // Membrane across the aperture: a grazing-angle shimmer, not a bright
    // panel you cannot see the route through.
    const inner = new THREE.Mesh(new THREE.PlaneGeometry(halfW * 1.94, halfH * 1.94),
      this.materials.energy(color, { intensity: 0.26, hexScale: 6.0, fresnel: 3.2, pulse: 0.5 }));
    inner.renderOrder = 3;
    g.add(inner);

    const glowRing = new THREE.Mesh(this._squareGateTrim(halfW, halfH, bar), energy);
    glowRing.renderOrder = 4;
    g.add(glowRing);

    /* Feet and head beacons, merged — four gates in view should not cost
     * forty draw calls. The feet are what sell it as standing on the road. */
    const strutGeos = [], beaconGeos = [];
    for (const x of [-1, 1]) {
      const foot = new THREE.BoxGeometry(bar * 2.6, bar * 0.9, bar * 3.4);
      foot.translate(x * (halfW + bar * 0.5), -halfH - bar * 0.05, 0);
      strutGeos.push(foot);
      const brace = new THREE.BoxGeometry(bar * 0.8, bar * 0.8, halfH * 0.9);
      brace.rotateX(0.42);
      brace.translate(x * (halfW + bar * 0.5), -halfH * 0.35, halfH * 0.34);
      strutGeos.push(brace);
      for (const y of [-1, 1]) {
        const bg = new THREE.SphereGeometry(bar * 0.42, 6, 5);
        bg.translate(x * (halfW + bar * 0.5), y * (halfH + bar * 0.5), 0);
        beaconGeos.push(bg);
      }
    }
    g.add(new THREE.Mesh(mergeGeometriesSafe(strutGeos, false),
      this.materials.structure(0x3a424c, 0.8, 0.45)));
    g.add(new THREE.Mesh(mergeGeometriesSafe(beaconGeos, false),
      this.materials.emissiveBasic(color)));
    for (const x of strutGeos) x.dispose();
    for (const x of beaconGeos) x.dispose();

    if (kind === 'multi') {
      const extra = [];
      for (let i = 1; i <= 2; i++) {
        const t2 = this._squareGateTrim(halfW * (1 - i * 0.13), halfH * (1 - i * 0.13), bar);
        t2.translate(0, 0, i * halfW * 0.42);
        extra.push(t2);
      }
      g.add(new THREE.Mesh(mergeGeometriesSafe(extra, false), energy));
      for (const x of extra) x.dispose();
    }

    // The object sits at the CENTRE OF THE APERTURE, which puts its feet on
    // the deck — the geometry above is built around that origin.
    const centre = node.pos.clone()
      .addScaledVector(node.up, halfH + this.path.rampLift(node.dist));
    g.position.copy(centre);
    // Local +Z aligned with the route tangent so gates face down-track.
    _m1.lookAt(node.tangent, _v1.set(0, 0, 0), node.up);
    g.quaternion.setFromRotationMatrix(_m1);

    const cp = {
      id: idx, isCheckpoint: true,
      object: g, node, radius: halfW, kind,
      halfW, halfH,
      right: node.right.clone(), upAxis: node.up.clone(),
      pos: centre.clone(),
      normal: node.tangent.clone(),
      passed: false, missed: false,
      moving: kind === 'moving',
      phase: rng.float(0, TAU),
      /* A moving gate slides ACROSS the road only. Bobbing it vertically
       * would lift a gantry off its own feet. */
      amp: kind === 'moving' ? Math.max(0, deckHalf - halfW * 0.5) * 0.5 : 0,
      basePos: centre.clone(),
      energy, glowRing, inner,
      index: idx,
    };
    return cp;
  }

  /**
   * A scoring gate — boost, precision or bonus.
   *
   * Square, and standing ON the deck rather than hanging over it. A reward
   * you drive through is worth more than one you fly at: the car is already
   * pinned to the road, so the only thing a gate can ask of it is to be in
   * the right part of the road when it arrives, and a narrow one on the
   * surface asks that far more clearly than a hoop in the air ever did.
   *
   * @param s        path sample at the gate's distance
   * @param lat      lateral offset across the deck, metres
   * @param deckHalf half the driveable width there
   * @param lift     ramp height at that distance, so a gate standing on a
   *                 ramp stands on the ramp rather than inside it
   */
  _buildRing(s, lat, deckHalf, lift, kind, rng) {
    const spec = {
      standard: { w: 6.2, color: 0x7fd6ff, score: 'ring' },
      boost: { w: 7.2, color: 0x39ffb0, score: 'ringBoost' },
      precision: { w: 3.8, color: 0xffcf4d, score: 'ringPrecision' },
      risk: { w: 4.6, color: 0xff5a5a, score: 'ringPrecision' },
      bonus: { w: 5.8, color: 0xc79bff, score: 'ringBoost' },
    }[kind] || { w: 6.2, color: 0x7fd6ff, score: 'ring' };

    // Never wider than the road it stands on, and never pushed through a rail.
    const halfW = Math.max(2.6, Math.min(spec.w, deckHalf * 0.74));
    const halfH = halfW * 0.82;
    const bar = Math.max(0.22, halfW * 0.13);
    const offset = clamp(lat, -(deckHalf - halfW - 0.6), deckHalf - halfW - 0.6);

    const mat = this.materials.energy(spec.color, { intensity: 1.5, hexScale: 2.2, scroll: 1.8 });
    const parts = [this._squareGateGeometry(halfW, halfH, bar),
      this._squareGateTrim(halfW, halfH, bar)];
    const geo = mergeGeometriesSafe(parts, false);
    for (const p of parts) p.dispose();
    const g = new THREE.Mesh(geo, mat);

    // Aperture centre: `halfH` up from the deck surface, so the feet land on it.
    const pos = s.pos.clone()
      .addScaledVector(s.right, offset)
      .addScaledVector(s.up, halfH + lift);
    g.position.copy(pos);
    _m1.lookAt(s.tangent, _v1.set(0, 0, 0), s.up);
    g.quaternion.setFromRotationMatrix(_m1);

    return {
      id: this.ringCounter++, isRing: true, object: g, kind,
      radius: halfW, halfW, halfH, score: spec.score,
      right: s.right.clone(), upAxis: s.up.clone(),
      pos: pos.clone(), basePos: pos.clone(), normal: s.tangent.clone(),
      collected: false, color: spec.color, spin: 0,
      phase: rng.float(0, TAU),
    };
  }

  /**
   * Track furniture. Everything here stands ON the deck at car scale — a
   * barrier is a barrier, a cone is a cone, and the tallest thing in the table
   * is a gantry you drive under.
   *
   * `soft` hazards (cones, debris, light barriers) scrub speed and paint;
   * hard ones (concrete, pillars, wrecks) end a run that meets them square.
   * Phase Shift passes through the soft set, which is what the power is for.
   */
  _buildObstacle(pos, rng, node, difficultyScale) {
    const types = [
      { id: 'barrier', w: 3.0 },
      { id: 'cones', w: 2.6 },
      { id: 'wreck', w: 2.2 },
      { id: 'field', w: 2.0 },
      { id: 'debris', w: 2.2 },
      { id: 'spinner', w: 1.5 },
      { id: 'pillar', w: 1.2 },
      { id: 'gantry', w: 1.0 },
      { id: 'drum', w: 1.8 },
    ];
    const t = rng.weighted(types).id;
    const g = new THREE.Group();
    let radius = 3;
    let soft = false;
    const structMat = this.materials.structure(0x8d939c, 0.35, 0.72);
    const darkMat = this.materials.structure(0x24282e, 0.5, 0.7);
    const hazard = this.materials.structure(0xd8dde2, 0.2, 0.82);
    const accent = this.materials.emissiveBasic(this.biome.accent);
    const warn = this.materials.emissiveBasic(0xff3a3a);

    if (t === 'barrier') {
      // A run of jersey blocks across part of the deck, with a lit top rail.
      const n = rng.int(2, 5);
      const bw = 3.2;
      for (let i = 0; i < n; i++) {
        const b = new THREE.Mesh(new THREE.BoxGeometry(bw * 0.94, 1.15, 0.9), hazard);
        b.position.set((i - (n - 1) / 2) * bw, 0.58, 0);
        g.add(b);
        const stripe = new THREE.Mesh(new THREE.BoxGeometry(bw * 0.5, 0.16, 1.0), warn);
        stripe.position.set((i - (n - 1) / 2) * bw, 1.06, 0);
        g.add(stripe);
      }
      radius = n * bw * 0.5;
    } else if (t === 'cones') {
      const n = rng.int(5, 12);
      for (let i = 0; i < n; i++) {
        const c = new THREE.Mesh(new THREE.ConeGeometry(0.34, 0.9, 7), warn);
        c.position.set(rng.float(-5, 5), 0.45, rng.float(-4, 4));
        g.add(c);
      }
      radius = 6; soft = true;
    } else if (t === 'wreck') {
      // A burnt-out shell on the racing line. Low, dark, and easy to miss.
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.85, 4.4), darkMat);
      body.position.y = 0.62;
      body.rotation.y = rng.float(-0.5, 0.5);
      g.add(body);
      const cab = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.6, 1.9), darkMat);
      cab.position.set(0, 1.28, rng.float(-0.4, 0.4));
      cab.rotation.y = body.rotation.y;
      g.add(cab);
      for (const sx of [-1, 1]) {
        const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 0.28, 8), darkMat);
        wheel.rotation.z = Math.PI / 2;
        wheel.position.set(sx * 1.0, 0.35, rng.float(1.2, 1.6));
        g.add(wheel);
      }
      radius = 2.8;
    } else if (t === 'field') {
      // An energy curtain strung between two posts. Soft, and phase-able.
      const w = rng.float(7, 16), h = 3.4;
      for (const sx of [-1, 1]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.5, h, 0.5), structMat);
        post.position.set(sx * w * 0.5, h * 0.5, 0);
        g.add(post);
      }
      const field = new THREE.Mesh(new THREE.PlaneGeometry(w, h * 0.86),
        this.materials.energy(0xff4a2a, { intensity: 1.0, hexScale: 3, scroll: 2.4 }));
      field.position.y = h * 0.5;
      field.renderOrder = 3;
      g.add(field);
      radius = w * 0.5; soft = true;
    } else if (t === 'debris') {
      const n = rng.int(6, 14);
      for (let i = 0; i < n; i++) {
        const s = rng.float(0.4, 1.5);
        const m = new THREE.Mesh(this._propGeos.rock, this._propMats.rock);
        m.userData.shared = true;
        m.scale.setScalar(s);
        m.position.set(rng.float(-7, 7), s * 0.4, rng.float(-5, 5));
        m.rotation.set(rng.float(0, TAU), rng.float(0, TAU), rng.float(0, TAU));
        g.add(m);
      }
      radius = 7.5; soft = true;
    } else if (t === 'spinner') {
      // A boom sweeping across the deck at axle height. Timing, not braking.
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1.6, 10), structMat);
      g.add(hub);
      const arms = rng.int(2, 4);
      const len = rng.float(6, 13);
      for (let i = 0; i < arms; i++) {
        const a = new THREE.Mesh(new THREE.BoxGeometry(len, 0.42, 0.42), hazard);
        a.position.x = len / 2;
        const pivot = new THREE.Object3D();
        pivot.rotation.y = (i / arms) * TAU;
        pivot.add(a);
        const tip = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.6, 0.6), warn);
        tip.position.x = len;
        pivot.add(tip);
        g.add(pivot);
      }
      g.position.y += 1.0;
      g.userData.spin = rng.float(0.7, 2.0) * rng.sign();
      radius = len + 0.8; soft = true;
    } else if (t === 'pillar') {
      // A structural column standing through the deck. Solid, and it does not
      // move: the road was built around it and you have to as well.
      const h = rng.float(9, 22), r = rng.float(0.8, 1.8);
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.8, r, h, 9), structMat);
      m.position.y = h * 0.5;
      g.add(m);
      for (let i = 0; i < 3; i++) {
        const band = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.12, r * 1.12, 0.34, 10), warn);
        band.position.y = h * (0.18 + i * 0.26);
        g.add(band);
      }
      radius = r * 1.5;
    } else if (t === 'gantry') {
      // Overhead sign truss. Not a hazard at ride height — a hazard the moment
      // a camelback throws you at it.
      const w = rng.float(16, 30), h = rng.float(5.5, 7.5);
      for (const sx of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.7, h, 0.7), structMat);
        leg.position.set(sx * w * 0.5, h * 0.5, 0);
        g.add(leg);
      }
      const span = new THREE.Mesh(new THREE.BoxGeometry(w, 1.1, 0.8), structMat);
      span.position.y = h;
      g.add(span);
      const sign = new THREE.Mesh(new THREE.BoxGeometry(w * 0.55, 1.5, 0.2), accent);
      sign.position.y = h - 1.1;
      g.add(sign);
      radius = w * 0.5;
      g.userData.overhead = h - 2.2;
    } else { // drum
      const n = rng.int(2, 5);
      for (let i = 0; i < n; i++) {
        const d = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 1.4, 10), warn);
        d.position.set(rng.float(-5, 5), 0.7, rng.float(-3, 3));
        g.add(d);
      }
      radius = 5.5; soft = true;
    }

    g.position.copy(pos);
    g.rotation.y = rng.float(0, TAU);
    g.traverse((n) => { if (n.isMesh) { n.castShadow = true; n.receiveShadow = true; } });

    return {
      object: g, pos: pos.clone(), radius: Math.max(1.6, radius * 0.86), type: t, soft,
      kind: 'obstacle',
      spin: g.userData.spin || 0,
      hub: g.userData.hub || null,
      damage: soft ? 7 : 24,
    };
  }
  /** Volumetric-style cloud cluster (instanced billboard puffs). */
  _buildCloudCluster(center, rng, scale = 1) {
    const count = Math.max(6, Math.round(rng.float(16, 34) * this.quality.cloudQuality * scale));
    const geo = new THREE.InstancedBufferGeometry();
    // Note: the source plane's attributes are handed to the instanced geometry
    // by reference, so it must NOT be disposed — it is now shared, not garbage.
    const base = new THREE.PlaneGeometry(1, 1);
    geo.index = base.index;
    geo.attributes.position = base.attributes.position;
    geo.attributes.uv = base.attributes.uv;

    const off = new Float32Array(count * 3);
    const scl = new Float32Array(count);
    const rot = new Float32Array(count);
    const shade = new Float32Array(count);
    const spread = rng.float(140, 340) * scale;
    for (let i = 0; i < count; i++) {
      const a = rng.float(0, TAU), r = Math.pow(rng.next(), 0.6) * spread;
      off[i * 3] = Math.cos(a) * r;
      off[i * 3 + 1] = rng.gauss(0, spread * 0.20);
      off[i * 3 + 2] = Math.sin(a) * r * rng.float(0.6, 1.2);
      scl[i] = rng.float(0.55, 1.5) * spread * 0.62;
      rot[i] = rng.float(0, TAU);
      shade[i] = clamp01(0.5 + off[i * 3 + 1] / (spread * 0.5));
    }
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(off, 3));
    geo.setAttribute('aScale', new THREE.InstancedBufferAttribute(scl, 1));
    geo.setAttribute('aRot', new THREE.InstancedBufferAttribute(rot, 1));
    geo.setAttribute('aShade', new THREE.InstancedBufferAttribute(shade, 1));
    geo.instanceCount = count;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), spread * 2.2);

    const mat = this._cloudMaterial();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(center);
    mesh.renderOrder = 1;
    mesh.frustumCulled = true;
    return { mesh, geo };
  }

  _cloudMaterial() {
    if (this._cloudMat) return this._cloudMat;
    const sky = this.render.sky;
    this._cloudMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: this.textures.cloudPuff(256, 11) },
        uSun: sky.uniforms.uSunDir,
        uLight: { value: new THREE.Color(0xffffff) },
        uDark: { value: new THREE.Color(0x7d8a99) },
        uOpacity: { value: 0.58 },
        uTime: { value: 0 },
        uFogColor: { value: new THREE.Color(0xbcd4e8) },
        uFogDensity: { value: 0.00012 },
      },
      vertexShader: /* glsl */`
        attribute vec3 aOffset; attribute float aScale; attribute float aRot; attribute float aShade;
        uniform float uTime;
        varying vec2 vUv; varying float vShade; varying float vNear; varying float vDist;
        void main(){
          vUv = uv; vShade = aShade;
          vec3 center = (modelMatrix * vec4(aOffset, 1.0)).xyz;
          center.x += sin(uTime * 0.08 + aRot) * 6.0;
          vec3 toCam = cameraPosition - center;
          float camDist = length(toCam);
          toCam /= max(camDist, 0.001);
          vec3 right = normalize(cross(vec3(0.0,1.0,0.0), toCam));
          vec3 up = cross(toCam, right);
          float c = cos(aRot), s = sin(aRot);
          vec2 p = vec2(position.x * c - position.y * s, position.x * s + position.y * c) * aScale;
          vec3 world = center + right * p.x + up * p.y;
          vec4 mv = viewMatrix * vec4(world, 1.0);
          vDist = -mv.z;
          // Soft-particle fade: a puff whose centre is nearly on the camera
          // would otherwise fill the screen with a flat white card.
          vNear = smoothstep(max(aScale * 1.4, 420.0), max(aScale * 3.4, 1400.0), camDist);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */`
        uniform sampler2D uMap; uniform vec3 uSun, uLight, uDark, uFogColor;
        uniform float uOpacity, uFogDensity;
        varying vec2 vUv; varying float vShade; varying float vNear; varying float vDist;
        void main(){
          vec4 t = texture2D(uMap, vUv);
          float a = t.a * uOpacity * vNear;
          if (a < 0.006) discard;
          // Lit top, shadowed base — the read that makes billboards look volumetric.
          float lit = clamp(vShade * 0.85 + 0.15 + uSun.y * 0.30, 0.0, 1.0);
          vec3 col = mix(uDark, uLight, lit);
          float f = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
          col = mix(col, uFogColor, clamp(f, 0.0, 1.0));
          gl_FragColor = vec4(col, a);
        }`,
    });
    return this._cloudMat;
  }

  /** Landmark megastructures that give each venue its silhouette. */
  _buildLandmark(kind, pos, rng) {
    const g = new THREE.Group();
    const mat = this.materials.structure(0x6a7078, 0.55, 0.6);
    const dark = this.materials.structure(0x33383f, 0.4, 0.75);
    const accent = this.materials.emissiveBasic(this.biome.accent);
    const ground = this.terrain.surface(pos.x, pos.z);

    /* Resolve the per-location landmark ids to the archetype branches below.
     * Every venue now carries at least one ARCH — a gate you can fly through
     * rather than round, which is the single most readable landmark in a world
     * this large, and the one that most needed the collider work under it. */
    const resolve = {
      /* Emerald Delta */ giantRiverBridge: 'archBridge', deltaArch: 'mesaArch',
      riversideStadium: 'generic', botanicalGarden: 'generic', hilltopMonument: 'generic',
      terraceViaduct: 'archBridge',
      /* Glacier Reach */ glacierObservatory: 'beaconTower', iceArch: 'iceArch',
      iceTunnel: 'generic', seracGate: 'iceArch', shelfWall: 'citadel',
      /* Ashfall Flats */ desertStatue: 'generic', abandonedMine: 'bunkerComplex',
      wadiGate: 'mesaArch', canyonBridge: 'skyBridge', desertPark: 'generic',
      mesaArch: 'mesaArch', solarTowerField: 'radarArray',
      /* Verdant Canopy */ karstSpire: 'megaSpire', canopyArch: 'mesaArch',
      ruinTemple: 'generic', stiltDocks: 'generic', archBridge: 'archBridge',
      jungleZiggurat: 'bunkerComplex',
      /* Hollow Vale */ villageWindmill: 'windmillRidge', hilltopChurch: 'generic',
      countrysideStatue: 'generic', fairground: 'generic', ruralStadium: 'generic',
      golfClubhouse: 'generic', stoneCircle: 'citadel',
      /* Silt Pans */ floodBarrier: 'bunkerComplex', temporaryBridge: 'archBridge',
      strandedTown: 'generic', pumpingStation: 'radarArray', pylonRun: 'radarArray',
      /* Meridian Sprawl */ cityStatue: 'generic', centralBankTower: 'ridgeTower',
      twinTowerComplex: 'generic', giantStadium: 'generic', flyoverExchange: 'generic',
      skybridgeNetwork: 'skyBridge', metroStation: 'generic', majorBridge: 'archBridge',
      civicArch: 'mesaArch',
      /* Titan Range */ mountainStatue: 'generic', suspensionBridge: 'archBridge',
      observatoryDome: 'beaconTower', largeObservatory: 'beaconTower',
      mountainPark: 'generic', summitGate: 'mesaArch', cirqueArch: 'mesaArch',
      /* Citadel Siege */ giantCastle: 'citadel', curtainWall: 'citadel',
      gatehouse: 'bunkerComplex', siegeTower: 'megaSpire', fortifiedBridge: 'archBridge',
      battlements: 'generic', keep: 'citadel', courtyardStatue: 'generic',
      stormArch: 'mesaArch',
      /* Neon Megacity */ futuristicStatue: 'generic', megaAmusementPark: 'generic',
      observationTower: 'ridgeTower', twinTowerDistrict: 'generic',
      neonSkyway: 'skyBridge', holoArcade: 'generic', concertComplex: 'generic',
      megaSpire: 'megaSpire', skyBridge: 'skyBridge', holoArray: 'radarArray',
      neonGate: 'mesaArch',
    };
    const resolved = resolve[kind] || 'generic';

    /* Some landmarks are venues at hero scale — a stadium landmark should be a
     * stadium, not a box cluster. Route those straight into the venue builder
     * and let it do the work rather than re-modelling a bowl here. */
    const asVenue = {
      riversideStadium: 'footballStadium', ruralStadium: 'footballStadium',
      giantStadium: 'cricketStadium', mountainStadium: 'footballStadium',
      fairground: 'amusementPark', megaAmusementPark: 'themePark',
      golfClubhouse: 'golfCourse', desertPark: 'sportsGround',
      botanicalGarden: 'golfCourse', holoArcade: 'concertGround',
    }[kind];
    if (asVenue) {
      const v = this._buildVenue(asVenue, pos.x, pos.z, rng);
      if (v) return v;
    }

    if (resolved === 'megaSpire' || resolved === 'ridgeTower' || resolved === 'beaconTower') {
      const h = rng.float(900, 2200);
      const seg = 7;
      for (let i = 0; i < seg; i++) {
        const t = i / seg;
        const r = lerp(70, 16, t) * rng.float(0.9, 1.1);
        const sh = h / seg;
        const m = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.86, r, sh, 8), i % 2 ? dark : mat);
        m.position.y = ground + sh * (i + 0.5);
        g.add(m);
        if (i % 2 === 0) {
          const band = new THREE.Mesh(new THREE.TorusGeometry(r * 1.08, 3.5, 4, 12), accent);
          band.rotation.x = Math.PI / 2;
          band.position.y = ground + sh * (i + 1);
          g.add(band);
        }
      }
      const tip = new THREE.Mesh(new THREE.ConeGeometry(14, 220, 6), mat);
      tip.position.y = ground + h + 110; g.add(tip);
      const beacon = new THREE.Mesh(new THREE.SphereGeometry(16, 8, 6), this.materials.emissiveBasic(0xff3b30));
      beacon.position.y = ground + h + 230; g.add(beacon);
    } else if (resolved === 'archBridge' || resolved === 'skyBridge') {
      const span = rng.float(1200, 2600);
      const y = ground + rng.float(180, 900);
      const deck = new THREE.Mesh(new THREE.BoxGeometry(span, 26, 120), mat);
      deck.position.y = y; g.add(deck);
      for (let i = -1; i <= 1; i += 2) {
        const tower = new THREE.Mesh(new THREE.BoxGeometry(60, y - ground + 320, 90), dark);
        tower.position.set(i * span * 0.30, ground + (y - ground + 320) / 2, 0);
        g.add(tower);
      }
      const arch = new THREE.Mesh(new THREE.TorusGeometry(span * 0.34, 20, 6, 24, Math.PI), mat);
      arch.position.y = y - 20; g.add(arch);
      for (let i = 0; i < 10; i++) {
        const l = new THREE.Mesh(new THREE.SphereGeometry(7, 6, 5), accent);
        l.position.set(lerp(-span / 2, span / 2, i / 9), y + 22, 0);
        g.add(l);
      }
    } else if (resolved === 'citadel' || resolved === 'bunkerComplex') {
      const R = rng.float(700, 1400);
      const wall = new THREE.Mesh(new THREE.CylinderGeometry(R, R * 1.06, 190, 12, 1, true), mat);
      wall.position.y = ground + 95; g.add(wall);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        const th = rng.float(240, 420);
        const t = new THREE.Mesh(new THREE.CylinderGeometry(52, 62, th, 8), dark);
        t.position.set(Math.cos(a) * R, ground + th / 2, Math.sin(a) * R);
        g.add(t);
        const roof = new THREE.Mesh(new THREE.ConeGeometry(72, 110, 8), mat);
        roof.position.set(Math.cos(a) * R, ground + th + 55, Math.sin(a) * R);
        g.add(roof);
        const fire = new THREE.Mesh(new THREE.SphereGeometry(9, 6, 5), this.materials.emissiveBasic(0xff8a3a));
        fire.position.set(Math.cos(a) * R, ground + th + 118, Math.sin(a) * R);
        g.add(fire);
      }
      const keep = new THREE.Mesh(new THREE.BoxGeometry(R * 0.55, 520, R * 0.55), mat);
      keep.position.y = ground + 260; g.add(keep);
    } else if (resolved === 'mesaArch' || resolved === 'iceArch') {
      const R = rng.float(420, 900);
      const arch = new THREE.Mesh(new THREE.TorusGeometry(R, R * 0.20, 7, 18, Math.PI),
        resolved === 'iceArch' ? this.materials.rock(0xcfe3f2) : this._propMats.rock);
      arch.position.y = ground; g.add(arch);
    } else if (resolved === 'windmillRidge' || resolved === 'solarField') {
      for (let i = 0; i < 9; i++) {
        const x = rng.float(-900, 900), z = rng.float(-900, 900);
        const gy = this.terrain.surface(pos.x + x, pos.z + z);
        const h = rng.float(90, 160);
        const t = new THREE.Mesh(new THREE.CylinderGeometry(3, 6, h, 6), this.materials.structure(0xdde3e8, 0.3, 0.5));
        t.position.set(x, gy + h / 2, z); g.add(t);
        const hub = new THREE.Object3D();
        hub.position.set(x, gy + h, z);
        for (let k = 0; k < 3; k++) {
          const blade = new THREE.Mesh(new THREE.BoxGeometry(3, h * 0.5, 8), this.materials.structure(0xf0f4f7, 0.2, 0.5));
          blade.position.y = h * 0.25;
          const p = new THREE.Object3D(); p.rotation.z = (k / 3) * TAU; p.add(blade);
          hub.add(p);
        }
        hub.userData.spin = rng.float(0.5, 1.4);
        g.add(hub);
        g.userData.spinners = g.userData.spinners || [];
        g.userData.spinners.push(hub);
      }
    } else if (resolved === 'radarArray') {
      for (let i = 0; i < 5; i++) {
        const x = rng.float(-800, 800), z = rng.float(-800, 800);
        const gy = this.terrain.surface(pos.x + x, pos.z + z);
        const h = rng.float(240, 520);
        const t = new THREE.Mesh(new THREE.CylinderGeometry(8, 16, h, 6), dark);
        t.position.set(x, gy + h / 2, z); g.add(t);
        for (let k = 0; k < 3; k++) {
          const arm = new THREE.Mesh(new THREE.BoxGeometry(120, 6, 6), mat);
          arm.position.set(x, gy + h * (0.5 + k * 0.16), z);
          arm.rotation.y = rng.float(0, TAU);
          g.add(arm);
        }
        const glow = new THREE.Mesh(new THREE.SphereGeometry(12, 6, 5), accent);
        glow.position.set(x, gy + h, z); g.add(glow);
      }
    } else { // generic cluster: the fallback for any unrecognised id
      const n = rng.int(4, 9);
      for (let i = 0; i < n; i++) {
        const x = rng.float(-600, 600), z = rng.float(-600, 600);
        const gy = this.terrain.surface(pos.x + x, pos.z + z);
        const h = rng.float(120, 460);
        const w = rng.float(80, 260);
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, w * rng.float(0.6, 1.4)), i % 2 ? mat : dark);
        m.position.set(x, gy + h / 2, z);
        m.rotation.y = rng.float(0, TAU);
        g.add(m);
      }
    }

    g.position.set(pos.x, 0, pos.z);
    return g;
  }

  /**
   * Make an already-built structure solid by deriving colliders from its own
   * meshes rather than from a hand-written table.
   *
   * Landmarks are assembled branch by branch out of dozens of primitives, and a
   * per-kind collider list would drift out of step with the geometry the first
   * time one of them was retuned. Walking the finished group instead means a
   * spire is solid because it *is* a spire — every mesh above the size floor
   * contributes a sphere, and the whole silhouette ends up hittable.
   *
   * @param minR  smallest mesh worth colliding with, in metres
   * @param maxN  cap on colliders taken from this structure (largest first)
   */
  /**
   * Solid volumes for one placed instance of a structure archetype.
   *
   * `baseY` is where the geometry's y = 0 sits in the world, and w/h/d are the
   * scale it was placed at, so the boxes land exactly on the drawn building.
   */
  _addStructureBoxes(chunk, arch, wx, baseY, wz, w, h, d, yaw, type = 'building', damage = 48) {
    const parts = STRUCTURE_PARTS[arch] || [[0, 0.5, 0, 0.5, 0.5, 0.5]];
    const quat = _q1.setFromAxisAngle(_v3.set(0, 1, 0), yaw);
    const props = { damage, type, kind: 'structure', soft: false };
    for (const [cx, cy, cz, hx, hy, hz] of parts) {
      const off = _v2.set(cx * w, 0, cz * d).applyQuaternion(quat);
      chunk.addCollider(boxCollider(
        new THREE.Vector3(wx + off.x, baseY + cy * h, wz + off.z),
        new THREE.Vector3(Math.max(2, hx * w), Math.max(2, hy * h), Math.max(2, hz * d)),
        quat, props,
      ));
    }
  }

  _registerStructureColliders(chunk, root, minR = 20, maxN = 96, type = 'structure') {
    root.updateMatrixWorld(true);
    const found = [];
    const props = { damage: 52, type, kind: 'structure', soft: false };

    root.traverse((n) => {
      if (!n.isMesh || !n.geometry) return;
      const geo = n.geometry;
      const par = geo.parameters || {};
      const scale = new THREE.Vector3().setFromMatrixScale(n.matrixWorld);
      const quat = new THREE.Quaternion().setFromRotationMatrix(
        _m1.copy(n.matrixWorld).scale(_v1.set(1 / (scale.x || 1), 1 / (scale.y || 1), 1 / (scale.z || 1))));
      const s = Math.max(scale.x, Math.max(scale.y, scale.z));

      /* --- rings ---------------------------------------------------------
       * An arch, a gateway or a halo is a piece of material bent round a hole.
       * Follow the material with a chain of boxes and the hole is genuinely a
       * hole — which is the entire point of building an arch. */
      if (geo.type === 'TorusGeometry') {
        const R = (par.radius ?? 1) * s;
        const tube = (par.tube ?? 1) * s;
        const arc = par.arc ?? TAU;
        if (R < minR * 0.5) return;
        const steps = clamp(Math.round((arc * R) / Math.max(6, tube * 2.0)), 4, 32);
        for (let i = 0; i < steps; i++) {
          const a0 = (i / steps) * arc, a1 = ((i + 1) / steps) * arc;
          const am = (a0 + a1) * 0.5;
          // A torus lies in its own XY plane; the tube runs round Z = 0.
          const seg = R * (a1 - a0) * 0.5 + tube * 0.25;
          const local = _v2.set(Math.cos(am) * R, Math.sin(am) * R, 0);
          // Local +X points out along the radius, local +Y runs along the arc.
          const spin = _q1.setFromAxisAngle(_v3.set(0, 0, 1), am);
          found.push({
            c: local.clone().applyQuaternion(quat).add(_v1.setFromMatrixPosition(n.matrixWorld)),
            half: new THREE.Vector3(tube, seg, tube),
            quat: quat.clone().multiply(spin),
            r: Math.hypot(tube, seg, tube),
          });
        }
        return;
      }

      /* --- open shells ---------------------------------------------------
       * A curtain wall or a ring of stone is a cylinder with no caps and
       * nothing inside it. One collider per facet leaves the courtyard open. */
      if (geo.type === 'CylinderGeometry' && par.openEnded) {
        const rTop = (par.radiusTop ?? 1) * s;
        const rBot = (par.radiusBottom ?? 1) * s;
        const R = Math.max(rTop, rBot);
        const hgt = (par.height ?? 1) * scale.y * 0.5;
        if (R < minR) return;
        const facets = clamp(par.radialSegments || 12, 6, 20);
        const wallT = Math.max(6, R * 0.06);
        const centre = _v1.setFromMatrixPosition(n.matrixWorld).clone();
        for (let i = 0; i < facets; i++) {
          const a = (i / facets) * TAU;
          const local = _v2.set(Math.cos(a) * R, 0, Math.sin(a) * R);
          const spin = _q1.setFromAxisAngle(_v3.set(0, 1, 0), -a);
          const seg = (TAU * R) / facets * 0.55;
          found.push({
            c: local.clone().applyQuaternion(quat).add(centre),
            half: new THREE.Vector3(wallT, hgt, seg),
            quat: quat.clone().multiply(spin),
            r: Math.hypot(wallT, hgt, seg),
          });
        }
        return;
      }

      /* --- everything else: an oriented box round the real geometry -------
       * A bounding sphere over a 500 m slab is a 250 m ball of empty air on
       * every side of it. The box is what the building actually occupies. */
      if (!geo.boundingBox) geo.computeBoundingBox();
      const bb = geo.boundingBox;
      if (!bb) return;
      const half = new THREE.Vector3(
        (bb.max.x - bb.min.x) * 0.5 * scale.x,
        (bb.max.y - bb.min.y) * 0.5 * scale.y,
        (bb.max.z - bb.min.z) * 0.5 * scale.z,
      );
      const r = half.length();
      if (r < minR) return;
      const centre = new THREE.Vector3(
        (bb.max.x + bb.min.x) * 0.5, (bb.max.y + bb.min.y) * 0.5, (bb.max.z + bb.min.z) * 0.5,
      ).applyMatrix4(n.matrixWorld);
      found.push({ c: centre, half, quat, r });
    });

    found.sort((a, b) => b.r - a.r);
    for (const f of found.slice(0, maxN)) {
      chunk.addCollider(f.half
        ? boxCollider(f.c, f.half, f.quat, props)
        : { pos: f.c, radius: f.r, object: null, spin: 0, hub: null, ...props });
    }
  }

  /* ---------------------------------------------------------------------
   * PROCEDURAL WORLD PASSES
   * ------------------------------------------------------------------
   * Each pass is a generator that yields between sub-passes so the chunk
   * scheduler can time-slice a chunk build across several frames instead of
   * dropping one. They run in dependency order from `buildChunk`:
   *
   *   drainage -> roads -> civil -> venues -> traffic -> scatter
   *
   * Drainage is placed first because roads bridge it, roads are placed before
   * buildings because settlement follows the road, and scatter runs last so
   * vegetation can be rejected against everything already standing.
   *
   * All of them are seeded from the chunk RNG, so a new race seed relays the
   * whole thing while the location's rule block holds its identity.
   * ------------------------------------------------------------------ */

  /**
   * The settlement mask. One low-frequency noise field per world decides where
   * civilisation is; every civil pass reads it, so towns, roads and traffic all
   * agree about where the town is instead of each scattering independently.
   *
   * ENHANCED: Multi-octave clustering for neighborhood effect.
   * Creates dense urban clusters with gradual falloff for realistic cities.
   * Returns 0..1. `civil.coverage` is the fraction of suitable land that ends up
   * settled — the 50–70% figure in the brief — implemented as a threshold on
   * this field rather than a per-object dice roll, which is what makes a town a
   * town and not a uniform sprinkle of houses.
   */
  _settlement(wx, wz) {
    // Primary settlement field - large neighborhoods
    const n1 = fbm2(wx * 0.00028, wz * 0.00028, this.seed + 917, 4);
    // Secondary clustering - creates district boundaries
    const n2 = fbm2(wx * 0.00055, wz * 0.00055, this.seed + 523, 3);
    // Tertiary detail - adds variety within neighborhoods
    const n3 = fbm2(wx * 0.0012, wz * 0.0012, this.seed + 741, 2);
    
    // Blend for dense clustering effect (75% coverage target)
    const base = n1 * 0.5 + 0.5;
    const cluster = n2 * 0.3 + 0.5;
    const detail = n3 * 0.2 + 0.5;
    
    return clamp01((base * 0.6 + cluster * 0.25 + detail * 0.15) * 1.15);
  }

  /** True where the settlement field clears this location's coverage threshold. */
  _isSettled(wx, wz) {
    const cov = this.biome.civil?.coverage ?? 0.4;
    // ENHANCED: Target 75% architecture coverage for dense cities
    // Boosted coverage threshold to make maps predominantly urban
    const targetCoverage = Math.max(cov, 0.75);  // Minimum 75% coverage
    // coverage 0.75 -> threshold 0.25: the top 75% of the field is architecture
    return this._settlement(wx, wz) > (1 - targetCoverage) * 0.70;
  }

  /**
   * Signed distance-ish field for the river network, in the range -1..1.
   * Zero is the channel centre. Built from ridged noise so the rivers braid and
   * fork the way a real drainage network does rather than running as one line.
   */
  _riverField(wx, wz) {
    const h = this.biome.drainage || {};
    const s = 0.00019 / Math.max(0.3, h.channels || 1);
    // ridged2 peaks along ridges; inverting gives valleys to put water in.
    return 1 - ridged2(wx * s, wz * s, this.seed + 4409, 3);
  }

  /**
   * Drainage: dry channels and dry basins. There is no water in this game.
   *
   * The beds are drawn as flat ribbons and discs sitting slightly above the
   * terrain surface rather than as a carved heightfield: `TerrainField` is a
   * pure function shared with the AI and the route builder, so carving into it
   * here would desynchronise every other system from the mesh.
   */
  *_buildHydrology(chunk, cx, cz, extent, rng) {
    const dr = this.biome.drainage || {};
    const d = this.quality.propDensity;

    /* Every channel and basin in the game is DRY. What the drainage pass lays
     * down is the landform — braided beds, scoured basins, the flats a delta
     * leaves behind — in bed material, with no water surface of any kind. That
     * keeps the terrain reading as a real catchment (and keeps the roads
     * bridging the places a road would bridge) with nothing to fly into. */
    const bedMat = this.materials.rock(
      new THREE.Color(this.biome.ground.bed ?? this.biome.ground.rock)
        .offsetHSL(0, -0.06, 0.10).getHex());

    /* --- river ribbons ---------------------------------------------------
     * Walk the river field looking for channel crossings and lay a quad strip
     * along each. A dry location gets the bed material and no water, which is
     * exactly what a wadi looks like from the air. */
    const riverCount = Math.round(6 * (dr.channels || 0) * clamp01(d + 0.35));
    for (let i = 0; i < riverCount; i++) {
      const startX = rng.float(-extent, extent);
      const startZ = rng.float(-extent, extent);
      const pts = [];
      let px = startX, pz = startZ;
      let dir = rng.float(0, TAU);
      const step = 140;
      for (let k = 0; k < 26; k++) {
        // Follow the downhill gradient, softened by the river field so the
        // channel meanders instead of running straight down the fall line.
        const wx = cx + px, wz = cz + pz;
        const h0 = this.terrain.height(wx, wz);
        if (h0 < this.terrain.waterLevel - 30) break;
        let best = dir, bestH = Infinity;
        for (let a = -1; a <= 1; a++) {
          const t = dir + a * 0.55;
          const hh = this.terrain.height(wx + Math.sin(t) * step, wz + Math.cos(t) * step)
            + this._riverField(wx + Math.sin(t) * step, wz + Math.cos(t) * step) * 120;
          if (hh < bestH) { bestH = hh; best = t; }
        }
        dir = lerp(dir, best, 0.7) + rng.gauss(0, 0.12);
        px += Math.sin(dir) * step;
        pz += Math.cos(dir) * step;
        if (Math.abs(px) > extent * 1.2 || Math.abs(pz) > extent * 1.2) break;
        pts.push({ x: px, z: pz, h: this.terrain.height(cx + px, cz + pz) });
      }
      if (pts.length < 4) continue;
      const width = rng.float(34, 110) * (0.6 + (dr.channels || 1) * 0.5);
      const ribbon = this._ribbonGeometry(pts, width, 4);
      if (!ribbon) continue;
      const mesh = new THREE.Mesh(ribbon, bedMat);
      mesh.position.set(cx, 0, cz);
      mesh.renderOrder = -1;
      chunk.group.add(mesh);
      chunk.disposables.push(ribbon);
      chunk.riverPaths = chunk.riverPaths || [];
      chunk.riverPaths.push({ pts, width });

      if (i % 2 === 1) yield;
    }
    yield;

    /* --- dry basins -------------------------------------------------------
     * The pans a lake would have left. Found the same way — a depression whose
     * rim sits above its centre on every side — and floored with bed material
     * so the landscape still has the shapes drainage carves into it. */
    const lakeCount = Math.round(25 * ((dr.basins || 0) + (dr.bowls || 0) * 0.6) * clamp01(d + 0.3));
    for (let i = 0; i < lakeCount; i++) {
      const x = rng.float(-extent, extent), z = rng.float(-extent, extent);
      const wx = cx + x, wz = cz + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel) continue;
      if (this.terrain.slope(wx, wz, 120) > 0.14) continue;
      const r = rng.float(120, 480) * (0.7 + (dr.basins || 0.5));
      // Depression test: the rim has to sit above the centre on all four sides.
      let rim = 0;
      for (let a = 0; a < 4; a++) {
        const t = (a / 4) * TAU;
        if (this.terrain.height(wx + Math.sin(t) * r, wz + Math.cos(t) * r) > h + 4) rim++;
      }
      if (rim < 3) continue;
      const geo = new THREE.CircleGeometry(r, 22);
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, bedMat);
      mesh.position.set(wx, h + 3, wz);
      chunk.group.add(mesh);
      chunk.disposables.push(geo);
      chunk.lakes = chunk.lakes || [];
      chunk.lakes.push({ x: wx, z: wz, r, y: h + 3 });
    }
    yield;

  }

  /**
   * Build a flat quad strip through a list of {x, z, h} samples, draped `lift`
   * metres above the terrain. Used for both rivers and roads — the only
   * difference between them is the material and the width.
   */
  _ribbonGeometry(pts, width, lift = 1.5) {
    if (!pts || pts.length < 2) return null;
    const verts = [];
    const idx = [];
    const uvs = [];
    const hw = width * 0.5;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len; tz /= len;
      // Left normal in the ground plane.
      const nx = -tz, nz = tx;
      const p = pts[i];
      verts.push(p.x + nx * hw, p.h + lift, p.z + nz * hw);
      verts.push(p.x - nx * hw, p.h + lift, p.z - nz * hw);
      const v = i / (pts.length - 1);
      uvs.push(0, v, 1, v);
      if (i < pts.length - 1) {
        const o = i * 2;
        idx.push(o, o + 2, o + 1, o + 1, o + 2, o + 3);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }

  /**
   * Road network. Main corridors, dirt service tracks, bridges over water and
   * elevated flyovers where the location calls for them.
   *
   * The samples for every road built here are recorded on `chunk.roadPaths` so
   * the traffic pass can drive along the roads that actually exist rather than
   * inventing its own routes and floating vehicles over open ground.
   */
  *_buildRoads(chunk, cx, cz, extent, rng) {
    const r = this.biome.roads || {};
    const d = this.quality.propDensity;
    chunk.roadPaths = [];

    const layRoad = (opts) => {
      const { width, mat, dirt, elevated } = opts;
      // Roads run roughly straight with a slow drift; a road that meanders like
      // a river reads as a footpath, and a perfectly straight one reads as a
      // runway. The drift term is the difference.
      let px = rng.float(-extent, extent), pz = -extent * 1.05;
      let dir = rng.float(-0.5, 0.5);
      const step = 190;
      const pts = [];
      const n = Math.ceil((extent * 2.2) / step);
      for (let k = 0; k <= n; k++) {
        const wx = cx + px, wz = cz + pz;
        const h = this.terrain.height(wx, wz);
        pts.push({ x: px, z: pz, h, wx, wz });
        dir += rng.gauss(0, 0.09);
        dir = clamp(dir, -0.9, 0.9);
        px += Math.sin(dir) * step;
        pz += Math.cos(dir) * step;
      }
      if (pts.length < 3) return;

      /* Grade the road. Real roads cut and fill; letting the ribbon follow the
       * raw heightfield produces a rollercoaster. A three-tap smoothing pass
       * over the sample heights is enough to read as engineered. */
      for (let pass = 0; pass < 3; pass++) {
        for (let k = 1; k < pts.length - 1; k++) {
          pts[k].h = pts[k].h * 0.4 + (pts[k - 1].h + pts[k + 1].h) * 0.3;
        }
      }

      // Deck height: elevated sections and water crossings ride above grade.
      let bridged = 0;
      for (const p of pts) {
        const ground = this.terrain.height(p.wx, p.wz);
        // Basin floors get bridged rather than dipped into, the same way a
        // real road crosses a wash instead of dropping down through it.
        const overBasin = ground < this.terrain.waterLevel + 6;
        if (overBasin) { p.h = Math.max(p.h, this.terrain.waterLevel + 28); bridged++; }
        if (elevated) p.h = Math.max(p.h, ground + 42);
      }

      const geo = this._ribbonGeometry(pts, width, dirt ? 1.2 : 2.2);
      if (!geo) return;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(cx, 0, cz);
      mesh.receiveShadow = false;
      chunk.group.add(mesh);
      chunk.disposables.push(geo);

      /* Centre line. Skipped on dirt, which has no markings, and emissive in a
       * neon location so the road grid glows from altitude at night. */
      if (!dirt && width > 16) {
        const line = this._ribbonGeometry(pts, 1.6, (dirt ? 1.2 : 2.2) + 0.4);
        if (line) {
          const lm = new THREE.Mesh(line, this._matMarking);
          lm.position.set(cx, 0, cz);
          chunk.group.add(lm);
          chunk.disposables.push(line);
        }
      }

      /* Piers under any raised deck, so a bridge or a flyover has something
       * holding it up and a solid column to fly into. */
      if (bridged > 0 || elevated) {
        for (let k = 2; k < pts.length - 2; k += 3) {
          const p = pts[k];
          const ground = this.terrain.height(p.wx, p.wz);
          const clearance = p.h - ground;
          if (clearance < 16) continue;
          const pier = new THREE.CylinderGeometry(width * 0.14, width * 0.2, clearance, 7);
          const pm = new THREE.Mesh(pier, this._matConcrete);
          pm.position.set(p.wx, ground + clearance / 2, p.wz);
          chunk.group.add(pm);
          chunk.disposables.push(pier);
          chunk.addCollider({
            pos: new THREE.Vector3(p.wx, ground + clearance / 2, p.wz),
            radius: Math.max(12, width * 0.3), damage: 48, type: 'bridge',
            kind: 'structure', soft: false, object: null, spin: 0, hub: null,
          });
        }
      }

      chunk.roadPaths.push({ pts, width, dirt, cx, cz });
    };

    const mainCount = Math.round(3 * (r.main || 0) * clamp01(d + 0.4));
    for (let i = 0; i < mainCount; i++) {
      layRoad({
        width: rng.float(26, 44) * (0.8 + (r.main || 0.5) * 0.5),
        mat: this._matRoad, dirt: false,
        elevated: rng.next() < (r.elevated || 0) * 0.6,
      });
    }
    yield;

    const dirtCount = Math.round(4 * (r.dirt || 0) * clamp01(d + 0.3));
    for (let i = 0; i < dirtCount; i++) {
      layRoad({ width: rng.float(9, 16), mat: this._matDirt, dirt: true, elevated: false });
    }
  }

  /**
   * Civilisation. Towns, districts and skylines, placed against the settlement
   * mask so buildings cluster into places rather than dusting the map.
   *
   * The per-kind instanced meshes are the reason this is affordable: a town of
   * 900 buildings drawn from twelve kinds is twelve draw calls, not 900.
   */
  *_buildCivilDistrict(chunk, cx, cz, extent, rng) {
    const civil = this.biome.civil;
    if (!civil || !this._structKinds.length) return;
    const d = this.quality.propDensity;

    /* INCREASED DENSITY 5X: Base population for the location's settlement scale.
     * Buildings are now 5x more dense with clustering in neighborhoods.
     * Maps are now 75% architecture / 25% free land for denser cities. */
    const scaleCount = {
      village: 650,      // 5x from 130
      town: 1500,        // 5x from 300
      city: 3100,        // 5x from 620
      metropolis: 4500,  // 5x from 900
      megacity: 5500,    // 5x from 1100
    }[civil.scale] || 1300;  // 5x from 260
    
    // Enhanced density multiplier for clustering effect
    const densityMult = (civil.density || 0.5) * 1.3;  // Extra boost for clustering
    const total = Math.round(scaleCount * densityMult * clamp01(d + 0.35));
    if (total <= 0) return;

    const skyline = civil.skyline || 0;
    const night = this.isNight;
    const neon = (civil.neon || 0) > 0;

    // Split the population across the location's kinds. Common kinds get more:
    // ENHANCED: More variety - stadiums, sports complexes, amusement parks
    // a town is mostly houses with one hospital, not equal parts of each.
    const weightFor = (kind) => {
      if (kind === 'house' || kind === 'neighbourhood' || kind === 'stiltHouse') return 6;
      if (kind === 'apartment' || kind === 'office' || kind === 'warehouse') return 3.5;
      // MASSIVE BOOST for skyscrapers and towers (dense urban skylines)
      if (kind === 'skyscraper' || kind === 'glassTower') return 3.5 + skyline * 6;
      if (kind === 'twinTowers' || kind === 'monument' || kind === 'observatory') return 0.8;
      // BOOST for stadiums, malls, and large complexes (amusement parks effect)
      if (kind === 'stadium' || kind === 'mall' || kind === 'powerStation') return 1.5;
      if (kind === 'hospital' || kind === 'government' || kind === 'church') return 0.9;
      return 1.8;
    };
    const weights = this._structKinds.map((k) => weightFor(k.kind));
    const wSum = weights.reduce((a, b) => a + b, 0);

    for (let ki = 0; ki < this._structKinds.length; ki++) {
      const { kind, spec } = this._structKinds[ki];
      const count = Math.max(1, Math.round(total * (weights[ki] / wSum)));
      const geo = this._structGeos.get(spec.arch);

      /* Material choice reads the spec and the location: glass towers get the
       * glass material, infrastructure gets concrete or steel, and anything with
       * floors gets the window-mapped facade so a city lights up after dark. */
      let mat;
      if (spec.glass) mat = this._matGlass;
      else if (['tank', 'frame', 'lattice', 'panels', 'dock'].includes(spec.arch)) mat = this._matSteel;
      else if (['statue', 'spire', 'dome'].includes(spec.arch)) mat = this._matConcrete;
      else mat = this._matFacade;

      const tall = ['tower', 'glass', 'twin'].includes(spec.arch);
      // Water-edge kinds want the shoreline; everything else wants dry, flat land.
      // Docks and stilt houses belong on the edge of a basin — the vernacular
      // survives the water going away, which is exactly what a dry dock is.
      const wantsWater = kind === 'dock' || kind === 'stiltHouse';

      this._addInstanced(chunk, cx, cz, geo, mat, count, (i, m) => {
        const x = rng.float(-extent, extent), z = rng.float(-extent, extent);
        const wx = cx + x, wz = cz + z;
        const h = this.terrain.height(wx, wz);

        if (wantsWater) {
          // Within a few metres of the waterline, either side of it.
          if (Math.abs(h - this.terrain.waterLevel) > 26) return false;
        } else {
          if (h < this.terrain.waterLevel + 5) return false;
          if (h > this.terrain.snowLine * 1.05) return false;
        }
        // Buildings need buildable ground. Tall ones need flatter ground still.
        if (this.terrain.slope(wx, wz, 90) > (tall ? 0.16 : 0.30)) return false;
        if (!wantsWater && !this._isSettled(wx, wz)) return false;

        /* Height. The settlement field doubles as a downtown gradient: the
         * denser the mask, the taller the building, so a skyline peaks at the
         * centre of a district and falls away at the edges the way a real one
         * does. Without this every tower is the same height and the city reads
         * as a barcode. */
        const core = clamp01((this._settlement(wx, wz) - 0.45) * 2.4);
        const hScale = tall
          ? rng.float(0.55, 1.0) * (0.35 + core * 1.5) * (0.5 + skyline)
          : rng.float(0.72, 1.35);
        const wScale = rng.float(0.82, 1.25);

        const bw = spec.w * wScale;
        const bh = Math.max(6, spec.h * hScale);
        const bd = spec.d * wScale * rng.float(0.9, 1.12);

        const yaw = Math.round(rng.float(0, 8)) * (Math.PI / 4);
        m.makeRotationY(yaw);
        m.scale(_v1.set(bw, bh, bd));
        m.setPosition(x, h - 1, z);

        /* Colliders. Derived from the spec, not from the mesh, because these are
         * instances — there is no per-instance object to walk. One oriented box
         * per solid volume: a tower is exactly as wide as it looks, and an
         * archetype with a gap in it keeps the gap. */
        this._addStructureBoxes(chunk, spec.arch, wx, h - 1, wz, bw, bh, bd, yaw);
        return true;
      });

      /* Neon crowns. A megacity at night needs light coming off the buildings,
       * not just window maps: one emissive cap per tall tower, instanced, so the
       * skyline glows for one extra draw call. */
      if (neon && tall && night) {
        const capGeo = this._structGeos.get('glass');
        this._addInstanced(chunk, cx, cz, capGeo, this._matNeon, Math.round(count * 0.5), (i, m) => {
          const x = rng.float(-extent, extent), z = rng.float(-extent, extent);
          const wx = cx + x, wz = cz + z;
          const h = this.terrain.height(wx, wz);
          if (h < this.terrain.waterLevel + 5) return false;
          if (this.terrain.slope(wx, wz, 90) > 0.16) return false;
          if (!this._isSettled(wx, wz)) return false;
          const core = clamp01((this._settlement(wx, wz) - 0.45) * 2.4);
          const bh = Math.max(6, spec.h * rng.float(0.55, 1.0) * (0.35 + core * 1.5) * (0.5 + skyline));
          const s = spec.w * 0.3;
          m.makeRotationY(rng.float(0, TAU));
          m.scale(_v1.set(s, s * 0.5, s));
          m.setPosition(x, h - 1 + bh, z);
          return true;
        });
      }
      if (ki % 3 === 2) yield;
    }
  }

  /**
   * Sports and entertainment venues. One or two per chunk, built as real groups
   * rather than instances: there are only a handful, they are large, and a
   * stadium needs a bowl and a ferris wheel needs to turn.
   * ENHANCED 5X: More venues including stadiums, sports complexes, amusement parks.
   */
  *_buildVenues(chunk, cx, cz, extent, rng) {
    const list = this.biome.venues;
    if (!list || !list.length) return;
    const d = this.quality.propDensity;
    // ENHANCED: 5x more venues for sports complexes and amusement parks
    const count = Math.round(rng.float(3, 12) * clamp01(d + 0.4));

    for (let i = 0; i < count; i++) {
      const kind = rng.pick(list);
      // Venues need a lot of flat ground, so search a few candidates rather
      // than taking the first point and building a stadium on a cliff.
      let px = 0, pz = 0, ok = false;
      for (let t = 0; t < 8; t++) {
        const x = rng.float(-extent * 0.85, extent * 0.85);
        const z = rng.float(-extent * 0.85, extent * 0.85);
        const wx = cx + x, wz = cz + z;
        const h = this.terrain.height(wx, wz);
        if (h < this.terrain.waterLevel + 8) continue;
        if (this.terrain.slope(wx, wz, 200) > 0.12) continue;
        px = x; pz = z; ok = true; break;
      }
      if (!ok) continue;

      const g = this._buildVenue(kind, cx + px, cz + pz, rng);
      if (!g) continue;
      chunk.group.add(g);
      this._registerStructureColliders(chunk, g, 22, 96, 'venue');
      if (g.userData.spinners) chunk.animated.push({ spinners: g.userData.spinners });
      for (const geo of g.userData.geos || []) chunk.disposables.push(geo);
      yield;
    }
  }

  /** One venue as a group at world (wx, wz). */
  _buildVenue(kind, wx, wz, rng) {
    const g = new THREE.Group();
    const geos = [];
    const ground = this.terrain.surface(wx, wz);
    const concrete = this._matConcrete;
    const steel = this._matSteel;
    const accent = this._matNeon;
    const turf = this.materials.foliage(0x2f6b2c);

    const add = (geo, mat, x, y, z, ry = 0) => {
      geos.push(geo);
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.y = ry;
      g.add(m);
      return m;
    };

    /** Stadium bowl: an elliptical ring of raked stand plus a pitch. */
    const bowl = (rx, rz, height, pitchMat) => {
      const ring = new THREE.CylinderGeometry(1, 1, height, 30, 1, true);
      ring.scale(rx, 1, rz);
      add(ring, concrete, 0, height / 2, 0);
      const outer = new THREE.CylinderGeometry(1.22, 1.28, height * 0.72, 30, 1, true);
      outer.scale(rx, 1, rz);
      add(outer, concrete, 0, height * 0.36, 0);
      const roof = new THREE.RingGeometry(1, 1.3, 30);
      roof.rotateX(-Math.PI / 2);
      roof.scale(rx, 1, rz);
      add(roof, steel, 0, height, 0);
      const pitch = new THREE.CircleGeometry(1, 26);
      pitch.rotateX(-Math.PI / 2);
      pitch.scale(rx * 0.82, 1, rz * 0.82);
      add(pitch, pitchMat, 0, 2, 0);
      // Floodlight pylons.
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + Math.PI / 4;
        const mast = new THREE.CylinderGeometry(1.4, 2.4, height * 1.7, 6);
        add(mast, steel, Math.sin(a) * rx * 1.15, height * 0.85, Math.cos(a) * rz * 1.15);
        const lamp = new THREE.BoxGeometry(14, 5, 3);
        add(lamp, accent, Math.sin(a) * rx * 1.15, height * 1.7, Math.cos(a) * rz * 1.15,
          a + Math.PI);
      }
    };

    switch (kind) {
      case 'footballStadium':
        bowl(rng.float(130, 175), rng.float(105, 140), rng.float(38, 56), turf);
        break;
      case 'cricketStadium': {
        const r = rng.float(150, 195);
        bowl(r, r, rng.float(34, 48), turf);
        const strip = new THREE.BoxGeometry(9, 0.6, 44);
        add(strip, this.materials.rock(0xb8a882), 0, 2.4, 0);
        break;
      }
      case 'racingArena': {
        bowl(rng.float(170, 220), rng.float(120, 160), rng.float(26, 38),
          this.materials.structure(0x3a3d41, 0.05, 0.9));
        // Track oval inside the bowl.
        const track = new THREE.RingGeometry(0.6, 0.92, 28);
        track.rotateX(-Math.PI / 2);
        track.scale(150, 1, 110);
        add(track, this._matRoad, 0, 3, 0);
        break;
      }
      case 'sportsComplex': {
        for (let i = 0; i < 3; i++) {
          const hall = new THREE.CylinderGeometry(30, 30, 90, 10, 1, false, 0, Math.PI);
          hall.rotateZ(Math.PI / 2);
          hall.rotateY(Math.PI / 2);
          add(hall, steel, (i - 1) * 78, 0, rng.float(-20, 20));
        }
        const pad = new THREE.BoxGeometry(280, 2, 150);
        add(pad, concrete, 0, 1, 0);
        break;
      }
      case 'sportsGround': {
        const pad = new THREE.CircleGeometry(rng.float(90, 140), 20);
        pad.rotateX(-Math.PI / 2);
        add(pad, turf, 0, 1.5, 0);
        for (let i = 0; i < 2; i++) {
          const stand = new THREE.BoxGeometry(120, 14, 22);
          add(stand, concrete, 0, 7, (i ? 1 : -1) * 95);
        }
        break;
      }
      case 'golfCourse': {
        // Greens and bunkers rather than buildings — the read from the air is
        // the mown shapes, not a clubhouse.
        for (let i = 0; i < 7; i++) {
          const green = new THREE.CircleGeometry(rng.float(38, 78), 14);
          green.rotateX(-Math.PI / 2);
          const gx = rng.float(-420, 420), gz = rng.float(-420, 420);
          add(green, turf, gx, this.terrain.height(wx + gx, wz + gz) - ground + 1.5, gz);
          if (rng.bool(0.6)) {
            const sand = new THREE.CircleGeometry(rng.float(12, 26), 10);
            sand.rotateX(-Math.PI / 2);
            add(sand, this.materials.rock(0xd8caa2),
              gx + rng.float(-60, 60),
              this.terrain.height(wx + gx, wz + gz) - ground + 1.8, gz + rng.float(-60, 60));
          }
        }
        const club = new THREE.BoxGeometry(46, 12, 28);
        add(club, this._matFacade, 0, 6, -300);
        break;
      }
      case 'concertGround': {
        // A shell stage facing an open field.
        const shell = new THREE.SphereGeometry(52, 14, 8, 0, Math.PI, 0, Math.PI / 2);
        shell.rotateY(Math.PI / 2);
        add(shell, concrete, 0, 0, -110);
        const stage = new THREE.BoxGeometry(96, 6, 44);
        add(stage, steel, 0, 4, -110);
        const field = new THREE.CircleGeometry(190, 20);
        field.rotateX(-Math.PI / 2);
        add(field, turf, 0, 1.2, 60);
        for (let i = 0; i < 6; i++) {
          const tower = new THREE.BoxGeometry(5, 40, 5);
          add(tower, steel, rng.float(-170, 170), 20, rng.float(-40, 160));
        }
        break;
      }
      case 'ferrisWheel':
      case 'amusementPark':
      case 'themePark':
      case 'circus': {
        const spinners = [];
        if (kind !== 'circus') {
          // Ferris wheel: a rim, spokes and a hub on an A-frame. This is the one
          // piece of venue geometry that has to turn, so the wheel group goes
          // into userData.spinners and the world update rotates it.
          const R = rng.float(60, 100);
          const wheel = new THREE.Group();
          const rim = new THREE.TorusGeometry(R, 2.4, 6, 30);
          geos.push(rim);
          wheel.add(new THREE.Mesh(rim, steel));
          for (let i = 0; i < 12; i++) {
            const spoke = new THREE.BoxGeometry(1.6, R * 2, 1.6);
            spoke.rotateZ((i / 12) * Math.PI);
            geos.push(spoke);
            wheel.add(new THREE.Mesh(spoke, steel));
            const carA = (i / 12) * TAU;
            const car = new THREE.BoxGeometry(9, 9, 9);
            car.translate(Math.cos(carA) * R, Math.sin(carA) * R, 0);
            geos.push(car);
            wheel.add(new THREE.Mesh(car, accent));
          }
          wheel.position.set(0, R + 14, 0);
          wheel.userData.spin = rng.float(0.10, 0.24) * rng.sign();
          g.add(wheel);
          spinners.push(wheel);
          for (const s of [-1, 1]) {
            const leg = new THREE.CylinderGeometry(2, 4, R + 16, 6);
            add(leg, steel, s * R * 0.42, (R + 16) / 2, 0);
          }
        }
        if (kind !== 'ferrisWheel') {
          // Big top and side stalls.
          const tent = new THREE.ConeGeometry(46, 40, 12);
          add(tent, accent, rng.float(-190, -120), 20, rng.float(-60, 60));
          for (let i = 0; i < 9; i++) {
            const stall = new THREE.BoxGeometry(14, 7, 14);
            add(stall, this._matFacade, rng.float(-220, 220), 3.5, rng.float(-220, 220));
          }
          if (kind === 'themePark' || kind === 'amusementPark') {
            // A coaster read as a looping ribbon of track.
            const pts = [];
            for (let i = 0; i <= 30; i++) {
              const t = (i / 30) * TAU;
              pts.push({ x: Math.sin(t) * 140, z: Math.cos(t * 2) * 90,
                h: 22 + Math.sin(t * 3) * 20 });
            }
            const track = this._ribbonGeometry(pts, 6, 0);
            if (track) add(track, steel, 0, 0, 0);
          }
        }
        if (spinners.length) g.userData.spinners = spinners;
        break;
      }
      default:
        return null;
    }

    g.position.set(wx, ground, wz);
    g.userData.geos = geos;
    return g;
  }

  /**
   * Ground traffic. Vehicles are instanced per kind and advanced along the road
   * samples recorded by `_buildRoads`, so they stay on the tarmac and disappear
   * with the chunk that owns their road.
   *
   * The whole fleet for one kind is one instanced mesh whose matrices are
   * rewritten each frame from `chunk.animated`. That keeps a city's worth of
   * moving traffic at one draw call per vehicle type.
   */
  *_buildTraffic(chunk, cx, cz, extent, rng) {
    const roads = chunk.roadPaths;
    const volume = this.biome.roads?.traffic || 0;
    if (!roads || !roads.length || volume <= 0) return;
    const d = this.quality.propDensity;

    // Thin the fleet hard on low presets: traffic is the most per-frame-expensive
    // thing in the world build, because unlike everything else it moves.
    const perRoad = Math.round(rng.float(4, 11) * volume * clamp01(d + 0.15));
    if (perRoad <= 0) return;

    const pool = ['car', 'car', 'taxi', 'van', 'truck', 'bus'];
    if (volume > 1.0) pool.push('taxi', 'car', 'police');
    if (this.biome.civil?.scale === 'village') pool.push('tractor', 'truck');
    if ((this.biome.props?.buildings || 0) > 0.6) pool.push('construction', 'fuelTruck');
    pool.push('ambulance', 'fireTruck');

    // Group the fleet by kind so each kind is a single instanced mesh.
    const byKind = new Map();
    for (const road of roads) {
      if (road.pts.length < 4) continue;
      for (let i = 0; i < perRoad; i++) {
        const kind = rng.pick(pool);
        if (!byKind.has(kind)) byKind.set(kind, []);
        byKind.get(kind).push({
          road,
          t: rng.next(),                                   // 0..1 along the road
          speed: rng.float(0.006, 0.020) / (road.dirt ? 2.2 : 1),
          dir: rng.bool(0.5) ? 1 : -1,
          lane: rng.float(0.18, 0.38) * (rng.bool(0.5) ? 1 : -1),
          scale: rng.float(0.9, 1.15),
        });
      }
    }

    for (const [kind, agents] of byKind) {
      const { geo, mat } = this._vehicle(kind);
      const mesh = new THREE.InstancedMesh(geo, mat, agents.length);
      mesh.userData.shared = true;
      mesh.frustumCulled = false;   // matrices move every frame; the bound is stale
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.position.set(cx, 0, cz);
      chunk.group.add(mesh);
      chunk.animated.push({ traffic: { mesh, agents } });
      // Seed the first frame so nothing pops in at the origin.
      this._advanceTraffic({ mesh, agents }, 0);
      yield;
    }
  }

  /**
   * Step one traffic fleet. Called from `World.update` every frame for every
   * live chunk, so it is deliberately allocation-free — the scratch matrix and
   * vectors are module-level and reused.
   */
  _advanceTraffic(fleet, dt) {
    const { mesh, agents } = fleet;
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      a.t += a.speed * a.dir * dt;
      // Wrap rather than turn around: a vehicle that reverses on the spot at the
      // end of the road is far more noticeable than one that reappears.
      if (a.t > 1) a.t -= 1;
      if (a.t < 0) a.t += 1;

      const pts = a.road.pts;
      const f = a.t * (pts.length - 1);
      const i0 = Math.min(pts.length - 2, Math.floor(f));
      const frac = f - i0;
      const p0 = pts[i0], p1 = pts[i0 + 1];

      const x = lerp(p0.x, p1.x, frac);
      const z = lerp(p0.z, p1.z, frac);
      const y = lerp(p0.h, p1.h, frac);

      let tx = p1.x - p0.x, tz = p1.z - p0.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len; tz /= len;
      const nx = -tz * a.road.width * a.lane;
      const nz = tx * a.road.width * a.lane;

      _m1.makeRotationY(Math.atan2(tx * a.dir, tz * a.dir));
      _m1.scale(_v1.set(a.scale, a.scale, a.scale));
      _m1.setPosition(x + nx, y + 2.4, z + nz);
      mesh.setMatrixAt(i, _m1);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** Ground scatter for one chunk footprint (trees / buildings / rocks). */
  *_buildScatter(chunk, centerX, centerZ, extent, rng) {
    const d = this.quality.propDensity;
    const p = this.biome.props;

    /**
     * Register a scatter prop as something the car can hit.
     *
     * Structures are placed in chunk-local space but collide in world space,
     * so the offset has to be applied here. Only things tall or solid enough to
     * matter get a collider: a tower block or a mast is a wall, a shrub is not,
     * and putting 20,000 pieces of ground cover into the broadphase would cost
     * far more than it could ever add.
     */
    const solid = (lx, y, lz, radius, damage, type) => {
      chunk.addCollider({
        pos: new THREE.Vector3(centerX + lx, y, centerZ + lz),
        radius, damage, type, kind: 'structure', soft: false,
        object: null, spin: 0, hub: null,
      });
    };

    const addInstanced = (geo, mat, count, place) =>
      this._addInstanced(chunk, centerX, centerZ, geo, mat, count, place);

    const rand = () => rng.float(-extent, extent);

    /* --- forest -----------------------------------------------------------
     * One instanced mesh per species the location actually grows, placed against
     * a low-frequency stand mask rather than uniformly: real woodland is dense in
     * patches and open in between, and that contrast is what makes it read as
     * terrain instead of noise.
     *
     * Species share the mask but not the phase, so a mixed forest sorts itself
     * into stands — pine on the high ground, broadleaf in the valley — instead of
     * being every species evenly shuffled everywhere. */
    const flora = this.biome.flora || {};
    const treeLine = flora.treeLine ?? this.terrain.snowLine * 0.95;
    const species = this._floraSpecies;
    const floraDensity = flora.density ?? 1;

    const placeTree = (sp, si, scaleLo, scaleHi) => (i, m) => {
      const x = rand(), z = rand();
      const wx = centerX + x, wz = centerZ + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel + 8) return false;
      if (h > treeLine) return false;
      if (this.terrain.slope(wx, wz, 60) > 0.55) return false;
      // Stand mask: thin the canopy where the mask is low so clearings appear.
      if (fbm2(wx * 0.00055, wz * 0.00055, this.seed + 211, 3) + 0.35 < rng.next() * 0.9) return false;
      // Per-species mask, offset by index, so species segregate into stands.
      if (species.length > 1) {
        const own = fbm2(wx * 0.00042, wz * 0.00042, this.seed + 3300 + si * 700, 2);
        if (own + 0.55 < rng.next()) return false;
      }
      // Palms want the waterline; dead wood wants the marginal ground nothing
      // else will grow on. Both look wrong scattered evenly through a forest.
      if (sp === 'palm' && h > this.terrain.waterLevel + 220) return false;
      if (sp === 'dead' && h < this.terrain.waterLevel + 40 && rng.bool(0.7)) return false;
      const s = rng.float(scaleLo, scaleHi);
      m.makeRotationY(rng.float(0, TAU));
      m.scale(_v1.set(s, s * rng.float(0.8, 1.4), s));
      m.setPosition(x, h, z);
      return true;
    };

    const treeBudget = Math.round(1650 * p.trees * floraDensity * d);
    const perSpecies = Math.max(1, Math.round(treeBudget / Math.max(1, species.length)));
    for (let si = 0; si < species.length; si++) {
      const sp = species[si];
      // Pines and rosewoods are big trees; palms and dead wood are not.
      const big = sp === 'pine' || sp === 'rosewood' || sp === 'conifer';
      addInstanced(this._floraGeos.get(sp), this._floraMats.get(sp), perSpecies,
        placeTree(sp, si, big ? 1.6 : 1.1, big ? 4.2 : 3.0));
      yield;
    }

    /* --- flower beds -----------------------------------------------------
     * Daffodils, white lilies and wildflower. Low, dense and colourful — the
     * thing that stops a green location being a single flat green. Placed only
     * on gentle, low, unforested ground, which is where meadow actually is. */
    if (this._flowerGeo && this._flowerMats.length) {
      const bedCount = Math.round(700 * clamp01(flora.grass ?? 1) * floraDensity * d
        / this._flowerMats.length);
      for (let fi = 0; fi < this._flowerMats.length; fi++) {
        addInstanced(this._flowerGeo, this._flowerMats[fi], bedCount, (i, m) => {
          const x = rand(), z = rand();
          const wx = centerX + x, wz = centerZ + z;
          const h = this.terrain.height(wx, wz);
          if (h < this.terrain.waterLevel + 4) return false;
          if (h > treeLine * 0.8) return false;
          if (this.terrain.slope(wx, wz, 40) > 0.30) return false;
          // Beds clump: flowers grow where flowers already are.
          if (fbm2(wx * 0.0016, wz * 0.0016, this.seed + 5100 + fi * 311, 2) + 0.18 < rng.next()) return false;
          const s = rng.float(2.4, 7.0);
          m.makeRotationY(rng.float(0, TAU));
          m.scale(_v1.set(s, s * rng.float(0.6, 1.1), s));
          m.setPosition(x, h, z);
          return true;
        });
      }
      yield;
    }

    /* --- ground cover ---------------------------------------------------
     * Scrub between the trees. Very cheap geometry, very high count — this is
     * what removes the bare-shaded-mesh look at low altitude. */
    const shrubCount = Math.round(1500 * clamp01(p.trees + 0.35) * d);
    addInstanced(this._propGeos.shrub, this._propMats.shrub, shrubCount, (i, m) => {
      const x = rand(), z = rand();
      const wx = centerX + x, wz = centerZ + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel + 2) return false;
      if (h > this.terrain.snowLine) return false;
      if (this.terrain.slope(wx, wz, 40) > 0.7) return false;
      const s = rng.float(1.4, 4.6);
      m.makeRotationY(rng.float(0, TAU));
      m.scale(_v1.set(s, s * rng.float(0.7, 1.5), s));
      m.setPosition(x, h, z);
      return true;
    });
    yield;

    /* --- outskirts --------------------------------------------------------
     * Generic massing *outside* the settled areas. `_buildCivilDistrict` owns
     * everything inside the settlement mask and builds it from real structure
     * kinds; this pass only fills the fringe — the isolated blocks and sheds on
     * the edge of town — so the two never stack on the same ground. */
    const bCount = Math.round(240 * p.buildings * d);
    addInstanced(this._propGeos.building, this._propMats.building, bCount, (i, m) => {
      const x = rand(), z = rand();
      const wx = centerX + x, wz = centerZ + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel + 4) return false;
      if (this.terrain.slope(wx, wz, 80) > 0.34) return false;
      // Leave the town centre to the civil pass.
      if (this._isSettled(wx, wz)) return false;
      // Cluster into districts so cities do not look like uniform noise.
      const cluster = fbm2(wx * 0.00035, wz * 0.00035, this.seed + 61, 3);
      if (cluster < 0.02) return false;
      const tall = clamp01(cluster * 1.6) * (p.buildings > 1 ? 1 : 0.45);
      const bh = rng.float(30, 90) + Math.pow(rng.next(), 3) * 620 * tall;
      const bw = rng.float(24, 62) * (1 + tall * 0.5);
      const bd = bw * rng.float(0.7, 1.4);
      m.makeRotationY(Math.round(rng.float(0, 4)) * Math.PI / 2);
      m.scale(_v1.set(bw, bh, bd));
      m.setPosition(x, h + bh / 2, z);
      // A building is a wall. The collider is a sphere around the upper half of
      // the tower — where a car actually meets it — sized from the
      // footprint rather than the height, so a 600 m spire is not a 300 m ball
      // of empty air you die inside.
      const r = Math.max(bw, bd) * 0.55;
      // Tall towers get a stack of colliders up the shaft so the whole height
      // is solid, not just one point on it.
      const spans = Math.min(6, Math.max(1, Math.round(bh / (r * 2))));
      for (let k = 0; k < spans; k++) {
        const y = h + bh * ((k + 0.5) / spans);
        solid(x, y, z, r, 46, 'building');
      }
      return true;
    });
    yield;

    /* --- rock field ------------------------------------------------------
     * Two size bands from two silhouettes: boulders that read from altitude,
     * and a much denser scatter of small stone that fills the ground. */
    const placeRock = (lo, hi, steepOnly) => (i, m) => {
      const x = rand(), z = rand();
      const wx = centerX + x, wz = centerZ + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel) return false;
      // Scree collects on steep ground; boulders sit anywhere.
      if (steepOnly && this.terrain.slope(wx, wz, 50) < 0.22) return false;
      const s = rng.float(lo, hi);
      m.makeRotationY(rng.float(0, TAU));
      m.scale(_v1.set(s, s * rng.float(0.5, 1.1), s * rng.float(0.7, 1.3)));
      m.setPosition(x, h + s * 0.2, z);
      // Boulders are solid; scree is not — you can belly-scrape gravel, you
      // cannot fly through a house-sized rock.
      if (s > 14) solid(x, h + s * 0.5, z, s * 0.85, 34, 'rock');
      return true;
    };
    const rCount = Math.round(420 * p.rocks * d);
    addInstanced(this._propGeos.rock, this._propMats.rock, rCount, placeRock(9, 44, false));
    yield;
    addInstanced(this._propGeos.rock2, this._propMats.rock2,
      Math.round(760 * clamp01(p.rocks + 0.3) * d), placeRock(2.0, 9.0, true));
    yield;

    /* --- masts ------------------------------------------------------------
     * Only where there is settlement to justify them, and only on flat ground,
     * so they read as infrastructure rather than as scattered props. */
    const mCount = Math.round(90 * p.buildings * d);
    addInstanced(this._propGeos.mast, this._propMats.rock, mCount, (i, m) => {
      const x = rand(), z = rand();
      const wx = centerX + x, wz = centerZ + z;
      const h = this.terrain.height(wx, wz);
      if (h < this.terrain.waterLevel + 6) return false;
      if (this.terrain.slope(wx, wz, 90) > 0.22) return false;
      const s = rng.float(1.0, 3.4);
      const vs = s * rng.float(0.8, 2.2);
      m.makeRotationY(rng.float(0, TAU));
      m.scale(_v1.set(s, vs, s));
      m.setPosition(x, h, z);
      // The mast geometry is 28 units tall before scaling.
      solid(x, h + 28 * vs * 0.6, z, Math.max(9, 28 * vs * 0.35), 40, 'mast');
      return true;
    });
  }

  /* ---------------------------------------------------------------------
   * CHUNK BUILD (generator — time-sliced by the scheduler)
   * ------------------------------------------------------------------ */

  *buildChunk(index) {
    const chunk = this.chunkPool.pop() || new WorldChunk(this, index);
    chunk.index = index;
    chunk.startNode = index * this.nodesPerChunk;
    chunk.endNode = chunk.startNode + this.nodesPerChunk;
    this.path.ensure((chunk.endNode + 6) * this.path.spacing);
    const rng = new RNG(`${this.seed}:chunk:${index}`);
    const D = this.difficulty;

    const first = this.path.nodes[chunk.startNode];
    if (!first) return;
    chunk.group.position.set(0, 0, 0);
    this.scene.add(chunk.group);

    /* --- the deck ----------------------------------------------------
     * First, always, and before anything that might be placed on it. A chunk
     * that streams in its trees before its road is a chunk the player can see
     * the end of the world through. */
    yield* this.road.build(chunk, chunk.startNode, chunk.endNode, rng);
    yield;

    /* --- checkpoints ----------------------------------------------
     * Battle mode is a dogfight in open sky: no gates to fly, and therefore no
     * missed-gate penalties for chasing a target off the route. */
    for (let n = chunk.startNode; !this.mode?.noRings && n < chunk.endNode; n++) {
      const node = this.path.nodes[n];
      if (!node) break;
      if (n % WORLD.checkpointEvery !== 0) continue;
      const cpIndex = Math.floor(n / WORLD.checkpointEvery);
      const kind = rng.weighted([
        { id: 'standard', w: 6 }, { id: 'multi', w: 2 },
        { id: 'moving', w: D.routeComplexity > 0.6 ? 1.4 : 0.4 },
      ]).id;
      const cp = this._buildCheckpoint(node, cpIndex, rng, kind);
      chunk.group.add(cp.object);
      chunk.checkpoints.push(cp);
      if (!this.checkpointList.some((c) => c.id === cp.id)) this.checkpointList.push(cp);
      if (cp.moving) chunk.animated.push(cp);
    }
    yield;

    /* --- race rings ------------------------------------------------- */
    // Battle mode is fought in open airspace: no gate chains to fly through,
    // nothing between you and the hostiles.
    for (let n = chunk.startNode; !this.mode?.noRings && n < chunk.endNode; n++) {
      const node = this.path.nodes[n];
      if (!node) break;
      /* One chain every seventh node and only about a third of those, so
       * gates are punctuation along the road rather than a tunnel of hoops
       * to be flown down. They were dense enough before that the road read as
       * a slalom course; a handful you have to go looking for is worth more
       * than a corridor you cannot miss. */
      if (n % 7 !== 0) continue;
      const seg = node.seg;
      const density = (seg.rings || 1) * 1.0;
      if (rng.next() > density * 0.30) continue;
      const chain = rng.int(2, 3);
      const lateralPhase = rng.float(0, TAU);
      /* Gates weave ACROSS the deck, and STAND ON IT. The road is the only
       * place the car can be, so a chain that leaves it is a chain nobody can
       * take — and a hoop hanging in the air over a road is something you
       * drive under rather than through. Each gate now sits on the surface a
       * little to one side, so a chain is a line to pick rather than scenery
       * passing overhead. */
      const amp = node.radius * WORLD.deckFraction * rng.float(0.16, 0.44);
      for (let k = 0; k < chain; k++) {
        const d = node.dist + k * (this.path.spacing / chain);
        const s = this.path.sample(d, this._sample);
        const ph = lateralPhase + k * 1.15;
        const kind = rng.weighted([
          { id: 'standard', w: 6 }, { id: 'boost', w: 2.2 },
          { id: 'precision', w: 1.4 }, { id: 'bonus', w: 0.8 },
          { id: 'risk', w: seg.risk > 0.8 ? 1.2 : 0.3 },
        ]).id;
        const ring = this._buildRing(s, Math.sin(ph) * amp,
          s.radius * WORLD.deckFraction, this.path.rampLift(d), kind, rng);
        chunk.group.add(ring.object);
        chunk.rings.push(ring);
      }
    }
    yield;

    /* --- jump ramps --------------------------------------------------
     * A wedge across most of the deck, built from the same profile the car
     * drives up (`RacePath.rampLift`), so what launches you is exactly what
     * you can see. Cross-sections rather than a stretched box, because the
     * deck banks and rolls underneath and a rigid box would sink into it. */
    {
      const first = this.path.nodes[chunk.startNode];
      const last = this.path.nodes[Math.min(chunk.endNode, this.path.nodes.length - 1)];
      if (first && last) {
        for (const r of this.path.ramps) {
          if (r.dist + r.len < first.dist || r.dist > last.dist) continue;
          const STEPS = 8;
          const pos = [], idx = [];
          for (let i = 0; i <= STEPS; i++) {
            const d = r.dist + (i / STEPS) * r.len;
            const sm = this.path.sample(d, this._sample);
            const half = sm.radius * WORLD.deckFraction * 0.82;
            const lift = this.path.rampLift(d);
            for (const side of [-1, 1]) {
              const base = sm.pos.clone().addScaledVector(sm.right, side * half);
              pos.push(base.x, base.y, base.z);                                  // foot
              const top = base.clone().addScaledVector(sm.up, lift);
              pos.push(top.x, top.y, top.z);                                     // surface
            }
          }
          // Four columns per station: L-foot, L-top, R-foot, R-top.
          for (let i = 0; i < STEPS; i++) {
            const a = i * 4, b = (i + 1) * 4;
            idx.push(a + 1, b + 1, a + 3, b + 1, b + 3, a + 3);      // running surface
            idx.push(a, a + 1, b, b, a + 1, b + 1);                  // left cheek
            idx.push(a + 2, b + 2, a + 3, b + 2, b + 3, a + 3);      // right cheek
          }
          const e = STEPS * 4;
          idx.push(e, e + 2, e + 1, e + 1, e + 2, e + 3);            // the lip
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
          geo.setIndex(idx);
          geo.computeVertexNormals();
          const mesh = new THREE.Mesh(geo,
            this.materials.roadDeck(this.biome?.coaster?.deck || 'tarmac'));
          mesh.castShadow = false;
          mesh.receiveShadow = true;
          chunk.group.add(mesh);
        }
      }
    }
    yield;

    /* --- obstacles -------------------------------------------------- */
    // Combat needs room to stunt, so the floating obstacle field thins out
    // to a fraction of its racing density rather than disappearing entirely —
    // the airspace still has features to fight around.
    const obsScale = D.obstacleDensity * (this.mode?.escalates ? 1 + Math.min(1.2, index * 0.028) : 1)
      * (this.mode?.noRings ? 0.28 : 1);
    for (let n = chunk.startNode; n < chunk.endNode; n++) {
      const node = this.path.nodes[n];
      if (!node) break;
      const seg = node.seg;
      const count = Math.round((seg.obst || 1) * obsScale * rng.float(0.22, 0.85));
      if (count <= 0) continue;
      /* Reserve a driveable line THROUGH the node. Obstacles live on the deck
       * — that is the whole point of them on a road — so the guarantee cannot
       * be "leave a clear sector of the corridor", it has to be "leave a lane
       * wide enough for a car, somewhere across the width". `freeLane` is that
       * lane, in units of half-width, and nothing is allowed to close it. */
      const deckW = node.radius * WORLD.deckFraction;
      const freeLane = rng.float(-0.55, 0.55) * deckW;
      const laneClear = 7.5;
      for (let k = 0; k < count; k++) {
        let lat = rng.float(-deckW, deckW);
        if (Math.abs(lat - freeLane) < laneClear) {
          lat = freeLane + Math.sign(lat - freeLane || 1) * (laneClear + rng.float(0, deckW * 0.5));
        }
        if (Math.abs(lat) > deckW) continue;
        const along = rng.float(0, this.path.spacing);
        const s = this.path.sample(node.dist + along, this._sample);
        const pos = s.pos.clone().addScaledVector(s.right, lat).addScaledVector(s.up, 0.15);
        const obs = this._buildObstacle(pos, rng, node, obsScale);
        /* Orient it to the deck so a barrier stands square across the road and
         * a wreck lies on it rather than hovering at an angle over it. */
        _m1.lookAt(s.tangent, _v1.set(0, 0, 0), s.up);
        obs.object.quaternion.setFromRotationMatrix(_m1);
        obs.object.rotateY(rng.float(-0.35, 0.35));
        // Final safety: reject anything that ended up in the reserved lane.
        if (Math.abs(lat - freeLane) < obs.radius + 3) { disposeObject(obs.object); continue; }
        chunk.group.add(obs.object);
        chunk.addCollider(obs);
        if (obs.spin || obs.hub) chunk.animated.push(obs);
      }
      if (n % 4 === 0) yield;
    }
    yield;

    /* --- clouds ------------------------------------------------------ */
    const w = WEATHER[this.weatherId] || WEATHER.clear;
    const cloudCount = Math.round(lerp(3, 11, clamp01(w.cloud)) * this.quality.cloudQuality);
    for (let i = 0; i < cloudCount; i++) {
      const d = lerp(first.dist, first.dist + this.nodesPerChunk * this.path.spacing, rng.next());
      const s = this.path.sample(d, this._sample);
      const dense = s.node.seg.cloudDense;
      // Clouds are scenery, not fog. Normal segments push clusters clear of the
      // flight corridor so the camera never ends up inside a billboard; only a
      // Cloud Tunnel segment deliberately puts you inside the weather.
      const off = s.pos.clone();
      if (dense) {
        off.addScaledVector(s.right, rng.gauss(0, 220))
          .addScaledVector(s.up, rng.gauss(0, 140));
      } else {
        /* Banks to the side and, more importantly, BELOW. A cloud deck under
         * the road is the single cheapest thing in this file and it is what
         * sells the altitude: the ground is a long way down and there is
         * weather in between. */
        const side = rng.sign();
        const lateral = side * (700 + Math.abs(rng.gauss(0, 1500)));
        const vertical = rng.bool(0.42)
          ? 430 + Math.abs(rng.gauss(0, 700))      // deck above the road
          : -(260 + Math.abs(rng.gauss(0, 520)));  // deck below it
        off.addScaledVector(s.right, lateral).addScaledVector(s.up, vertical);
      }
      const { mesh, geo } = this._buildCloudCluster(off, rng, dense ? 0.55 : 1.15);
      chunk.group.add(mesh);
      chunk.disposables.push(geo);
    }
    yield;

    /* --- landmarks + ground scatter ---------------------------------- */
    if (rng.next() < 0.55) {
      const d = lerp(first.dist, first.dist + this.nodesPerChunk * this.path.spacing, rng.next());
      const s = this.path.sample(d, this._sample);
      const side = rng.sign();
      const lm = this._buildLandmark(rng.pick(this.biome.landmark),
        s.pos.clone().addScaledVector(s.right, side * rng.float(900, 2600)), rng);
      chunk.group.add(lm);
      this._registerStructureColliders(chunk, lm, 26, 128, 'landmark');
      if (lm.userData.spinners) chunk.animated.push({ spinners: lm.userData.spinners });
      // A landmark that resolved to a venue owns per-instance geometry that
      // nothing else will free, because it is not flagged `shared`.
      for (const geo of lm.userData.geos || []) chunk.disposables.push(geo);
    }
    yield;

    const mid = this.path.nodes[Math.min(chunk.startNode + this.nodesPerChunk / 2 | 0, this.path.nodes.length - 1)];
    const extent = this.nodesPerChunk * this.path.spacing * 0.55;

    /* --- the procedural world ----------------------------------------
     * Order matters: water first, then the roads that bridge it, then the
     * settlement that follows the roads, then the venues and the traffic that
     * belong to that settlement, and finally the vegetation, which fills
     * whatever is left. Each pass yields internally. */
    yield* this._buildHydrology(chunk, mid.pos.x, mid.pos.z, extent, rng);
    yield;
    yield* this._buildRoads(chunk, mid.pos.x, mid.pos.z, extent, rng);
    yield;
    yield* this._buildCivilDistrict(chunk, mid.pos.x, mid.pos.z, extent, rng);
    yield;
    yield* this._buildVenues(chunk, mid.pos.x, mid.pos.z, extent, rng);
    yield;
    yield* this._buildTraffic(chunk, mid.pos.x, mid.pos.z, extent, rng);
    yield;
    yield* this._buildScatter(chunk, mid.pos.x, mid.pos.z, extent, rng);

    chunk.built = true;
    this.chunks.set(index, chunk);
  }

  /* ---------------------------------------------------------------------
   * STREAMING + UPDATE
   * ------------------------------------------------------------------ */

  /** Queue chunk builds so the player always has content ahead. */
  stream(scheduler, playerDistance) {
    const chunkLen = this.nodesPerChunk * this.path.spacing;
    const current = Math.max(0, Math.floor(playerDistance / chunkLen));
    this.currentChunk = current;
    const from = Math.max(0, current - WORLD.streamBehind);
    const to = current + WORLD.streamAhead;

    for (let i = from; i <= to; i++) {
      if (this.chunks.has(i) || this._queued.has(i)) continue;
      this._queued.add(i);
      const gen = this.buildChunk(i);
      const wrapper = (function* (self, idx, g) {
        try { yield* g; } finally { self._queued.delete(idx); }
      })(this, i, gen);
      scheduler.add(wrapper, to - i, `chunk${i}`);
    }

    // Recycle chunks that fell behind.
    let recycled = false;
    for (const [idx, chunk] of this.chunks) {
      if (idx < from - 1 || idx > to + 2) {
        chunk.dispose(this.scene);
        this.chunks.delete(idx);
        this.chunkPool.push(chunk);
        recycled = true;
      }
    }
    if (recycled) {
      const minNode = (from - 1) * this.nodesPerChunk;
      this.checkpointList = this.checkpointList.filter((cp) => cp.node.index >= minNode);
    }
    this.stats.chunks = this.chunks.size;
  }

  update(dt, focus, elapsed) {
    this.time += dt;
    this._focus.copy(focus);
    this.terrainMesh.update(focus, this.quality.scalars.propDensity > 0.6 ? 2 : 1);

    if (this._cloudMat) {
      this._cloudMat.uniforms.uTime.value = this.time;
      this._cloudMat.uniforms.uFogColor.value.copy(this.render.sky.fogColor);
      this._cloudMat.uniforms.uFogDensity.value = this.scene.fog.density;
      this._cloudMat.uniforms.uLight.value.copy(this.render.sky.sunColor).lerp(_c1.set(0xffffff), 0.4);
    }

    // Wind + turbulence.
    const w = WEATHER[this.weatherId] || WEATHER.clear;
    const gust = fbm2(this.time * 0.09, 0, this.seed, 3);
    const dir = fbm2(0, this.time * 0.05, this.seed + 3, 2) * Math.PI;
    const speed = w.wind * (16 + gust * 22) * this.difficulty.turbulence;
    this.windVec.set(Math.sin(dir) * speed, gust * speed * 0.28, Math.cos(dir) * speed);
    this.turbulence = clamp01(w.turb * this.difficulty.turbulence * (0.55 + gust * 0.5));

    // Lightning.
    if (w.lightning > 0.01) {
      this.lightningTimer -= dt;
      if (this.lightningTimer <= 0) {
        this.lightningTimer = lerp(9, 1.6, w.lightning) * (0.5 + Math.random());
        this.render.lighting.strike(0.6 + Math.random() * 0.7 * w.lightning);
        this.onLightning?.();
      }
    }

    // Animated content.
    let colliderCount = 0;
    for (const chunk of this.chunks.values()) {
      colliderCount += chunk.colliders.length;
      for (const a of chunk.animated) {
        if (a.traffic) { this._advanceTraffic(a.traffic, dt); continue; }
        if (a.spinners) { for (const s of a.spinners) s.rotation.z += dt * (s.userData.spin || 1); continue; }
        if (a.hub) { a.hub.rotation.z += dt * (a.hub.userData.spin || 1); continue; }
        if (a.isCheckpoint && a.moving) {
          // Across the road only: a gantry that bobbed would leave its feet.
          a.phase += dt * 0.6;
          a.pos.copy(a.basePos).addScaledVector(a.node.right, Math.sin(a.phase) * a.amp);
          a.object.position.copy(a.pos);
          continue;
        }
        if (a.spin) a.object.rotation.z += dt * a.spin;
      }
    }
    this.stats.colliders = colliderCount;

    // Procedural events.
    this.eventTimer -= dt;
    if (this.eventTimer <= 0 && this.mode?.escalates !== false) {
      this.eventTimer = lerp(46, 20, this.difficulty.routeComplexity) * (0.6 + Math.random() * 0.9);
      this._triggerEvent();
    }
    if (this.activeEvent) {
      this.activeEvent.time -= dt;
      if (this.activeEvent.time <= 0) {
        this.onEventEnd?.(this.activeEvent);
        this.activeEvent = null;
      }
    }
  }

  _triggerEvent() {
    const pool = [
      { id: 'storm', name: 'STORM FRONT', desc: 'Weather closing in', dur: 26, weather: 'storm' },
      { id: 'turbulence', name: 'SEVERE TURBULENCE', desc: 'Hold the line', dur: 18, turb: 2.2 },
      { id: 'debris', name: 'DEBRIS FIELD', desc: 'Obstacles ahead', dur: 20 },
      { id: 'traffic', name: 'TRAFFIC SURGE', desc: 'Civilian car in the corridor', dur: 22, traffic: 2.2 },
      { id: 'blackout', name: 'CLOUD BLACKOUT', desc: 'Visibility dropping', dur: 16, weather: 'denseCloud' },
      { id: 'lowpass', name: 'LOW ALTITUDE ALERT', desc: 'Terrain rising fast', dur: 20 },
      { id: 'speed', name: 'HIGH SPEED SECTION', desc: 'Clear air — push it', dur: 20, bonus: true },
      { id: 'gates', name: 'GATE CHALLENGE', desc: 'Bonus rings ahead', dur: 24, bonus: true },
    ];
    const ev = pool[Math.floor(Math.random() * pool.length)];
    this.activeEvent = { ...ev, time: ev.dur };
    if (ev.weather && ev.weather !== this.weatherId) this.transitionWeather(ev.weather, 6, ev.dur);
    this.onEvent?.(this.activeEvent);
  }

  transitionWeather(newWeather, fade = 5, revertAfter = 0) {
    if (!WEATHER[newWeather]) return;
    this._prevWeather = revertAfter ? this.weatherId : null;
    this.weatherId = newWeather;
    this.render.setVenue(this.biome, newWeather, this.timeId);
    this.render.vfx.setWeather(newWeather, 1);
    if (revertAfter) {
      clearTimeout(this._revertTimer);
      this._revertTimer = setTimeout(() => {
        if (this._prevWeather) {
          this.weatherId = this._prevWeather;
          this.render.setVenue(this.biome, this._prevWeather, this.timeId);
          this.render.vfx.setWeather(this._prevWeather, 1);
          this._prevWeather = null;
        }
      }, revertAfter * 1000);
    }
  }

  /* ---------------------------------------------------------------------
   * QUERIES
   * ------------------------------------------------------------------ */

  /**
   * Collect colliders within `radius` of a point. Covers both static chunk
   * content and dynamic colliders (traffic), which the AI layer registers here.
   */
  /**
   * Nearest thing the car will hit if it holds this line.
   *
   * Sweeps a capsule of `clearance` metres down the direction of travel and
   * returns the closest collider it would strike, with the distance to impact.
   * Used by the HUD collision warning, so it deliberately looks well ahead —
   * at 500 km/h the car covers 139 m a second, and a warning that fires at
   * fifty metres is a warning that arrives after the crash.
   *
   * @returns {{collider:Object, distance:number}|null}
   */
  forwardHazard(from, dir, maxDist, clearance = 6) {
    let best = null, bestT = maxDist;
    const scan = (c) => {
      _v2.subVectors(c.pos, from);
      const t = _v2.dot(dir);                       // distance along the heading
      if (t < 0 || t > bestT) return;
      // Broadphase: could the flight line come near the bounding sphere at all?
      const perp2 = _v2.lengthSq() - t * t;
      const hit = c.radius + clearance;
      if (perp2 > hit * hit) return;
      // Narrow phase against the real shape, so an arch the car is lined
      // up to fly straight through never raises a collision warning.
      const st = sweepCollider(c, from, dir, bestT, clearance, _v3);
      if (st < 0) return;
      bestT = st; best = c;
    };
    for (const chunk of this.chunks.values()) {
      // Reject a chunk unless the swept segment could reach it at all.
      _v3.copy(from).addScaledVector(dir, maxDist * 0.5);
      if (!chunk.mayContain(_v3, maxDist * 0.5 + clearance)) continue;
      for (const c of chunk.colliders) scan(c);
    }
    for (const c of this.dynamicColliders) if (c.active) scan(c);
    return best ? { collider: best, distance: bestT } : null;
  }

  queryColliders(pos, radius, out = this._colliderScratch) {
    out.length = 0;
    for (const chunk of this.chunks.values()) {
      if (!chunk.mayContain(pos, radius)) continue;
      for (const c of chunk.colliders) {
        const rr = radius + c.radius;
        if (c.pos.distanceToSquared(pos) < rr * rr) out.push(c);
      }
    }
    for (const c of this.dynamicColliders) {
      if (!c.active) continue;
      const rr = radius + c.radius;
      if (c.pos.distanceToSquared(pos) < rr * rr) out.push(c);
    }
    return out;
  }

  nearbyCheckpoints(nodeIndex, span = 2) {
    return this.checkpointList.filter((cp) => Math.abs(cp.node.index - nodeIndex) < span * WORLD.checkpointEvery);
  }

  nextCheckpoint(fromId) {
    let best = null;
    for (const cp of this.checkpointList) {
      if (cp.id < fromId || cp.passed) continue;
      if (!best || cp.id < best.id) best = cp;
    }
    return best;
  }

  ringsNear(pos, radius) {
    const out = [];
    for (const chunk of this.chunks.values()) {
      for (const r of chunk.rings) {
        if (r.collected) continue;
        if (r.pos.distanceToSquared(pos) < radius * radius) out.push(r);
      }
    }
    return out;
  }

  terrainHeight(x, z) { return this.terrain.surface(x, z); }

  dispose() {
    clearTimeout(this._revertTimer);
    for (const chunk of this.chunks.values()) chunk.dispose(this.scene);
    for (const chunk of this.chunkPool) chunk.dispose(this.scene);
    this.chunks.clear(); this.chunkPool.length = 0;
    this.terrainMesh.dispose();
    for (const g of Object.values(this._propGeos || {})) g?.dispose?.();
    // The shared libraries are per-world, not per-chunk, so nothing else frees
    // them: chunk disposal deliberately skips anything flagged `shared`.
    for (const g of (this._structGeos?.values() || [])) g?.dispose?.();
    for (const g of (this._floraGeos?.values() || [])) g?.dispose?.();
    for (const g of (this._vehicleGeos?.values() || [])) g?.dispose?.();
    this._flowerGeo?.dispose?.();
    this._structGeos?.clear(); this._floraGeos?.clear(); this._vehicleGeos?.clear();
    this._cloudMat?.dispose();
    this.checkpointList.length = 0;
    this.dynamicColliders = [];
  }
}
