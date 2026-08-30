/**
 * ALPHA CARS RACE 3D — game.js
 * ---------------------------------------------------------------------------
 * Game state, the six modes, objectives, scoring, progression, the daily
 * challenge, the save system and the frame loop that drives every other
 * subsystem.
 */

import * as THREE from 'three';
import {
  CARS, CARS_BY_ID, BIOMES, BIOMES_BY_ID, MODES, DIFFICULTIES, WEATHER, TIME_OF_DAY,
  CAMPAIGN, STORY, STORY_BY_ID, OBJECTIVE_POOL, ACHIEVEMENTS, SCORE, CREDITS, POWERS, WORLD,
  FRAME_BAND, QUALITY_PRESETS, RADAR,
  DEFAULT_SAVE, STORAGE_KEY, LOADING_STAGES, DEFAULTS, SPEED, COMBAT, WEAPONS_BY_ID,
  HEAVY_ORDER, GUN_ORDER, DEFAULT_BINDINGS,
  RNG, hashSeed, clamp, clamp01, lerp, damp, TAU,
} from './config.js';
import { DeviceProfile, PerfMonitor, AdaptiveQuality, Scheduler, LoadPipeline, nextFrame } from './performance.js';
import { RenderSystem, CAM_ZOOM_MIN, CAM_ZOOM_MAX, CAM_ZOOM_STEP, CAM_COUNTDOWN_SCALE } from './renderer.js';
import { World } from './world.js';
import { Player, InputManager } from './player.js';
import { RaceDirector } from './ai.js';
import { CombatSystem } from './combat.js';
import { AudioSystem } from './audio.js';
import { UI, formatTime, formatDistance } from './ui.js';


/**
 * Gear and revs, straight off the car's own gearbox.
 *
 * This used to be a speed-band stand-in — one notional gear every 55 km/h —
 * because there was no gearbox to ask. There is one now (see js/vehicle.js),
 * and it derives its revs from the driven wheels rather than from road speed,
 * so a wheel spinning up raises the needle exactly as it should and the note
 * resets on a real shift rather than on crossing a speed.
 */
function gearState(player) {
  const v = player.vehicle;
  if (!v) return { gear: 1, rpm: 0 };
  return { gear: v.gear, rpm: v.rpm01 };
}

/** How the collision warning names what is about to be hit. */
const HAZARD_LABEL = {
  building: 'BUILDING', mast: 'MAST', rock: 'ROCK', terrain: 'TERRAIN',
  landmark: 'STRUCTURE', structure: 'STRUCTURE', obstacle: 'OBSTACLE',
  barrier: 'BARRIER', cones: 'CONES', wreck: 'WRECK', field: 'ENERGY GATE',
  debris: 'DEBRIS', spinner: 'SPINNER', pillar: 'PILLAR', gantry: 'GANTRY',
  drum: 'DRUMS', traffic: 'TRAFFIC',
  // Civilian traffic, named by what you actually hit.
  hauler: 'FREIGHT HAULER', coach: 'COACH', van: 'SERVICE VAN',
  compact: 'CIVILIAN CAR', drone: 'MAINTENANCE DRONE',
};

/** Which binding arms each heavy weapon, for the HUD rack. */
const HEAVY_KEY_ACTION = {
  missile: 'weaponMissile', laser: 'weaponLaser',
  grenade: 'weaponGrenade', rpg: 'weaponRpg',
};
/** Compact key cap for the HUD (the settings screen has its own prettifier). */
const prettyKeyCap = (code) => (code || '—')
  .replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'N')
  .replace(/^Arrow/, '').toUpperCase();

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _zero = new THREE.Vector3();
const _upVec = new THREE.Vector3(0, 1, 0);
const _m4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _screen = { x: 0, y: 0, visible: false, behind: false, dist: 0 };

/* ===========================================================================
 * SAVE
 * ======================================================================== */

export class SaveManager {
  constructor() { this.data = this.load(); }

  load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_SAVE);
      const parsed = JSON.parse(raw);
      // Deep-merge so a save written by an older build keeps working.
      const merged = structuredClone(DEFAULT_SAVE);
      const merge = (dst, src) => {
        for (const [k, v] of Object.entries(src || {})) {
          if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object') merge(dst[k], v);
          else if (v !== undefined) dst[k] = v;
        }
      };
      merge(merged, parsed);
      return this._migrate(merged);
    } catch (e) {
      console.warn('[Save] unreadable, starting fresh:', e.message);
      return structuredClone(DEFAULT_SAVE);
    }
  }

  /**
   * Repair a save that names content this build no longer has.
   *
   * The roster and the venue list are content tables, and content tables
   * change: a save written when the garage held eleven cars can name one
   * of the six that were cut, and every read of it downstream is `undefined`.
   * Fixing it once here, on load, is cheaper and far safer than a defensive
   * fallback at each of the dozen places that look an id up.
   */
  _migrate(data) {
    if (!CARS_BY_ID[data.selectedCar]) data.selectedCar = DEFAULTS.car;
    data.unlocked = (data.unlocked || []).filter((id) => CARS_BY_ID[id]);
    if (data.selectedLocation !== 'random' && !BIOMES_BY_ID[data.selectedLocation]) {
      data.selectedLocation = DEFAULTS.location;
    }
    if (data.selectedMode && !MODES[data.selectedMode]) data.selectedMode = DEFAULTS.mode;
    if (data.selectedWeather !== 'random' && !WEATHER[data.selectedWeather]) {
      data.selectedWeather = 'random';
    }
    return data;
  }

  persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data)); }
    catch (e) { console.warn('[Save] could not persist:', e.message); }
  }

  set(key, value) { this.data[key] = value; this.persist(); }
  setSetting(key, value) { this.data.settings[key] = value; this.persist(); }
  addCredits(n) { this.data.credits = Math.max(0, Math.round(this.data.credits + n)); this.persist(); }
  reset() { this.data = structuredClone(DEFAULT_SAVE); this.persist(); }
}

/* ===========================================================================
 * OBJECTIVES
 * ======================================================================== */

function rollObjectives(rng, mode, difficulty, count = 3) {
  const pool = OBJECTIVE_POOL.filter((o) => o.modes.includes(mode.id));
  const picked = [];
  const used = new Set();
  const tier = clamp(Math.round(difficulty.order * 0.8), 0, 3);

  // Some modes have objectives that are not optional. Endless Race is scored
  // on aerobatics as much as on speed, so the stunt set is always dealt
  // first rather than left to the draw.
  for (const id of mode.mandatory || []) {
    const def = pool.find((o) => o.id === id);
    if (!def || used.has(id)) continue;
    used.add(id);
    const value = def.values[Math.min(def.values.length - 1, tier)] ?? def.values[0];
    picked.push({
      id, def, value, text: def.text(value), mandatory: true,
      metric: def.metric, complete: false, reward: def.reward,
    });
  }

  for (let i = picked.length; i < count && pool.length; i++) {
    let def = null, guard = 0;
    do { def = rng.pick(pool); } while (used.has(def.id) && guard++ < 24);
    if (used.has(def.id)) break;
    used.add(def.id);
    const values = def.values;
    const value = values[Math.min(values.length - 1, tier + (i === 0 ? 0 : i === 1 ? 1 : 0))] ?? values[0];
    picked.push({
      id: def.id, def, value, text: def.text(value),
      metric: def.metric, complete: false, reward: def.reward,
    });
  }
  return picked;
}

function objectiveProgress(obj, metrics) {
  if (obj.metric === 'positionInv') {
    return metrics.position <= obj.value ? 1 : 0;
  }
  const v = metrics[obj.metric] || 0;
  return clamp01(v / obj.value);
}

/* ===========================================================================
 * DAILY CHALLENGE
 * ======================================================================== */

const DAILY_MODIFIERS = [
  { id: 'noshield', name: 'NO SHIELD', apply: (g) => { g.blockedPowers.add('shield'); } },
  { id: 'nomaneuver', name: 'NO COMBAT TRIM', apply: (g) => { g.blockedPowers.add('maneuver'); } },
  { id: 'halfboost', name: 'HALF BOOST', apply: (g) => { g.player.boostCapacity *= 0.5; g.player.boostMeter *= 0.5; } },
  { id: 'traffic', name: 'HEAVY TRAFFIC', apply: (g) => { g.director?.traffic.setDensity(2.2); } },
  { id: 'glass', name: 'GLASS HULL', apply: (g) => { g.player.maxHealth *= 0.5; g.player.health = g.player.maxHealth; } },
  { id: 'nopowers', name: 'NO POWERS', apply: (g) => { for (const p of POWERS) g.blockedPowers.add(p.id); } },
  { id: 'turbo', name: 'PERMANENT OVERDRIVE', apply: (g) => { g.player.topSpeed *= 1.15; g.player.accelPower *= 1.2; } },
];

export function getDailyChallenge() {
  const now = new Date();
  const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const rng = new RNG(`alpha-daily-${dateKey}`);
  const biome = rng.pick(BIOMES);
  const weather = rng.pick(biome.weather);
  const mode = rng.pick(['endless', 'survival', 'timeattack']);
  const difficulty = rng.pick(['elite', 'master', 'legendary']);
  const modifier = rng.pick(DAILY_MODIFIERS);
  const modeDef = MODES[mode];
  const objPool = OBJECTIVE_POOL.filter((o) => o.modes.includes(mode) && o.metric !== 'positionInv');
  const def = rng.pick(objPool);
  const value = def.values[rng.int(1, 3)];
  return {
    dateKey, seed: hashSeed(`alpha-daily-${dateKey}`),
    biome, weather, mode, difficulty, modifier, modeDef,
    objective: { id: def.id, def, value, label: def.text(value), metric: def.metric },
    scoreMultiplier: 2 + (DIFFICULTIES[difficulty].order - 2) * 0.5,
  };
}

/* ===========================================================================
 * GAME
 * ======================================================================== */

export class Game {
  constructor(canvas) {
    this.canvas = canvas;
    this.state = 'boot';           // boot|menu|loading|countdown|racing|paused|results
    this.device = new DeviceProfile();
    this.perf = new PerfMonitor();
    this.save = new SaveManager();
    this.audio = new AudioSystem();
    this.scheduler = new Scheduler(5.0);

    /* Opening graphics preset.
     *
     * A stored string is an explicit choice by the player and always wins. Only
     * when nothing has ever been chosen (null) does the device policy apply:
     * Extreme on a phone in either orientation, High on a desktop. That
     * policy deliberately overrides `device.suggestedPreset`, which scores
     * conservatively from core count and memory and can never return Extreme —
     * a modern phone in landscape is the case it under-reads most. The scored
     * suggestion remains the fallback if the policy yields nothing.
     *
     * The adaptive quality system still scales down at runtime if the frame
     * budget is missed, so an optimistic opening preset self-corrects. */
    const chosen = this.save.data.settings.graphics;
    const presetName = chosen
      || DEFAULTS.graphicsFor({
        mobile: this.device.isMobile,
        landscape: window.innerWidth >= window.innerHeight,
      })
      || this.device.suggestedPreset
      || DEFAULTS.graphics;
    /* The frame band. Desktop is held between 60 and 120 FPS at every quality
     * level: the governor sheds detail — and, once the ladder runs out, whole
     * presets — to hold the floor, and paces presentation to hold the ceiling.
     * Mobile is left unpaced: the panel is 60 Hz, and the browser's own
     * throttling serves the battery better than ours would. */
    this.quality = new AdaptiveQuality(this.perf, presetName, {
      maxFps: this.device.isMobile ? null : FRAME_BAND.max,
      presetFloor: this.device.isMobile ? 'low' : FRAME_BAND.desktopFloor,
    });
    this.quality.targetFps = FRAME_BAND.min;
    this.quality.applyOverrides(this.save.data.settings);
    this.quality.onPresetChange = (name, dir) => {
      this.render?.applyQuality();
      this.render?.resize();
      this.ui.activePreset = name;
      if (this.save.data.settings.showDebug) {
        this.ui.toast(`GRAPHICS ${dir === 'down' ? 'HELD AT' : 'RESTORED TO'} ${QUALITY_PRESETS[name].label}`);
      }
    };

    this.input = new InputManager(this.save.data.settings.bindings);
    this.ui = new UI({ audio: this.audio, save: this.save, input: this.input, device: this.device });
    // So Settings can show the running preset even when nothing was ever chosen.
    this.ui.activePreset = presetName;

    this.render = null;
    this.world = null;
    this.player = null;
    this.director = null;

    this.elapsed = 0;
    this.runTime = 0;
    this.blockedPowers = new Set();
    this.metrics = this._blankMetrics();
    this.objectives = [];
    this.objectiveIndex = 0;
    this.combo = 1;
    this.comboTimer = 0;
    this.comboSteps = 0;
    this.score = 0;
    this.escalation = 0;
    this.timeRemaining = 0;
    this.countdownValue = 0;
    this.lapCount = 0;
    this.targetCheckpoints = 0;
    this.finished = false;
    this.runConfig = null;
    this.pendingDaily = null;
    this.pendingCampaign = null;
    this.freezeTimer = 0;
    this.lastAutoSave = 0;
    this._radarBuf = { path: [], cps: [], rivals: [], enemies: [], traffic: [], obstacles: [], pod: null };
    this._accum = 0;
    this._rafId = 0;
    this._lastNotify = 0;
    this.paused = false;

    this._wireUI();
    this._wireWindow();
  }

  /* =====================================================================
   * WIN GOALS
   * ------------------------------------------------------------------
   * A mode's `goals` say what winning is, in numbers. These two methods are
   * the only place that maps a goal's `metric` onto a live value, so adding
   * a goal to a mode is a data change and nothing else.
   * ================================================================== */

  /** Live value for a goal metric, or null if this run cannot produce one. */
  _goalValue(metric) {
    const m = this.metrics;
    switch (metric) {
      case 'score':        return this.score * this.scoreMultiplier;
      case 'laps':         return this.lapCount;
      case 'phase':        return this.objectiveIndex;
      case 'rivalsLeft':   return this.director ? this.director.racers.filter((r) => r.alive).length : 0;
      case 'survivedKnockouts': return this._knockouts || 0;
      /* Position is a rank: 1 is best, so a `lte` goal on it reads "finish no
       * worse than". Falls back to 1 in modes with no grid, where any
       * position goal is trivially met and simply does not appear. */
      case 'position':     return this.director?.playerPosition ?? 1;
      default:             return m[metric] ?? 0;
    }
  }

  /**
   * The mode's goals, resolved against this frame's numbers.
   *
   * Returned every frame for the HUD checklist. `done` latches: a goal you
   * met and then fell back below — a podium place you lost, a combo that
   * broke — stays ticked, because the checklist is a record of what you have
   * achieved this run, not a live readout of what is true right now. The one
   * exception is the goal that ends the run, which is checked against the
   * live value at the moment it matters and needs no latch.
   */
  goalState() {
    const goals = this.runConfig?.mode?.goals;
    if (!goals || !goals.length) return null;
    const seen = this._goalsDone || (this._goalsDone = new Set());
    const out = [];
    for (let i = 0; i < goals.length; i++) {
      const g = goals[i];
      const value = this._goalValue(g.metric);
      const met = g.cmp === 'lte' ? value <= g.target : value >= g.target;
      /* An `lte` goal — "stay under three contacts", "finish on the podium" —
       * is not achieved until the run ends, so it cannot latch on the way
       * through. It shows as met while it is true and unticks if it stops
       * being true, which is exactly the pressure it is there to create. */
      if (met && g.cmp !== 'lte') seen.add(i);
      out.push({
        label: g.label,
        unit: g.unit,
        target: g.target,
        value,
        win: !!g.win,
        done: g.cmp === 'lte' ? met : seen.has(i),
        progress: g.cmp === 'lte'
          ? (met ? 1 : 0)
          : clamp01(g.target > 0 ? value / g.target : 0),
      });
    }
    return out;
  }

  _blankMetrics() {
    return {
      distance: 0, checkpoints: 0, rings: 0, nearMisses: 0, overtakes: 0,
      topSpeedKmh: 0, topKmh: 0, time: 0, maxCombo: 1, cleanStreak: 0, powerUses: 0,
      shortcuts: 0, highAltTime: 0, lowAltTime: 0, position: 1, collisions: 0,
      missedCheckpoints: 0, perfectCheckpoints: 0, boostTime: 0,
      // Stunt metrics: inversions, loops, air time and held drifts.
      stunts: 0, rolls: 0, loops: 0, turns: 0, drifts: 0, jumps: 0, airTime: 0,
      speedTime: 0,
      // Combat metrics, used by Pursuit, Top Speed Run and Story.
      kills: 0, hits: 0, shotsFired: 0, missiles: 0, damageTaken: 0, cleanKills: 0,
    };
  }

  /* =====================================================================
   * BOOT
   * ================================================================== */
  async boot() {
    const ui = this.ui;
    ui.showScreen('loading');

    const pipeline = new LoadPipeline((p, stage) => ui.setLoadProgress(p, stage));

    pipeline.stage(LOADING_STAGES[0], 1, async () => {
      this.render = new RenderSystem(this.canvas, this.quality, this.device);
      this.render.rig.reducedMotion = !!this.save.data.settings.reducedMotion;
      window.addEventListener('resize', () => this.handleResize());
      this.handleResize();
    });

    pipeline.stage('Generating textures', 2, async () => {
      // Warm the procedural texture cache so the first race never stutters.
      const t = this.render.textures;
      t.glow(128, 0.22); t.streak(); t.cloudPuff(256, 11); t.hexEnergy();
      t.terrainDetail(); t.rippleNormal(); t.facade(3, true); t.facade(3, false);
      await nextFrame();
    });

    // Models first: a car with a GLB must not be built procedurally and then
    // thrown away a stage later.
    pipeline.stage('Rolling out the garage', 3, async (report) => {
      await this._loadAssetManifest(report);
    });

    pipeline.stage('Preparing the grid', 3, async () => {
      // Build every car template up front — a few ms each now beats a hitch
      // when a rival first comes into view.
      for (const id of Object.keys(CARS_BY_ID)) {
        this.render.carFactory.template(CARS_BY_ID[id], 1);
        await nextFrame();
      }
      this.render.carFactory.template(CARS_BY_ID[this.save.data.selectedCar], 2);
    });

    pipeline.stage('Preparing menu venue', 3, async (report) => {
      await this._buildMenuVenue(report);
    });

    pipeline.stage('Ready', 1, async () => {
      this.audio.applySettings(this.save.data.settings);
      await nextFrame();
    });

    const seconds = await pipeline.run();
    console.info(`[Boot] ready in ${seconds.toFixed(2)}s · ${this.device.describe()} · preset ${this.quality.presetName}`);
    this.bootSeconds = seconds;

    this.start();
    if (!this.save.data.onboarded) this.ui.showScreen('onboarding');
    else this.enterMenu();
  }

  /**
   * Real modelled cars from /Assets/3d/vehicles/ (declared on the car spec)
   * plus anything the Tripo3D pipeline has written into
   * /Assets/3d/manifest.json. Every one of them is optional: a model that
   * fails to load leaves that car on its procedural body, which still drives
   * and still races, so a bad asset can never stop the game booting.
   */
  async _loadAssetManifest(report) {
    this.generatedAssets = { count: 0, entries: [] };
    let loader = null;
    const getLoader = async () => {
      if (loader) return loader;
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      loader = new GLTFLoader();
      try {
        const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js');
        const draco = new DRACOLoader();
        draco.setDecoderPath('vendor/three/addons/libs/draco/gltf/');
        loader.setDRACOLoader(draco);
      } catch (e) { /* Draco optional */ }
      return loader;
    };

    /* ---- the modelled cars shipped with the game ----------------------- */
    const modelled = CARS.filter((a) => a.model?.file);
    if (modelled.length) {
      const gl = await getLoader();
      let done = 0;
      for (const spec of modelled) {
        try {
          const gltf = await gl.loadAsync(spec.model.file);
          this.render.carFactory.registerExternal(spec.id, gltf.scene, 0);
          // The reduced mesh is what the rival grid and the pack use. It is an
          // optimisation, not a requirement — fall back to the hero mesh.
          if (spec.model.lod1) {
            try {
              const lod = await gl.loadAsync(spec.model.lod1);
              this.render.carFactory.registerExternal(spec.id, lod.scene, 1);
            } catch (e) { /* hero mesh covers every detail level */ }
          }
          this.generatedAssets.entries.push(spec.id);
          this.generatedAssets.count++;
        } catch (err) {
          console.warn(`[Assets] car "${spec.id}" failed to load, using procedural body:`, err.message);
        }
        report?.(++done / (modelled.length + 1));
        await nextFrame();
      }
    }

    /* ---- optional Tripo3D output -------------------------------------- */
    try {
      const res = await fetch('Assets/3d/manifest.json', { cache: 'no-cache' });
      if (!res.ok) return;
      const manifest = await res.json();
      const entries = (manifest.assets || []).filter(
        (a) => a.status === 'ready' && a.file && a.priority === 'critical'
          && !this.generatedAssets.entries.includes(a.id),
      );
      if (!entries.length) return;
      const gl = await getLoader();
      for (const entry of entries) {
        try {
          const gltf = await gl.loadAsync(entry.file);
          this.render.carFactory.registerExternal(entry.id, gltf.scene, 0);
          this.generatedAssets.entries.push(entry.id);
          this.generatedAssets.count++;
        } catch (err) {
          console.warn(`[Assets] "${entry.id}" failed to load, using procedural fallback:`, err.message);
        }
      }
    } catch (e) {
      // No manifest is the normal case — say nothing and use procedural bodies.
    }
  }

  /* =====================================================================
   * VENUE / WORLD SETUP
   * ================================================================== */
  /**
   * Resolve a location + weather + time-of-day triple for a run.
   *
   * Weather selection is deliberate about whose choice wins. `random` (and an
   * absent id) draws from the location's own pool, so a random Glacier Reach is
   * never a dust storm. An explicit pick is honoured even when it sits outside
   * that pool — the player asked for snow over the megacity, so they get it —
   * because the pool is a flavour guide, not a compatibility constraint. Only
   * an id that is not a real weather state falls back to the pool.
   */
  pickVenue(rng, locationId, weatherId = null, timeId = null) {
    const biome = locationId && locationId !== 'random'
      ? (BIOMES_BY_ID[locationId] || rng.pick(BIOMES))
      : rng.pick(BIOMES);
    const wanted = weatherId && weatherId !== 'random' && WEATHER[weatherId] ? weatherId : null;
    const weather = wanted || rng.pick(biome.weather);
    const w = WEATHER[weather];
    const time = timeId || w.time || rng.pick(biome.times);
    return { biome, weather, time };
  }

  async _prepareWorld(cfg, report = () => {}) {
    if (this.world) { this.world.dispose(); this.world = null; }
    this.scheduler.clear();

    this.render.setVenue(cfg.biome, cfg.weather, cfg.time);
    report(0.15);
    await nextFrame();

    this.world = new World(this.render, this.quality, {
      seed: cfg.seed,
      biome: cfg.biome,
      weather: cfg.weather,
      time: cfg.time,
      difficulty: cfg.difficulty,
      mode: cfg.mode,
    });
    this.world.onEvent = (ev) => this._onWorldEvent(ev);
    this.world.onLightning = () => {
      this.audio.play('thunder', { delay: 0.35 + Math.random() * 1.6, volume: 0.8 });
      this.render.postfx.flash(0.20, 0xdce9ff);
    };
    report(0.4);

    // Grow enough route and stream the opening chunks before the race starts.
    this.world.path.ensure(12000);
    report(0.55);
    await nextFrame();

    this.world.stream(this.scheduler, 0);
    let guard = 0;
    while (this.scheduler.pending && guard++ < 400) {
      this.scheduler.run(9);
      report(0.55 + 0.4 * (1 - this.scheduler.pending / Math.max(1, WORLD.streamAhead + 2)));
      if (guard % 3 === 0) await nextFrame();
    }
    this.world.terrainMesh.update(this.world.path.nodes[0].pos, 64);
    report(1);
  }

  async _buildMenuVenue(report = () => {}) {
    const rng = new RNG(Date.now() & 0xffffff);
    const v = this.pickVenue(rng, this.save.data.selectedLocation);
    this.menuVenue = v;
    this.ui.setLoadVenue(`${v.biome.name} · ${WEATHER[v.weather].name}`);
    await this._prepareWorld({
      ...v, seed: rng.int(0, 1e9),
      difficulty: DIFFICULTIES.elite, mode: MODES.free,
    }, report);

    // A showcase car drives the road while the menu is up.
    const spec = CARS_BY_ID[this.save.data.selectedCar];
    this.player = new Player(this.render, this.world, spec, this.save.data.settings);
    this.player.placeOnPath(600);
    this.menuFlight = { distance: 300, lateral: 0, vertical: 0, t: 0 };
  }

  /* =====================================================================
   * MENU
   * ================================================================== */
  enterMenu() {
    this.state = 'menu';
    this.finished = false;
    this.ui.setHudVisible(false);
    this.render.guide.setEnabled(false);
    this.ui.showScreen('menu');
    this.ui.refreshLoadout();
    // The MENU frames the car from behind whatever the driving default is —
    // a bonnet cam of a stationary car in a garage shows a bonnet.
    this.render.rig.setMode('chase');
    if (this.combat) { this.combat.dispose(); this.combat = null; }
    this.ui.clearCombatHud();
    this.audio.setMenuMusic();
    this.audio.stopEngine();
    this.audio.setAmbience(false);
    if (this.director) { this.director.dispose(); this.director = null; }
  }

  /** Swap the car on show behind the menu (garage preview). */
  setShowcaseCar(id) {
    const spec = CARS_BY_ID[id];
    if (!spec || !this.player || this.player.spec === spec) return;
    this.render.carFactory.template(spec, 2);
    this.player.reset(spec, this.menuFlight?.distance ?? 300);
  }

  setGarageMode(active) {
    this.garageMode = !!active;
    if (active && this.garageSpin === undefined) { this.garageSpin = -0.9; this.garageSpinVel = 0; }
  }

  spinGarage(delta) {
    this.garageSpinVel = clamp((this.garageSpinVel || 0) + delta * 6, -9, 9);
  }

  _updateMenu(dt) {
    if (!this.player || !this.world) return;
    // Drive the showcase car down the road on autopilot.
    const m = this.menuFlight;
    m.t += dt;
    m.distance += 62 * dt;
    const s = this.world.path.sample(m.distance, {});
    const lat = Math.sin(m.t * 0.24) * s.radius * 0.42;
    /* Garage inspection lifts the car clear of the deck so gates, gantries,
     * barriers and cloud puffs cannot crowd the thing you are trying to look
     * at — and far enough that the road is a ribbon in the background rather
     * than a wall behind the bodywork. */
    m.lift = damp(m.lift || 0, this.garageMode ? 26 : 0, 1.4, dt);
    const prev = _v.copy(this.player.position);
    this.player.position.copy(s.pos)
      .addScaledVector(s.right, lat)
      .addScaledVector(s.up, this.player.rideHeight + m.lift);
    /* Cinematic mode banks with the deck; garage mode holds a level, slightly
     * three-quarter presentation attitude so the body reads cleanly. */
    _v2.subVectors(this.player.position, prev);
    const heading = this.garageMode
      ? _v2.copy(s.tangent).setY(0.02).normalize()
      : (_v2.lengthSq() > 0.0001 ? _v2.normalize() : null);
    if (heading) {
      _m4.lookAt(heading, _zero, this.garageMode ? _upVec : s.up);
      _quat.setFromRotationMatrix(_m4);
      this.player.quaternion.slerp(_quat, clamp01(dt * (this.garageMode ? 2.5 : 4)));
    }
    this.player.speed = 62;
    this.player.visual.update(dt, {
      position: this.player.position, quaternion: this.player.quaternion,
      throttle: 0.6, boost: 0.10, speed01: 0.42, speed01n: 0.24, speedExtreme: 0,
      steer: 0, lean: 0, drift: 0, accel: 0.2, brake: 0,
      lateralG: Math.sin(m.t * 0.24) * -0.3, airborne: false, landing: 0,
      alive: true, gLoad: 1.1, damage01: 0,
    });

    const cam = this.render.camera;
    if (this.garageMode) {
      /* Garage inspection: a close orbit the player can drag, still moving so
       * the exhaust, the plumes and the environment stay live behind it. */
      this.garageSpinVel = damp(this.garageSpinVel || 0, 0, 2.6, dt);
      this.garageSpin = (this.garageSpin || 0) + (this.garageSpinVel + 0.22) * dt;
      const r = this.player.visual.length * 2.4;
      // Orbit in the CAR's own frame, not world space, so the presentation
      // angle stays constant as the road beneath it turns.
      const q = this.player.quaternion;
      const fwd = _v.set(0, 0, -1).applyQuaternion(q);
      const rgt = _v2.set(1, 0, 0).applyQuaternion(q);
      cam.position.copy(this.player.position)
        .addScaledVector(fwd, -Math.cos(this.garageSpin) * r)
        .addScaledVector(rgt, Math.sin(this.garageSpin) * r)
        .addScaledVector(_upVec, r * 0.30 + Math.sin(m.t * 0.4) * 0.25);
      cam.up.set(0, 1, 0);
      cam.lookAt(this.player.position);
      // A long lens keeps the car's proportions honest.
      if (cam.fov !== 34) { cam.fov = 34; cam.updateProjectionMatrix(); }
    } else {
      if (cam.fov !== 62) { cam.fov = 62; cam.updateProjectionMatrix(); }
      // Slow cinematic orbit around the showcase car, low and close enough that
      // the road, the rails and the drop off the side of them are all in frame.
      const a = m.t * 0.16;
      const dist = 14 + Math.sin(m.t * 0.11) * 3.5;
      cam.position.copy(this.player.position)
        .add(_v.set(Math.cos(a) * dist, 3.4 + Math.sin(m.t * 0.23) * 1.4, Math.sin(a) * dist));
      cam.up.set(0, 1, 0);
      cam.lookAt(this.player.position);
    }

    this.world.update(dt, this.player.position, this.elapsed);
    this.world.stream(this.scheduler, m.distance);
    /* The menu backdrop has a venue and therefore a weather, but the player
     * is not in it — set the bed's shape without switching it on. */
    this.audio.setEnvironment(WEATHER[this.world.weatherId], 0.3, this.world.biome.ceiling ? 1 : 0);
    this.audio.setAmbience(false);
  }

  /* =====================================================================
   * RUN LIFECYCLE
   * ================================================================== */
  async launchRun(overrides = {}) {
    // Loading is asynchronous and yields frames. If a second launch starts
    // while the first is still building (restart spam, or a scripted call),
    // the older one must abandon rather than finish and re-enter 'racing'
    // against a world the newer launch has already torn down.
    const token = (this._launchToken = (this._launchToken || 0) + 1);
    const superseded = () => token !== this._launchToken;
    const s = this.save.data;
    const modeId = overrides.mode || s.selectedMode || DEFAULTS.mode;
    const mode = MODES[modeId] || MODES.endless;

    /* A Story mission owns its own venue, weather, time of day and difficulty —
     * they are part of the mission, not of the player's loadout. Resolving it
     * first is what lets everything below read from it.
     *
     * The fallback matters: every path in goes through a briefing that names a
     * mission, but a story run that arrived without one would have no
     * objectives at all and no way to end, so it takes the next uncleared
     * mission rather than becoming an unwinnable sortie. */
    const story = mode.story
      ? (overrides.story
        || STORY.find((m) => m.id > (this.save.data.storyProgress || 0))
        || STORY[STORY.length - 1])
      : null;

    const diffId = story?.diff || overrides.difficulty || s.selectedDifficulty || DEFAULTS.difficulty;
    const locId = story?.biome || overrides.location || s.selectedLocation || DEFAULTS.location;
    const craftId = overrides.car || s.selectedCar || DEFAULTS.car;
    const seed = overrides.seed ?? (story ? hashSeed(`story-${story.id}`) : ((Math.random() * 1e9) | 0));

    const rng = new RNG(seed);
    const venue = this.pickVenue(rng, locId,
      story?.weather ?? overrides.weather ?? s.selectedWeather,
      story?.time ?? overrides.time);
    const difficulty = DIFFICULTIES[diffId] || DIFFICULTIES.elite;
    // CARS[0] is the fallback, not a hard-coded id: a saved car that no longer
    // exists in the garage must still launch something.
    const spec = CARS_BY_ID[craftId] || CARS[0];

    this.runConfig = {
      ...venue, seed, mode, difficulty, spec, rng,
      daily: overrides.daily || null,
      campaign: overrides.campaign || null,
      story,
      laps: overrides.laps || mode.laps || 1,
    };

    this.state = 'loading';
    this.ui.setHudVisible(false);
    this.ui.showScreen('loading');
    this.ui.setTip();
    this.ui.setLoadVenue(`${venue.biome.name} · ${WEATHER[venue.weather].name} · ${TIME_OF_DAY[venue.time].name}`);
    this.ui.setLoadProgress(0, LOADING_STAGES[1]);
    await nextFrame();

    const pipe = new LoadPipeline((p, stage) => { if (!superseded()) this.ui.setLoadProgress(p, stage); });
    pipe.stage(LOADING_STAGES[1], 5, async (report) => {
      if (superseded()) return;
      await this._prepareWorld(this.runConfig, report);
    });
    pipe.stage(LOADING_STAGES[5], 2, async () => {
      if (superseded()) return;
      this.render.carFactory.template(spec, 2);
      if (this.player) { this.player.dispose(); this.player = null; }
      this.player = new Player(this.render, this.world, spec, this.save.data.settings);
      this.player.reset(spec, 120);
      await nextFrame();
    });
    pipe.stage(LOADING_STAGES[6], 2, async () => {
      if (superseded()) return;
      if (this.director) this.director.dispose();
      this.director = new RaceDirector(this.render, this.world, this.quality, difficulty, {
        rivals: mode.hasRivals,
      });
      // Grid forms around the player's start distance, not ahead of it.
      if (mode.hasRivals) this.director.createGrid(spec, difficulty.aiCount, 120);
      // Hostiles drive the same four bodies the player can, in other liveries.
      if (this.combat) { this.combat.dispose(); this.combat = null; }
      if (mode.combat) {
        this.combat = new CombatSystem(this.render, this.world, this.audio, difficulty,
          { speedFocus: !!mode.speedFocus, pressure: this.runConfig.story?.pressure ?? 1 });
        this._enemySpecs = CARS.filter((a) => a.model);
        this.combat.spawnWave(120, this._enemySpecs);
      }
      await nextFrame();
    });
    pipe.stage(LOADING_STAGES[8], 1, async () => {
      if (superseded()) return;
      this._beginRun();
      await nextFrame();
    });
    pipe.stage(LOADING_STAGES[10], 1, async () => {
      if (superseded()) return;
      // Compile shaders before the first visible frame so nothing hitches.
      try { this.render.renderer.compile(this.render.scene, this.render.camera); } catch (e) { /* noop */ }
      await nextFrame();
    });

    await pipe.run();
    if (superseded()) return;
    this.ui.showScreen('none');
    this.ui.setHudVisible(true);
    // The racing line is drawn on the deck in every mode: there is always a
    // road, and knowing which part of it to be on is always the question.
    this.render.guide.setEnabled(this.save.data.settings.guidance !== false);
    this.ui.buildControlLegend(!!mode.combat);
    this.ui.setModeBrief(mode);
    if (!mode.combat) this.ui.clearCombatHud();
    if (this.runConfig.story) {
      this.ui.setStoryPhase(this.runConfig.story, 0, this.objectives.length);
      this.ui.setStoryHint(this.objectives[0]?.hint || '');
    } else {
      this.ui.clearStoryHud();
    }
    this.ui.setCamera(this.render.rig.mode.name);
    this._startCountdown();
  }

  _beginRun() {
    const cfg = this.runConfig;
    this.metrics = this._blankMetrics();
    /* A Story mission brings its own objectives — the phases, in order — so
     * the random draw is skipped entirely. Everything downstream (the HUD
     * card, the results screen, the credit award) reads the same shape, so
     * nothing else has to know which kind of run this is. */
    this.objectives = cfg.story
      ? cfg.story.phases.map((ph) => ({
        id: ph.id, text: ph.text, metric: ph.metric, value: ph.value,
        hint: ph.hint, complete: false, reward: 1.2,
      }))
      : cfg.daily
        ? [{ ...cfg.daily.objective, def: cfg.daily.objective.def, complete: false, reward: 2, text: cfg.daily.objective.label }]
        : rollObjectives(cfg.rng, cfg.mode, cfg.difficulty, cfg.mode.combat ? 4 : 3);
    this.objectiveIndex = 0;
    this.storyPhase = 0;
    this.storyDone = false;
    this.score = 0;
    /* Goals start unticked and knockouts uncounted on every fresh run — the
     * checklist is a record of THIS run, and a tick carried over from the last
     * one is worse than no checklist at all. */
    this._goalsDone = new Set();
    this._knockouts = 0;
    this.combo = 1;
    this.comboSteps = 0;
    this.comboTimer = 0;
    this.runTime = 0;
    this.escalation = 0;
    this.lapCount = 0;
    this.finished = false;
    this.penalty = 0;
    this.bestLap = 0;
    this.lapStart = 0;
    this.blockedPowers.clear();
    this.freezeTimer = 0;
    this.scoreMultiplier = cfg.daily ? cfg.daily.scoreMultiplier : 1;
    /* Every per-run failure timer, cleared here rather than where it is used.
     * These are countdowns to a game over: one left running from the previous
     * sortie is a run that ends for something that happened in a run the
     * player already finished. */
    this._slowT = 0;
    this._outrunT = 0;
    this._overheatWas = false;
    this._overheatCritWas = false;
    this._disengageT = 0;
    this._combatWarn = '';
    this._gearBand = undefined;
    this._burnerWas = false;
    this._loadedWas = false;
    this._bankPrev = undefined;
    this._pitchPrev = undefined;
    this._rollAcc = 0;
    this._pitchAcc = 0;
    /* Elimination: the knockout clock and the field it is eating through. */
    this._elimTimer = cfg.mode.eliminationInterval || 0;
    this._eliminated = 0;

    // Mode-specific setup.
    const m = cfg.mode;
    this.timeRemaining = m.hasTimer ? m.startTime : 0;
    this.targetCheckpoints = (m.hasLaps ? cfg.laps : 0) * 18;

    if (cfg.daily) cfg.daily.modifier.apply(this);

    this.player.settings = this.save.data.settings;
    this.player.powers.cooldownScale = this.player.ability === 'tuning' ? 0.85 : 1;
    /* The game's default view, whatever CAM_MODES says that is — hard-coding
     * 'chase' here is what quietly overrode the default and left the camera
     * setting looking like it did nothing. */
    this.render.rig.setDefaultMode();
    this.render.rig.reducedMotion = !!this.save.data.settings.reducedMotion;
    this.render.rig.setUserZoom(this.save.data.settings.cameraZoom ?? 1);
    this.ui.setZoom(this.render.rig.zoomPercent, CAM_ZOOM_MIN * 100, CAM_ZOOM_MAX * 100);
    this.render.rig.reset();
    /* Place the rig NOW, not on the first countdown frame.
     *
     * `tick` does not drive the camera while the state is 'loading', so
     * without this the rig sits wherever the menu left it — and the menu's
     * garage preview leaves it two car lengths off the nose on a 34° long
     * lens. The loading screen then lifts on a car that fills the frame from a
     * corner, and it slides into place during the countdown. Snapping it here,
     * against the position `player.reset` has already put the car at, means
     * the first frame the player ever sees is the correct one. */
    this.render.rig.update(0, this.player, {
      speed01: 0, boost: 0, turbulence: 0, distanceScale: CAM_COUNTDOWN_SCALE,
    });

    this.audio.igniteEngine();
    this.audio.setAmbience(true);
    this.audio.setMusic(
      cfg.campaign?.boss ? 'boss' : (m.id === 'survival' ? 'survival' : m.id === 'timeattack' ? 'timeattack' : m.id === 'free' ? 'free' : 'race'),
      0.4,
    );

    const st = this.save.data.stats;
    st.biomesVisited[cfg.biome.id] = (st.biomesVisited[cfg.biome.id] || 0) + 1;
    st.modeRuns[m.id] = (st.modeRuns[m.id] || 0) + 1;
    this.save.persist();
  }

  _startCountdown() {
    const m = this.runConfig.mode;
    if (m.id === 'free') { this.state = 'racing'; this.ui.banner('FREE ROAM', this.runConfig.biome.name); return; }
    this.state = 'countdown';
    this.countdownValue = 3.99;
    const cfg = this.runConfig;
    this.ui.banner(cfg.biome.name,
      `${WEATHER[cfg.weather].name} · ${TIME_OF_DAY[cfg.time].name} · ${cfg.difficulty.name}`);
  }

  _updateCountdown(dt) {
    if (!this.world || !this.player) return;
    const prev = Math.ceil(this.countdownValue);
    this.countdownValue -= dt;
    const now = Math.ceil(this.countdownValue);
    if (now !== prev) {
      if (now === 3) { this.ui.countdown('3'); this.audio.play('countdown'); }
      else if (now === 2) { this.ui.countdown('2'); this.audio.play('countdown'); }
      else if (now === 1) { this.ui.countdown('1'); this.audio.play('countdown'); }
      else if (now <= 0) {
        this.ui.countdown('GO', true);
        this.audio.play('go');
        this.state = 'racing';
        this.lapStart = 0;
      }
    }
    /* The world keeps living during the countdown; the car is held on the
     * line with the engine blipping against the limiter, which is the one
     * thing a grid start has that a rolling start does not. */
    this.world.update(dt, this.player.position, this.elapsed);
    this.player.visual.update(dt, {
      position: this.player.position, quaternion: this.player.quaternion,
      throttle: 0.5 + Math.sin(this.elapsed * 9) * 0.3, boost: 0, speed01: 0.1,
      speed01n: 0, speedExtreme: 0, steer: 0, lean: 0, drift: 0,
      accel: 0, brake: 0, lateralG: 0, airborne: false, landing: 0,
      alive: true, gLoad: 1, damage01: 0,
    });
    this.audio.updateEngine({
      speed01: 0, throttle: 0.5 + Math.sin(this.elapsed * 9) * 0.3,
      boost: 0, turbo: 0, accel: 0, damage01: 0, altitude01: 0, drift: 0, airborne: 0,
    });
    this.render.rig.update(dt, { position: this.player.position, quaternion: this.player.quaternion }, {
      speed01: 0, boost: 0, turbulence: 0, distanceScale: CAM_COUNTDOWN_SCALE,
    });
  }

  /* =====================================================================
   * RACE TICK
   * ================================================================== */
  _updateRace(dt) {
    const cfg = this.runConfig;
    const player = this.player;
    const world = this.world;
    // Backstop: a torn-down world must never reach the simulation.
    if (!cfg || !player || !world) return;
    this.runTime += dt;
    this.metrics.time = this.runTime;

    /* --- escalation ------------------------------------------------- */
    if (cfg.mode.escalates) {
      const rate = cfg.mode.id === 'survival' ? 1 / 45 : 1 / 75;
      this.escalation = this.runTime * rate;
      this.director?.traffic.setDensity(1 + Math.min(1.6, this.escalation * 0.35));
    }

    /* --- input -------------------------------------------------------- */
    this.input.sensitivity = this.save.data.settings.steerSensitivity ?? 1;
    const raw = this.input.sample();
    // Kept for the combat pass, which runs after the driving model.
    this._rawInput = raw;
    // Blocked powers (daily modifiers) are filtered before the player sees them.
    if (this.blockedPowers.size) {
      for (let i = 0; i < 5; i++) if (raw.powers[i] && this.blockedPowers.has(POWERS[i].id)) {
        raw.powers[i] = false;
        this.audio.play('powerBlocked');
        this.ui.notify('POWER LOCKED', 'bad');
      }
    }

    /* --- simulation ---------------------------------------------------- */
    player.update(dt, raw, world, cfg.difficulty);
    // Drift Trim reads as the road slowing down around you.
    const timeScale = player.maneuverActive ? 0.42 : 1;
    if (this.director) this.director.update(dt, player, timeScale);
    world.update(dt * timeScale, player.position, this.elapsed);
    world.stream(this.scheduler, player.distanceAlong);

    /* --- hazards -------------------------------------------------------- */
    this._updateHazard(dt, player, world);
    if (this._updateOverheat(dt, player)) return;

    /* --- stunts ---------------------------------------------------------
     * Inversions, loops and flat-out corners are scored in every mode, not
     * just the combat ones: a rollercoaster road that only paid out for
     * driving upside down when somebody was shooting at you would be a strange
     * rollercoaster. */
    if (!this.combat) this._trackStunts(dt, player);

    /* --- combat --------------------------------------------------------- */
    if (this.combat) this._updateCombat(dt, player, cfg);

    /* --- events -------------------------------------------------------- */
    this._processEvents(player.drainEvents(), dt);
    if (this.director) this._processEvents(this.director.drainEvents(), dt);
    if (this.combat) this._processCombatEvents(this.combat.drainEvents(), player);

    /* --- combo --------------------------------------------------------- */
    if (this.comboTimer > 0) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) { this.combo = 1; this.comboSteps = 0; }
    }

    /* --- passive scoring ------------------------------------------------ */
    this.metrics.distance = player.distanceTravelled;
    this.metrics.topSpeedKmh = Math.max(this.metrics.topSpeedKmh, player.speedKmh);
    this.metrics.topKmh = Math.max(this.metrics.topKmh, player.kmh);
    if (player.speed > player.topSpeed * 0.9) this.score += SCORE.speedBonusPerSec * dt * this.combo;
    if (player.boosting) this.metrics.boostTime += dt;
    if (player.altitude > 1500) this.metrics.highAltTime += dt;
    if (player.agl < 300) this.metrics.lowAltTime += dt;
    if (player.airborne) { this.metrics.airTime += dt; this.score += SCORE.airPerSec * dt * this.combo; }
    if (player.kmh > 300) {
      this.metrics.speedTime += dt;
      this.score += SCORE.speedHoldPerSec * dt * this.combo;
    }
    this._distanceScoreAcc = (this._distanceScoreAcc || 0) + player.speed * dt;
    while (this._distanceScoreAcc > 1000) {
      this._distanceScoreAcc -= 1000;
      this.score += SCORE.distancePerKm * this.combo;
    }

    /* --- timers --------------------------------------------------------- */
    if (cfg.mode.hasTimer) {
      this.timeRemaining -= dt;
      if (this.timeRemaining <= 0) {
        if (cfg.mode.elimination) { if (this._eliminate()) return; }
        else { this.endRun('TIME EXPIRED', false); return; }
      }
    }

    /* --- objectives ------------------------------------------------------ */
    this.metrics.position = this.director?.playerPosition ?? 1;
    if (cfg.story) { if (this._updateStory(dt, cfg)) return; }
    else {
      for (const o of this.objectives) {
        if (o.complete) continue;
        if (objectiveProgress(o, this.metrics) >= 1) {
          o.complete = true;
          this.score += 1200 * o.reward * this.combo;
          this.audio.play('objective');
          this.ui.notify('OBJECTIVE COMPLETE', 'good');
          this.ui.banner('OBJECTIVE COMPLETE', o.text);
        }
      }
    }

    /* --- failure conditions ---------------------------------------------- */
    if (!player.alive) {
      if (cfg.mode.failOnDamage === false) {
        // Free Roam has no failure state — put the car back on the road.
        this._respawnTimer = (this._respawnTimer || 0) + dt;
        if (this._respawnTimer > 1.1) {
          this._respawnTimer = 0;
          player.reset(null, Math.max(0, player.distanceAlong - 120));
          player.visual.setVisible(true);
          this.ui.notify('CAR RECOVERED', 'good');
        }
      } else {
        // Straight to the results screen — the wreck has already played.
        this.endRun(player.fell ? 'BROKE UP IN MID-AIR' : 'CAR DESTROYED', false);
        return;
      }
    }
    if (cfg.mode.hasLaps && this.metrics.checkpoints >= this.targetCheckpoints && !this.finished) {
      this.finished = true;
      this.endRun('RACE COMPLETE', true);
      return;
    }
    if (cfg.mode.combat && this._checkCombatFailure(dt, player, cfg)) return;

    /* --- camera + audio --------------------------------------------------- */
    // Guidance chevrons down the corridor ahead.
    this.render.guide.update(dt, world.path, player.distanceAlong, player.corridorOut);
    this.render.rig.sensitivity = this.save.data.settings.cameraSensitivity ?? 1;
    // The cockpit view means exactly that: the car itself is not drawn.
    player.visual.setBodyVisible(!this.render.rig.hidesCar);
    // Pushed every frame rather than only on the key, so the chip is right
    // however the camera changed — key, touch button or code.
    this.ui.setCamera(this.render.rig.mode.name);
    this.render.rig.update(dt, player, {
      speed01: player.speed01,
      boost: player.boostBlend,
      turbulence: world.turbulence,
      /* Hard gate: nothing shakes the camera at or above 400 km/h. */
      shakeAllowed: player.shakeAllowed,
      lateral: clamp(player.smoothControls.steer, -1, 1),
      pitchRate: clamp(player.vertVel / 16, -1, 1),
      speedZoom: player.speed01n,
      speedExtreme: player.speedExtreme,
      lagScale: 1 / clamp(this.save.data.settings.cameraSensitivity ?? 1, 0.5, 1.8),
    });

    // Nitrous has an audible open and an audible cut: the bottle opening is a
    // solenoid-and-gear event, not just a volume change.
    const burnerOn = player.boosting || player.turboActive;
    if (burnerOn !== this._burnerWas) {
      if (burnerOn) {
        // Both stages at once is the loudest single moment in the game, and
        // it is louder than either one on its own — which is the whole point
        // of a combination that is the only way to the top of the envelope.
        const both = player.boosting && player.turboActive ? 1 : 0;
        this.audio.play('boost', { volume: 0.95 + both * 0.05 });
        this.audio.play('nitrousOpen', { volume: 1.0 + both * 0.25 });
        this.audio.play('gearShift', { volume: 0.95 });
      } else this.audio.play('boostOut', { volume: 0.9 });
      this._burnerWas = burnerOn;
    }
    /* --- the wastegate ------------------------------------------------------
     * Lifting off a loaded turbo dumps the charge through a valve, and that
     * chirp is the most recognisable noise a boosted car makes. It is keyed to
     * the turbo's own state rather than to the throttle alone, so it only ever
     * fires when there was genuinely boost there to dump — and it latches, so
     * feathering the throttle at part load does not machine-gun it. */
    if (this._loadedWas && player.throttle < 0.25) {
      this.audio.play('blowOff', { step: clamp01(player.speed01), volume: 0.85 });
      this._loadedWas = false;
    } else if (player.throttle > 0.6
      && (player.turboBlend > 0.35 || player.boostBlend > 0.35)) {
      this._loadedWas = true;
    }

    // Tyre squeal while the tyres are genuinely past the limit.
    if (player.drift > 0.32 && !player.airborne) {
      this.audio.play('tyreSqueal', { volume: clamp01((player.drift - 0.3) * 1.6) * 0.8 });
    }

    /* --- shifts -----------------------------------------------------------
     * The gearbox says when, so this no longer has to guess from speed. An
     * upshift is the only one that gets a bang; the box downshifts on the
     * overrun constantly and banging one every time would be a metronome. */
    if (player.vehicle?.justShifted) {
      const step = clamp01((player.vehicle.gear - 1) / 6);
      this.audio.play('gearShift', { volume: 0.58 + step * 0.42, step });
    }

    const gears = gearState(player);
    this.audio.updateEngine({
      speed01: player.speed01,
      throttle: player.throttle,
      boost: player.boostBlend,
      turbo: player.turboBlend,
      accel: player.accel01,
      damage01: player.damage01,
      rpm: gears.rpm,
      gear: gears.gear,
      drift: player.drift,
      airborne: player.airborne ? 1 : 0,
      // The brakes make their own noise, and lock-up is the part that matters.
      brake: player.smoothControls?.brake ?? 0,
      lockUp: player.vehicle?.lockUp ?? 0,
      /* Driven wheels turning faster than the road. The vehicle model already
       * knows this — it is what limits the tractive force — and it is the one
       * piece of feedback that tells a driver the throttle is being wasted
       * rather than used. */
      wheelSpin: player.vehicle?.wheelSpin ?? 0,
    });
    this.audio.setEnvironment(WEATHER[world.weatherId], player.speed01, world.biome.ceiling ? 1 : 0);
    const intensity = clamp01(0.30 + player.speed01 * 0.42 + (1 - player.health / player.maxHealth) * 0.30
      + this.escalation * 0.2 + (this.metrics.position <= 2 ? 0.1 : 0));
    this.audio.setMusicIntensity(intensity);

    // Speed streaks in 3D as well as in post.
    this.render.vfx.setSpeedStreaks(
      clamp01((player.speed01 - 0.45) * 1.8) * (this.save.data.settings.motionBlur ? 1 : 0.4),
      player.velocity,
    );
  }

  /* =====================================================================
   * COLLISION WARNING
   * ------------------------------------------------------------------
   * One warning: whatever is on the deck ahead of the car, on the line it is
   * actually taking rather than the one it is pointed down.
   * Both are reported with the distance to impact, because "there is
   * something ahead" is not actionable and "something ahead in 1.4 km" is.
   *
   * The scan is throttled rather than run every frame: it is a broadphase
   * sweep over thousands of colliders, the answer barely changes in 80 ms,
   * and the reported distance is extrapolated between scans from the
   * car's own speed so the readout still counts down smoothly.
   * ================================================================== */
  _updateHazard(dt, player, world) {
    this._hazardScan = (this._hazardScan || 0) - dt;
    /* Six seconds of road, with a floor generous enough that the warning is
     * still useful at a crawl. At 500 km/h this is an 830 m scan, which is
     * roughly as far down a rollercoaster deck as anyone can see anyway. */
    const look = clamp(player.speed * 6, 120, 900);

    if (this._hazardScan <= 0) {
      this._hazardScan = 0.08;
      const hit = world.forwardHazard(player.position, player.forward, look,
        player.visual.span * 0.6 + 1.5);
      let dist = hit ? hit.distance : Infinity;
      let kind = hit ? (hit.collider.type || 'obstacle') : null;
      this._hazardDist = dist;
      this._hazardKind = kind;
    } else if (this._hazardDist < Infinity) {
      // Close the gap between scans at the rate we are actually approaching.
      this._hazardDist -= player.speed * dt;
    }

    const d = this._hazardDist ?? Infinity;
    const active = d < look && d > 0;
    // Severity is time-to-impact, not distance: 200 m is nothing at 60 km/h
    // and is a second and a half at 500.
    const tti = active ? d / Math.max(1, player.speed) : Infinity;
    this._hazardTTI = tti;

    if (active) {
      const label = HAZARD_LABEL[this._hazardKind] || 'OBSTACLE';
      this._hazardText = `HAZARD AHEAD · ${label} · ${Math.round(d)} M`;
      this._hazardLevel = tti < 1.2 ? 2 : tti < 2.6 ? 1 : 0;
      // The tone tightens as the impact closes, which is the part that makes it
      // register as urgent without anyone having to read the number.
      this._hazardBeep = (this._hazardBeep || 0) - dt;
      if (this._hazardBeep <= 0) {
        this._hazardBeep = clamp(tti * 0.32, 0.11, 0.85);
        this.audio.play('collisionWarn', {
          volume: this._hazardLevel === 2 ? 1 : this._hazardLevel === 1 ? 0.8 : 0.55,
          pitch: this._hazardLevel,
        });
      }
    } else {
      this._hazardText = '';
      this._hazardLevel = 0;
      this._hazardBeep = 0;
    }
  }

  /* =====================================================================
   * STORY MODE
   * ================================================================== */

  /**
   * Advance the mission one phase at a time.
   *
   * Every other mode holds a handful of objectives that all tick at once and
   * are done whenever they are done. A mission is a SEQUENCE: the phase that
   * is live is the only one that counts, clearing it announces the next one,
   * and clearing the last one clears the mission. That ordering is the whole
   * difference between a list of targets and a sortie with a shape.
   *
   * Phase goals are cumulative against the run's own metrics, so the HUD can
   * show one honest bar and the player never has to hold a running total in
   * their head.
   *
   * @returns true once the run has ended, so the caller stops the frame.
   */
  _updateStory(dt, cfg) {
    if (this.storyDone) return false;
    const phase = this.objectives[this.storyPhase];
    if (!phase) return false;
    this.ui.setStoryPhase(cfg.story, this.storyPhase, this.objectives.length);
    if (objectiveProgress(phase, this.metrics) < 1) return false;

    phase.complete = true;
    this.score += 2400 * phase.reward * this.combo;
    this.audio.play('objective');
    this.storyPhase++;

    const next = this.objectives[this.storyPhase];
    if (next) {
      this.ui.notify(`PHASE ${phase.id} COMPLETE`, 'good');
      this.ui.banner(`PHASE ${this.storyPhase + 1} OF ${this.objectives.length}`, next.text);
      this.ui.setStoryHint(next.hint || '');
      return false;
    }

    // Last phase cleared: the mission is over and it is a win.
    this.storyDone = true;
    this.ui.setStoryHint('');
    this.audio.play('unlock');
    this.ui.banner('MISSION COMPLETE', cfg.story.name);
    this.endRun('MISSION COMPLETE', true);
    return true;
  }

  /**
   * Thermal limit. Above the Mach 24 redline the engine is on a one-minute
   * clock: warn, count it down, and when it runs out take the car apart.
   * The warning fires the moment you cross the redline, six Mach below the
   * ceiling, so there is a whole band of the envelope where the car is
   * loud, hot and legal before anything is actually at stake. Backing off
   * cools it, but at less than half the rate it heated, so the redline is a
   * budget spent across the whole run rather than a line you can hop over.
   *
   * @returns true once the run has ended, so the caller stops the frame.
   */
  _updateOverheat(dt, player) {
    const heat = player.updateHeat(dt);
    const over = player.kmh > SPEED.redline;
    const left = player.heatSecondsLeft;

    if (heat >= 1) {
      // The engine lets go: a real explosion, then the run is over.
      this.render.vfx.explode(player.position, 12, 0xffb063);
      this.render.postfx.flash(0.85, 0xffc890);
      this.render.rig.addShake(1.6, 20);
      this.audio.play('explosion', { volume: 1 });
      player.destroy('overheat');
      this._overheatText = '';
      this.endRun('ENGINE OVERHEAT', false);
      return true;
    }

    if (over) {
      /* Tiers are FRACTIONS of the budget, not absolute seconds: a warning
       * that starts at maximum is a warning with no information in it. */
      const critical = heat > 0.55;
      this._overheatText = critical
        ? `SLOW DOWN · ENGINE CRITICAL · ${Math.ceil(left)}s`
        : `ENGINE OVERHEAT · ${Math.round(player.kmh)} KM/H · ${Math.ceil(left)}s`;
      this._overheatLevel = critical ? 2 : 1;
      // Two alert tiers: the standard overheat two-tone, and a faster, higher
      // one once the engine is past halfway through its budget.
      this.audio.play(critical ? 'overheatCritical' : 'overheat', { volume: 0.9 });
      if (!this._overheatWas) {
        this.ui.banner('ENGINE OVERHEAT', `DROP BELOW ${SPEED.redline} KM/H — ${SPEED.overheatTime}s`);
        this.ui.notify('OFF THE THROTTLE', 'bad', `${SPEED.redline} KM/H`);
        this._overheatWas = true;
      }
      /* A second, unmistakable call once past halfway. The first banner is
       * easy to drive through without registering; this one names the brake,
       * because at 470 km/h easing the throttle is not enough to get under the
       * redline before the budget runs out. */
      if (critical && !this._overheatCritWas) {
        this.ui.banner('ENGINE CRITICAL', 'BRAKE NOW — S — OR LOSE THE CAR');
        this.ui.notify('THE CAR WILL BE DESTROYED', 'bad', `${Math.ceil(left)}s`);
        this.audio.play('alert', { volume: 1 });
        this.render.postfx.flash(0.30, 0xff7a2a);
        this._overheatCritWas = true;
      }
    } else {
      // Still shows while the engine is cooling, so the driver can see the
      // budget coming back rather than guessing.
      this._overheatText = heat > 0.02
        ? `ENGINE COOLING · ${Math.round((1 - heat) * 100)}%` : '';
      this._overheatLevel = 0;
      this._overheatWas = false;
      this._overheatCritWas = false;
    }
    this._heat01 = heat;
    return false;
  }

  /* =====================================================================
   * COMBAT
   * ================================================================== */

  /**
   * One combat frame: weapon input, the pack, reinforcement waves and the
   * stunt tracker that the Top Speed Run scores its mandatory objectives from.
   */
  _updateCombat(dt, player, cfg) {
    const c = this.combat;
    const raw = this._rawInput || {};

    if (raw.cycleGun) {
      const w = c.cycleGun();
      this.audio.ui('click');
      this.ui.notify(`${w.name.toUpperCase()}`);
    }
    if (raw.cycleWeapon) {
      const w = c.cycleWeapon();
      this.audio.ui('click');
      this.ui.notify(`${w.name.toUpperCase()} SELECTED`);
    }
    // A dedicated weapon key selects AND launches in one press.
    if (raw.weapon) {
      const w = c.selectWeapon(raw.weapon);
      if (w) { this.ui.notify(`${w.name.toUpperCase()}`); raw.heavy = true; }
    }
    if (raw.cycleTarget) {
      const t = c.cycleTarget(player);
      this.audio.ui(t ? 'select' : 'error');
    }

    c.update(dt, player, { gun: raw.gun, heavy: raw.heavy });

    /* --- reinforcements --------------------------------------------------
     * A wave arrives on a timer, and immediately if the sky has been cleared —
     * the mode is endless, so it must never go quiet. Between waves `topUp`
     * holds the pack at its floor as kills come in, so the road is
     * always at strength rather than emptying out until the next wave lands. */
    c.waveTimer -= dt;
    const live = c.enemies.filter((e) => e.alive).length;
    if (c.waveTimer <= 0 || live === 0) {
      // The interval tightens as the fight escalates.
      c.waveTimer = Math.max(9, COMBAT.waveInterval - this.runTime / 22);
      c.spawnWave(player.distanceAlong, this._enemySpecs);
      this.ui.banner(`WAVE ${c.wave}`, `${live === 0 ? 'AIRSPACE CLEAR — ' : ''}HOSTILES INBOUND`);
      this.audio.play('alert', { volume: 0.8 });
      // Reinforcements arriving means you are in the fight again.
      this._disengageT = 0;
      this._combatWarn = '';
    } else {
      c.topUp(dt, player.distanceAlong, this._enemySpecs);
    }

    this._trackStunts(dt, player);
    this._updateCombatHud(player);
  }

  /**
  /**
   * Watch what the car and the road are actually doing and bank the stunts.
   *
   * INVERSIONS are counted from the DECK, not from the driver: the road rolls
   * through a corkscrew and the car goes with it, so integrating the deck's
   * own bank angle through a full turn is what a completed inversion is. A key
   * press has nothing to do with it.
   *
   * LOOPS are counted the same way off the vertical: the loop segment builds a
   * genuine circle and coming out the far side of it is a loop cleared.
   *
   * AIR TIME banks on landing rather than while airborne, so an inversion the
   * player does not survive is an inversion they do not get paid for. Held
   * DRIFTS come in as events from the driving model for the same reason.
   */
  _trackStunts(dt, player) {
    const m = this.metrics;
    const node = this.world?.path?.nodes?.[player.pathHint || 0];

    // --- inversion: integrate the deck's bank, count a turn every 2π --------
    const bank = node ? node.bank : 0;
    if (this._bankPrev === undefined) this._bankPrev = bank;
    let dBank = bank - this._bankPrev;
    // Unwrap: a corkscrew crosses ±π and a raw difference would read as a jump.
    if (dBank > Math.PI) dBank -= TAU;
    if (dBank < -Math.PI) dBank += TAU;
    this._bankPrev = bank;
    this._rollAcc = (this._rollAcc || 0) + dBank;
    while (Math.abs(this._rollAcc) >= TAU) {
      this._rollAcc -= Math.sign(this._rollAcc) * TAU;
      m.rolls++; m.stunts++;
      this.score += SCORE.inversion * this.combo;
      this._bumpCombo(1.4);
      this.audio.play('stuntBank', { volume: 0.6 });
      this.ui.notify('INVERSION', 'good');
    }

    // --- loop: integrate the deck's pitch the same way ----------------------
    const pitch = node ? Math.asin(clamp(node.tangent.y, -1, 1)) : 0;
    if (this._pitchPrev === undefined) this._pitchPrev = pitch;
    let dPitch = pitch - this._pitchPrev;
    if (dPitch > Math.PI) dPitch -= TAU;
    if (dPitch < -Math.PI) dPitch += TAU;
    this._pitchPrev = pitch;
    // A loop segment is the only thing that can produce a full revolution here.
    this._pitchAcc = (this._pitchAcc || 0) + (node?.inLoop ? dPitch : 0);
    if (node && !node.inLoop) this._pitchAcc *= Math.max(0, 1 - dt * 3);
    while (Math.abs(this._pitchAcc) >= TAU * 0.92) {
      this._pitchAcc = 0;
      m.loops++; m.stunts++;
      this.score += SCORE.loopClear * this.combo;
      this._bumpCombo(1.8);
      this.audio.play('stuntBank', { volume: 0.85 });
      this.ui.notify('LOOP CLEARED', 'good');
    }

    // --- flat-out through a corner: taken at speed, without lifting ----------
    if (Math.abs(player.lateralG || 0) > 2.2 && player.throttle > 0.85) {
      this._hardTurnT = (this._hardTurnT || 0) + dt;
      if (this._hardTurnT > 0.8 && !this._hardTurnCounted) {
        this._hardTurnCounted = true;
        m.turns++; m.stunts++;
        this.score += SCORE.driftBank * 0.6 * this.combo;
      }
    } else { this._hardTurnT = 0; this._hardTurnCounted = false; }

    /* Chassis shake. Past `shakeKmh` the car starts to complain, and the
     * amplitude is at its maximum by `shakeCapKmh` — 420 — and STAYS there
     * however much faster you go. What keeps climbing above 420 is the
     * frequency: the tremble tightens into a buzz, which is what running out
     * of downforce actually feels like, and it does it without taking the
     * road off the screen. Squared, so the onset is gentle.
     *
     * Held, not added. addShake accumulates and decays, so feeding a
     * continuous buffet through it pinned the rig at its clamp within a
     * second and left the picture shaking as hard as it possibly could from
     * 400 km/h upwards. holdShake asserts a level instead, so what you see is
     * this number and no more. */
    /* NITROUS ALL BUT SWITCHES THE SHAKE OFF — down to 5% of it.
     *
     * Nitrous is the one moment in a run where the picture most needs to stay
     * readable: the car is gaining speed fastest, the corner is arriving
     * soonest, and the driver is committed. Shaking the camera then does not
     * add to the sensation, it takes the road away at the exact moment the
     * road is the only thing that matters. The shove is carried by the lens
     * and the blur instead — the FOV opens, the dolly rushes in, the smear
     * deepens — and none of those cost you sight of where you are going. */
    const buffet = player.shakeIntensity;
    if (buffet > 0) {
      /* Read the spool states, not `boostBlend`. boostBlend is a weighted mix
       * (burner 0.7 + turbo 0.3), so nitrous held wide open only ever gets it
       * to 0.7 — which left a quarter of the buffet still on screen instead of
       * the twentieth asked for. Either stage at full spool is "boosting", so
       * take the larger of the two and the calm lands where it says it does. */
      const spool = Math.max(player.burner || 0, player.turboBlend || 0);
      const nitrousCalm = lerp(1, 0.05, clamp01(spool / 0.9));
      this.render.rig.holdShake(SPEED.shakeAmount * buffet * buffet * nitrousCalm,
        26 + player.speedExtreme * 22);
    }
  }
  /** Target boxes, lock state and enemy speed labels. */
  _updateCombatHud(player) {
    const c = this.combat;
    const cam = this.render.camera;
    const boxes = [];
    for (const e of c.liveEnemies()) {
      _v.copy(e.position3);
      const dist = _v.distanceTo(player.position);
      if (dist > 1800) continue;
      _v.project(cam);
      // Off-screen targets must be dropped, not clamped: projecting a point
      // behind or beside the camera still yields coordinates, and drawing them
      // piles every out-of-view hostile into the corners of the HUD.
      if (_v.z > 1) continue;
      // Kept a little inside the frame so a bracket never lands on top of the
      // HUD furniture in the corners.
      if (_v.x < -0.93 || _v.x > 0.93 || _v.y < -0.90 || _v.y > 0.90) continue;
      const kmh = SPEED.of(e.speed);
      boxes.push({
        x: (_v.x * 0.5 + 0.5) * 100,
        y: (-_v.y * 0.5 + 0.5) * 100,
        dist,
        locked: e === c.lockTarget && c.locked,
        tracking: e === c.lockTarget && !c.locked,
        health: clamp01(e.health / e.maxHealth),
        kmh: Math.round(kmh),
        
        color: e.livery,
        // Stable per-sortie callsign, so the bracket over a fighter names the
        // same car for as long as it is alive.
        label: e.callsign,
      });
    }

    /* Distance labels for the player's rounds in flight. One per rocket, drawn
     * above it, counting down the gap to the target — the player watches the
     * shot close rather than guessing whether it will reach. */
    const missiles = [];
    for (const m of c.liveMissiles()) {
      if (m.range == null) continue;
      _v.copy(m.pos).project(cam);
      if (_v.z > 1) continue;
      if (_v.x < -0.95 || _v.x > 0.95 || _v.y < -0.95 || _v.y > 0.95) continue;
      missiles.push({
        x: (_v.x * 0.5 + 0.5) * 100,
        y: (-_v.y * 0.5 + 0.5) * 100,
        km: (m.range / 1000).toFixed(m.range < 1000 ? 2 : 1),
        near: m.range < 600,
        color: m.color,
      });
    }
    // Which weapon each key arms, and which one is live right now.
    const binds = this.save.data.settings.bindings || {};
    const rack = HEAVY_ORDER.map((id) => {
      const w = WEAPONS_BY_ID[id];
      const action = HEAVY_KEY_ACTION[id];
      const code = (binds[action] || DEFAULT_BINDINGS[action] || [])[0];
      return { id, name: w.name, short: w.short, key: prettyKeyCap(code), armed: c.heavyWeapon.id === id };
    });
    // The gun rack has no per-weapon keys — the whole set cycles on one — so
    // the armed one is marked and the rest just show what is in the belt.
    const gunRack = GUN_ORDER.map((id) => {
      const w = WEAPONS_BY_ID[id];
      return { id, name: w.name, short: w.short, armed: c.gunWeapon.id === id };
    });

    const range = c.targetRange(player);
    this.ui.updateCombatHud({
      boxes,
      missiles,
      rack,
      gunRack,
      gun: c.gunWeapon,
      weapon: c.heavyWeapon,
      ready: c.heavyCooldown <= 0,
      reload: c.heavyWeapon.cooldown > 0 ? 1 - clamp01(c.heavyCooldown / c.heavyWeapon.cooldown) : 1,
      lock: c.lockProgress,
      locked: c.locked,
      targetName: c.lockTarget?.callsign || c.lockTarget?.name || '',
      /* The range to the locked target and whether the armed weapon can
       * actually reach it — the same test the launch gate applies, so the HUD
       * can never promise a shot the weapon will refuse. */
      targetRange: range,
      targetKm: range != null ? (range / 1000).toFixed(1) : null,
      inRange: c.targetInRange(player),
      weaponRangeKm: c.heavyWeapon.range ? (c.heavyWeapon.range / 1000).toFixed(0) : null,
      hostiles: c.enemies.filter((e) => e.alive).length,
      wave: c.wave,
      kills: this.metrics.kills,
    });
    // Top centre, outside the closable weapons panel.
    this.ui.setHostileCount(c.enemies.filter((e) => e.alive).length, c.armTimer);
  }

  /**
   * The mode-specific ways a combat sortie ends, matching the game-over list
   * shown on the main menu and the HUD. Returns true once the run is over.
   */
  _checkCombatFailure(dt, player, cfg) {
    if (cfg.mode.speedFocus) {
      // Top Speed Run: you have to keep the speed up, and stay with the pack.
      let slow = false;
      if (player.kmh < 80) {
        slow = true;
        this._slowT = (this._slowT || 0) + dt;
        this._combatWarn = `SPEED CRITICAL · ${Math.max(0, 12 - this._slowT).toFixed(0)}s`;
        if (this._slowT > 12) { this.endRun('SPEED LOST', false); return true; }
      } else { this._slowT = 0; this._combatWarn = ''; }

      /* --- being out-run ---------------------------------------------------
       * The pack SPAWNS one to two kilometres up the road — that is the
       * premise of the mode, you are chasing it — so this rule cannot simply
       * ask whether anyone is in front, or it would fail on its first frame
       * every time with the player still on the line.
       *
       * Three things fix it, and all three are needed. The gap is DERIVED from
       * the spawn envelope, so it is always clear of where the game itself
       * puts them. It does not arm until the player has had `outrunGrace` to
       * accelerate out of the opening. And it is SUSTAINED — falling behind is
       * a countdown you can drive your way out of, with the warning clearing
       * at a tighter gap than it starts at so it cannot strobe at the edge.
       * ------------------------------------------------------------------ */
      const lead = this.combat?.liveEnemies()
        .reduce((m, e) => Math.max(m, e.distanceAlong), -Infinity) ?? -Infinity;
      const gap = isFinite(lead) ? lead - player.distanceAlong : 0;
      const armed = this.runTime > COMBAT.outrunGrace;
      const losing = (this._outrunT || 0) > 0;
      const behind = gap > COMBAT.outrunGap * (losing ? COMBAT.outrunClear : 1);
      if (armed && behind) {
        this._outrunT = (this._outrunT || 0) + dt;
        const left = Math.max(0, COMBAT.outrunTime - this._outrunT);
        /* SPEED CRITICAL wins the strip. It is the shorter countdown and it is
         * the reason you are being out-run in the first place — telling a
         * player to close the gap while their real problem is that they are
         * about to lose the run for being slow is the wrong instruction. */
        if (!slow) {
          this._combatWarn = `CLOSE THE GAP · ${(gap / 1000).toFixed(2)} km · ${left.toFixed(0)}s`;
        }
        if (this._outrunT > COMBAT.outrunTime) {
          this.endRun('OUT-RUN BY THE PACK', false);
          return true;
        }
      } else if (this._outrunT) {
        this._outrunT = 0;
        if (!slow) this._combatWarn = '';
      }
    } else {
      /* Endless Pursuit: leaving the fight is the same as losing it.
       *
       * Hysteresis is essential here, not a nicety. A single threshold has
       * hostiles crossing it back and forth every second and the warning
       * strobing on and off. The timer therefore starts at 3.2 km and only
       * clears once the fight is back inside 2.2 km. */
      let nearest = Infinity;
      for (const e of this.combat?.liveEnemies() || []) {
        nearest = Math.min(nearest, e.position3.distanceTo(player.position));
      }
      const running = (this._disengageT || 0) > 0;
      const away = nearest > (running ? 2200 : 3200);
      if (away && this.combat?.enemies.length) {
        this._disengageT = (this._disengageT || 0) + dt;
        this._combatWarn = `RETURN TO THE PURSUIT · ${Math.max(0, 20 - this._disengageT).toFixed(0)}s`;
        if (this._disengageT > 20) { this.endRun('LEFT THE ENGAGEMENT', false); return true; }
      } else { this._disengageT = 0; this._combatWarn = ''; }

      // A car stopped dead on the deck under fire is a dead car.
      if (player.kmh < 40 && player.damage01 > 0.75) {
        this.endRun('WRECKED WHILE STOPPED', false);
        return true;
      }
    }
    return false;
  }

  _processCombatEvents(events, player) {
    for (const ev of events) {
      switch (ev.type) {
        case 'hit':
          if (!ev.fromPlayer) break;
          this.metrics.hits++;
          if (!ev.weapon.tracer) this.metrics.missiles++;
          this.score += (ev.weapon.tracer ? SCORE.gunHit : SCORE.weaponHit) * this.combo;
          this._bumpCombo();
          break;
        case 'kill':
          this.metrics.kills++;
          // A kill taken without being hit since the last one is worth more.
          if (!this._hitSinceKill) this.metrics.cleanKills = (this.metrics.cleanKills || 0) + 1;
          this._hitSinceKill = false;
          this.score += SCORE.kill * this.combo;
          this._bumpCombo();
          this.audio.play('explosion', { volume: 0.9 });
          this.ui.notify('TARGET DESTROYED', 'good');
          break;
        case 'playerHit':
          this.metrics.damageTaken += ev.amount;
          this._hitSinceKill = true;
          break;
        case 'noLock':
          this.ui.notify('NO LOCK', 'bad');
          break;
        case 'targetAcquired':
          // Auto-lock acquired a new target
          this.ui.notify('TARGET ACQUIRED', 'good', ev.target?.callsign || '');
          this.audio.play('lockTone', { volume: 0.5 });
          this.ui.vibrate(12);
          break;
        case 'launch':
          this.metrics.shotsFired++;
          break;

        /* --- per-missile verdicts -------------------------------------
         * Every player heavy resolves exactly once, either way. Without this
         * you fire a missile at a target 9 km away and simply never learn what
         * happened to it — the shot leaves the rail and the feedback stops. */
        case 'targetHit': {
          const km = ev.distance != null ? `${(ev.distance / 1000).toFixed(2)} KM` : '';
          this.ui.notify('TARGET HIT', 'verdict good', km);
          this.ui.vibrate(26);
          break;
        }
        case 'targetMissed': {
          // Closest approach is the useful number on a miss: it tells you
          // whether you were beaten by the target's break or by your own aim.
          const km = ev.distance != null ? `MISS BY ${Math.round(ev.distance)} M` : '';
          this.ui.notify('TARGET MISSED', 'verdict bad', km);
          break;
        }
        case 'outOfRange': {
          const need = ev.max ? `${(ev.max / 1000).toFixed(0)} KM MAX` : '';
          this.ui.notify(
            `OUT OF RANGE · ${(ev.distance / 1000).toFixed(1)} KM`, 'warn', need);
          break;
        }
        case 'reinforce':
          this.ui.notify('HOSTILE REINFORCEMENTS', 'bad', `+${ev.count}`);
          break;
        case 'weaponsFree':
          // The settle-in window is over. Said loudly, because the airspace
          // the player has been flying through unopposed is now shooting back.
          this.ui.banner('WEAPONS FREE', 'HOSTILES ARE ENGAGING');
          this.ui.notify('HOSTILES ENGAGING', 'bad');
          this.audio.play('lockWarn', { volume: 0.9 });
          break;

        /* ---- resupply ------------------------------------------------------
         * Said loudly on arrival, because the pod is only useful if the player
         * knows about it inside the first few of its thirty seconds — and said
         * again when it goes, because a reward that expires silently teaches
         * the player nothing about why it was not there the next time. */
        case 'podSpawn':
          this.ui.banner('RESUPPLY INBOUND',
            `${ev.earned ? 'KILL STREAK' : 'AIRDROP'} · ${ev.seconds}s TO COLLECT`);
          this.ui.notify('RESUPPLY POD AHEAD', 'good', `${ev.seconds}s`);
          this.audio.play('powerReady', { volume: 0.95 });
          break;
        case 'podTaken': {
          const before = player.health;
          player.health = Math.min(player.maxHealth, player.health + player.maxHealth * ev.heal / 100);
          const gained = Math.round((player.health - before) / player.maxHealth * 100);
          this.ui.notify('HULL REPAIRED', 'good', `+${gained}%`);
          this.render.postfx.flash(0.24, 0x53ff9c);
          this.audio.play('unlock', { volume: 1 });
          break;
        }
        case 'podMissed':
          this.ui.notify('RESUPPLY LOST', 'bad');
          this.audio.play('error', { volume: 0.7 });
          break;

        default: break;
      }
    }
  }

  _processEvents(events, dt) {
    for (const e of events) {
      switch (e.type) {
        case 'checkpoint': {
          this.metrics.checkpoints++;
          this.metrics.cleanStreak++;
          const perfect = e.precision > 0.72;
          if (perfect) this.metrics.perfectCheckpoints++;
          const gain = (SCORE.checkpoint + (perfect ? SCORE.perfectCheckpoint : 0)) * this.combo;
          this.score += gain;
          this._bumpCombo();
          this.audio.play('checkpoint');
          this.ui.notify(perfect ? 'PERFECT GATE' : 'CHECKPOINT', perfect ? 'gold' : 'good', `+${Math.round(gain)}`);
          this.ui.vibrate(18);
          if (this.runConfig.mode.hasTimer) {
            const bonus = 5.5 * this.runConfig.difficulty.timeBonus * (perfect ? 1.3 : 1);
            this.timeRemaining += bonus;
            this.ui.notify('TIME BONUS', 'good', `+${bonus.toFixed(1)}s`);
          }
          if (this.runConfig.mode.hasLaps) {
            const perLap = 18;
            const lap = Math.floor(this.metrics.checkpoints / perLap);
            if (lap > this.lapCount) {
              const lapTime = this.runTime - this.lapStart;
              this.lapStart = this.runTime;
              if (!this.bestLap || lapTime < this.bestLap) this.bestLap = lapTime;
              this.lapCount = lap;
              this.ui.banner(`LAP ${lap + 1} / ${this.runConfig.laps}`, formatTime(lapTime));
            }
          }
          break;
        }
        case 'checkpointMissed':
          this.metrics.missedCheckpoints++;
          this.metrics.cleanStreak = 0;
          this.score = Math.max(0, this.score + SCORE.missedCheckpoint);
          this.penalty = (this.penalty || 0) + 2;
          this.combo = 1; this.comboSteps = 0;
          this.audio.play('error');
          this.ui.notify('CHECKPOINT MISSED', 'bad', `${SCORE.missedCheckpoint}`);
          if (this.runConfig.mode.hasTimer) this.timeRemaining -= 3;
          break;
        case 'ring': {
          this.metrics.rings++;
          const gain = SCORE[e.ring.score] * this.combo * (1 + e.precision * 0.5);
          this.score += gain;
          this._bumpCombo(0.5);
          this.audio.play(e.ring.kind === 'boost' ? 'ringBoost' : 'ring', { pitch: e.precision });
          break;
        }
        case 'nearMiss': {
          this.metrics.nearMisses++;
          const gain = (e.score ?? SCORE.nearMiss) * this.combo;
          this.score += gain;
          this._bumpCombo(0.7);
          this.audio.play('nearMiss', { closeness: e.closeness });
          if (e.closeness > 0.7) { this.ui.notify('NEAR MISS', 'gold', `+${Math.round(gain)}`); }
          break;
        }
        case 'collision':
          this.metrics.collisions++;
          this.metrics.cleanStreak = 0;
          this.score = Math.max(0, this.score + SCORE.collisionPenalty);
          this.combo = 1; this.comboSteps = 0;
          if (e.fatal) {
            // Structure strike: loud, and named, so it is obvious what killed you.
            this.audio.play('explosion', { volume: 1 });
            this.ui.banner('CHASSIS DESTROYED',
              (HAZARD_LABEL[e.structure] || 'STRUCTURE') + ' STRIKE');
            this.ui.vibrate(220);
          } else if (e.traffic) {
            /* Traffic is the one collision the driver could have avoided by
             * lifting, so it is named — knowing you hit a coach and not a
             * bollard is what makes the next one avoidable. */
            this.audio.play('collision', { volume: 0.8 + clamp01(e.damage / 40) * 0.2 });
            this.ui.notify(HAZARD_LABEL[e.traffic] || 'TRAFFIC', 'bad',
              `-${Math.round(e.damage)}`);
            this.ui.vibrate(70 + Math.round(clamp01(e.damage / 40) * 130));
          } else {
            this.audio.play('collision');
            this.ui.vibrate(90);
          }
          break;
        case 'shielded':
          this.audio.play('shield');
          this.ui.notify('IMPACT ABSORBED', 'good');
          break;
        case 'rivalContact':
          this.audio.play('collision', { volume: 0.7 });
          this.ui.vibrate(60);
          break;
        case 'power': {
          this.metrics.powerUses++;
          this.audio.play('power');
          this.ui.notify(e.power.name, 'good');
          break;
        }
        case 'powerBlocked':
          this.audio.play('powerBlocked');
          break;
        case 'overtake': {
          this.metrics.overtakes++;
          const gain = SCORE.overtake * this.combo;
          this.score += gain;
          this._bumpCombo();
          this.audio.play('overtake');
          this.ui.notify(`POSITION ${e.position}`, 'gold', `+${Math.round(gain)}`);
          break;
        }
        case 'overtaken':
          this.ui.notify(`POSITION ${e.position}`, 'bad');
          break;
        case 'destroyed':
          this.metrics.cleanStreak = 0;
          this.audio.play('explosion');
          this.ui.vibrate(220);
          break;
        case 'impact':
          this.audio.play('explosion', { volume: 0.8 });
          break;
        /* ---- the road ------------------------------------------------
         * Four events the driving model raises that no other mode of
         * transport in this engine ever could. */
        case 'railScrape':
          this.audio.play('scrape', { volume: 0.7 });
          this.metrics.cleanStreak = 0;
          this.ui.vibrate(40);
          break;
        case 'airborne':
          this.audio.play('airborne', { volume: 0.5 });
          break;
        case 'landed': {
          this.metrics.jumps = (this.metrics.jumps || 0) + 1;
          this.audio.play(e.harsh > 0.7 ? 'landHard' : 'land',
            { volume: 0.5 + e.harsh * 0.5 });
          if (e.airTime > 0.9) {
            this.metrics.stunts++;
            const gain = SCORE.airPerSec * e.airTime * this.combo;
            this.score += gain;
            this._bumpCombo(1.1);
            this.ui.notify('AIR TIME', 'gold', `${e.airTime.toFixed(1)}s`);
          }
          this.ui.vibrate(Math.round(30 + e.harsh * 120));
          break;
        }
        case 'drift': {
          this.metrics.drifts = (this.metrics.drifts || 0) + 1;
          this.metrics.stunts++;
          const gain = SCORE.driftBank * e.seconds * this.combo;
          this.score += gain;
          this._bumpCombo(0.8);
          this.ui.notify('DRIFT BANKED', 'good', `+${Math.round(gain)}`);
          break;
        }
        case 'driftStart':
          break;
        case 'offRoad':
          this.audio.play('alert', { volume: 1 });
          this.ui.banner('OVER THE RAIL', 'NOTHING UNDERNEATH');
          this.metrics.cleanStreak = 0;
          this.ui.vibrate(260);
          break;
        default: break;
      }
    }
    this.metrics.maxCombo = Math.max(this.metrics.maxCombo, this.combo);
  }

  /**
   * ELIMINATION: the horn goes, and the car at the back is out.
   *
   * The interval resets rather than lengthening, so the pressure is constant
   * while the field shrinks under it — which is the only thing that makes a
   * knockout mode different from a race with fewer cars in it. Being last when
   * it fires ends the run; surviving until the grid is empty clears it.
   *
   * @returns true once the run has ended, so the caller stops the frame.
   */
  _eliminate() {
    const cfg = this.runConfig;
    this.timeRemaining = cfg.mode.eliminationInterval || 30;
    const racers = (this.director?.racers || []).filter((r) => r.alive && !r.knockedOut);
    const pos = this.director?.playerPosition ?? 1;

    if (!racers.length) {
      this.finished = true;
      this.endRun('LAST CAR STANDING', true);
      return true;
    }
    if (pos > racers.length) {
      this.endRun('ELIMINATED', false);
      return true;
    }
    // Last on the road goes out, and goes out visibly.
    let worst = racers[0];
    for (const r of racers) if (r.distanceAlong < worst.distanceAlong) worst = r;
    worst.knockedOut = true;
    worst.destroy();
    this._eliminated++;
    this._knockouts = (this._knockouts || 0) + 1;
    this.audio.play('alert', { volume: 0.9 });
    this.ui.banner('ELIMINATED', `${worst.name} · ${racers.length - 1} LEFT`);
    this.ui.notify('KNOCKOUT', 'gold', worst.name);
    return false;
  }

  _bumpCombo(weight = 1) {
    this.comboSteps += weight;
    this.combo = clamp(1 + this.comboSteps * SCORE.comboStep, 1, SCORE.comboMax);
    this.comboTimer = SCORE.comboDecay;
  }

  _onWorldEvent(ev) {
    this.ui.banner(ev.name, ev.desc);
    if (ev.turb) this.world.turbulence = Math.min(1.4, this.world.turbulence * ev.turb);
    this.audio.play('alert');
  }

  /* =====================================================================
   * END OF RUN
   * ================================================================== */
  endRun(reason, success) {
    if (this.state === 'results') return;
    this.state = 'results';
    this.ui.setHudVisible(false);
    this.audio.stopEngine();
    this.audio.setAmbience(false);
    this.audio.play(success ? 'victory' : 'defeat');
    this.audio.setMusic(success ? 'victory' : 'gameover', 0.5);

    const cfg = this.runConfig;
    const m = this.metrics;
    const st = this.save.data.stats;
    const position = this.director?.playerPosition ?? 1;
    const gridSize = this.director?.gridSize ?? 1;
    const finalScore = Math.round(this.score * this.scoreMultiplier * cfg.difficulty.rewardMult);

    // --- records -----------------------------------------------------------
    const records = {};
    const rec = (key, value, statKey) => {
      if (value > (st[statKey] || 0)) { st[statKey] = value; records[key] = true; }
    };
    rec('score', finalScore, 'bestScore');
    rec('distance', m.distance, 'bestDistance');
    rec('speed', Math.round(m.topSpeedKmh), 'bestSpeedKmh');
    rec('topKmh', Math.round(m.topKmh), 'bestKmh');
    rec('kills', m.kills, 'bestKills');
    rec('combo', Math.round(m.maxCombo * 10) / 10, 'bestCombo');
    rec('clean', m.cleanStreak, 'bestCleanStreak');
    if (cfg.mode.id === 'survival' || cfg.mode.id === 'endless'
      || cfg.mode.id === 'elimination' || cfg.mode.id === 'stunt') rec('survival', m.time, 'bestSurvivalTime');

    st.totalRuns++;
    st.totalDistance += m.distance;
    st.totalCheckpoints += m.checkpoints;
    st.totalNearMisses += m.nearMisses;
    st.totalOvertakes += m.overtakes;
    st.totalRings += m.rings;
    st.totalScore += finalScore;
    st.totalTime += m.time;
    st.totalKills = (st.totalKills || 0) + m.kills;
    st.totalStunts = (st.totalStunts || 0) + m.stunts;
    st.totalRolls = (st.totalRolls || 0) + m.rolls;
    st.totalDrifts = (st.totalDrifts || 0) + (m.drifts || 0);
    st.totalAirTime = (st.totalAirTime || 0) + (m.airTime || 0);
    if (!success) st.crashes++;
    if (cfg.mode.hasRivals && this.finished) {
      if (position === 1) { st.wins++; if (cfg.difficulty.order === 4) st.legendaryWins++; }
      if (position <= 3) st.podiums++;
    }

    // --- rewards ------------------------------------------------------------
    const objDone = this.objectives.filter((o) => o.complete);
    let credits = Math.round(finalScore * CREDITS.perScore);
    credits += objDone.length * CREDITS.perObjective;
    if (cfg.daily) credits += CREDITS.dailyBonus;
    if (cfg.mode.hasRivals && this.finished && position <= 3) credits += CREDITS.podium[position - 1];
    if (cfg.campaign && success) credits += cfg.campaign.reward;
    if (cfg.story && this.storyDone) credits += cfg.story.reward;
    credits = Math.round(credits * cfg.difficulty.rewardMult);
    this.save.addCredits(credits);

    // --- campaign + daily ---------------------------------------------------
    if (cfg.campaign && success && position <= cfg.campaign.goal.value) {
      if (this.save.data.campaignProgress < cfg.campaign.id) {
        this.save.set('campaignProgress', cfg.campaign.id);
        this.ui.toast(`CHAPTER ${cfg.campaign.id} CLEARED`);
      }
    }
    // --- story progression ---------------------------------------------------
    if (cfg.story && this.storyDone) {
      if ((this.save.data.storyProgress || 0) < cfg.story.id) {
        this.save.set('storyProgress', cfg.story.id);
        this.ui.toast(`MISSION ${cfg.story.id} CLEARED`);
      }
    }
    if (cfg.daily) {
      const ds = this.save.data.dailyState;
      if (ds.date !== cfg.daily.dateKey) { ds.date = cfg.daily.dateKey; ds.best = 0; ds.completed = false; }
      ds.best = Math.max(ds.best, finalScore);
      if (objDone.length) ds.completed = true;
      this.save.persist();
    }

    // --- achievements --------------------------------------------------------
    const newAch = [];
    for (const a of ACHIEVEMENTS) {
      if (this.save.data.achievements.includes(a.id)) continue;
      let ok = false;
      try { ok = a.check(st, this.save.data); } catch (e) { ok = false; }
      if (ok) {
        this.save.data.achievements.push(a.id);
        this.save.addCredits(a.reward);
        newAch.push(a);
      }
    }
    this.save.persist();
    if (newAch.length) {
      this.audio.play('unlock');
      newAch.forEach((a, i) => setTimeout(() => this.ui.toast(`ACHIEVEMENT · ${a.name}`), 400 + i * 900));
    }

    // --- results screen -------------------------------------------------------
    const win = cfg.story ? !!this.storyDone : (success && (!cfg.mode.hasRivals || position === 1));
    const tiles = [
      { label: 'Score', value: nfmt(finalScore), record: !!records.score },
      { label: 'Distance', value: `${(m.distance / 1000).toFixed(2)} km`, record: !!records.distance },
      { label: 'Time', value: formatTime(m.time, false) },
      { label: 'Position', value: cfg.mode.hasRivals ? `${position} / ${gridSize}` : '—' },
      { label: 'Top Speed', value: `${nfmt(Math.round(m.topKmh))} km/h`, record: !!records.topKmh },
      { label: 'Checkpoints', value: nfmt(m.checkpoints) },
      { label: 'Boost Gates', value: nfmt(m.rings) },
      { label: 'Inversions', value: nfmt(m.rolls) },
      { label: 'Loops', value: nfmt(m.loops) },
      { label: 'Drifts', value: nfmt(m.drifts || 0) },
      { label: 'Air Time', value: `${(m.airTime || 0).toFixed(1)}s` },
      { label: 'Near Misses', value: nfmt(m.nearMisses) },
      { label: 'Overtakes', value: nfmt(m.overtakes) },
      { label: 'Best Combo', value: `×${m.maxCombo.toFixed(1)}`, record: !!records.combo },
      { label: 'Clean Streak', value: nfmt(m.cleanStreak), record: !!records.clean },
      { label: 'Collisions', value: nfmt(m.collisions) },
    ];
    if (cfg.mode.hasLaps) tiles.push({ label: 'Best Lap', value: formatTime(this.bestLap) });
    // Combat modes are scored on the fight, so those numbers lead rather than
    // being buried among the racing ones.
    if (cfg.mode.combat) {
      tiles.splice(1, 0,
        { label: 'Wrecked', value: nfmt(m.kills), record: !!records.kills },
        { label: 'Weapon Hits', value: nfmt(m.hits) },
        { label: 'Stunts', value: nfmt(m.stunts) });
    }

    const rewards = [`+${nfmt(credits)} ◈ CREDITS`];
    if (objDone.length) rewards.push(`${objDone.length} / ${this.objectives.length} OBJECTIVES`);
    if (cfg.daily) rewards.push(`DAILY ×${cfg.daily.scoreMultiplier.toFixed(1)}`);
    if (cfg.campaign && success) rewards.push(`CHAPTER ${cfg.campaign.id} CLEARED`);
    if (cfg.story) {
      rewards.push(this.storyDone
        ? `MISSION ${cfg.story.id} CLEARED`
        : `PHASE ${this.storyPhase} OF ${this.objectives.length}`);
    }

    this.ui.showResults({
      verdict: win ? 'VICTORY' : success ? 'RUN COMPLETE' : 'RUN ENDED',
      win, lose: !success,
      reason,
      tiles,
      objectives: this.objectives.map((o) => ({
        text: o.text, complete: o.complete,
        detail: o.metric === 'positionInv' ? `P${position}` : `${Math.round(this.metrics[o.metric] || 0)} / ${o.value}`,
      })),
      rewards,
    });
    this.ui.refreshLoadout();
  }

  /* =====================================================================
   * PAUSE
   * ================================================================== */
  togglePause(force = null) {
    const canPause = this.state === 'racing' || this.state === 'countdown' || this.state === 'paused';
    if (!canPause) return;
    const want = force !== null ? force : this.state !== 'paused';
    if (want && this.state !== 'paused') {
      this.prePauseState = this.state;
      this.state = 'paused';
      this.audio.stopEngine();
      this.audio.setAmbience(false);
      this.audio.setMusicIntensity(0.15);
      const cfg = this.runConfig;
      this.ui.showPause(
        `${cfg.mode.name} · ${cfg.difficulty.name} · ${cfg.biome.name}`,
        /* Eight tiles, so the grid fills two even rows rather than leaving a
         * ragged one. Labels are short enough not to wrap at the tile width:
         * GATES is what the HUD calls a checkpoint, and TOP SPEED, ROLLS and
         * DRIFTS are the three numbers this game is actually about. */
        [
          ['Score', nfmt(Math.round(this.score))],
          ['Distance', `${(this.metrics.distance / 1000).toFixed(2)} km`],
          ['Position', cfg.mode.hasRivals ? `${this.director?.playerPosition ?? 1}` : '—'],
          ['Gates', nfmt(this.metrics.checkpoints)],
          ['Time', formatTime(this.runTime, false)],
          ['Top speed', `${Math.round(this.metrics.topSpeedKmh)}`],
          ['Drifts', nfmt(this.metrics.drifts || 0)],
          ['Chassis', `${Math.round((this.player.health / this.player.maxHealth) * 100)}%`],
        ],
      );
      this.ui.setHudVisible(false);
    } else if (!want && this.state === 'paused') {
      this.state = this.prePauseState || 'racing';
      this.audio.startEngine();
      this.audio.setAmbience(true);
      this.ui.showScreen('none');
      this.ui.setHudVisible(true);
      this.perf.lastTime = 0;              // avoid a giant first delta
    }
  }

  /* =====================================================================
   * FRAME LOOP
   * ================================================================== */
  start() {
    if (this._rafId) return;
    const loop = (now) => {
      this._rafId = requestAnimationFrame(loop);
      try { this.tick(now); }
      catch (err) {
        console.error('[Loop] frame failed:', err);
        // Errors decay: only a sustained storm should stop the loop, not a
        // hundred isolated hiccups spread across a long session.
        const t = performance.now();
        if (t - (this._lastFrameError || 0) > 4000) this._frameErrors = 0;
        this._lastFrameError = t;
        this._frameErrors = (this._frameErrors || 0) + 1;
        if (this._frameErrors > 240) {
          cancelAnimationFrame(this._rafId);
          this._rafId = 0;
          this.ui.toast('A rendering error stopped the loop — reload to continue', 'bad');
        }
      }
    };
    this._rafId = requestAnimationFrame(loop);
  }

  tick(now) {
    /* Presentation ceiling. On a 144 or 240 Hz panel there is nothing to gain
     * from rendering four times as many frames as the game is designed around
     * — it burns the GPU headroom the 60 FPS floor needs. Skip the whole tick
     * rather than only the draw, so simulation and render stay in step and the
     * next tick simply gets a larger delta. */
    if (!this.quality.shouldPresent(now)) return;
    const dt = this.perf.begin(now);
    // Derived, never assigned from the individual transitions: pausing used to
    // disable input and only resuming re-enabled it, so Restart from the pause
    // menu left the whole keyboard dead until the page was reloaded.
    this.input.enabled = this.state !== 'paused';
    // The trigger is only under the mouse on the road — in the menus a click is
    // a click, and right-click must give back the browser's context menu.
    this.input.mouseEnabled = this.state === 'racing' && !!this.runConfig?.mode?.combat;
    this.elapsed += dt;
    this.quality.update(dt);

    switch (this.state) {
      case 'menu': this._updateMenu(dt); break;
      case 'countdown': this._updateCountdown(dt); break;
      case 'racing': this._updateRace(dt); break;
      case 'results': if (this.world && this.player) this._updateResultsCam(dt); break;
      case 'paused': break;
      default: break;
    }

    // Global hotkeys.
    if (this.input.justPressed('pause')) {
      if (this.state === 'paused') this.togglePause(false);
      else if (this.state === 'racing' || this.state === 'countdown') this.togglePause(true);
      else if (this.ui.dom.overlay.classList.contains('active')) this.ui.closeOverlay();
    }
    if (this.input.justPressed('fullscreen')) this.ui.toggleFullscreen();
    if (this.input.justPressed('camera') && this.state === 'racing') {
      this.render.rig.cycle();
      this.audio.ui('click');
    }
    if (this.input.justPressed('debug')) {
      const v = !this.save.data.settings.showDebug;
      this.save.setSetting('showDebug', v);
      this.ui.setDebug('', v);
    }

    if (this.state !== 'paused') {
      // Resolution is the governor's strongest lever; this is where the ladder's
      // pixel scalar actually reaches the drawing buffer.
      this.render.syncResolution();
      this.render.update(dt, this._renderState());
      // Chunk building gets whatever is left of the frame after rendering,
      // never a fixed slice: on a machine that is already missing its target
      // a fixed 4.5 ms budget is what turns a tight frame into a dropped one.
      const target = this.state === 'racing' ? 4.5 : 8;
      const headroom = 16.7 - this.perf.avgMs;
      this.scheduler.run(clamp(Math.min(target, headroom * 0.55), 0.8, target));
    }
    this.render.render(dt);
    this.perf.readRenderer(this.render.renderer);

    // The world and player are torn down a frame before the state leaves
    // 'racing' when a run is relaunched, and the HUD has nothing to draw
    // without them.
    if (this.state === 'racing' && this.player && this.world) this._pushHud();
    if (this.save.data.settings.showDebug) this._pushDebug();

    this.input.endFrame();
  }

  _renderState() {
    const p = this.player;
    if (!p || this.state === 'menu' || this.state === 'loading') {
      return { focus: this.render.camera.position, speed01: 0, boost: 0, damage: 0, wind: this.world?.windVec };
    }
    return {
      focus: p.position,
      speed01: p.speed01 || 0,
      speed01n: p.speed01n || 0,
      // The extreme band: 0 below Mach 23, 1 at Mach 25 and above.
      speedExtreme: p.speedExtreme || 0,
      boost: p.boostBlend || 0,
      damage: this.state === 'racing' ? clamp01((p.damage01 - 0.55) / 0.45) : 0,
      phase: p.phaseActive ? 1 : 0,
      scan: p.powerFlightActive ? 1 : 0,
      wind: this.world?.windVec,
      reducedMotion: !!this.save.data.settings.reducedMotion,
      vignetteBoost: p.maneuverActive ? 0.18 : 0,
    };
  }

  _updateResultsCam(dt) {
    this.world.update(dt * 0.4, this.player.position, this.elapsed);
    this.render.rig.update(dt, this.player, { speed01: 0.2, boost: 0, distanceScale: 1.8, lagScale: 0.4 });
  }

  /* =====================================================================
   * HUD FEED
   * ================================================================== */
  _pushHud() {
    const p = this.player;
    const cfg = this.runConfig;
    const w = this.world;
    // Same gearbox the engine note is running on, so the dial cannot lie.
    const gears = gearState(p);

    // Next checkpoint marker.
    const cp = w.nextCheckpoint(p.lastCheckpointId + 1);
    let marker = null;
    if (cp) {
      this.render.projectToScreen(cp.pos, _screen);
      const dist = cp.pos.distanceTo(p.position);
      if (_screen.visible) {
        marker = { onScreen: true, x: _screen.x, y: _screen.y, distance: dist, label: cp.kind === 'multi' ? 'MULTI GATE' : 'CHECKPOINT' };
      } else {
        // Behind or off-screen: point the arrow toward it from screen centre.
        let dx = _screen.x - 0.5, dy = _screen.y - 0.5;
        if (_screen.behind) { dx = -dx; dy = -dy; }
        marker = { onScreen: false, angle: Math.atan2(dy, dx), distance: dist };
      }
    }

    /* Radar payload — everything as a world-space offset from the player. The
     * display resolves those onto the car's own axes itself, so nothing
     * here needs to know which way is up on the disc.
     *
     * Combat gets a wider range than racing: hostiles arrive from a couple of
     * kilometres up the road, so the racing disc would show an empty circle in
     * the one mode that is entirely about where they are. */
    const buf = this._radarBuf;
    const range = cfg.mode.combat ? RADAR.combatRange : RADAR.raceRange;
    buf.path.length = 0;
    for (let i = 0; i < 14; i++) {
      const s = w.path.sample(p.distanceAlong + i * 62, {});
      buf.path.push([s.pos.x - p.position.x, s.pos.z - p.position.z]);
    }
    buf.cps.length = 0;
    for (const c of w.checkpointList) {
      if (c.passed || c.missed) continue;
      const dx = c.pos.x - p.position.x, dz = c.pos.z - p.position.z;
      if (Math.abs(dx) > range || Math.abs(dz) > range) continue;
      buf.cps.push([dx, dz]);
      if (buf.cps.length >= 4) break;
    }
    buf.rivals.length = 0;
    if (this.director) {
      for (const r of this.director.racers) {
        if (!r.alive) continue;
        const dx = r.position3.x - p.position.x, dz = r.position3.z - p.position.z;
        if (Math.abs(dx) > range || Math.abs(dz) > range) continue;
        buf.rivals.push([dx, dz, r.distanceAlong - p.distanceAlong, r.position3.y - p.position.y]);
      }
      buf.traffic.length = 0;
      for (const t of this.director.traffic.active) {
        const dx = t.pos.x - p.position.x, dz = t.pos.z - p.position.z;
        if (Math.abs(dx) > range || Math.abs(dz) > range) continue;
        buf.traffic.push([dx, dz]);
      }
    }
    buf.obstacles.length = 0;
    const near = w.queryColliders(p.position, 300);
    for (let i = 0; i < near.length && buf.obstacles.length < 40; i++) {
      buf.obstacles.push([near[i].pos.x - p.position.x, near[i].pos.z - p.position.z]);
    }

    /* Hostiles. These never reached the radar at all: the buffer was fed from
     * the race director's rivals, and the combat modes have no rivals — so the
     * one display whose whole job is telling you where the enemy is showed
     * everything except the enemy. Nearest first, because when a hundred are
     * on the road the ones that matter are the close ones. */
    buf.enemies.length = 0;
    if (this.combat) {
      const locked = this.combat.lockTarget;
      for (const e of this.combat.enemies) {
        if (!e.alive) continue;
        const dx = e.position3.x - p.position.x;
        const dz = e.position3.z - p.position.z;
        buf.enemies.push([dx, dz, e.position3.y - p.position.y, e === locked,
          dx * dx + dz * dz]);
      }
      buf.enemies.sort((a, b) => a[4] - b[4]);
      if (buf.enemies.length > RADAR.maxContacts) buf.enemies.length = RADAR.maxContacts;
      /* The resupply pod. It has thirty seconds and a beacon you can only see
       * if you happen to be pointing at it, so the radar carries it too —
       * otherwise the whole feature depends on the player having read a banner
       * and remembered which way they were facing at the time. */
      const pod = this.combat.podPosition();
      buf.pod = pod
        ? [pod.x - p.position.x, pod.z - p.position.z, this.combat.podSeconds()]
        : null;
    } else buf.pod = null;

    // Active objective (rotate to the first incomplete one).
    let obj = this.objectives.find((o) => !o.complete) || this.objectives[0];
    const objView = obj ? {
      text: obj.text, complete: obj.complete,
      progress: objectiveProgress(obj, this.metrics),
    } : null;

    const timerText = cfg.mode.hasTimer ? formatTime(Math.max(0, this.timeRemaining))
      : cfg.mode.hasLaps ? formatTime(this.runTime - this.lapStart)
        : formatTime(this.runTime);
    const timerLabel = cfg.mode.hasTimer ? 'TIME LEFT'
      : cfg.mode.hasLaps ? `LAP ${Math.min(this.lapCount + 1, cfg.laps)}/${cfg.laps}` : 'RUN TIME';

    this.ui.updateHUD({
      position: this.director?.playerPosition ?? 1,
      gridSize: this.director?.gridSize ?? 1,
      score: Math.round(this.score * this.scoreMultiplier),
      combo: this.combo,
      distance: this.metrics.distance,
      checkpoints: this.metrics.checkpoints,
      /* Pursuit has no gates, so the slot that normally counts them counts
       * the thing that actually matters instead. */
      soloLabel: cfg.mode.noRings ? 'KILLS' : 'CHECKPOINTS',
      soloValue: cfg.mode.noRings ? this.metrics.kills : this.metrics.checkpoints,
      soloUnit: cfg.mode.noRings ? 'WRECKED' : 'GATES',
      // There is always a road; the racing line is always worth showing.
      hasRoute: true,
      speedKmh: p.speedKmh,
      kmh: p.kmh,
      speed01n: p.speed01n,
      gear: gears.gear,
      rpm: gears.rpm,
      drift: p.drift,
      driftHold: p.driftHold,
      airborne: p.airborne,
      gLoad: p.gLoad,
      lateralG: p.lateralG,
      altitude: p.altitude,
      agl: p.agl,
      aglNorm: clamp01(p.agl / 2200),
      heading: p.headingDeg,
      timerText, timerLabel,
      bestText: cfg.mode.hasLaps
        ? (this.bestLap ? formatTime(this.bestLap) : '--:--.---')
        : (this.save.data.stats.bestSurvivalTime ? formatTime(this.save.data.stats.bestSurvivalTime, false) : '--:--'),
      penaltyText: formatTime(this.penalty || 0),
      boost: p.boost01,
      chassis: p.health / p.maxHealth,
      corridorOut: p.corridorOut,
      warn: this._combatWarn || '',
      hazardText: this._hazardText || '',
      hazardLevel: this._hazardLevel || 0,
      overheatText: this._overheatText || '',
      overheatLevel: this._overheatLevel || 0,
      heat: this._heat01 || 0,
      redline: p.kmh > SPEED.redline,
      modeName: cfg.mode.name,
      /* The mode's win goals, resolved this frame. Null in a mode that has
       * none, and the HUD hides the panel entirely when it is null. */
      goals: this.goalState(),
      objective: objView,
      powers: p.powers.slots.map((s) => ({
        cooldown: s.cooldown, active: s.active,
        total: s.def.cooldown * p.powers.cooldownScale + s.def.duration,
      })),
      checkpointMarker: marker,
      radarRange: range,
      radarPath: buf.path,
      radarCheckpoints: buf.cps,
      radarRivals: buf.rivals,
      radarEnemies: buf.enemies,
      radarPod: buf.pod,
      radarTraffic: buf.traffic,
      radarObstacles: buf.obstacles,
    });
  }

  _pushDebug() {
    const p = this.perf;
    const pl = this.player;
    const w = this.world;
    const lines = [
      `FPS        ${p.smoothFps.toFixed(1)} (p95 ${p.p95.toFixed(1)}ms)`,
      `Frame      ${p.frameTime.toFixed(2)}ms avg ${p.avgMs.toFixed(2)}`,
      `Band       ${FRAME_BAND.min}-${this.quality.maxFps || '—'} fps`,
      `Quality    ${this.quality.statusLabel}`,
      `Governor   ${this.quality.governed ? `holding ${this.quality.presetName} (asked ${this.quality.presetChoice})` : 'idle'}`,
      `Pixel      ${this.quality.effectivePixelRatio.toFixed(2)}`,
      `Draw calls ${p.info.drawCalls}`,
      `Triangles  ${(p.info.triangles / 1000).toFixed(1)}k`,
      `Geometries ${p.info.geometries}  Tex ${p.info.textures}`,
      `Programs   ${p.info.programs}`,
      `Memory     ${p.memoryMB ? `${p.memoryMB.toFixed(0)} MB` : 'n/a'}`,
      `State      ${this.state}`,
      `Seed       ${this.runConfig?.seed ?? this.world?.seed ?? '—'}`,
      `Venue      ${w?.biome.id ?? '—'} / ${w?.weatherId ?? '—'} / ${w?.timeId ?? '—'}`,
      `Deck style ${w?.road?.style ?? '—'} / ${w?.road?.pylonStyle ?? '—'}`,
      `Chunks     ${w?.stats.chunks ?? 0} (queue ${this.scheduler.pending})`,
      `Colliders  ${w?.stats.colliders ?? 0}`,
      `Path nodes ${w?.path.nodes.length ?? 0}`,
      `Segment    ${pl ? w?.path.nodes[pl.pathHint]?.seg.id : '—'}`,
      `Chunk      ${w?.currentChunk ?? 0}`,
      `Speed      ${pl ? `${pl.speed.toFixed(1)} m/s (${Math.round(pl.speedKmh)} km/h)` : '—'}`,
      `Altitude   ${pl ? `${pl.altitude.toFixed(0)} m (AGL ${pl.agl.toFixed(0)})` : '—'}`,
      `Along      ${pl ? pl.distanceAlong.toFixed(0) : '—'} m`,
      `Deck       ${pl ? `${pl.lateral.toFixed(1)} / ±${pl.pathRadius.toFixed(0)} m` : '—'}`,
      `Grip       ${pl ? `${pl.lateralG.toFixed(2)} g lat  drift ${pl.drift.toFixed(2)}` : '—'}`,
      `Air        ${pl ? `${pl.airborne ? 'YES' : 'no'}  h ${pl.height.toFixed(2)} m  vG ${pl.vertG.toFixed(2)}` : '—'}`,
      `Engine     ${pl ? `throttle ${pl.throttle.toFixed(2)}  nitrous ${pl.burner.toFixed(2)}` : '—'}`,
      `AI         ${this.director?.racers.length ?? 0}  Traffic ${this.director?.traffic.active.length ?? 0}`,
      `Weather    ${w ? `turb ${w.turbulence.toFixed(2)} wind ${w.windVec.length().toFixed(1)}` : '—'}`,
      `Event      ${w?.activeEvent?.name ?? 'none'}`,
      `Boot       ${this.bootSeconds ? `${this.bootSeconds.toFixed(2)}s` : '—'}`,
    ];
    this.ui.setDebug(lines.join('\n'), true);
  }

  /* =====================================================================
   * WIRING
   * ================================================================== */
  _wireUI() {
    this.ui.on({
      onOnboardingDone: () => {
        this.save.set('onboarded', true);
        this.audio.unlock();
        this.enterMenu();
      },
      onLaunch: () => {
        /* Story Mode has no "just launch it" — a mission is a specific mission
         * with a briefing in front of it. Pressing Launch with Story selected
         * opens the next one you have not cleared rather than starting a
         * combat sortie with no objectives in it. */
        if ((this.save.data.selectedMode || DEFAULTS.mode) === 'story') {
          const next = STORY.find((m) => m.id > (this.save.data.storyProgress || 0)) || STORY[STORY.length - 1];
          this.ui.showMissionBrief(next, this.save.data.storyProgress || 0);
          this.audio.ui('confirm');
          return;
        }
        this.audio.unlock();
        this.launchRun();
      },
      onLaunchDaily: () => {
        const d = getDailyChallenge();
        this.audio.unlock();
        this.launchRun({
          mode: d.mode, difficulty: d.difficulty, location: d.biome.id,
          weather: d.weather, seed: d.seed, daily: d,
        });
      },
      onLaunchCampaign: (id) => {
        const c = CAMPAIGN.find((x) => x.id === id);
        if (!c) return;
        if (c.id > (this.save.data.campaignProgress || 0) + 1) { this.ui.toast('Chapter locked', 'warn'); return; }
        this.audio.unlock();
        this.launchRun({
          mode: 'championship', difficulty: c.diff, location: c.biome, weather: c.weather,
          laps: c.laps, campaign: c, seed: hashSeed(`campaign-${c.id}`),
        });
      },
      onLaunchStory: (id) => {
        const m = STORY_BY_ID[id];
        if (!m) return;
        if (m.id > (this.save.data.storyProgress || 0) + 1) {
          this.ui.toast('Mission locked', 'warn');
          return;
        }
        this.audio.unlock();
        // Venue, weather, time, difficulty and seed all come off the mission
        // itself inside `launchRun` — they are the mission, not a loadout.
        this.launchRun({ mode: 'story', story: m });
      },
      getDaily: () => getDailyChallenge(),
      onBuyCar: (id) => {
        const a = CARS_BY_ID[id];
        if (!a || a.unlock.type !== 'credits') return false;
        if (this.save.data.credits < a.unlock.cost) { this.ui.toast('Not enough credits', 'warn'); return false; }
        this.save.addCredits(-a.unlock.cost);
        this.save.data.unlocked.push(id);
        this.save.set('selectedCar', id);
        this.ui.toast(`${a.name} UNLOCKED`);
        return true;
      },
      onCarChange: () => { this.ui.refreshLoadout(); },
      onCamera: () => { if (this.state === 'racing') this.ui.setCamera(this.render.rig.cycle()); },
      onZoom: (dir) => {
        const pct = this.render.rig.stepUserZoom(dir * CAM_ZOOM_STEP);
        this.ui.setZoom(Math.round(pct * 100), CAM_ZOOM_MIN * 100, CAM_ZOOM_MAX * 100);
        // Remembered across runs: framing is a preference, not a per-run choice.
        this.save.setSetting('cameraZoom', pct);
      },
      onGarageMode: (active) => this.setGarageMode(active),
      onGaragePreview: (id) => this.setShowcaseCar(id),
      onGarageSpin: (delta) => this.spinGarage(delta),
      onResetProgress: () => {
        this.save.reset();
        this.input.resetBindings();
        this.ui.toast('Progress reset');
        location.reload();
      },
      onPauseAction: (a) => {
        if (a === 'toggle') { this.togglePause(); return; }
        if (a === 'resume') this.togglePause(false);
        else if (a === 'restart') { this.ui.showScreen('none'); this.launchRun({ seed: (Math.random() * 1e9) | 0 }); }
        else if (a === 'menu') this._returnToMenu();
      },
      onResultAction: (a) => {
        if (a === 'retry') this.launchRun({ seed: this.runConfig?.seed });
        else if (a === 'newseed') this.launchRun({ seed: (Math.random() * 1e9) | 0 });
        else if (a === 'mode') { this._returnToMenu(); this.ui.setSection('mode'); }
        else if (a === 'location') { this._returnToMenu(); this.ui.setSection('location'); }
        else this._returnToMenu();
      },
      onSettingsChange: (key, value) => this._onSettingChange(key, value),
      onResize: () => this.handleResize(),
    });
  }

  async _returnToMenu() {
    if (this.director) { this.director.dispose(); this.director = null; }
    if (this.combat) { this.combat.dispose(); this.combat = null; this.ui.clearCombatHud(); }
    this.ui.showScreen('loading');
    this.ui.setLoadProgress(0, 'Returning to garage');
    await nextFrame();
    await this._buildMenuVenue((p) => this.ui.setLoadProgress(p, 'Preparing garage'));
    this.enterMenu();
  }

  _onSettingChange(key, value) {
    const s = this.save.data.settings;
    switch (key) {
      case 'graphics':
        this.quality.setPreset(value);
        this.quality.applyOverrides(s);
        this.render.applyQuality();
        this.render.resize();
        this.ui.activePreset = this.quality.presetName;
        if (this.world) this.render.setVenue(this.world.biome, this.world.weatherId, this.world.timeId);
        this.ui.toast(`Graphics: ${value.toUpperCase()}`);
        break;
      case 'resolutionScale': case 'particles': case 'viewDistance':
      case 'cloudQuality': case 'weatherQuality': case 'shadows':
      case 'reflections': case 'bloom': case 'motionBlur': case 'effects':
        this.quality.applyOverrides(s);
        this.render.applyQuality();
        this.render.resize();
        if (this.world && (key === 'viewDistance' || key === 'weatherQuality')) {
          this.render.setVenue(this.world.biome, this.world.weatherId, this.world.timeId);
        }
        break;
      case 'masterVolume': case 'musicVolume': case 'sfxVolume': case 'environmentVolume':
        this.audio.applySettings(s);
        break;
      case 'reducedMotion':
        this.render.rig.reducedMotion = !!value;
        this.ui.applySettings();
        break;
      case 'guidance':
        this.render.guide.setEnabled(!!value && this.state === 'racing');
        break;
      case 'hudScale': case 'vibration':
        this.ui.applySettings();
        break;
      case 'touchControls':
        this.ui.setHudVisible(this.ui.hudVisible);
        break;
      case 'steerSensitivity':
        this.input.sensitivity = value;
        break;
      case 'invertPitch':
        this.input.invertPitch = !!value;
        break;
      case 'showDebug':
        this.ui.setDebug('', !!value);
        break;
      default: break;
    }
  }

  _wireWindow() {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (this.state === 'racing' || this.state === 'countdown') this.togglePause(true);
        this.audio.suspend();
      } else {
        this.audio.resume();
        this.perf.lastTime = 0;
      }
    });
    // Any first gesture unlocks audio (browsers require it).
    const unlock = () => { this.audio.unlock(); };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    window.addEventListener('touchstart', unlock, { once: true });
  }

  handleResize() {
    if (!this.render) return;
    this.render.resize();
    this.ui.applySettings();
  }
}

function nfmt(n) { return Math.round(n).toLocaleString('en-US'); }
