/**
 * ALPHA CARS RACE 3D — renderer.js
 * ---------------------------------------------------------------------------
 * All presentation: WebGL context, procedural texture/material library, sky and
 * atmosphere, lighting, post-processing stack, the chase-camera rig, the
 * procedural car mesh factory and the VFX systems.
 *
 * Split into focused classes rather than one renderer god-object:
 *   TextureFactory · MaterialLibrary · SkySystem · LightingSystem · PostFX
 *   CameraRig · CarFactory · VFX · RenderSystem
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js';

import {
  WORLD, TIME_OF_DAY, WEATHER, PHYSICS, SPEED, clamp, clamp01, lerp, damp, smoothstep,
  RNG, hashSeed, TAU, DEG,
} from './config.js';

/* ===========================================================================
 * TEXTURE FACTORY — every texture in the game is drawn procedurally at boot.
 * No image downloads, no decode stalls, fully deterministic.
 * ======================================================================== */

export class TextureFactory {
  constructor() {
    this.cache = new Map();
    /* ---- ANISOTROPIC FILTERING -------------------------------------------
     * The single highest-value-per-cost setting in the whole renderer, and
     * the one this game needs most: a road seen from a chase camera is the
     * most grazing surface there is, and without anisotropy the lane markings
     * dissolve into grey mush about forty metres out. The GPU does it in the
     * texture unit — it costs fetches, not shader work — so even a phone can
     * usually afford it.
     *
     * Textures ask for a TIER (2 low, 4 normal, 8 for surfaces the camera
     * looks along) and the device decides what that tier is actually worth.
     * `ceiling` is filled in from the real GL limit as soon as there is a
     * context; until then 8 is a safe assumption and nothing renders anyway. */
    this.anisoCeiling = 8;
    this.anisoScale = 1;
  }

  /**
   * Adopt the GPU's real anisotropy limit and re-tune every texture already
   * built. Called once, from RenderSystem, the moment there is a context.
   */
  setAnisotropyCeiling(max) {
    const m = Math.max(1, Math.min(16, Math.floor(max || 1)));
    if (m === this.anisoCeiling) return;
    this.anisoCeiling = m;
    this.anisoScale = m / 8;
    for (const t of this.cache.values()) {
      if (!t) continue;
      const one = (x) => {
        if (!x || typeof x.anisotropy !== 'number') return;
        x.anisotropy = Math.max(1, Math.min(m, Math.round((x.userData?.anisoTier ?? 4) * this.anisoScale)));
        x.needsUpdate = true;
      };
      if (t.isTexture) one(t); else for (const v of Object.values(t)) one(v);
    }
  }

  _canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  _finish(canvas, { repeat = 1, srgb = false, aniso = 4, mips = true } = {}) {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat, repeat);
    // The requested tier is remembered so a later ceiling change can re-tune it.
    tex.userData.anisoTier = aniso;
    tex.anisotropy = Math.max(1, Math.min(this.anisoCeiling, Math.round(aniso * this.anisoScale)));
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.generateMipmaps = mips;
    tex.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  cached(key, fn) {
    if (!this.cache.has(key)) this.cache.set(key, fn());
    return this.cache.get(key);
  }

  /* ---- generic noise ------------------------------------------------- */
  noise(size = 256, octaves = 4, seed = 1, contrast = 1) {
    return this.cached(`noise${size}_${octaves}_${seed}_${contrast}`, () => {
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(size, size);
      const rng = new RNG(seed);
      // Build octaves of value noise on a wrapping lattice.
      const layers = [];
      for (let o = 0; o < octaves; o++) {
        const cells = 4 << o;
        const grid = new Float32Array(cells * cells);
        for (let i = 0; i < grid.length; i++) grid[i] = rng.next();
        layers.push({ cells, grid });
      }
      const smooth = (t) => t * t * (3 - 2 * t);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          let v = 0, amp = 1, norm = 0;
          for (const { cells, grid } of layers) {
            const fx = (x / size) * cells, fy = (y / size) * cells;
            const x0 = Math.floor(fx) % cells, y0 = Math.floor(fy) % cells;
            const x1 = (x0 + 1) % cells, y1 = (y0 + 1) % cells;
            const tx = smooth(fx - Math.floor(fx)), ty = smooth(fy - Math.floor(fy));
            const a = lerp(grid[y0 * cells + x0], grid[y0 * cells + x1], tx);
            const b = lerp(grid[y1 * cells + x0], grid[y1 * cells + x1], tx);
            v += amp * lerp(a, b, ty);
            norm += amp; amp *= 0.5;
          }
          v /= norm;
          v = clamp01((v - 0.5) * contrast + 0.5);
          const i = (y * size + x) * 4;
          const b = v * 255;
          img.data[i] = img.data[i + 1] = img.data[i + 2] = b;
          img.data[i + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      return this._finish(c, { aniso: 4 });
    });
  }

  /* ---- soft radial sprite (particles, glows) -------------------------- */
  glow(size = 128, hardness = 0.25) {
    return this.cached(`glow${size}_${hardness}`, () => {
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(hardness, 'rgba(255,255,255,0.72)');
      g.addColorStop(0.55, 'rgba(255,255,255,0.18)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
      const t = this._finish(c, { mips: true, aniso: 2 });
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      return t;
    });
  }

  /* ---- puffy cloud billboard ----------------------------------------- */
  cloudPuff(size = 256, seed = 7) {
    return this.cached(`puff${size}_${seed}`, () => {
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const rng = new RNG(seed);
      ctx.clearRect(0, 0, size, size);
      // Stack soft lobes into an irregular, believable puff silhouette.
      const lobes = 22;
      for (let i = 0; i < lobes; i++) {
        const a = rng.float(0, TAU);
        const r = Math.pow(rng.next(), 0.65) * size * 0.28;
        const x = size / 2 + Math.cos(a) * r;
        const y = size / 2 + Math.sin(a) * r * 0.62;
        const rad = rng.float(size * 0.14, size * 0.30);
        const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
        const alpha = rng.float(0.16, 0.34);
        g.addColorStop(0, `rgba(255,255,255,${alpha})`);
        g.addColorStop(0.5, `rgba(255,255,255,${alpha * 0.5})`);
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(x, y, rad, 0, TAU); ctx.fill();
      }
      // Feather the border so puffs never show a hard rectangle edge.
      const vg = ctx.createRadialGradient(size / 2, size / 2, size * 0.22, size / 2, size / 2, size * 0.5);
      vg.addColorStop(0, 'rgba(0,0,0,0)');
      vg.addColorStop(1, 'rgba(0,0,0,1)');
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = vg;
      ctx.fillRect(0, 0, size, size);
      ctx.globalCompositeOperation = 'source-over';
      const t = this._finish(c, { srgb: true, aniso: 4 });
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      return t;
    });
  }

  /* ---- car livery ------------------------------------------------ */
  /**
   * Body skin: base paint, livery pattern, panel lines, rivet noise, decals.
   * Returns { map, rough } — the roughness map reuses the panel work so the
   * paint reads as real panelled metal under the env map.
   */
  livery(spec, seed = 1) {
    const key = `livery_${spec.id}`;
    return this.cached(key, () => {
      const W = 1024, H = 512;
      const c = this._canvas(W, H);
      const ctx = c.getContext('2d');
      const rng = new RNG(`${spec.id}${seed}`);
      const hex = (n) => `#${n.toString(16).padStart(6, '0')}`;
      const prim = hex(spec.colors.primary);
      const sec = hex(spec.colors.secondary);
      const acc = hex(spec.colors.accent);

      ctx.fillStyle = sec; ctx.fillRect(0, 0, W, H);

      // --- livery pattern -------------------------------------------------
      const style = spec.shape.livery;
      ctx.save();
      if (style === 'stripe') {
        ctx.fillStyle = prim; ctx.fillRect(0, H * 0.16, W, H * 0.52);
        ctx.fillStyle = acc; ctx.fillRect(0, H * 0.62, W, H * 0.045);
      } else if (style === 'blade') {
        ctx.fillStyle = prim;
        ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(W, H * 0.26); ctx.lineTo(W, H); ctx.lineTo(0, H * 0.62); ctx.closePath(); ctx.fill();
        ctx.fillStyle = acc;
        ctx.beginPath(); ctx.moveTo(0, H * 0.60); ctx.lineTo(W, H * 0.24); ctx.lineTo(W, H * 0.30); ctx.lineTo(0, H * 0.66); ctx.closePath(); ctx.fill();
      } else if (style === 'splinter') {
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = sec;
        for (let i = 0; i < 34; i++) {
          const x = rng.float(-40, W), y = rng.float(-20, H), w = rng.float(50, 210), h = rng.float(24, 90);
          ctx.beginPath();
          ctx.moveTo(x, y); ctx.lineTo(x + w, y + rng.float(-30, 30));
          ctx.lineTo(x + w * 0.7, y + h); ctx.lineTo(x - rng.float(0, 40), y + h * 0.8);
          ctx.closePath(); ctx.fill();
        }
        ctx.fillStyle = acc;
        for (let i = 0; i < 8; i++) {
          const x = rng.float(0, W), y = rng.float(0, H);
          ctx.fillRect(x, y, rng.float(40, 130), rng.float(6, 14));
        }
      } else if (style === 'hazard') {
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = sec;
        ctx.save(); ctx.translate(0, 0); ctx.rotate(-0.5);
        for (let x = -H; x < W * 1.6; x += 96) ctx.fillRect(x, -H, 44, H * 3);
        ctx.restore();
        ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(0, H * 0.74, W, H * 0.26);
      } else if (style === 'facet') {
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        for (let i = 0; i < 70; i++) {
          const x = rng.float(0, W), y = rng.float(0, H), s = rng.float(30, 120);
          ctx.fillStyle = `rgba(255,255,255,${rng.float(0.015, 0.06)})`;
          ctx.beginPath();
          ctx.moveTo(x, y); ctx.lineTo(x + s, y + rng.float(-30, 30));
          ctx.lineTo(x + s * 0.5, y + s * 0.7); ctx.closePath(); ctx.fill();
        }
      } else if (style === 'circuit') {
        ctx.fillStyle = sec; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = prim; ctx.fillRect(0, H * 0.30, W, H * 0.44);
        ctx.strokeStyle = acc; ctx.lineWidth = 3;
        for (let i = 0; i < 26; i++) {
          let x = rng.float(0, W), y = rng.float(0, H);
          ctx.beginPath(); ctx.moveTo(x, y);
          for (let s = 0; s < 4; s++) {
            if (rng.bool()) x += rng.float(-90, 90); else y += rng.float(-60, 60);
            ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      } else if (style === 'chevron') {
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = sec;
        for (let i = 0; i < 7; i++) {
          const y = H * 0.1 + i * H * 0.13;
          ctx.beginPath();
          ctx.moveTo(0, y); ctx.lineTo(W * 0.5, y + 40); ctx.lineTo(W, y);
          ctx.lineTo(W, y + 16); ctx.lineTo(W * 0.5, y + 56); ctx.lineTo(0, y + 16);
          ctx.closePath(); ctx.fill();
        }
        ctx.fillStyle = acc; ctx.fillRect(0, H * 0.02, W, 10);
      } else if (style === 'ember') {
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0, sec); g.addColorStop(0.55, prim); g.addColorStop(1, '#000000');
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
        for (let i = 0; i < 160; i++) {
          const x = rng.float(0, W), y = rng.float(H * 0.4, H);
          ctx.fillStyle = `rgba(255,${Math.floor(rng.float(90, 180))},30,${rng.float(0.05, 0.3)})`;
          ctx.fillRect(x, y, rng.float(4, 26), rng.float(2, 6));
        }
      } else if (style === 'venom') {
        // A sharp diagonal flash down the flank, with a hard accent edge.
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = sec;
        ctx.beginPath();
        ctx.moveTo(0, H); ctx.lineTo(W * 0.42, 0); ctx.lineTo(W * 0.62, 0); ctx.lineTo(W * 0.20, H);
        ctx.closePath(); ctx.fill();
        ctx.fillStyle = acc;
        ctx.beginPath();
        ctx.moveTo(W * 0.60, 0); ctx.lineTo(W * 0.66, 0); ctx.lineTo(W * 0.24, H); ctx.lineTo(W * 0.18, H);
        ctx.closePath(); ctx.fill();
      } else if (style === 'omega') {
        // Near black, with a single hot line along the shoulder.
        ctx.fillStyle = prim; ctx.fillRect(0, 0, W, H);
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0, 'rgba(255,255,255,0.05)');
        g.addColorStop(0.55, 'rgba(0,0,0,0)');
        g.addColorStop(1, 'rgba(0,0,0,0.35)');
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = acc; ctx.fillRect(0, H * 0.46, W, H * 0.022);
        ctx.fillStyle = sec;
        for (let i = 0; i < 5; i++) ctx.fillRect(W * (0.06 + i * 0.18), H * 0.50, W * 0.10, H * 0.012);
      } else if (style === 'fang') {
        ctx.fillStyle = sec; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = prim;
        for (let i = 0; i < 10; i++) {
          const x = i * (W / 10);
          ctx.beginPath();
          ctx.moveTo(x, 0); ctx.lineTo(x + W / 10, 0);
          ctx.lineTo(x + W / 20, H * rng.float(0.5, 0.9)); ctx.closePath(); ctx.fill();
        }
        ctx.fillStyle = acc; ctx.fillRect(0, H * 0.90, W, 12);
      } else { // wave
        const g = ctx.createLinearGradient(0, 0, W, H);
        g.addColorStop(0, prim); g.addColorStop(0.5, sec); g.addColorStop(1, prim);
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
        ctx.strokeStyle = acc; ctx.lineWidth = 6;
        for (let i = 0; i < 5; i++) {
          ctx.beginPath();
          for (let x = 0; x <= W; x += 16) {
            const y = H * (0.2 + i * 0.15) + Math.sin(x * 0.012 + i) * 26;
            x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }
      ctx.restore();

      // --- panel lines + rivets ------------------------------------------
      ctx.strokeStyle = 'rgba(0,0,0,0.42)';
      ctx.lineWidth = 1.6;
      for (let i = 0; i < 26; i++) {
        const x = rng.float(0, W);
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + rng.float(-24, 24), H); ctx.stroke();
      }
      for (let i = 0; i < 16; i++) {
        const y = rng.float(0, H);
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y + rng.float(-12, 12)); ctx.stroke();
      }
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      for (let i = 0; i < 900; i++) ctx.fillRect(rng.float(0, W), rng.float(0, H), 2, 2);

      // --- decals ---------------------------------------------------------
      const num = String(10 + (Math.abs(spec.id.charCodeAt(0) * 7 + spec.id.length * 13) % 89)).padStart(3, '0');
      ctx.save();
      ctx.font = 'bold 92px "Arial Black", Arial, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 5;
      ctx.textAlign = 'center';
      ctx.strokeText(num, W * 0.30, H * 0.60); ctx.fillText(num, W * 0.30, H * 0.60);
      ctx.font = 'bold 34px Arial, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.72)';
      ctx.fillText(spec.id.toUpperCase(), W * 0.72, H * 0.30);
      ctx.font = '20px Arial, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.4)';
      ctx.fillText('ALPHA SKY CIRCUIT · SANCTIONED', W * 0.72, H * 0.86);
      ctx.restore();

      // --- weathering / grime ---------------------------------------------
      for (let i = 0; i < 90; i++) {
        const x = rng.float(0, W), y = rng.float(0, H);
        const g = ctx.createRadialGradient(x, y, 0, x, y, rng.float(30, 140));
        g.addColorStop(0, `rgba(0,0,0,${rng.float(0.02, 0.10)})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g; ctx.fillRect(x - 140, y - 140, 280, 280);
      }

      // Top tier: no surface in this game is seen at a more grazing angle.
      const map = this._finish(c, { srgb: true, repeat: 1, aniso: 16 });
      map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping;

      // Roughness map derived from luminance so paint and panel lines differ.
      const rc = this._canvas(512, 256);
      const rctx = rc.getContext('2d');
      rctx.drawImage(c, 0, 0, 512, 256);
      const im = rctx.getImageData(0, 0, 512, 256);
      for (let i = 0; i < im.data.length; i += 4) {
        const l = (im.data[i] * 0.3 + im.data[i + 1] * 0.6 + im.data[i + 2] * 0.1) / 255;
        const r = clamp01(0.20 + (1 - l) * 0.30);
        im.data[i] = im.data[i + 1] = im.data[i + 2] = r * 255;
      }
      rctx.putImageData(im, 0, 0);
      const rough = this._finish(rc, { aniso: 4 });
      rough.wrapS = rough.wrapT = THREE.ClampToEdgeWrapping;

      return { map, rough };
    });
  }

  /* ---- building facade with lit windows ------------------------------- */
  facade(seed = 3, night = true) {
    return this.cached(`facade${seed}_${night}`, () => {
      const W = 256, H = 512;
      const c = this._canvas(W, H);
      const ctx = c.getContext('2d');
      const rng = new RNG(seed);
      ctx.fillStyle = night ? '#0b0e14' : '#3a4048';
      ctx.fillRect(0, 0, W, H);
      const cols = 8, rows = 20;
      const cw = W / cols, ch = H / rows;
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const on = rng.next();
          let col;
          if (night) {
            if (on < 0.42) col = `rgba(255,${Math.floor(rng.float(200, 245))},${Math.floor(rng.float(150, 215))},${rng.float(0.55, 1)})`;
            else if (on < 0.50) col = `rgba(${Math.floor(rng.float(120, 190))},${Math.floor(rng.float(210, 245))},255,${rng.float(0.4, 0.9)})`;
            else col = 'rgba(20,26,34,1)';
          } else {
            col = `rgba(${Math.floor(rng.float(70, 130))},${Math.floor(rng.float(90, 150))},${Math.floor(rng.float(110, 175))},1)`;
          }
          ctx.fillStyle = col;
          ctx.fillRect(x * cw + cw * 0.16, y * ch + ch * 0.18, cw * 0.68, ch * 0.58);
        }
      }
      ctx.fillStyle = night ? 'rgba(0,0,0,0.5)' : 'rgba(0,0,0,0.25)';
      for (let y = 0; y < rows; y++) ctx.fillRect(0, y * ch + ch * 0.86, W, 2);
      return this._finish(c, { srgb: true, aniso: 4 });
    });
  }

  /* ---- terrain detail (breaks up flat vertex colour) ------------------- */
  /**
   * Seamless multi-octave ground height, used for both the terrain albedo and
   * its normal map so the two agree. Wrap-aware value noise: sampling the
   * lattice modulo the grid size makes every octave tile, which is what lets
   * the result repeat 26× per tile without a visible seam.
   */
  _groundField(size, seed) {
    const h = new Float32Array(size * size);
    const rng = new RNG(seed);
    const octave = (grid, amp) => {
      const lat = new Float32Array(grid * grid);
      for (let i = 0; i < lat.length; i++) lat[i] = rng.next();
      const sm = (t) => t * t * (3 - 2 * t);
      for (let y = 0; y < size; y++) {
        const fy = y / size * grid, y0 = Math.floor(fy), ty = sm(fy - y0);
        const ya = (y0 % grid) * grid, yb = ((y0 + 1) % grid) * grid;
        for (let x = 0; x < size; x++) {
          const fx = x / size * grid, x0 = Math.floor(fx), tx = sm(fx - x0);
          const xa = x0 % grid, xb = (x0 + 1) % grid;
          const v = (lat[ya + xa] * (1 - tx) + lat[ya + xb] * tx) * (1 - ty)
                  + (lat[yb + xa] * (1 - tx) + lat[yb + xb] * tx) * ty;
          h[y * size + x] += v * amp;
        }
      }
    };
    // Four octaves: broad mottling down to grain.
    octave(4, 0.50); octave(9, 0.26); octave(23, 0.15); octave(61, 0.09);
    return h;
  }

  terrainDetail() {
    return this.cached('terrainDetail', () => {
      const size = 512;
      const h = this._groundField(size, 99);
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(size, size);
      const rng = new RNG(1301);
      for (let i = 0; i < size * size; i++) {
        // Centre on mid-grey: the material tints this, so the map must only
        // carry variation, never the ground's actual colour.
        const v = clamp01(0.5 + (h[i] - 0.5) * 0.95);
        // Fine grain on top, so the surface still has texture at ground level
        // where the octaves themselves are already stretched thin.
        const grain = (rng.next() - 0.5) * 0.09;
        const b = Math.round(clamp01(v + grain) * 255);
        const o = i * 4;
        // A faint warm/cool split across the range makes the ground read as
        // soil and stone rather than as grey with the biome colour painted on.
        img.data[o] = Math.min(255, b + 8);
        img.data[o + 1] = b;
        img.data[o + 2] = Math.max(0, b - 7);
        img.data[o + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      // Tiled tightly across each terrain tile: at repeat 1 the pattern spans
      // kilometres and reads as dithering rather than ground detail.
      return this._finish(c, { repeat: 23, aniso: 8 });
    });
  }

  /**
   * Normal map for the ground, derived from the same field as the albedo, so
   * the bumps you can see are the bumps that catch the light. This is the
   * single biggest lift in how solid the terrain reads from low altitude.
   */
  terrainNormal() {
    return this.cached('terrainNormal', () => {
      const size = 512;
      const h = this._groundField(size, 99);
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(size, size);
      const S = 2.6;                                  // slope strength
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const l = h[y * size + ((x - 1 + size) % size)];
          const r = h[y * size + ((x + 1) % size)];
          const u = h[((y - 1 + size) % size) * size + x];
          const d = h[((y + 1) % size) * size + x];
          const nx = clamp01(0.5 + (l - r) * S);
          const ny = clamp01(0.5 + (d - u) * S);
          const o = (y * size + x) * 4;
          img.data[o] = Math.round(nx * 255);
          img.data[o + 1] = Math.round(ny * 255);
          img.data[o + 2] = 255;
          img.data[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      // A DIFFERENT repeat from the albedo on purpose. Matching them makes the
      // two patterns beat together into a visible corduroy across the ground;
      // decorrelating the tiling breaks that up into surface noise.
      return this._finish(c, { repeat: 17, aniso: 8, srgb: false });
    });
  }

  /** Normal map for water/ice — cheap ripple detail. */
  rippleNormal() {
    return this.cached('rippleNormal', () => {
      const size = 256;
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(size, size);
      const rng = new RNG(31);
      const grid = 8;
      const h = new Float32Array(size * size);
      const pts = [];
      for (let i = 0; i < grid * grid; i++) pts.push({ x: rng.float(0, size), y: rng.float(0, size), r: rng.float(20, 70), p: rng.float(0, TAU) });
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        let v = 0;
        for (const p of pts) {
          const dx = Math.abs(x - p.x), dy = Math.abs(y - p.y);
          const ddx = Math.min(dx, size - dx), ddy = Math.min(dy, size - dy);
          const d = Math.hypot(ddx, ddy);
          v += Math.cos(d / p.r * TAU + p.p) * Math.exp(-d / (p.r * 2.5));
        }
        h[y * size + x] = v;
      }
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const l = h[y * size + ((x - 1 + size) % size)], r = h[y * size + ((x + 1) % size)];
        const u = h[((y - 1 + size) % size) * size + x], d = h[((y + 1) % size) * size + x];
        const nx = clamp01((l - r) * 0.25 + 0.5), ny = clamp01((u - d) * 0.25 + 0.5);
        const i = (y * size + x) * 4;
        img.data[i] = nx * 255; img.data[i + 1] = ny * 255; img.data[i + 2] = 255; img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      return this._finish(c, { repeat: 1, aniso: 4 });
    });
  }

  /** Streak sprite for rain / speed particles. */
  streak() {
    return this.cached('streak', () => {
      const w = 16, h = 128;
      const c = this._canvas(w, h);
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.35, 'rgba(255,255,255,0.85)');
      g.addColorStop(0.65, 'rgba(255,255,255,0.85)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(w * 0.34, 0, w * 0.32, h);
      const t = this._finish(c, { mips: true, aniso: 2 });
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      return t;
    });
  }

  /** Hex-grid energy panel used by checkpoints and shields. */
  hexEnergy() {
    return this.cached('hexEnergy', () => {
      const size = 256;
      const c = this._canvas(size, size);
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 2.5;
      const r = 26, hStep = r * 1.5, vStep = Math.sqrt(3) * r;
      for (let row = -1; row * hStep < size + r; row++) {
        for (let col = -1; col * vStep < size + r; col++) {
          const cx = row * hStep;
          const cy = col * vStep + (row % 2 ? vStep / 2 : 0);
          ctx.beginPath();
          for (let i = 0; i < 6; i++) {
            const a = i * Math.PI / 3;
            const px = cx + Math.cos(a) * r * 0.88, py = cy + Math.sin(a) * r * 0.88;
            i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
          }
          ctx.closePath(); ctx.stroke();
        }
      }
      return this._finish(c, { repeat: 1, aniso: 4 });
    });
  }

  /* ---- the coaster deck -------------------------------------------------
   * The road surface is authored ACROSS the deck rather than along it: u runs
   * from the left rail to the right one and v runs down the road, so one
   * texture carries the whole cross-section — shoulder hazard stripes, solid
   * edge lines, dashed lane dividers and the surface itself — and the road
   * mesh only has to repeat it in v. Widening the deck therefore widens the
   * lanes rather than tiling a second copy of the markings across it.
   *
   * The hazard stripes on the shoulders are not decoration. They are the one
   * cue that tells you, at three hundred and eighty, exactly where the deck
   * stops — and the drop off a sky road is the whole game.
   * -------------------------------------------------------------------- */
  roadSurface(style = 'tarmac') {
    return this.cached(`road_${style}`, () => {
      const W = 512, H = 512;
      const c = this._canvas(W, H);
      const ctx = c.getContext('2d');
      const P = ROAD_PALETTE[style] || ROAD_PALETTE.tarmac;
      const rng = new RNG(hashSeed(`road:${style}`));

      ctx.fillStyle = P.base;
      ctx.fillRect(0, 0, W, H);

      /* Surface grain. Aggregate for tarmac, grain for timber, crystal for
       * ice — one loop, three characters, because the difference between a
       * road you believe and one you do not is almost entirely this. */
      const img = ctx.getImageData(0, 0, W, H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          let n = (rng.next() - 0.5) * P.grain * 255;
          if (P.streak) n += Math.sin(y * 0.09 + Math.sin(x * 0.013) * 3) * P.streak * 255;
          if (P.plank && y % 64 < 2) n -= 46;                 // transverse plank joints
          img.data[i] = clamp(img.data[i] + n, 0, 255);
          img.data[i + 1] = clamp(img.data[i + 1] + n, 0, 255);
          img.data[i + 2] = clamp(img.data[i + 2] + n * 1.05, 0, 255);
        }
      }
      ctx.putImageData(img, 0, 0);

      // Long, faint tyre polish down the racing lanes.
      ctx.globalAlpha = 0.10;
      ctx.fillStyle = P.polish;
      for (const u of [0.30, 0.70]) ctx.fillRect(u * W - 26, 0, 52, H);
      ctx.globalAlpha = 1;

      // Shoulder hazard stripes — the edge of the world, in high-vis.
      const sh = Math.round(W * 0.055);
      for (const x0 of [0, W - sh]) {
        ctx.fillStyle = P.shoulder;
        ctx.fillRect(x0, 0, sh, H);
        ctx.fillStyle = P.shoulderAlt;
        for (let y = 0; y < H; y += 48) ctx.fillRect(x0, y, sh, 24);
      }

      // Solid edge lines just inboard of the shoulders.
      ctx.fillStyle = P.line;
      ctx.fillRect(sh + 3, 0, 6, H);
      ctx.fillRect(W - sh - 9, 0, 6, H);

      // Dashed lane dividers. Three lanes each way is what the deck is for.
      for (const u of [1 / 3, 2 / 3]) {
        const x = Math.round(u * W) - 2;
        for (let y = 0; y < H; y += 96) ctx.fillRect(x, y, 5, 54);
      }

      // Centre line: a double stripe, in the venue's own accent.
      ctx.fillStyle = P.centre;
      ctx.fillRect(W / 2 - 8, 0, 5, H);
      ctx.fillRect(W / 2 + 3, 0, 5, H);

      const tex = this._finish(c, { srgb: true, aniso: 16 });
      // u must NOT tile: it is the cross-section, and a repeat there would put
      // a second set of edge lines through the middle of the road.
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(1, 1);
      return tex;
    });
  }

  /** Roughness companion for the deck: polished lanes, coarse shoulders. */
  roadRough(style = 'tarmac') {
    return this.cached(`roadRough_${style}`, () => {
      const W = 128, H = 128;
      const c = this._canvas(W, H);
      const ctx = c.getContext('2d');
      const P = ROAD_PALETTE[style] || ROAD_PALETTE.tarmac;
      const rng = new RNG(hashSeed(`roadRough:${style}`));
      const base = Math.round(P.rough * 255);
      const img = ctx.createImageData(W, H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const u = x / W;
          // The racing lanes are polished; everything outboard of them is not.
          const lane = Math.min(Math.abs(u - 0.30), Math.abs(u - 0.70));
          const v = base - (lane < 0.08 ? 44 : 0) + (rng.next() - 0.5) * 34;
          const i = (y * W + x) * 4;
          img.data[i] = img.data[i + 1] = img.data[i + 2] = clamp(v, 0, 255);
          img.data[i + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      const tex = this._finish(c, { aniso: 8 });
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(1, 1);
      return tex;
    });
  }
}

/**
 * Deck palettes, one per venue road style. `rough` is the base roughness the
 * roughness map is built around — ice is glass, timber is not.
 */
/* ===========================================================================
 * ROAD SURFACE PALETTE — GREYSCALE ONLY
 * ------------------------------------------------------------------------
 * Every venue's road is built from greys and blacks. Not as a restriction to
 * work around: a road is asphalt, concrete and paint, and the moment you put
 * a saturated hue on it the eye stops reading it as a surface and starts
 * reading it as a decal. The old palette ran a red hazard block down both
 * shoulders and a red centre line, and against a blue-grey deck that red was
 * the single most dominant colour on screen — it was the road, visually.
 *
 * The venues still differ, and they differ the way real roads do: in VALUE
 * and in how warm or cool the grey is. Desert asphalt is bleached and warm,
 * forest timber-deck is dark and cool, the glacier is near-white, the city is
 * almost black. Hue does none of that work; light does all of it.
 * ======================================================================== */
const ROAD_PALETTE = {
  tarmac:    { base: '#22262c', grain: 0.13, polish: '#6d7480', shoulder: '#2a2d33', shoulderAlt: '#d5dae0', line: '#e8ecf0', centre: '#c3c9d1', rough: 0.78 },
  sandstone: { base: '#3d3b37', grain: 0.16, polish: '#8e8a82', shoulder: '#2c2a27', shoulderAlt: '#cfcac2', line: '#efeae1', centre: '#b5b0a8', rough: 0.84, streak: 0.012 },
  timber:    { base: '#2f2d2a', grain: 0.15, polish: '#7d7973', shoulder: '#201f1d', shoulderAlt: '#c9c5bf', line: '#e2ded6', centre: '#aaa7a1', rough: 0.88, plank: 1, streak: 0.02 },
  ice:       { base: '#a9b0b6', grain: 0.09, polish: '#e8eef2', shoulder: '#767c82', shoulderAlt: '#3d4247', line: '#ffffff', centre: '#5b6167', rough: 0.30, streak: 0.018 },
  neonSteel: { base: '#14171d', grain: 0.10, polish: '#4d5462', shoulder: '#0c0e12', shoulderAlt: '#b9c2cc', line: '#dfe4ea', centre: '#98a1ab', rough: 0.52 },
  stone:     { base: '#47453f', grain: 0.18, polish: '#8b877d', shoulder: '#302e2b', shoulderAlt: '#c6c2b9', line: '#ddd9d1', centre: '#a7a39b', rough: 0.86 },
};

/* ===========================================================================
 * MATERIAL LIBRARY
 * ======================================================================== */

export class MaterialLibrary {
  constructor(textures) {
    this.tex = textures;
    this.cache = new Map();
    this.envMap = null;
    this.tracked = [];    // materials that need envMap re-assignment
    this.energyMats = []; // materials with a uTime uniform
    this.waterMats = [];  // water surfaces, driven by sky + weather each frame
  }

  _track(m) { this.tracked.push(m); if (this.envMap) m.envMap = this.envMap; return m; }

  setEnvMap(env) {
    this.envMap = env;
    for (const m of this.tracked) { m.envMap = env; m.needsUpdate = false; }
  }

  carBody(spec) {
    return this.cached(`body_${spec.id}`, () => {
      const { map, rough } = this.tex.livery(spec);
      return this._track(new THREE.MeshStandardMaterial({
        map, roughnessMap: rough, metalness: 0.72, roughness: 1.0,
        envMapIntensity: 1.35, color: 0xffffff,
      }));
    });
  }

  carGlass(spec, transmission = false) {
    return this.cached(`glass_${spec.id}_${transmission}`, () => {
      if (transmission) {
        return this._track(new THREE.MeshPhysicalMaterial({
          color: 0x0a1420, metalness: 0.0, roughness: 0.04, transmission: 0.82,
          thickness: 0.4, ior: 1.45, envMapIntensity: 2.6, transparent: true, opacity: 1.0,
          clearcoat: 1.0, clearcoatRoughness: 0.02, side: THREE.DoubleSide,
        }));
      }
      return this._track(new THREE.MeshStandardMaterial({
        color: 0x101c2c, metalness: 0.15, roughness: 0.06, envMapIntensity: 3.2,
        transparent: true, opacity: 0.62, side: THREE.DoubleSide,
      }));
    });
  }

  carMetal(spec) {
    return this.cached(`metal_${spec.id}`, () => this._track(new THREE.MeshStandardMaterial({
      color: 0x9aa0a8, metalness: 1.0, roughness: 0.34, envMapIntensity: 1.6,
    })));
  }

  carDark() {
    return this.cached('dark', () => this._track(new THREE.MeshStandardMaterial({
      color: 0x14171c, metalness: 0.5, roughness: 0.72, envMapIntensity: 0.5,
    })));
  }

  carEmissive(spec) {
    return this.cached(`emis_${spec.id}`, () => new THREE.MeshBasicMaterial({
      color: spec.colors.emissive, toneMapped: false,
    }));
  }

  navLight(color) {
    return this.cached(`nav_${color}`, () => new THREE.MeshBasicMaterial({ color, toneMapped: false }));
  }

  /** Additive energy material used by gates, rings and shields. */
  energy(color, opts = {}) {
    const key = `energy_${color}_${JSON.stringify(opts)}`;
    return this.cached(key, () => {
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: opts.side || THREE.DoubleSide,
        uniforms: {
          uColor: { value: new THREE.Color(color) },
          uTime: { value: 0 },
          uIntensity: { value: opts.intensity ?? 1.0 },
          uScroll: { value: opts.scroll ?? 1.0 },
          uHex: { value: this.tex.hexEnergy() },
          uHexScale: { value: opts.hexScale ?? 3.0 },
          uFresnel: { value: opts.fresnel ?? 1.6 },
          uPulse: { value: opts.pulse ?? 1.0 },
        },
        vertexShader: /* glsl */`
          varying vec2 vUv; varying vec3 vNormalW; varying vec3 vViewDir;
          void main() {
            vUv = uv;
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vNormalW = normalize(mat3(modelMatrix) * normal);
            vViewDir = normalize(cameraPosition - wp.xyz);
            gl_Position = projectionMatrix * viewMatrix * wp;
          }`,
        fragmentShader: /* glsl */`
          uniform vec3 uColor; uniform float uTime, uIntensity, uScroll, uHexScale, uFresnel, uPulse;
          uniform sampler2D uHex;
          varying vec2 vUv; varying vec3 vNormalW; varying vec3 vViewDir;
          void main() {
            float fres = pow(1.0 - abs(dot(normalize(vNormalW), normalize(vViewDir))), uFresnel);
            vec2 huv = vUv * uHexScale + vec2(0.0, -uTime * 0.18 * uScroll);
            float hex = texture2D(uHex, huv).r;
            float band = sin((vUv.y * 10.0 - uTime * 2.2 * uScroll)) * 0.5 + 0.5;
            band = pow(band, 3.0);
            float pulse = 0.72 + 0.28 * sin(uTime * 3.1) * uPulse;
            float a = clamp((fres * 0.85 + hex * 0.35 + band * 0.5) * uIntensity * pulse, 0.0, 1.0);
            // Premultiplied: with additive blending an unweighted base colour
            // would add light across the entire silhouette, not just where the
            // field is actually bright.
            gl_FragColor = vec4(uColor * a * (0.55 + a * 1.1), a);
          }`,
      });
      this.energyMats.push(mat);
      return mat;
    });
  }

  terrain() {
    return this.cached('terrain', () => this._track(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.94, metalness: 0.02,
      map: this.tex.terrainDetail(), envMapIntensity: 0.95,
      // Relief on the ground surface itself. The clipmap mesh is far too
      // coarse to carry this geometrically at any sane vertex budget, so the
      // normal map is what turns a shaded plane into terrain you can read.
      normalMap: this.tex.terrainNormal(),
      // Restrained: the ground is seen from hundreds of metres up at Mach 15,
      // where a strong normal map turns into shimmer rather than detail.
      normalScale: new THREE.Vector2(0.62, 0.62),
    })));
  }

  water(color) {
    return this.cached(`water_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.08, metalness: 0.35, envMapIntensity: 2.2,
      normalMap: this.tex.rippleNormal(), transparent: true, opacity: 0.92,
    })));
  }

  /**
   * Open water.
   *
   * The old surface was one flat plane wearing a 256 px normal map tiled a
   * thousand times across a hundred kilometres. Everything wrong with it came
   * from that: the tiling read as square blocks close up, the sub-pixel normals
   * aliased into a field of white sparkles at range, and a mirror-smooth
   * roughness turned every one of those sparkles into a specular pop.
   *
   * This replaces the texture entirely with analytic waves evaluated per pixel.
   * Six octaves of travelling sine ridges, differentiated for the normal, so
   * there is no texture and therefore no tiling at any distance. The octave
   * amplitudes fall off with distance from the camera — the fix for the
   * glitter, because it removes the detail that cannot be resolved rather than
   * trying to filter it afterwards — and the specular is one controlled
   * Blinn lobe with a roughness that widens with distance, which turns the
   * scattered sparkle into a single coherent sun track on the water.
   *
   * Colour comes from a Fresnel blend between depth-graded water and the sky
   * gradient, so the sea takes the mood of whatever time of day and weather
   * the venue is running.
   */
  waterSurface(deep, shallow) {
    const key = `waterS_${deep}_${shallow}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const m = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uDeep: { value: new THREE.Color(deep) },
        uShallow: { value: new THREE.Color(shallow) },
        uSunDir: { value: new THREE.Vector3(0.3, 0.4, -0.86) },
        uSunColor: { value: new THREE.Color(0xfff0d8) },
        uZenith: { value: new THREE.Color(0x2b5f9e) },
        uHorizon: { value: new THREE.Color(0xbcd4e8) },
        uWind: { value: new THREE.Vector2(1, 0.35) },
        uChop: { value: 1 },            // wave amplitude, driven by weather
        uOpacity: { value: 0.94 },
        uFogColor: { value: new THREE.Color(0xbcd4e8) },
        uFogNear: { value: 4000 },
        uFogFar: { value: 42000 },
      },
      vertexShader: /* glsl */`
        varying vec3 vWorld;
        void main(){
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform float uTime, uChop, uOpacity, uFogNear, uFogFar;
        uniform vec3 uDeep, uShallow, uSunDir, uSunColor, uZenith, uHorizon, uFogColor;
        uniform vec2 uWind;
        varying vec3 vWorld;

        /* One travelling wave train. Returns height and writes the analytic
         * gradient, so the normal is exact rather than sampled — no texture,
         * no tiling, no aliasing. */
        float wave(vec2 p, vec2 dir, float len, float speed, float t, inout vec2 grad) {
          float k = 6.28318 / len;
          float ph = dot(p, dir) * k + t * speed * k;
          // Sharpened crests: real water has narrow peaks and broad troughs.
          float s = sin(ph);
          float h = s;
          float d = cos(ph) * k;
          grad += dir * d;
          return h;
        }

        void main(){
          vec3 V = cameraPosition - vWorld;
          float dist = length(V);
          V /= dist;

          /* --- detail LOD ---------------------------------------------------
           * Each octave fades out once its wavelength drops below what this
           * pixel can resolve. This is the whole reason the surface stops
           * sparkling: the detail is removed before it can alias, instead of
           * being drawn and then fought with. */
          vec2 p = vWorld.xz;
          vec2 grad = vec2(0.0);
          float amp = 1.0;
          float len = 260.0;
          float t = uTime;
          vec2 d1 = normalize(uWind + vec2(0.001));
          float h = 0.0;
          float norm = 0.0;
          for (int i = 0; i < 6; i++) {
            // Rotate each octave so the swell is not one repeating direction.
            float a = float(i) * 1.9;
            vec2 dir = normalize(vec2(d1.x * cos(a) - d1.y * sin(a), d1.x * sin(a) + d1.y * cos(a)));
            // Resolve limit: fade the octave as the wavelength approaches the
            // on-screen size of a pixel at this distance.
            float fade = smoothstep(0.0, 1.0, clamp(len * 900.0 / max(dist, 1.0) - 0.35, 0.0, 1.0));
            vec2 g = vec2(0.0);
            h += wave(p, dir, len, 7.0 + float(i) * 2.2, t, g) * amp * fade;
            grad += g * amp * fade;
            norm += amp * fade;
            amp *= 0.62;
            len *= 0.47;
          }
          float chop = uChop * 0.020;
          vec3 N = normalize(vec3(-grad.x * chop, 1.0, -grad.y * chop));

          /* --- sky and sun ------------------------------------------------ */
          vec3 R = reflect(-V, N);
          float up = clamp(R.y, 0.0, 1.0);
          vec3 sky = mix(uHorizon, uZenith, pow(up, 0.55));

          // Fresnel: water is nearly a mirror at grazing angles and nearly
          // transparent looking straight down, which is most of what makes it
          // read as water rather than as a coloured plane.
          float f = clamp(dot(N, V), 0.0, 1.0);
          float fres = 0.02 + 0.98 * pow(1.0 - f, 5.0);

          // Depth grading: shallow where the surface faces you, deep at range.
          vec3 body = mix(uShallow, uDeep, smoothstep(0.0, 0.55, 1.0 - f));

          vec3 col = mix(body, sky, fres);

          /* --- specular ----------------------------------------------------
           * One lobe, widening with distance. A constant tight lobe is exactly
           * what produced the field of white dots: at range every wave facet
           * either hits the mirror angle or misses it entirely. Widening it
           * merges them into a sun track. */
          vec3 L = normalize(uSunDir);
          vec3 H = normalize(L + V);
          float rough = mix(0.10, 0.40, clamp(dist / 26000.0, 0.0, 1.0));
          float shin = 2.0 / (rough * rough) - 2.0;
          float spec = pow(max(dot(N, H), 0.0), shin) * (shin + 8.0) / 25.13;
          // Gated on the sun being ABOVE the horizon, not on it being high.
          // A low sun is when the track across the water is at its longest and
          // most dramatic — fading it out at sunset threw away the best light
          // the shader ever gets.
          spec *= smoothstep(-0.04, 0.10, L.y);
          // Rolled off rather than left to run away: an unbounded Blinn lobe
          // clips to a flat white blob at the centre of the sun track, which
          // is the one bit of glare that reads as a bug rather than as sun.
          spec = spec / (1.0 + spec * 0.55);
          col += uSunColor * spec * 1.15 * fres;

          /* --- crest detail ---------------------------------------------
           * Sub-surface scatter through the top of a wave, plus a thin band of
           * broken white right on the sharpest crests. Both are gated on the
           * same resolve limit as the octaves, so they add detail up close and
           * quietly disappear before they can turn into speckle at range. */
          float crest = clamp(h / max(norm, 0.001), 0.0, 1.0);
          float near = 1.0 - clamp(dist / 9000.0, 0.0, 1.0);
          col += uShallow * crest * 0.16;
          float foam = smoothstep(0.72, 0.97, crest) * near * clamp(uChop - 0.5, 0.0, 1.6);
          col = mix(col, vec3(0.86, 0.92, 0.95), foam * 0.35);

          // Match the scene fog so the horizon does not cut a hard line.
          float fog = clamp((dist - uFogNear) / max(1.0, uFogFar - uFogNear), 0.0, 1.0);
          col = mix(col, uFogColor, fog * fog);

          gl_FragColor = vec4(col, mix(uOpacity, 1.0, fres * 0.6));
        }`,
    });
    // Deliberately not _track()ed: it is a ShaderMaterial doing its own sky
    // reflection, so an assigned envMap would be an unused property.
    this.cache.set(key, m);
    this.waterMats.push(m);
    // Pick up whatever sky is already configured — see syncWater().
    this._applyWaterEnv(m);
    return m;
  }

  rock(color) {
    return this.cached(`rock_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.92, metalness: 0.03, flatShading: true, envMapIntensity: 0.5,
    })));
  }

  foliage(color) {
    return this.cached(`foliage_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.88, metalness: 0.0, envMapIntensity: 0.4, flatShading: true,
    })));
  }

  building(night) {
    return this.cached(`building_${night}`, () => this._track(new THREE.MeshStandardMaterial({
      map: this.tex.facade(3, night), color: 0xffffff,
      roughness: 0.42, metalness: 0.55, envMapIntensity: 1.1,
      emissiveMap: night ? this.tex.facade(3, true) : null,
      emissive: night ? 0xffffff : 0x000000,
      emissiveIntensity: night ? 0.85 : 0,
    })));
  }

  structure(color, metal = 0.5, rough = 0.6) {
    return this.cached(`struct_${color}_${metal}_${rough}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: rough, metalness: metal, envMapIntensity: 0.9,
    })));
  }

  emissiveBasic(color) {
    return this.cached(`eb_${color}`, () => new THREE.MeshBasicMaterial({ color, toneMapped: false }));
  }

  /* ---- the coaster road -------------------------------------------------
   * Four materials and no more, because the deck is drawn every frame from
   * the moment the countdown ends until the run is over, and it is the one
   * mesh the camera is never not looking at.
   *
   *   deck   the driving surface, with the cross-section markings on it
   *   shell  the curbs, the side skirts and the underside box beam
   *   rail   the guard rail, emissive, and therefore over the bloom threshold
   *   pylon  everything below the deck holding it up
   * -------------------------------------------------------------------- */
  roadDeck(style) {
    return this.cached(`deck_${style}`, () => this._track(new THREE.MeshStandardMaterial({
      map: this.tex.roadSurface(style),
      roughnessMap: this.tex.roadRough(style),
      color: 0xffffff, roughness: 1.0,
      metalness: style === 'ice' ? 0.28 : style === 'neonSteel' ? 0.42 : 0.10,
      envMapIntensity: style === 'ice' ? 1.6 : 0.85,
      side: THREE.DoubleSide,
    })));
  }

  roadShell(color) {
    return this.cached(`shell_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.62, metalness: 0.58, envMapIntensity: 1.0,
      side: THREE.DoubleSide,
    })));
  }

  /**
   * The guard rail.
   *
   * It used to be an unlit, untone-mapped MeshBasicMaterial so it would punch
   * through the bloom — which turned a barrier into a glowing slab running the
   * length of the road, and at the widths this rail is drawn at, the single
   * most dominant colour on screen. It is a concrete-and-steel barrier now:
   * lit like everything else, so it takes the venue's own light and reads as
   * part of the road rather than as a stripe painted over it. A trace of
   * emissive keeps it legible at night without lighting up the sky.
   */
  roadRail(color) {
    return this.cached(`rail_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.58, metalness: 0.34, envMapIntensity: 0.9,
      emissive: 0x0b0d10, emissiveIntensity: 0.55,
      side: THREE.DoubleSide,
    })));
  }

  pylon(color) {
    return this.cached(`pylon_${color}`, () => this._track(new THREE.MeshStandardMaterial({
      color, roughness: 0.74, metalness: 0.44, envMapIntensity: 0.7,
    })));
  }

  cached(key, fn) { if (!this.cache.has(key)) this.cache.set(key, fn()); return this.cache.get(key); }

  update(time) {
    for (const m of this.energyMats) m.uniforms.uTime.value = time;
    for (const m of this.waterMats) m.uniforms.uTime.value = time;
  }

  /**
   * Point every water surface at the current sky. Called when the venue is
   * configured and whenever the weather transitions, so the sea reflects the
   * sky it is actually under rather than a fixed blue.
   */
  syncWater(sky, fog, chop = 1) {
    // Remembered, because the venue is configured BEFORE the world builds its
    // terrain — so the water material does not exist yet at the moment the sky
    // is set, and without this it would spend the whole run reflecting the
    // default midday blue whatever the venue actually looks like.
    this._waterEnv = { sky, fog, chop };
    for (const m of this.waterMats) this._applyWaterEnv(m);
  }

  _applyWaterEnv(m) {
    const e = this._waterEnv;
    if (!e) return;
    const u = m.uniforms;
    u.uSunDir.value.copy(e.sky.sunDirection);
    u.uSunColor.value.copy(e.sky.sunColor);
    u.uZenith.value.copy(e.sky.uniforms.uZenith.value);
    u.uHorizon.value.copy(e.sky.uniforms.uHorizon.value);
    u.uChop.value = e.chop;
    if (e.fog) {
      u.uFogColor.value.copy(e.fog.color);
      u.uFogNear.value = e.fog.near ?? 4000;
      u.uFogFar.value = e.fog.far ?? 42000;
    }
  }

  dispose() {
    for (const m of this.cache.values()) {
      if (m.dispose) m.dispose();
      else if (m.map) { m.map.dispose?.(); m.rough?.dispose?.(); }
    }
    this.cache.clear(); this.tracked.length = 0; this.energyMats.length = 0;
    this.waterMats.length = 0;
    this._waterEnv = null;
  }
}

/* ===========================================================================
 * SKY SYSTEM
 * ------------------------------------------------------------------------
 * A single analytic sky shader drives everything: gradient, sun/mie glow,
 * horizon haze, star field, moon, cloud band and weather tint. The same
 * material feeds a small off-screen sphere that the PMREM generator turns
 * into the scene environment map, so reflections always match the weather.
 * ======================================================================== */

export class SkySystem {
  constructor(scene) {
    this.scene = scene;
    this.uniforms = {
      uSunDir: { value: new THREE.Vector3(0.3, 0.4, -0.86) },
      uSunColor: { value: new THREE.Color(0xfff0d8) },
      uZenith: { value: new THREE.Color(0x2a5fa8) },
      uHorizon: { value: new THREE.Color(0xbcd4e8) },
      uGround: { value: new THREE.Color(0x4a4f52) },
      uHaze: { value: new THREE.Color(0xd8e4ee) },
      uTime: { value: 0 },
      uStars: { value: 0 },
      uCloud: { value: 0.4 },
      uCloudColor: { value: new THREE.Color(0xffffff) },
      uCloudDark: { value: new THREE.Color(0x8a97a6) },
      uExposure: { value: 1 },
      uSunSize: { value: 1 },
      uTint: { value: new THREE.Color(0x000000) },
      uTintAmt: { value: 0 },
      uCeiling: { value: 0 },
    };

    const geo = new THREE.SphereGeometry(1, 40, 24);
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      vertexShader: /* glsl */`
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_Position.z = gl_Position.w; // force to far plane
        }`,
      fragmentShader: /* glsl */`
        varying vec3 vDir;
        uniform vec3 uSunDir, uSunColor, uZenith, uHorizon, uGround, uHaze, uCloudColor, uCloudDark, uTint;
        uniform float uTime, uStars, uCloud, uExposure, uSunSize, uTintAmt, uCeiling;

        float hash(vec2 p){ p = fract(p*vec2(443.897,441.423)); p += dot(p,p+19.19); return fract(p.x*p.y); }
        float vnoise(vec2 p){
          vec2 i = floor(p), f = fract(p);
          f = f*f*(3.0-2.0*f);
          float a = hash(i), b = hash(i+vec2(1,0)), c = hash(i+vec2(0,1)), d = hash(i+vec2(1,1));
          return mix(mix(a,b,f.x), mix(c,d,f.x), f.y);
        }
        float fbm(vec2 p){
          float v = 0.0, a = 0.5;
          for(int i=0;i<5;i++){ v += a*vnoise(p); p *= 2.07; a *= 0.5; }
          return v;
        }

        void main() {
          vec3 dir = normalize(vDir);
          float h = dir.y;
          float sunDot = dot(dir, normalize(uSunDir));

          // --- base gradient: zenith -> horizon -> below-horizon ground haze
          float up = clamp(h, 0.0, 1.0);
          vec3 sky = mix(uHorizon, uZenith, pow(up, 0.42));
          float belowT = clamp(-h * 3.2, 0.0, 1.0);
          sky = mix(sky, uGround, belowT * 0.88);

          // --- horizon haze band (aerial perspective)
          float hazeBand = exp(-abs(h) * 11.0);
          sky = mix(sky, uHaze, hazeBand * 0.42);

          // --- mie forward scattering around the sun
          float mie = pow(max(sunDot, 0.0), 8.0) * 0.55 + pow(max(sunDot, 0.0), 2.0) * 0.16;
          sky += uSunColor * mie * (0.6 + hazeBand * 0.9);

          // --- sun disc with soft limb
          float sunAng = acos(clamp(sunDot, -1.0, 1.0));
          float disc = 1.0 - smoothstep(0.010 * uSunSize, 0.028 * uSunSize, sunAng);
          float bloomRing = exp(-sunAng * 30.0 / uSunSize) * 0.38;
          sky += uSunColor * (disc * 5.5 + bloomRing);

          // --- moon when the sun is below the horizon
          if (uStars > 0.02) {
            vec3 moonDir = normalize(vec3(-uSunDir.x, abs(uSunDir.y) + 0.55, -uSunDir.z));
            float mAng = acos(clamp(dot(dir, moonDir), -1.0, 1.0));
            float moon = 1.0 - smoothstep(0.014, 0.020, mAng);
            float mGlow = exp(-mAng * 16.0) * 0.35;
            sky += vec3(0.85, 0.90, 1.0) * (moon * 4.0 + mGlow) * uStars;
          }

          // --- stars
          if (uStars > 0.02 && h > -0.05) {
            vec2 sp = dir.xz / max(abs(dir.y) + 0.28, 0.05) * 46.0;
            float s = hash(floor(sp));
            float tw = 0.6 + 0.4 * sin(uTime * (1.5 + s * 4.0) + s * 40.0);
            float star = step(0.9955, s) * tw;
            float star2 = step(0.9990, hash(floor(sp * 2.3) + 17.0)) * tw * 2.2;
            sky += vec3(0.85, 0.92, 1.0) * (star + star2) * uStars * clamp(h * 4.0, 0.0, 1.0);
          }

          // --- distant cloud deck (cheap analytic layer well above the horizon)
          // Deliberately not painted down onto the horizon line: the haze band
          // owns that, and overlapping the two produces a flat white veil.
          if (uCloud > 0.02 && h > 0.02) {
            vec2 cp = dir.xz / max(h + 0.12, 0.07);
            float n = fbm(cp * 0.50 + vec2(uTime * 0.006, uTime * 0.004));
            float n2 = fbm(cp * 1.5 - vec2(uTime * 0.011, 0.0));
            float cover = smoothstep(0.58 - uCloud * 0.26, 0.92 - uCloud * 0.16, n * 0.70 + n2 * 0.30);
            float fade = smoothstep(0.06, 0.34, h) * (1.0 - smoothstep(0.55, 1.0, h));
            float lit = clamp(dot(normalize(vec3(dir.x, 0.55, dir.z)), normalize(uSunDir)) * 0.5 + 0.45, 0.0, 1.2);
            vec3 cc = mix(uCloudDark, uCloudColor, lit);
            cc += uSunColor * pow(max(sunDot, 0.0), 8.0) * 0.35;
            sky = mix(sky, cc, cover * fade * clamp(uCloud, 0.0, 1.0) * 0.72);
          }

          // --- cavern ceiling (Undervault) darkens everything above
          if (uCeiling > 0.01) {
            float c = smoothstep(0.02, 0.45, h);
            sky = mix(sky, vec3(0.035, 0.030, 0.026), c * uCeiling);
          }

          sky = mix(sky, uTint, uTintAmt);
          gl_FragColor = vec4(sky * uExposure, 1.0);
        }`,
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1000;
    this.mesh.scale.setScalar(1);
    this.mesh.matrixAutoUpdate = false;
    scene.add(this.mesh);

    // Dedicated micro-scene for PMREM env capture (shares the material).
    this.envScene = new THREE.Scene();
    this.envMesh = new THREE.Mesh(new THREE.SphereGeometry(50, 24, 16), this.material);
    this.envScene.add(this.envMesh);

    this.sunDirection = new THREE.Vector3(0.3, 0.4, -0.86);
    this.fogColor = new THREE.Color(0xbcd4e8);
    this.sunColor = new THREE.Color(0xfff0d8);
    this.ambientColor = new THREE.Color(0x8aa4c8);
    this.groundColor = new THREE.Color(0x6b7264);
    this.sunIntensity = 3.5;
  }

  /** Apply a biome + weather + time-of-day combination. */
  configure(biome, weatherId, timeId) {
    const w = WEATHER[weatherId] || WEATHER.clear;
    const t = TIME_OF_DAY[timeId] || TIME_OF_DAY.noon;
    const u = this.uniforms;

    const elev = t.elev * DEG, azim = t.azim * DEG;
    this.sunDirection.set(
      Math.cos(elev) * Math.sin(azim),
      Math.sin(elev),
      Math.cos(elev) * Math.cos(azim),
    ).normalize();
    u.uSunDir.value.copy(this.sunDirection);

    const sunCol = new THREE.Color(t.sun);
    const dayFactor = clamp01((t.elev + 8) / 40);
    // Sky palette: deep blue high, warm haze low, weather desaturates it.
    const zen = new THREE.Color().setHSL(0.585, lerp(0.25, 0.72, dayFactor), lerp(0.05, 0.34, dayFactor));
    const hor = new THREE.Color(t.sun).lerp(new THREE.Color(0xcfe0ee), lerp(0.25, 0.78, dayFactor));
    const haze = hor.clone().lerp(new THREE.Color(biome.fogTint), 0.42);
    const grd = new THREE.Color(t.ground);

    const desat = (c, k) => { const hsl = {}; c.getHSL(hsl); c.setHSL(hsl.h, hsl.s * k, hsl.l); return c; };
    desat(zen, w.sat); desat(hor, w.sat); desat(haze, w.sat);

    // Overcast pulls the whole dome toward flat grey.
    const overcast = clamp01((w.cloud - 0.55) / 0.55);
    const grey = new THREE.Color(biome.fogTint).lerp(new THREE.Color(0x9aa5ad), 0.35);
    zen.lerp(grey, overcast * 0.65);
    hor.lerp(grey, overcast * 0.55);
    haze.lerp(grey, overcast * 0.5);

    u.uZenith.value.copy(zen);
    u.uHorizon.value.copy(hor);
    u.uHaze.value.copy(haze);
    u.uGround.value.copy(grd.lerp(new THREE.Color(biome.ground.base), 0.5));
    u.uSunColor.value.copy(sunCol);
    u.uStars.value = t.stars * (1 - overcast * 0.75);
    u.uCloud.value = clamp(w.cloud, 0, 1.4);
    u.uCloudColor.value.set(0xffffff).lerp(sunCol, 0.35).multiplyScalar(lerp(0.5, 1.05, dayFactor));
    u.uCloudDark.value.set(0x8a97a6).lerp(new THREE.Color(biome.fogTint), 0.4).multiplyScalar(lerp(0.28, 1.0, dayFactor));
    u.uExposure.value = w.exposure;
    u.uSunSize.value = lerp(1.0, 1.8, overcast);
    u.uCeiling.value = biome.ceiling ? 1 : 0;
    if (w.tint) { u.uTint.value.set(w.tint); u.uTintAmt.value = 0.12; }
    else { u.uTintAmt.value = 0; }

    // Values consumed by the lighting + fog systems.
    this.sunColor.copy(sunCol).lerp(new THREE.Color(0xffffff), overcast * 0.4);
    this.sunIntensity = t.intensity * lerp(1.0, 0.42, overcast) * (biome.ceiling ? 0.35 : 1);
    this.ambientColor.set(t.ambient).lerp(haze, 0.35);
    this.groundColor.set(t.ground).lerp(new THREE.Color(biome.ground.base), 0.55);
    this.fogColor.copy(haze).lerp(new THREE.Color(biome.fogTint), 0.30);
    if (biome.ceiling) this.fogColor.multiplyScalar(0.35);
    this.dayFactor = dayFactor;
    this.overcast = overcast;
    this.weather = w;
    this.time = t;
    return this;
  }

  update(dt, camera) {
    this.uniforms.uTime.value += dt;
    this.mesh.position.copy(camera.position);
    this.mesh.scale.setScalar(camera.far * 0.92);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld(true);
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.envMesh.geometry.dispose();
    this.material.dispose();
  }
}

/* ===========================================================================
 * LIGHTING SYSTEM
 * ======================================================================== */

export class LightingSystem {
  constructor(scene) {
    this.scene = scene;
    this.sun = new THREE.DirectionalLight(0xffffff, 3.4);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 1.6;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 8000;
    this.sunTarget = new THREE.Object3D();
    scene.add(this.sun, this.sunTarget);
    this.sun.target = this.sunTarget;

    this.hemi = new THREE.HemisphereLight(0x9dbbe0, 0x6b7264, 1.15);
    scene.add(this.hemi);

    // Cool rim from the opposite side gives the chassis a second read.
    this.rim = new THREE.DirectionalLight(0x9fc0ff, 0.55);
    scene.add(this.rim);

    this.shadowDistance = 1500;
    this._shadowTick = 0;
    this.lightningFlash = 0;
    this.baseSunIntensity = 3.4;
  }

  configure(sky, preset) {
    this.sun.color.copy(sky.sunColor);
    this.baseSunIntensity = sky.sunIntensity;
    this.sun.intensity = sky.sunIntensity;
    this.hemi.color.copy(sky.ambientColor);
    this.hemi.groundColor.copy(sky.groundColor);
    this.hemi.intensity = lerp(1.05, 2.1, sky.overcast) * lerp(0.42, 1.0, clamp01(sky.dayFactor + 0.25));
    this.rim.color.copy(sky.ambientColor).lerp(new THREE.Color(0x9fc0ff), 0.5);
    this.rim.intensity = lerp(0.25, 0.8, sky.overcast);
    this.rim.position.copy(sky.sunDirection).multiplyScalar(-1200).setY(600);
    this.setShadowQuality(preset);
  }

  setShadowQuality(preset) {
    this.sun.castShadow = !!preset.shadows;
    if (this.sun.shadow.map && this.sun.shadow.mapSize.x !== preset.shadowMapSize) {
      this.sun.shadow.map.dispose();
      this.sun.shadow.map = null;
    }
    this.sun.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
    this.shadowDistance = preset.shadowDistance;
    const d = this.shadowDistance;
    const cam = this.sun.shadow.camera;
    cam.left = -d; cam.right = d; cam.top = d; cam.bottom = -d;
    cam.far = d * 6;
    cam.updateProjectionMatrix();
  }

  /** Keep the shadow volume glued to the player, snapped to texel steps. */
  update(dt, focus, sunDir, shadowInterval = 1) {
    this._shadowTick++;
    const texel = (this.shadowDistance * 2) / this.sun.shadow.mapSize.x;
    const snap = (v) => Math.round(v / texel) * texel;
    if (this._shadowTick % Math.max(1, Math.round(shadowInterval)) === 0) {
      this.sunTarget.position.set(snap(focus.x), snap(focus.y), snap(focus.z));
      this.sun.position.copy(this.sunTarget.position).addScaledVector(sunDir, this.shadowDistance * 2.4);
      this.sun.updateMatrixWorld();
      this.sunTarget.updateMatrixWorld();
    }
    this.rim.position.copy(focus).addScaledVector(sunDir, -this.shadowDistance * 2).setY(focus.y + 800);

    if (this.lightningFlash > 0) {
      this.lightningFlash = Math.max(0, this.lightningFlash - dt * 3.2);
      this.sun.intensity = this.baseSunIntensity + this.lightningFlash * 9;
      this.hemi.intensity = lerp(this.hemi.intensity, this.hemi.intensity + this.lightningFlash * 4, 0.5);
    } else {
      this.sun.intensity = damp(this.sun.intensity, this.baseSunIntensity, 6, dt);
    }
  }

  strike(power = 1) { this.lightningFlash = Math.max(this.lightningFlash, power); }
}

/* ===========================================================================
 * POST-PROCESSING
 * ------------------------------------------------------------------------
 * RenderPass → Bloom (HDR) → OutputPass (ACES + sRGB) → Composite.
 * The composite pass folds motion blur, chromatic aberration, grade, vignette,
 * grain, speed lines, damage and flash into a single fullscreen pass.
 * ======================================================================== */

const CompositeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uBlur: { value: 0 },
    uBlurCenter: { value: new THREE.Vector2(0.5, 0.5) },
    uCamVel: { value: new THREE.Vector2(0, 0) },
    uBoost: { value: 0 },
    uChroma: { value: 0.0 },
    uVignette: { value: 0.5 },
    uGrain: { value: 0.04 },
    uSat: { value: 1.06 },
    uContrast: { value: 1.05 },
    uLift: { value: new THREE.Vector3(0, 0, 0) },
    uGain: { value: new THREE.Vector3(1, 1, 1) },
    uDamage: { value: 0 },
    uFlash: { value: 0 },
    uFlashColor: { value: new THREE.Color(1, 1, 1) },
    uSpeedLines: { value: 0 },
    uScan: { value: 0 },
    uScanColor: { value: new THREE.Color(0.2, 0.95, 1.0) },
    uPhase: { value: 0 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution, uBlurCenter, uCamVel;
    uniform float uTime, uBlur, uBoost, uChroma, uVignette, uGrain, uSat, uContrast;
    uniform float uDamage, uFlash, uSpeedLines, uScan, uPhase;
    uniform vec3 uLift, uGain, uFlashColor, uScanColor;
    varying vec2 vUv;

    #ifndef TAPS
      #define TAPS 10
    #endif

    float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }

    void main(){
      vec2 uv = vUv;
      vec2 dir = uv - uBlurCenter;
      float dist = length(dir);

      /* --- motion blur -------------------------------------------------
       * Two components, summed per tap:
       *   radial — the world rushing past the focal point, which is what
       *            forward motion actually looks like;
       *   linear — how far a distant point slid across the screen since the
       *            last frame, so banking and pulling smear sideways too.
       * Reheat adds a third: a much longer radial stretch plus an outward
       * lens warp, so lighting the burner reads as a physical shove.
       * ---------------------------------------------------------------- */
      float mask = smoothstep(0.045, 0.60, dist);
      float boostRadial = uBoost * uBoost * 0.19;
      float amt = (uBlur + boostRadial) * mask;
      // Under reheat the frame stretches outward from the focus as well as
      // smearing — the barrel term is small but it is what sells the punch.
      vec2 warp = dir * dist * uBoost * 0.085;
      vec2 radialVec = -dir * amt - warp;
      // The player's own car is rigidly attached to the camera, so it does
      // not slide when the camera swings — and it sits right at the focal
      // point. Fading the linear term to almost nothing there keeps the
      // chassis crisp while the sky around it still smears.
      vec2 linearVec = -uCamVel * (0.08 + 0.92 * mask);

      vec3 col = vec3(0.0);
      float wsum = 0.0;
      for (int i = 0; i < TAPS; i++){
        float t = float(i) / float(TAPS - 1);
        float w = 1.0 - t * 0.55;
        vec2 off = (radialVec + linearVec) * t;
        // Chroma is a lens artifact: it belongs at the edges. Keeping it near
        // zero at the focal point stops the player's own car — which sits
        // right there — from picking up rainbow fringes under reheat.
        float ca = uChroma * (0.12 + dist * 1.55) * (0.35 + t) * (1.0 + uBoost * 1.5);
        vec2 cdir = normalize(dir + 1e-6) * ca;
        vec3 s;
        s.r = texture2D(tDiffuse, uv + off + cdir).r;
        s.g = texture2D(tDiffuse, uv + off).g;
        s.b = texture2D(tDiffuse, uv + off - cdir).b;
        col += s * w; wsum += w;
      }
      col /= wsum;

      // Speed lines: high-frequency streaks radiating from the focal point.
      if (uSpeedLines > 0.001) {
        float ang = atan(dir.y, dir.x);
        float lines = hash12(vec2(floor(ang * 58.0), floor(uTime * 26.0)));
        float streak = smoothstep(0.94, 1.0, lines) * smoothstep(0.30, 0.86, dist);
        col += vec3(0.65, 0.82, 1.0) * streak * uSpeedLines * 0.26;
      }

      // Reheat: a second, much finer streak layer plus a warm rim, both only
      // out at the edges so the route ahead stays readable.
      if (uBoost > 0.002) {
        float ang = atan(dir.y, dir.x);
        float fine = hash12(vec2(floor(ang * 190.0), floor(uTime * 62.0)));
        float streak = smoothstep(0.90, 1.0, fine) * smoothstep(0.16, 0.80, dist);
        col += vec3(1.0, 0.86, 0.66) * streak * uBoost * 0.40;
        col *= 1.0 - smoothstep(0.34, 0.95, dist) * uBoost * 0.22;
        col += vec3(0.30, 0.14, 0.05) * smoothstep(0.45, 1.0, dist) * uBoost * 0.30;
      }

      // Phase Shift — chromatic ghosting while the chassis is desynced.
      if (uPhase > 0.001) {
        vec2 o = vec2(0.006, 0.0) * uPhase;
        col = mix(col, vec3(texture2D(tDiffuse, uv + o).r, col.g, texture2D(tDiffuse, uv - o).b), 0.65);
        col += vec3(0.35, 0.15, 0.55) * uPhase * 0.18;
      }

      // Grade: lift/gain, contrast around mid grey, saturation.
      col = col * uGain + uLift;
      col = (col - 0.5) * uContrast + 0.5;
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(lum), col, uSat);

      // Route Scan sweep — a thin travelling ring, not a wash.
      if (uScan > 0.001) {
        float ring = abs(dist - fract(uTime * 0.55) * 0.9);
        col += uScanColor * smoothstep(0.018, 0.0, ring) * uScan * 0.20;
      }

      // Damage: pulsing red edge.
      if (uDamage > 0.001) {
        float pulse = 0.55 + 0.45 * sin(uTime * 6.0);
        col = mix(col, vec3(0.75, 0.05, 0.06), smoothstep(0.30, 0.86, dist) * uDamage * pulse * 0.7);
      }

      // Vignette.
      float vig = 1.0 - uVignette * smoothstep(0.28, 0.92, dist * 1.18);
      col *= vig;

      // Flash (collisions / gate hits / lightning).
      col += uFlashColor * uFlash;

      // Film grain.
      if (uGrain > 0.0005) {
        float g = hash12(uv * uResolution + fract(uTime) * 431.0);
        col += (g - 0.5) * uGrain;
      }

      gl_FragColor = vec4(col, 1.0);
    }`,
};

export class PostFX {
  constructor(renderer, scene, camera, preset) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.enabled = true;

    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const rtOpts = {
      type: THREE.HalfFloatType,
      samples: 0,
      colorSpace: THREE.LinearSRGBColorSpace,
    };
    this.target = new THREE.WebGLRenderTarget(Math.max(2, size.x), Math.max(2, size.y), rtOpts);
    this.composer = new EffectComposer(renderer, this.target);
    this.composer.setPixelRatio(1); // we already scale the drawing buffer ourselves

    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // Threshold sits high on purpose: only genuine emitters (reheat, gate
    // energy, sun disc, nav lights) should bloom. A low threshold makes an
    // overcast sky or a snowfield glow, which reads as a blown-out frame
    // rather than a bright one.
    this.bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), preset.bloomStrength, 0.48, 0.92);
    this.composer.addPass(this.bloom);

    this.output = new OutputPass();
    this.composer.addPass(this.output);

    this.composite = new ShaderPass(CompositeShader);
    this.composite.renderToScreen = true;
    this.composite.material.defines = { ...(this.composite.material.defines || {}), TAPS: 10 };
    this.composer.addPass(this.composite);

    this.u = this.composite.uniforms;
    // Screen-space camera motion, measured between frames.
    this._prevCamQuat = new THREE.Quaternion();
    this._camVel = new THREE.Vector2();
    this._velQ = new THREE.Quaternion();
    this._velV = new THREE.Vector3();
    this.applyPreset(preset);
  }

  applyPreset(preset) {
    this.preset = preset;
    this.bloom.enabled = !!preset.bloom;
    this.bloom.strength = preset.bloomStrength;
    this.u.uChroma.value = preset.chromatic ? 0.0016 : 0;
    this.u.uGrain.value = preset.grain ? 0.035 : 0;
    this.motionBlurEnabled = !!preset.motionBlur;
    // Tap count is the one part of the blur worth spending quality budget on:
    // too few and a long reheat smear bands into visible ghosts.
    const taps = !preset.motionBlur ? 6 : (preset.blurTaps || 10);
    if (this.composite.material.defines.TAPS !== taps) {
      this.composite.material.defines.TAPS = taps;
      this.composite.material.needsUpdate = true;
    }
  }

  setSize(w, h) {
    this.composer.setSize(w, h);
    this.bloom.setSize(w, h);
    this.u.uResolution.value.set(w, h);
  }

  /**
   * Forget the previous frame's camera orientation. Without this a camera cut
   * — a respawn, a mode change, a new run — looks to the blur like an enormous
   * one-frame slew and whips the whole frame sideways.
   */
  resetMotion() {
    this._prevCamQuat.copy(this.camera.quaternion);
    this._camVel.set(0, 0);
    this.u.uCamVel.value.set(0, 0);
  }

  /** Per-frame grade + effect drive. */
  update(dt, state) {
    const u = this.u;
    u.uTime.value += dt;
    const intensity = state.postIntensity ?? 1;

    const speed01 = clamp01(state.speed01 ?? 0);
    const boost = clamp01(state.boost ?? 0);
    const motion = state.reducedMotion ? 0.35 : 1;
    // Blur is driven by SPEED rather than by throttle position: it keeps
    // building through Mach 2, 3, 4 … and saturates at Mach 15, so speed still
    // reads as speed long after the throttle is already firewalled. The
    // shader's radial mask holds the middle of the frame crisp, so the smear
    // can be this heavy at the edges without hiding anything you need to fly.
    const speed01n = clamp01(state.speed01n ?? speed01);
    /* The extreme band. `speed01n` saturates at the blur Mach and then has
     * nothing left to say, which is a problem when the top of the envelope is
     * another eight Mach above it — so past Mach 23 a second channel takes
     * over and is at maximum by Mach 25. It roughly TRIPLES the smear, which
     * is what the last five Mach should look like. */
    const hot = clamp01(state.speedExtreme ?? 0);
    /* Deeper across the board. Blur is now carrying work that used to belong
     * to the camera shake — above 400 km/h nothing moves the camera at all,
     * so the smear, the streaks and the lens are the only things left saying
     * how fast this is, and they have to say it loudly enough to be believed.
     * Roughly half again on the cruise channel and the extreme band both. */
    const target = this.motionBlurEnabled
      ? (Math.pow(speed01n, 1.35) * 0.190 + Math.pow(hot, 1.25) * 0.350 + boost * 0.052)
        * intensity * motion
      : 0;
    u.uBlur.value = damp(u.uBlur.value, target, 8, dt);
    // The nitrous blur is deliberately its own channel rather than more of the
    // cruise blur: it ramps sharply, holds, and drops away fast.
    u.uBoost.value = damp(u.uBoost.value,
      this.motionBlurEnabled ? Math.pow(boost, 0.72) * 1.35 * intensity * motion : 0,
      boost > u.uBoost.value ? 5.5 : 3.2, dt);

    /* --- how far the world slid across the screen since the last frame ----
     * Take the previous frame's forward axis into the current camera's space
     * and project it: that is exactly where a distant static point used to be,
     * so the difference is the screen-space smear direction for this frame. */
    const cam = this.camera;
    const pv = this._velV, pq = this._velQ;
    pq.copy(cam.quaternion).invert();
    pv.set(0, 0, -1).applyQuaternion(this._prevCamQuat).applyQuaternion(pq);
    const iz = 1 / Math.max(0.25, -pv.z);
    const tanHalf = Math.tan((cam.fov || 60) * 0.5 * Math.PI / 180);
    const vx = (pv.x * iz) / (tanHalf * (cam.aspect || 1.777)) * 0.5;
    const vy = (pv.y * iz) / tanHalf * 0.5;
    // Normalise to a 60 Hz exposure. Physically the smear should grow as the
    // frame time does, but a machine dropping to 20 fps would then bury the
    // route in mud exactly when the player most needs to see it.
    const shutter = Math.min(1, (1 / 60) / Math.max(1e-4, dt));
    const scale = this.motionBlurEnabled
      ? intensity * motion * shutter * (1.25 + boost * 1.4 + hot * 2.0) : 0;
    // Clamp: a camera cut or a respawn would otherwise smear the whole frame.
    // The extreme band gets a wider clamp — the whole point up there is that
    // the picture is being torn apart by how fast the world is moving.
    const lim = 0.078 + hot * 0.085;
    this._camVel.set(clamp(vx * scale, -lim, lim), clamp(vy * scale, -lim, lim));
    u.uCamVel.value.lerp(this._camVel, clamp01(dt * 26));
    this._prevCamQuat.copy(cam.quaternion);

    // Speed lines follow Mach too — they start showing around Mach 6 and are
    // fully drawn by the time the blur saturates.
    /* Speed lines start earlier and draw harder — they begin around a third
     * of the blur speed rather than at 35% of it, and the extreme band pushes
     * them to full. This is the channel that reads as SPEED rather than as
     * softness, and it is the cheapest one in the stack. */
    const sl = this.motionBlurEnabled
      ? clamp01(clamp01((speed01n - 0.24) / 0.48) * (0.68 + boost * 0.85) + hot * 1.0)
        * intensity * (state.reducedMotion ? 0.3 : 1)
      : 0;
    u.uSpeedLines.value = damp(u.uSpeedLines.value, sl, 6, dt);

    if (state.blurCenter) u.uBlurCenter.value.lerp(state.blurCenter, clamp01(dt * 6));

    u.uChroma.value = damp(u.uChroma.value,
      (this.preset.chromatic
        ? 0.00030 + speed01 * 0.00042 + boost * 0.00055 + hot * 0.00120 : 0) * intensity, 6, dt);

    // The vignette closes in with the extreme band: the frame narrowing to a
    // tunnel is most of what makes a speed feel dangerous rather than merely fast.
    u.uVignette.value = damp(u.uVignette.value,
      0.42 + speed01 * 0.16 + hot * 0.30 + (state.vignetteBoost || 0), 5, dt);
    u.uDamage.value = damp(u.uDamage.value, clamp01(state.damage ?? 0), 5, dt);
    u.uPhase.value = damp(u.uPhase.value, clamp01(state.phase ?? 0), 8, dt);
    u.uScan.value = damp(u.uScan.value, clamp01(state.scan ?? 0), 5, dt);
    u.uFlash.value = Math.max(0, u.uFlash.value - dt * 3.4);

    // Colour identity per venue/weather.
    const g = state.grade || {};
    u.uSat.value = damp(u.uSat.value, g.sat ?? 1.06, 3, dt);
    u.uContrast.value = damp(u.uContrast.value, g.contrast ?? 1.06, 3, dt);
    if (g.lift) u.uLift.value.lerp(g.lift, clamp01(dt * 3));
    if (g.gain) u.uGain.value.lerp(g.gain, clamp01(dt * 3));

    if (this.bloom.enabled) {
      this.bloom.strength = lerp(this.preset.bloomStrength, this.preset.bloomStrength * 1.5, boost) * intensity;
    }
  }

  flash(amount = 0.35, color = 0xffffff) {
    this.u.uFlash.value = Math.max(this.u.uFlash.value, amount);
    this.u.uFlashColor.value.set(color);
  }

  render(dt) {
    if (this.enabled) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }

  dispose() { this.composer.dispose(); this.target.dispose(); }
}

/* ===========================================================================
 * CAMERA RIG
 * ------------------------------------------------------------------------
 * Car convention: nose = local -Z, up = +Y, right wing = +X.
 * ======================================================================== */

// Distances are tuned so the chassis stays a large, readable subject rather
// than a speck — the car is the thing you are reading to fly.
/**
 * Chase distances sit 25% closer than the original framing so the chassis
 * fills more of the screen and the modelled jets are actually readable.
 * `rigid` modes are bolted to the car; `hideSelf` hides the chassis
 * entirely, which is what makes the first-person view first-person.
 */
/** Pilot zoom range. 100% is the designed framing; 25% is right on the tail. */
const CAM_ZOOM_MIN = 0.25;
const CAM_ZOOM_MAX = 1.0;
const CAM_ZOOM_STEP = 0.15;

/* Three views, on one key. The chase camera is the default and the one every
 * frame of this game was tuned against; the bonnet is the fast one once you
 * trust the chevrons; the cockpit is the one that makes an inversion at four
 * hundred feel like something happening to you rather than to a car you are
 * watching. Distances are in metres and the car is four and a half of them
 * long, so these are the real numbers rather than car ones scaled down. */
/**
 * The camera positions, cycled by `C`.
 *
 * Chase sits 40% closer than it used to. The old framing put the car small in
 * the middle of a lot of road, which reads as watching a car rather than
 * driving one; pulling in fills the lower frame with bodywork and wheels and
 * makes the speed land. Bird's-eye is the opposite extreme and earns its place
 * as a way to read the road ahead through a technical section.
 */
/** Wheel and steering-pivot node names, either order. */
const WHEEL_NODE_RE = /(^|_)Wheel(_|$)/i;
const STEER_NODE_RE = /(^|_)Steer(_|$)/i;

/* Index 0 is the default. Bonnet leads: sitting on the nose puts the road
 * right under you and the horizon where a driver actually looks, and it is the
 * view in which the deck's camber, crests and the line through a corner are
 * legible rather than inferred. Chase is one press of C away for anyone who
 * wants to see the car. */
const CAM_MODES = [
  /* `dist` is measured BEHIND the car, so a negative number is ahead of its
   * origin. −2.35 puts the camera out past the windscreen and over the front
   * wheels, which is where a bonnet cam belongs; −1.1 left it sitting on the
   * roof looking down at its own cabin. Height is just above the bonnet line
   * so the leading edge stays in frame as a reference and nothing else does. */
  { id: 'bonnet', name: 'Bonnet', dist: -2.35, height: 1.02, look: 64, fov: 76 },
  /* Sits a little higher than it used to: from 1.85 m the deck ran almost
   * edge-on and the far side of a corner was hidden behind the car's roof.
   * 2.45 puts the road surface back in frame without making it a map. */
  { id: 'chase', name: 'Chase', dist: 5.4, height: 2.45, look: 26, fov: 68 },
  { id: 'cockpit', name: 'Cockpit', dist: -0.35, height: 0.72, look: 90, fov: 80, rigid: true, hideSelf: true },
  /* Straight down the deck from above. The look-ahead is short because from
   * up here the road is already all in frame, and the FOV is tight so the car
   * does not shrink to a speck at the centre of it. */
  { id: 'birdseye', name: "Bird's Eye", dist: 9.5, height: 26, look: 10, fov: 58 },
];

/**
 * Chase distance multiplier while the car is held on the grid.
 *
 * The driving framing is deliberately tight — it dollies in harder as speed
 * and nitrous build, because that is what sells the speed — but a stationary
 * car in that framing fills the screen. The pre-race view sits back far enough
 * to see the car and the road it is about to launch down, and eases forward
 * once you are moving.
 */
const CAM_COUNTDOWN_SCALE = 1.55;

export { CAM_ZOOM_MIN, CAM_ZOOM_MAX, CAM_ZOOM_STEP, CAM_COUNTDOWN_SCALE };

export class CameraRig {
  constructor(camera) {
    this.camera = camera;
    this.modeIndex = 0;
    this.mode = CAM_MODES[0];
    this.position = new THREE.Vector3();
    this.lookAt = new THREE.Vector3();
    this.up = new THREE.Vector3(0, 1, 0);
    this.shake = 0;
    /* A sustained tremble, held at a level rather than accumulated. See
     * holdShake — this is the channel high speed uses, and it is deliberately
     * separate from `shake` so a buffet cannot stack into an impact. */
    this.shakeHold = 0;
    this.shakeFreq = 26;
    this.shakeTime = 0;
    this.rollBlend = 0;
    this.fov = 66;
    this.baseFov = 66;
    this.zoom = 1;              // live dolly multiplier on the chase distance
    /* Smoothed `distanceScale`. Callers set it per state — the countdown sits
     * wider than flight, the results camera wider still — and easing it here
     * rather than at the call site means a state change is a camera settling
     * rather than a cut. */
    this.distScale = 1;
    /* Player-set zoom, 0.25..1. This is a separate axis from the automatic
     * speed/reheat dolly: the automatic one is the game reacting to how fast
     * you are going, this one is the pilot deciding how close they want to sit
     * regardless. Multiplying them keeps both intact. */
    this.userZoom = 1;
    this.sensitivity = 1;
    this.reducedMotion = false;
    this.cinematic = null;
    this.cinematicT = 0;
    this._tmpA = new THREE.Vector3();
    this._tmpB = new THREE.Vector3();
    this._tmpQ = new THREE.Quaternion();
    this._offset = new THREE.Vector3();
    this._worldUp = new THREE.Vector3(0, 1, 0);
    this._noiseSeed = Math.random() * 1000;
    this.initialised = false;
  }

  cycle() {
    this.modeIndex = (this.modeIndex + 1) % CAM_MODES.length;
    this.mode = CAM_MODES[this.modeIndex];
    this.initialised = false;
    return this.mode.name;
  }
  setMode(id) {
    const i = CAM_MODES.findIndex((m) => m.id === id);
    if (i >= 0) { this.modeIndex = i; this.mode = CAM_MODES[i]; this.initialised = false; }
  }
  /** Back to the game's default view. CAM_MODES[0] is the single definition. */
  setDefaultMode() {
    this.modeIndex = 0;
    this.mode = CAM_MODES[0];
    this.initialised = false;
    return this.mode;
  }
  get isCockpit() { return !!this.mode.rigid; }
  /** True while the view is from inside the car, which must not be drawn. */
  get hidesCar() { return !!this.mode.hideSelf; }

  /** A jolt: lands at once and decays. Impacts, landings, gunfire. */
  addShake(amount, freq = 26) {
    this.shake = Math.min(1.6, this.shake + amount * (this.reducedMotion ? 0.35 : 1));
    this.shakeFreq = freq;
  }

  /**
   * Hold a steady tremble AT `level`, for as long as the caller keeps asking.
   *
   * A sustained buffet fed through addShake climbs: each frame adds and only
   * 2.6/s comes off, so anything held for more than a second or so pins the
   * rig at its clamp and stays there. That is how the top of the speed range
   * ended up shaking the picture apart — the amplitude had nothing to do with
   * how fast you were going, only with how long you had been going fast.
   *
   * This is a floor instead. It has to be re-asserted every frame, so it
   * tracks the buffet exactly and vanishes the moment the caller stops; jolts
   * from addShake still ride on top of it and decay back down to it.
   */
  holdShake(level, freq = 26) {
    this.shakeHold = Math.max(this.shakeHold, level * (this.reducedMotion ? 0.35 : 1));
    this.shakeFreq = freq;
  }

  /**
   * Snap instantly — used on race start / respawn so there is no fly-in.
   *
   * `initialised = false` means the NEXT update() places the whole rig rather
   * than easing into it. Every damped channel has to be in that set: position
   * alone is not enough, because a look target left over from the menu points
   * the camera at where the garage was, and the car spends the countdown
   * sliding across the frame from the corner it was left in.
   */
  reset() { this.initialised = false; this.onReset?.(); }

  /**
   * Pilot zoom, expressed the way the HUD shows it: 100% is the default
   * framing and 25% is as close as the camera will sit. Clamped here rather
   * than at the call site so every path — button, key, touch — agrees.
   */
  setUserZoom(v) {
    this.userZoom = clamp(v, CAM_ZOOM_MIN, CAM_ZOOM_MAX);
    return this.userZoom;
  }
  stepUserZoom(delta) { return this.setUserZoom(this.userZoom + delta); }
  /** 25..100, for display. */
  get zoomPercent() { return Math.round(this.userZoom * 100); }

  update(dt, target, params = {}) {
    const m = this.mode;
    const speed01 = clamp01(params.speed01 ?? 0);
    const boost = clamp01(params.boost ?? 0);
    const q = target.quaternion;

    // --- live gameplay zoom ------------------------------------------------
    // The chase camera dollies IN as the jet accelerates and harder still under
    // reheat, so speed reads as the world tearing past the canopy instead of
    // the chassis shrinking away from you. It rushes in fast on the burner
    // and eases back out slowly, which is what gives the shove its punch.
    /* The chase camera dollies IN as the car accelerates and harder still
     * under reheat, so speed reads as the world tearing past the canopy rather
     * than the chassis shrinking away. The extreme band pulls in harder again:
     * at the top of the envelope the camera is right on the tail and the
     * world is coming at you rather than sliding by. */
    const hot = clamp01(params.speedExtreme ?? 0);
    const zoomTarget = 1 - speed01 * 0.17 - boost * 0.28
      - clamp01(params.speedZoom ?? 0) * 0.13 - hot * 0.16;
    this.zoom = this.initialised
      ? damp(this.zoom, zoomTarget, zoomTarget < this.zoom ? 7.0 : 2.4, dt)
      : zoomTarget;

    // --- desired camera position in car space ------------------------
    // A rigid (first-person) eye point must not drift forward with speed —
    // it is a fixed seat in the chassis, not a chase distance.
    const wantScale = params.distanceScale ?? 1;
    this.distScale = this.initialised ? damp(this.distScale, wantScale, 3.2, dt) : wantScale;
    const distance = m.rigid ? m.dist
      : m.dist * this.zoom * this.userZoom * this.distScale;
    // Sitting further back also sits a little higher, so a wide framing looks
    // down at the chassis instead of along it.
    const height = m.rigid ? m.height
      : m.height * (1 + speed01 * 0.10) * lerp(1, this.zoom, 0.7) * lerp(1, this.distScale, 0.6);
    this._offset.set(0, height, distance);
    // Trail slightly outside the turn so the chassis reads against the sky.
    if (!m.rigid) this._offset.x += (params.lateral ?? 0) * -1.1;
    this._offset.applyQuaternion(q);

    const desired = this._tmpA.copy(target.position).add(this._offset);
    // Lift the camera over a crest so the deck never clips the near plane.
    if (!m.rigid) desired.y += clamp(-(params.pitchRate ?? 0) * 3, -2, 4);

    const snap = !this.initialised;
    /* Lag tightens with the extreme band. A loose chase rig at Mach 30 reads
     * as the car towing the camera around behind it; a tight one reads as
     * the camera struggling to keep up, which is the feeling wanted here. */
    const lag = m.rigid ? 40
      : lerp(5.5, 11.0, speed01) * lerp(1, 1.8, hot) * (params.lagScale ?? 1);
    if (snap) { this.position.copy(desired); this.initialised = true; }
    else {
      this.position.x = damp(this.position.x, desired.x, lag, dt);
      this.position.y = damp(this.position.y, desired.y, lag * 0.92, dt);
      this.position.z = damp(this.position.z, desired.z, lag, dt);
    }

    // --- look target ------------------------------------------------------
    const fwd = this._tmpB.set(0, 0, -1).applyQuaternion(q);
    const lookDist = m.look * (1 + speed01 * 0.5);
    const desiredLook = this._tmpA.copy(target.position).addScaledVector(fwd, lookDist);
    desiredLook.y += m.rigid ? 0 : 1.1;
    if (snap) this.lookAt.copy(desiredLook);
    else {
      this.lookAt.x = damp(this.lookAt.x, desiredLook.x, lag * 1.4, dt);
      this.lookAt.y = damp(this.lookAt.y, desiredLook.y, lag * 1.4, dt);
      this.lookAt.z = damp(this.lookAt.z, desiredLook.z, lag * 1.4, dt);
    }

    // --- camera banking follows the chassis roll -------------------------
    /* Camera banking follows the CAR, and on this circuit that means it
     * follows the deck — through a corkscrew, through a barrel roll and over
     * the top of a loop. A rig that stays level while the road goes upside
     * down reads as the car rotating inside a static world, which is exactly
     * the opposite of what an inversion is supposed to feel like. The blend is
     * therefore near-total; only Reduced Motion holds any of it back. */
    const upTarget = this._tmpB.set(0, 1, 0).applyQuaternion(q);
    const blend = m.rigid ? 1.0 : (this.reducedMotion ? 0.45 : 0.94);
    this.up.lerpVectors(this._worldUp, upTarget, blend).normalize();
    // A snap is a snap: no shake carried over from whatever happened last run.
    if (snap) { this.shake = 0; this.shakeHold = 0; }

    this.camera.position.copy(this.position);
    this.camera.up.copy(this.up);
    this.camera.lookAt(this.lookAt);

    /* --- shake -------------------------------------------------------------
     * `shakeAllowed` is a HARD GATE, not a scale factor. Above 400 km/h the
     * caller passes 0 and the camera does not move for ANY reason — not
     * weather turbulence, not a landing, not an impact. That is deliberate:
     * at the top of this envelope the driver needs to see the road more than
     * they need to be told they are going fast, and blur, chroma and the lens
     * are already saying it. Defaults to 1 so every other caller (menus, the
     * countdown, the results camera) is unaffected. */
    const allow = params.shakeAllowed ?? 1;
    const buffet = ((params.turbulence ?? 0) * 0.16 + Math.pow(speed01, 3) * 0.06) * allow;
    const totalShake = (this.shake + this.shakeHold) * allow + buffet;
    if (totalShake > 0.0008) {
      this.shakeTime += dt * this.shakeFreq;
      const t = this.shakeTime, s = this._noiseSeed;
      const nx = Math.sin(t * 1.7 + s) * Math.sin(t * 0.53 + s * 2.1);
      const ny = Math.sin(t * 2.3 + s * 1.7) * Math.sin(t * 0.71 + s * 0.4);
      const nz = Math.sin(t * 1.1 + s * 3.3);
      const amp = totalShake * 0.9;
      this.camera.position.x += nx * amp;
      this.camera.position.y += ny * amp;
      this.camera.rotateZ(nz * totalShake * 0.014);
      this.shake = Math.max(0, this.shake - dt * 2.6);
    }
    // Consumed. A held tremble lives exactly one frame unless re-asserted.
    this.shakeHold = 0;

    // --- dynamic FOV ------------------------------------------------------
    // The garage preview drops the camera to a 34° long lens. Easing back out
    // of that over half a second is exactly the "why is the jet enormous"
    // moment before the countdown, so a snap resets the lens too.
    /* FOV is the single strongest cue for speed there is: a wider lens moves
     * more of the world across more of the screen for the same distance
     * covered. It opens with speed, again on reheat, and again into the
     * extreme band — twenty-two degrees of it between cruise and Mach 25. */
    const fovTarget = m.fov + speed01 * 7 + boost * 8
      + clamp01(params.speedZoom ?? 0) * 5 + hot * 8 + (params.fovBoost ?? 0);
    const fovWanted = this.reducedMotion ? m.fov + speed01 * 3 : fovTarget;
    this.fov = snap ? fovWanted : damp(this.fov, fovWanted, 4.5, dt);
    if (Math.abs(this.camera.fov - this.fov) > 0.01) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  /** Orbit view used by the menu background and the garage preview. */
  orbit(dt, center, radius, height, speed = 0.18, elapsed = 0) {
    const a = elapsed * speed;
    this.camera.position.set(
      center.x + Math.cos(a) * radius,
      center.y + height + Math.sin(a * 0.7) * height * 0.18,
      center.z + Math.sin(a) * radius,
    );
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(center);
  }
}

/* ===========================================================================
 * GEOMETRY HELPERS
 * ======================================================================== */

/**
 * Loft a closed tube through a list of cross-sections.
 * @param {Array<Array<[number,number,number]>>} sections equal-length point loops
 */
function loft3(sections, { capStart = true, capEnd = true } = {}) {
  const S = sections.length;
  const N = sections[0].length;
  const ring = N + 1;                       // duplicate seam vertex for clean UVs
  const vertCount = S * ring + (capStart ? 1 : 0) + (capEnd ? 1 : 0);
  const pos = new Float32Array(vertCount * 3);
  const uv = new Float32Array(vertCount * 2);
  const idx = [];

  let v = 0;
  for (let s = 0; s < S; s++) {
    const sec = sections[s];
    for (let i = 0; i <= N; i++) {
      const p = sec[i % N];
      pos[v * 3] = p[0]; pos[v * 3 + 1] = p[1]; pos[v * 3 + 2] = p[2];
      uv[v * 2] = i / N; uv[v * 2 + 1] = s / (S - 1);
      v++;
    }
  }
  for (let s = 0; s < S - 1; s++) {
    for (let i = 0; i < N; i++) {
      const a = s * ring + i, b = s * ring + i + 1;
      const c = (s + 1) * ring + i + 1, d = (s + 1) * ring + i;
      idx.push(a, b, c, a, c, d);
    }
  }
  if (capStart) {
    const c = v;
    let cx = 0, cy = 0, cz = 0;
    for (const p of sections[0]) { cx += p[0]; cy += p[1]; cz += p[2]; }
    pos[v * 3] = cx / N; pos[v * 3 + 1] = cy / N; pos[v * 3 + 2] = cz / N;
    uv[v * 2] = 0.5; uv[v * 2 + 1] = 0; v++;
    for (let i = 0; i < N; i++) idx.push(c, i + 1, i);
  }
  if (capEnd) {
    const c = v;
    const last = sections[S - 1];
    let cx = 0, cy = 0, cz = 0;
    for (const p of last) { cx += p[0]; cy += p[1]; cz += p[2]; }
    pos[v * 3] = cx / N; pos[v * 3 + 1] = cy / N; pos[v * 3 + 2] = cz / N;
    uv[v * 2] = 0.5; uv[v * 2 + 1] = 1; v++;
    const base = (S - 1) * ring;
    for (let i = 0; i < N; i++) idx.push(c, base + i, base + i + 1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** Superellipse cross-section in the XY plane at a given z, with optional chine. */
function superellipse(n, w, h, z, yOff = 0, ex = 2.4, ey = 2.4, chine = 0) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    const ca = Math.cos(a), sa = Math.sin(a);
    let x = Math.sign(ca) * Math.pow(Math.abs(ca), 2 / ex) * w;
    let y = Math.sign(sa) * Math.pow(Math.abs(sa), 2 / ey) * h;
    if (chine > 0) x += Math.sign(ca) * chine * w * Math.pow(1 - Math.abs(sa), 3);
    pts.push([x, y + yOff, z]);
  }
  return pts;
}

/**
 * Merge geometries safely.
 *
 * three's `mergeGeometries` refuses to mix indexed and non-indexed inputs, and
 * the built-in primitives disagree: Box/Cylinder/Cone/Sphere/Circle are
 * indexed while Icosahedron/Octahedron/Tetrahedron (PolyhedronGeometry) are
 * not. Mixing them silently returns null, which then surfaces as a null
 * geometry deep inside the renderer. Normalise to non-indexed when the list is
 * mixed, and only then merge.
 */
export function mergeGeometriesSafe(list, disposeSources = true) {
  const valid = list.filter((g) => g && g.attributes && g.attributes.position);
  if (!valid.length) return null;
  if (valid.length === 1) return disposeSources ? valid[0] : valid[0].clone();

  const indexed = valid.filter((g) => g.index);
  let prepared = valid;
  const temps = [];
  if (indexed.length && indexed.length !== valid.length) {
    prepared = valid.map((g) => {
      if (!g.index) return g;
      const nz = g.toNonIndexed();
      temps.push(nz);
      return nz;
    });
  }
  // Every source must carry the same attribute set.
  const keys = new Set();
  for (const g of prepared) for (const k of Object.keys(g.attributes)) keys.add(k);
  for (const g of prepared) {
    for (const k of keys) {
      if (g.attributes[k]) continue;
      const size = k === 'uv' || k === 'uv1' ? 2 : 3;
      g.setAttribute(k, new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * size), size));
    }
  }

  let merged = null;
  try {
    merged = BufferGeometryUtils.mergeGeometries(prepared, false);
  } catch (err) {
    console.warn('[Geometry] merge failed:', err.message);
  }
  for (const t of temps) t.dispose();
  if (disposeSources) for (const g of valid) g.dispose();
  if (merged && !merged.attributes.normal) merged.computeVertexNormals();
  return merged;
}

function mergeAll(list) { return mergeGeometriesSafe(list, true); }

/* ===========================================================================
 * CARS FACTORY
 * ------------------------------------------------------------------------
 * Nose = -Z, up = +Y, right wing = +X. Everything is generated from the
 * `shape` block in config.js so each chassis has a genuinely distinct
 * silhouette, and everything merges down to ~6 draw calls.
 * ======================================================================== */

export class CarFactory {
  constructor(materials, quality) {
    this.mats = materials;
    this.quality = quality;
    this.cache = new Map();
    /** Externally loaded GLB bodies, keyed by car id. */
    this.external = new Map();
  }

  /**
   * Register a loaded GLB for a car. The model replaces the procedural body;
   * exhausts, plumes, tyre smoke and the collision radius are still derived,
   * so the car keeps every gameplay-visible behaviour either way.
   *
   * @param level 0 = hero mesh, 1 = reduced mesh used for rivals and traffic.
   */
  registerExternal(id, object3D, level = 0) {
    if (!object3D) return false;
    const box = new THREE.Box3().setFromObject(object3D);
    const size = box.getSize(new THREE.Vector3());
    if (!isFinite(size.x) || size.length() < 1e-6) {
      console.warn(`[Garage] external model "${id}" has no usable geometry — keeping procedural body`);
      return false;
    }
    const entry = this.external.get(id) || { levels: [] };
    entry.levels[level] = object3D;
    this.external.set(id, entry);
    this.cache.delete(`${id}_0`);
    this.cache.delete(`${id}_1`);
    this.cache.delete(`${id}_2`);
    return true;
  }

  /**
   * Find the rear contact patches on the fitted mesh — the widest pair of
   * vertices in the back half, at the bottom. That is where tyre smoke comes
   * from, and measuring it off the real geometry means it comes off the real
   * rear wheels rather than off a number borrowed from the shape table.
   */
  _measureRear(root, L, groundY) {
    root.updateMatrixWorld(true);
    let widest = 0;
    let zAt = L * 0.28;
    const v = new THREE.Vector3();
    root.traverse((n) => {
      if (!n.isMesh || !n.geometry?.attributes?.position) return;
      const pos = n.geometry.attributes.position;
      const m = n.matrixWorld;
      // A sample is plenty: the widest vertex is on a wheel arch, not a spike.
      const step = pos.count > 40000 ? 3 : 1;
      for (let i = 0; i < pos.count; i += step) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m);
        if (v.z > L * 0.08 && v.x > widest) { widest = v.x; zAt = v.z; }
      }
    });
    const half = widest > 0.05 ? widest * 0.86 : L * 0.21;
    const y = groundY + 0.16;
    return [
      new THREE.Vector3(half, y, zAt * 0.9),
      new THREE.Vector3(-half, y, zAt * 0.9),
    ];
  }

  /**
   * Fit an external model into the car's canonical frame (nose = -Z, roof =
   * +Y, right = +X) using the transform on `spec.model`, then scale it to the
   * car's real length in metres.
   *
   * The origin ends up at the CENTRE of the body, and `groundOffset` reports
   * how far below that the tyres are. The driving model lifts the car by
   * exactly that much off the deck, which is what makes the tyres touch the
   * road rather than hover over it or sink through it.
   *
   * Note the `true` on setFromObject: the cheap form expands by each mesh's
   * *unrotated* bounding-box corners, which for a rotated body over-reports
   * the height and would scale every model wrong.
   */
  _buildExternal(spec, entry, detail = 2) {
    // Prefer the hero mesh up close and the reduced one further out, but take
    // whichever actually loaded — either can be missing on its own.
    const src = (detail >= 2 ? entry.levels[0] : entry.levels[1])
      || entry.levels[0] || entry.levels[1];
    const cfg = spec.model || {};
    const group = new THREE.Group();
    group.name = `car_${spec.id}_ext`;

    // pivot carries the authoring-frame correction; holder carries the fit.
    const pivot = new THREE.Group();
    pivot.add(src.clone(true));
    if (Array.isArray(cfg.quat)) pivot.quaternion.fromArray(cfg.quat);
    else if (Array.isArray(cfg.rotate)) pivot.rotation.set(cfg.rotate[0] || 0, cfg.rotate[1] || 0, cfg.rotate[2] || 0);
    pivot.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(pivot, true);
    const size = box.getSize(new THREE.Vector3());
    const L = cfg.length || spec.shape.length;
    const scale = size.z > 1e-6 ? L / size.z : 1;
    pivot.position.copy(box.getCenter(new THREE.Vector3())).multiplyScalar(-1);

    const holder = new THREE.Group();
    holder.scale.setScalar(scale);
    holder.add(pivot);
    group.add(holder);

    const height = size.y * scale;
    const width = size.x * scale;
    const groundOffset = height * 0.5;

    group.traverse((n) => {
      if (!n.isMesh) return;
      n.castShadow = true;
      n.receiveShadow = true;
      n.frustumCulled = false; // the group is small and always near the camera
      const mats = Array.isArray(n.material) ? n.material : [n.material];
      for (const m of mats) {
        if (!m) continue;
        /* Cars are lacquered. A scanned body arrives matte and reads as clay
         * under this lighting, so a clear coat goes on every one of them —
         * which is also what makes the sun and the sky reflections land on the
         * panels the way they should. */
        if (m.envMapIntensity !== undefined) m.envMapIntensity = 1.45;
        if (m.clearcoat !== undefined) { m.clearcoat = 0.9; m.clearcoatRoughness = 0.10; }
        if (m.metalness !== undefined) m.metalness = Math.max(m.metalness ?? 0, 0.22);
        if (m.roughness !== undefined) m.roughness = Math.min(m.roughness ?? 1, 0.42);
        m.side = THREE.FrontSide;
      }
    });

    const exhausts = Array.isArray(cfg.exhausts) && cfg.exhausts.length
      ? cfg.exhausts.map((n) => new THREE.Vector3(n[0], n[1], n[2]))
      : [new THREE.Vector3(0.35, -groundOffset * 0.55, L * 0.46),
        new THREE.Vector3(-0.35, -groundOffset * 0.55, L * 0.46)];

    return {
      group,
      surfaces: { ailerons: [], elevons: [], rudders: [] },
      nozzlePositions: exhausts,
      wingTips: this._measureRear(group, L, -groundOffset),
      wheels: this._measureWheels(group, holder),
      length: L,
      span: width,
      height,
      groundOffset,
      radius: Math.max(L, width) * 0.5,
      engineRadius: cfg.exhaustRadius || 0.10,
      external: true,
    };
  }

  /**
   * Find the four wheels in a loaded car and measure them in the car's own
   * frame, in metres, after the authoring-frame correction and the fit scale.
   *
   * Named nodes get us to them, but the names are in the AUTHORING frame and
   * the fit turns the car around, so a node called FL is on the car's right by
   * the time it is drawn. The labels are therefore re-derived from where each
   * wheel actually ends up — nose is −Z, right is +X — which also means this
   * keeps working whatever a future model calls its parts.
   */
  _measureWheels(group, holder) {
    group.updateMatrixWorld(true);
    const inv = new THREE.Matrix4().copy(group.matrixWorld).invert();
    const found = [];
    group.traverse((n) => {
      /* Both spellings: `Wheel_FL` is the html5-racing-vehicle-v1 schema the
       * models are authored to, `FL_Wheel` is the older order some tools emit.
       * Matching either means a model dropped in from anywhere still rigs. */
      if (!WHEEL_NODE_RE.test(n.name || '')) return;
      const pos = new THREE.Vector3().setFromMatrixPosition(n.matrixWorld).applyMatrix4(inv);
      // The wheel's own geometry is centred on its axle, so its bounding box
      // gives the tyre radius and width directly.
      const box = new THREE.Box3().setFromObject(n, true);
      const size = box.getSize(new THREE.Vector3());
      found.push({
        node: n,
        nodeName: n.name,
        steerName: STEER_NODE_RE.test(n.parent?.name || '') ? n.parent.name : null,
        steerNode: STEER_NODE_RE.test(n.parent?.name || '') ? n.parent : null,
        x: pos.x, y: pos.y, z: pos.z,
        radius: Math.max(size.y, size.z) * 0.5,
        width: size.x,
        /* Suspension travel is applied in the node's OWN parent frame, which is
         * still in model units — so the metres the physics produces have to be
         * divided by the fit scale on the way in. */
        localRest: n.position.clone(),
        scale: holder.scale.x || 1,
      });
    });
    if (found.length !== 4) return null;
    for (const w of found) {
      w.name = (w.z <= 0 ? 'F' : 'R') + (w.x < 0 ? 'L' : 'R');
      w.steered = w.z <= 0;
    }
    // Front pair first, left before right, so the order matches the rig.
    const order = { FL: 0, FR: 1, RL: 2, RR: 3 };
    found.sort((a, b) => order[a.name] - order[b.name]);
    return found;
  }

  /**
   * The procedural body.
   *
   * Lofted from the parametric `shape` block rather than assembled out of
   * boxes: a car silhouette is a set of continuous cross-sections that widen
   * over the arches and pinch at the waist, and a box stack cannot do that.
   * Every car in the roster has one, so the garage has a silhouette to show
   * before its GLB has finished loading — and the one car with no mesh at all
   * is built entirely from this.
   *
   * @param detail 2 = hero, 1 = mid, 0 = distant
   */
  build(spec, detail = 2) {
    const ext = this.external.get(spec.id);
    if (ext && ext.levels.some(Boolean)) return this._buildExternal(spec, ext, detail);
    const s = spec.shape;
    const L = s.length, W = s.width, H = s.height;
    const group = new THREE.Group();
    group.name = `car_${spec.id}`;
    const groundOffset = H * 0.5;

    const bodyGeos = [], darkGeos = [], glassGeos = [], glowGeos = [], brakeGeos = [];

    /* ---- the shell ---------------------------------------------------
     * Sections run nose (-Z) to tail (+Z). `noseDrop` pulls the front down,
     * `tailRise` lifts the deck, and the waist pinch between the arches is
     * what stops it reading as a wedge. */
    const stations = detail >= 2 ? 22 : detail === 1 ? 14 : 9;
    const ringN = detail >= 2 ? 14 : 10;
    const sections = [];
    const floorY = -H * 0.5 + s.wheelR * 0.42;
    for (let i = 0; i < stations; i++) {
      const t = i / (stations - 1);
      const z = -L * 0.5 + t * L;
      // Plan view: pointed nose, full over the arches, slightly drawn in at the tail.
      const plan = t < 0.10 ? lerp(0.30, 0.86, t / 0.10)
        : t < 0.30 ? lerp(0.86, 1.0, (t - 0.10) / 0.20)
          : t < 0.62 ? lerp(1.0, 0.94, (t - 0.30) / 0.32)
            : t < 0.86 ? lerp(0.94, 1.0, (t - 0.62) / 0.24)
              : lerp(1.0, 0.80, (t - 0.86) / 0.14);
      // Side view: the bonnet line, low at the nose and up over the engine.
      const deck = t < 0.14 ? lerp(0.30, 0.52, t / 0.14)
        : t < 0.42 ? lerp(0.52, 0.68, (t - 0.14) / 0.28)
          : t < 0.80 ? lerp(0.68, 0.90, (t - 0.42) / 0.38)
            : lerp(0.90, 0.62, (t - 0.80) / 0.20);
      const w = W * 0.5 * plan;
      const top = floorY + H * deck * (1 - s.noseDrop * Math.pow(1 - t, 2.2))
        + H * s.tailRise * Math.pow(clamp01((t - 0.7) / 0.3), 2);
      const h = (top - floorY) * 0.5;
      sections.push(superellipse(ringN, Math.max(0.02, w), Math.max(0.02, h),
        z, floorY + h, 3.0, 2.4, 0.24));
    }
    bodyGeos.push(loft3(sections, { capStart: true, capEnd: true }));

    /* ---- greenhouse ---------------------------------------------------- */
    const cabF = 0.28 + s.cabinBack, cabR = cabF + s.cabin;
    const cab = [];
    const cabN = detail >= 2 ? 10 : 6;
    for (let i = 0; i < cabN; i++) {
      const t = i / (cabN - 1);
      const z = -L * 0.5 + lerp(cabF, cabR, t) * L;
      const bell = Math.sin(clamp01(t) * Math.PI);
      const w = W * 0.5 * (0.62 + 0.16 * bell) * lerp(0.78, 1, bell);
      const h = H * s.roofDrop * 0.5 * (0.35 + 0.65 * bell);
      const base = floorY + H * 0.60;
      cab.push(superellipse(detail >= 2 ? 12 : 8, Math.max(0.02, w), Math.max(0.02, h),
        z, base + h * 0.6, 2.6, 2.2, 0.18));
    }
    glassGeos.push(loft3(cab, { capStart: true, capEnd: true }));

    /* ---- aero --------------------------------------------------------- */
    if (s.splitter > 0) {
      const g = new THREE.BoxGeometry(W * 0.92, 0.07, L * 0.10 * s.splitter);
      g.translate(0, floorY + 0.04, -L * 0.5 + L * 0.05);
      darkGeos.push(g);
    }
    if (s.diffuser > 0) {
      const g = new THREE.BoxGeometry(W * 0.80, 0.20 * s.diffuser, L * 0.13);
      g.translate(0, floorY + 0.10, L * 0.44);
      darkGeos.push(g);
      for (let i = -2; i <= 2; i++) {
        const fin = new THREE.BoxGeometry(0.05, 0.24 * s.diffuser, L * 0.12);
        fin.translate(i * W * 0.15, floorY + 0.13, L * 0.44);
        darkGeos.push(fin);
      }
    }
    if (s.wing > 0) {
      const wy = floorY + H * (0.62 + s.wingH * 0.55);
      const plane = new THREE.BoxGeometry(W * 0.94, 0.09, L * 0.13 * (0.7 + s.wing));
      plane.rotateX(-0.13);
      plane.translate(0, wy, L * 0.46);
      darkGeos.push(plane);
      for (const side of [-1, 1]) {
        const end = new THREE.BoxGeometry(0.06, H * 0.20, L * 0.15);
        end.translate(side * W * 0.47, wy - H * 0.04, L * 0.46);
        darkGeos.push(end);
        const stay = new THREE.BoxGeometry(0.07, H * s.wingH * 0.62, 0.16);
        stay.translate(side * W * 0.24, wy - H * s.wingH * 0.30, L * 0.45);
        darkGeos.push(stay);
      }
    }
    if (s.sideScoop > 0 && detail >= 1) {
      for (const side of [-1, 1]) {
        const g = new THREE.BoxGeometry(0.10, H * 0.16 * s.sideScoop, L * 0.16);
        g.translate(side * W * 0.47, floorY + H * 0.34, L * 0.10);
        darkGeos.push(g);
      }
    }

    /* ---- wheels -------------------------------------------------------- */
    const wheelZ = s.wheelbase * 0.5;
    const wheelX = s.trackWidth * 0.5;
    const wheelY = floorY - s.wheelR * 0.42 + s.wheelR;
    for (const sz of [-1, 1]) {
      for (const sx of [-1, 1]) {
        const tyre = new THREE.CylinderGeometry(s.wheelR, s.wheelR, s.wheelW, detail >= 2 ? 16 : 10);
        tyre.rotateZ(Math.PI / 2);
        tyre.translate(sx * wheelX, wheelY, sz * wheelZ);
        darkGeos.push(tyre);
        const rim = new THREE.CylinderGeometry(s.wheelR * 0.62, s.wheelR * 0.62, s.wheelW * 1.04, detail >= 2 ? 14 : 8);
        rim.rotateZ(Math.PI / 2);
        rim.translate(sx * wheelX, wheelY, sz * wheelZ);
        bodyGeos.push(rim);
        // Glowing brake disc — the cue that this car stops as hard as it goes.
        const disc = new THREE.CylinderGeometry(s.wheelR * 0.50, s.wheelR * 0.50, s.wheelW * 0.30, 10);
        disc.rotateZ(Math.PI / 2);
        disc.translate(sx * (wheelX - s.wheelW * 0.30), wheelY, sz * wheelZ);
        brakeGeos.push(disc);
        // Arch, so the wheel sits in a body rather than beside one.
        const arch = new THREE.TorusGeometry(s.wheelR * 1.10, s.wheelR * 0.14, 5, 12, Math.PI);
        arch.rotateY(Math.PI / 2);
        arch.translate(sx * (wheelX - s.wheelW * 0.20), wheelY, sz * wheelZ);
        bodyGeos.push(arch);
      }
    }

    /* ---- lights -------------------------------------------------------- */
    for (const side of [-1, 1]) {
      const head = new THREE.BoxGeometry(W * 0.24, 0.10, 0.10);
      head.translate(side * W * 0.28, floorY + H * 0.40, -L * 0.48);
      glowGeos.push(head);
    }
    const tail = new THREE.BoxGeometry(W * 0.78, 0.09, 0.09);
    tail.translate(0, floorY + H * 0.56, L * 0.49);
    brakeGeos.push(tail);

    /* ---- merge --------------------------------------------------------- */
    const bodyMat = this.mats.carBody(spec);
    const bodyGeo = mergeAll(bodyGeos);
    const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
    group.add(bodyMesh);
    if (darkGeos.length) group.add(new THREE.Mesh(mergeAll(darkGeos), this.mats.carDark()));
    if (glassGeos.length) {
      group.add(new THREE.Mesh(mergeAll(glassGeos),
        this.mats.carGlass(spec, !!this.quality?.glassTransmission)));
    }
    if (glowGeos.length) group.add(new THREE.Mesh(mergeAll(glowGeos), this.mats.navLight(0xeaf4ff)));
    if (brakeGeos.length) group.add(new THREE.Mesh(mergeAll(brakeGeos), this.mats.navLight(0xff2f2f)));

    group.traverse((n) => { if (n.isMesh) { n.castShadow = true; n.receiveShadow = true; } });
    bodyGeo.computeBoundingSphere();

    const exhausts = [
      new THREE.Vector3(W * 0.16, floorY + H * 0.16, L * 0.48),
      new THREE.Vector3(-W * 0.16, floorY + H * 0.16, L * 0.48),
    ];

    return {
      group,
      surfaces: { ailerons: [], elevons: [], rudders: [] },
      nozzlePositions: exhausts,
      wingTips: [
        new THREE.Vector3(wheelX * 0.92, floorY, wheelZ),
        new THREE.Vector3(-wheelX * 0.92, floorY, wheelZ),
      ],
      length: L, span: W, height: H,
      groundOffset,
      radius: Math.max(bodyGeo.boundingSphere.radius, W * 0.5),
      bodyMesh,
      engineRadius: 0.10,
    };
  }

  /** Cached template so identical cars share geometry across the whole grid. */
  template(spec, detail) {
    const key = `${spec.id}_${detail}`;
    if (!this.cache.has(key)) this.cache.set(key, this.build(spec, detail));
    return this.cache.get(key);
  }

  /** Clone a cached template (shares geometry + materials, new transforms). */
  /**
   * Repaint one instance's bodywork.
   *
   * `Object3D.clone()` shares MATERIALS between the clone and the template —
   * which is exactly what you want for geometry and exactly what you do not
   * want for colour, because setting `.color` on a shared material repaints
   * the entire grid at once. So the paint material is cloned once PER COLOUR
   * and cached: eight rivals in eight colours cost eight materials, not
   * eight-hundred, and two cars sharing a colour share a material.
   *
   * A car model has twenty materials and only one of them is paint. Matching
   * on the name is what a coachbuilder would do — the exporter names it —
   * and it leaves the glass, grilles, carbon, lights and badges alone, which
   * is the whole point: a green 911 has green paint and the same headlights.
   */
  _repaint(group, spec, hex) {
    const key = `paint_${spec.id}_${hex.toString(16)}`;
    let mat = this.mats.cached(key, () => null);
    group.traverse((n) => {
      const m = n.material;
      if (!m || Array.isArray(m) || !/paint|body|carrosserie/i.test(m.name || '')) return;
      if (!mat) {
        mat = m.clone();
        mat.name = `${m.name}__${hex.toString(16)}`;
        mat.color = new THREE.Color(hex);
        this.mats.cache.set(key, mat);
      }
      n.material = mat;
    });
    return mat;
  }

  /**
   * @param paint optional body colour; see `_repaint`. Everything else about
   *              the car — geometry, glass, wheels, lights — is untouched.
   */
  instance(spec, detail = 1, paint = null) {
    const tpl = this.template(spec, detail);
    const group = tpl.group.clone(true);
    if (paint != null) this._repaint(group, spec, paint);
    return {
      group,
      surfaces: { ailerons: [], elevons: [], rudders: [] },
      nozzlePositions: tpl.nozzlePositions.map((v) => v.clone()),
      wingTips: tpl.wingTips.map((v) => v.clone()),
      /* The template's wheel entries point at the TEMPLATE's nodes, which this
       * instance does not own — so the measurements carry over and the node
       * references are re-bound by name onto the clone. Measuring is a
       * traverse and four bounding boxes; doing it per instance would be paid
       * once for every car on a hundred-strong grid. */
      wheels: tpl.wheels ? tpl.wheels.map((w) => ({
        ...w,
        node: group.getObjectByName(w.nodeName),
        steerNode: w.steerName ? group.getObjectByName(w.steerName) : null,
        localRest: w.localRest.clone(),
      })).filter((w) => w.node) : null,
      length: tpl.length, span: tpl.span, radius: tpl.radius,
      height: tpl.height, groundOffset: tpl.groundOffset,
      engineRadius: tpl.engineRadius,
    };
  }

  dispose() {
    for (const t of this.cache.values()) {
      // External templates share geometry with the loaded GLB — disposing here
      // would blank every later build of the same car.
      if (t.external) continue;
      t.group.traverse((n) => { if (n.geometry) n.geometry.dispose(); });
    }
    this.cache.clear();
  }
}

/* ===========================================================================
 * VFX — trails, exhaust plumes, particles, weather, explosions
 * ======================================================================== */

/** Camera-facing ribbon trail. All widening happens in the vertex shader. */
export class Trail {
  constructor(maxPoints, width, color, opts = {}) {
    this.max = maxPoints;
    this.width = width;
    this.points = new Float32Array(maxPoints * 3);
    this.count = 0;
    this.head = 0;
    this.minDist = opts.minDist ?? 1.6;
    this.fade = opts.fade ?? 1;
    this.last = new THREE.Vector3(Infinity, Infinity, Infinity);

    const verts = maxPoints * 2;
    this.aPos = new Float32Array(verts * 3);
    this.aTan = new Float32Array(verts * 3);
    this.aSide = new Float32Array(verts);
    this.aT = new Float32Array(verts);
    const idx = [];
    for (let i = 0; i < maxPoints - 1; i++) {
      const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
      idx.push(a, b, c, b, d, c);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.aPos, 3));
    geo.setAttribute('aTan', new THREE.BufferAttribute(this.aTan, 3));
    geo.setAttribute('aSide', new THREE.BufferAttribute(this.aSide, 1));
    geo.setAttribute('aT', new THREE.BufferAttribute(this.aT, 1));
    geo.setIndex(idx);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geometry = geo;

    this.material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: opts.blending ?? THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        /* The far end of the ribbon. A jet exhaust is a small hot core that
         * becomes pale vapour almost immediately and then thins away — it is
         * NOT a coloured stripe of uniform tint hanging behind the car,
         * which is what a single-colour trail always looks like. Two colours
         * and a fast ramp between them is most of what makes it read as
         * exhaust rather than as a ribbon. */
        uTail: { value: new THREE.Color(opts.tail ?? 0xdde6ee) },
        uHeat: { value: opts.heat ?? 1 },
        uWidth: { value: width },
        uOpacity: { value: opts.opacity ?? 1 },
        uTaper: { value: opts.taper ?? 1 },
      },
      vertexShader: /* glsl */`
        attribute vec3 aTan; attribute float aSide; attribute float aT;
        uniform float uWidth, uTaper;
        varying float vT;
        void main(){
          vT = aT;
          vec3 wp = position;
          vec3 toCam = normalize(cameraPosition - wp);
          vec3 right = normalize(cross(normalize(aTan), toCam));
          // Tight at the nozzle (aT = 1), spreading as it ages — the shape a
          // real exhaust plume or contrail actually makes.
          float w = uWidth * (0.35 + pow(1.0 - aT, 0.75) * uTaper);
          wp += right * aSide * w;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform vec3 uColor, uTail; uniform float uOpacity, uHeat;
        varying float vT;
        void main(){
          /* vT is 1 at the nozzle and 0 at the far end. The tint therefore
           * lives only in the first fraction of the ribbon's length — a sixth
           * power is deliberately abrupt — and everything behind it is pale
           * vapour cooling and spreading, which is what an exhaust plume
           * actually does within a few chassis lengths of the nozzle. */
          float core = pow(vT, 6.0) * uHeat;
          float body = pow(vT, 2.2);
          vec3 c = mix(uTail, uColor, clamp(core, 0.0, 1.0));
          float a = body * uOpacity;
          gl_FragColor = vec4(c * (0.5 + a), a);
        }`,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
  }

  reset() { this.count = 0; this.head = 0; this.last.set(Infinity, Infinity, Infinity); this.geometry.setDrawRange(0, 0); }

  push(p) {
    if (this.last.distanceToSquared(p) < this.minDist * this.minDist) {
      // Still update the newest point so the ribbon stays glued to the nozzle.
      if (this.count > 0) {
        const i = ((this.head - 1 + this.max) % this.max) * 3;
        this.points[i] = p.x; this.points[i + 1] = p.y; this.points[i + 2] = p.z;
      }
      return;
    }
    const i = this.head * 3;
    this.points[i] = p.x; this.points[i + 1] = p.y; this.points[i + 2] = p.z;
    this.head = (this.head + 1) % this.max;
    this.count = Math.min(this.count + 1, this.max);
    this.last.copy(p);
  }

  /** Rebuilds the ribbon vertex data from the ring buffer. */
  build() {
    const n = this.count;
    if (n < 2) { this.geometry.setDrawRange(0, 0); return; }
    const start = (this.head - n + this.max) % this.max;
    for (let k = 0; k < n; k++) {
      const src = ((start + k) % this.max) * 3;
      const px = this.points[src], py = this.points[src + 1], pz = this.points[src + 2];
      // tangent from neighbours
      const kp = Math.max(0, k - 1), kn = Math.min(n - 1, k + 1);
      const s0 = ((start + kp) % this.max) * 3, s1 = ((start + kn) % this.max) * 3;
      let tx = this.points[s1] - this.points[s0];
      let ty = this.points[s1 + 1] - this.points[s0 + 1];
      let tz = this.points[s1 + 2] - this.points[s0 + 2];
      const len = Math.hypot(tx, ty, tz) || 1;
      tx /= len; ty /= len; tz /= len;
      const t = k / (n - 1);
      for (let s = 0; s < 2; s++) {
        const v = (k * 2 + s);
        this.aPos[v * 3] = px; this.aPos[v * 3 + 1] = py; this.aPos[v * 3 + 2] = pz;
        this.aTan[v * 3] = tx; this.aTan[v * 3 + 1] = ty; this.aTan[v * 3 + 2] = tz;
        this.aSide[v] = s === 0 ? 1 : -1;
        this.aT[v] = t;
      }
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aTan.needsUpdate = true;
    this.geometry.attributes.aSide.needsUpdate = true;
    this.geometry.attributes.aT.needsUpdate = true;
    this.geometry.setDrawRange(0, (n - 1) * 6);
  }

  setOpacity(v) { this.material.uniforms.uOpacity.value = v; }
  setWidth(v) { this.material.uniforms.uWidth.value = v; }
  dispose() { this.geometry.dispose(); this.material.dispose(); }
}

/** ExhaustFlame plume: layered additive cones with shock diamonds. */
export class ExhaustFlame {
  constructor(radius, color = 0xff8a3a) {
    this.group = new THREE.Group();
    this.uniforms = {
      uTime: { value: 0 },
      uIntensity: { value: 0 },
      uBoost: { value: 0 },
      uColor: { value: new THREE.Color(color) },
      uCore: { value: new THREE.Color(0x86c8ff) },
    };
    const mkCone = (r, len, scaleU) => {
      const g = new THREE.ConeGeometry(r, len, 12, 3, true);
      g.rotateX(-Math.PI / 2);      // axis along +Z
      g.translate(0, 0, len * 0.5); // base at origin, apex trailing behind
      const m = new THREE.ShaderMaterial({
        uniforms: this.uniforms,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        // Back faces only: you see through the near wall to the far one, which
        // reads as a hollow glowing volume instead of a solid painted cone.
        side: THREE.BackSide,
        vertexShader: /* glsl */`
          varying vec2 vUv; varying vec3 vN; varying vec3 vV;
          uniform float uIntensity, uBoost;
          void main(){
            vUv = uv;
            vec3 p = position;
            p.z *= (0.35 + uIntensity * 0.85 + uBoost * 0.9);
            p.xy *= (0.72 + uIntensity * 0.34 + uBoost * 0.16);
            vec4 wp = modelMatrix * vec4(p, 1.0);
            vN = normalize(mat3(modelMatrix) * normal);
            vV = normalize(cameraPosition - wp.xyz);
            gl_Position = projectionMatrix * viewMatrix * wp;
          }`,
        fragmentShader: /* glsl */`
          uniform float uTime, uIntensity, uBoost; uniform vec3 uColor, uCore;
          varying vec2 vUv; varying vec3 vN; varying vec3 vV;
          float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233)))*43758.5453); }
          void main(){
            float t = vUv.y;                       // 0 at nozzle, 1 at plume tip
            float edge = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.4);
            float flicker = 0.86 + 0.14 * hash(vec2(floor(uTime*45.0), floor(vUv.x*9.0)));
            float diamonds = 0.5 + 0.5 * sin(t * 28.0 - uTime * 26.0);
            diamonds = mix(1.0, pow(diamonds, 3.0) * 1.2 + 0.4, uBoost * 0.85);
            // Hot core only right at the nozzle, dropping to orange then soot.
            vec3 col = mix(uCore, uColor, pow(t, 0.35));
            col = mix(col, vec3(0.28,0.07,0.02), pow(t, 1.7) * 0.85);
            float a = pow(1.0 - t, 1.6) * (0.16 + edge * 0.55) * uIntensity * flicker * diamonds;
            gl_FragColor = vec4(col * (0.85 + uBoost * 0.9), clamp(a, 0.0, 0.9));
          }`,
      });
      return new THREE.Mesh(g, m);
    };
    this.outer = mkCone(radius * 0.88, radius * 7.0);
    this.inner = mkCone(radius * 0.44, radius * 3.6);
    this.group.add(this.outer, this.inner);

    /* --- nitrous fire ------------------------------------------------------
     * Reheat is not just a brighter version of dry thrust — it is combustion
     * happening behind the car. This is a separate, much longer plume
     * that only exists while the nitrous is lit: real fire colours running
     * white-hot at the nozzle out through yellow, orange and red to soot, with
     * layered turbulence so the flame boils rather than glows.
     * -------------------------------------------------------------------- */
    const fg = new THREE.ConeGeometry(radius * 1.24, radius * 15.0, 16, 8, true);
    fg.rotateX(-Math.PI / 2);
    fg.translate(0, 0, radius * 7.5);
    this.flame = new THREE.Mesh(fg, new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */`
        varying vec2 vUv; varying vec3 vN; varying vec3 vV;
        uniform float uTime, uBoost;
        void main(){
          vUv = uv;
          vec3 p = position;
          // The plume only exists under reheat: it shoots out of the nozzle
          // when lit and collapses back into it when cut.
          p.z *= uBoost;
          // Flapping: the flame whips as the combustion front moves down it.
          float w = uv.y * uv.y;
          p.x += sin(uTime * 21.0 + uv.y * 12.0) * w * 0.9;
          p.y += cos(uTime * 17.3 + uv.y * 9.5) * w * 0.7;
          p.xy *= 1.0 + w * 0.55;
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vN = normalize(mat3(modelMatrix) * normal);
          vV = normalize(cameraPosition - wp.xyz);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */`
        uniform float uTime, uBoost; varying vec2 vUv; varying vec3 vN; varying vec3 vV;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
        float noise(vec2 p){
          vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
          return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
                     mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
        }
        void main(){
          float t = vUv.y;
          // Turbulence scrolling backwards down the plume at two rates.
          float n = noise(vec2(vUv.x * 8.0, t * 5.0 - uTime * 7.0)) * 0.6
                  + noise(vec2(vUv.x * 19.0, t * 13.0 - uTime * 15.0)) * 0.4;
          // Fire ramp: white core, then yellow, orange, red, soot.
          vec3 col = mix(vec3(1.6, 1.45, 1.15), vec3(1.5, 0.86, 0.22), smoothstep(0.0, 0.22, t));
          col = mix(col, vec3(1.25, 0.34, 0.05), smoothstep(0.18, 0.55, t));
          col = mix(col, vec3(0.45, 0.06, 0.01), smoothstep(0.5, 0.95, t));
          float edge = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.1);
          // Burn the tail away with the noise so the flame ends ragged.
          float a = (1.0 - smoothstep(0.0, 0.92, t)) * (0.22 + edge * 0.5);
          a *= smoothstep(0.30, 0.85, n + (1.0 - t) * 0.55);
          gl_FragColor = vec4(col, clamp(a * uBoost * 1.25, 0.0, 0.92));
        }`,
    }));
    this.flame.visible = false;
    this.group.add(this.flame);
    this.group.renderOrder = 6;
  }
  update(dt, intensity, boost) {
    this.uniforms.uTime.value += dt;
    this.uniforms.uIntensity.value = damp(this.uniforms.uIntensity.value, intensity, 12, dt);
    this.uniforms.uBoost.value = damp(this.uniforms.uBoost.value, boost, 8, dt);
    this.group.visible = this.uniforms.uIntensity.value > 0.02;
    this.flame.visible = this.uniforms.uBoost.value > 0.02;
  }
  dispose() {
    this.group.traverse((n) => { n.geometry?.dispose(); n.material?.dispose(); });
  }
}

/** GPU-integrated burst particles (sparks, smoke, debris, dust). */
export class BurstParticles {
  constructor(capacity, texture, opts = {}) {
    this.capacity = capacity;
    this.cursor = 0;
    this.dirty = false;
    this.time = 0;

    const pos = new Float32Array(capacity * 3);
    const vel = new Float32Array(capacity * 3);
    const col = new Float32Array(capacity * 3);
    const spawn = new Float32Array(capacity).fill(-1e6);
    const life = new Float32Array(capacity).fill(1);
    const size = new Float32Array(capacity).fill(1);
    const drag = new Float32Array(capacity).fill(0.6);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aSpawn', new THREE.BufferAttribute(spawn, 1));
    geo.setAttribute('aLife', new THREE.BufferAttribute(life, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aDrag', new THREE.BufferAttribute(drag, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geometry = geo;
    this.attrs = { pos, vel, col, spawn, life, size, drag };

    this.material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      blending: opts.blending ?? THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uMap: { value: texture },
        uGravity: { value: opts.gravity ?? 6 },
        uScale: { value: opts.scale ?? 620 },
        uFadeIn: { value: opts.fadeIn ?? 0.08 },
      },
      vertexShader: /* glsl */`
        attribute vec3 aVel; attribute vec3 aColor;
        attribute float aSpawn, aLife, aSize, aDrag;
        uniform float uTime, uGravity, uScale;
        varying vec3 vColor; varying float vAlpha;
        void main(){
          float age = uTime - aSpawn;
          float t = age / aLife;
          if (age < 0.0 || t > 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; vAlpha = 0.0; return; }
          // integrated velocity with exponential drag + gravity
          float k = aDrag;
          float decay = (1.0 - exp(-k * age)) / max(k, 0.0001);
          vec3 p = position + aVel * decay + vec3(0.0, -uGravity, 0.0) * 0.5 * age * age;
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = max(1.0, aSize * uScale * (1.0 - t * 0.55) / max(0.001, -mv.z));
          vColor = aColor;
          vAlpha = (1.0 - t) * smoothstep(0.0, 0.10, t);
        }`,
      fragmentShader: /* glsl */`
        uniform sampler2D uMap;
        varying vec3 vColor; varying float vAlpha;
        void main(){
          if (vAlpha <= 0.001) discard;
          vec4 tx = texture2D(uMap, gl_PointCoord);
          gl_FragColor = vec4(vColor, tx.a * vAlpha);
        }`,
    });
    this.points = new THREE.Points(geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 7;
  }

  emit(origin, count, {
    speed = 20, spread = 1, color = new THREE.Color(1, 0.7, 0.3), life = 1,
    size = 1, drag = 1.2, dir = null, sizeVar = 0.5, speedVar = 0.6, colorVar = 0,
  } = {}) {
    const a = this.attrs;
    for (let i = 0; i < count; i++) {
      const idx = this.cursor;
      this.cursor = (this.cursor + 1) % this.capacity;
      a.pos[idx * 3] = origin.x; a.pos[idx * 3 + 1] = origin.y; a.pos[idx * 3 + 2] = origin.z;
      let vx, vy, vz;
      if (dir) {
        vx = dir.x + (Math.random() - 0.5) * spread;
        vy = dir.y + (Math.random() - 0.5) * spread;
        vz = dir.z + (Math.random() - 0.5) * spread;
      } else {
        const th = Math.random() * TAU, ph = Math.acos(Math.random() * 2 - 1);
        vx = Math.sin(ph) * Math.cos(th); vy = Math.cos(ph); vz = Math.sin(ph) * Math.sin(th);
      }
      const sp = speed * (1 - speedVar + Math.random() * speedVar * 2);
      const l = Math.hypot(vx, vy, vz) || 1;
      a.vel[idx * 3] = vx / l * sp; a.vel[idx * 3 + 1] = vy / l * sp; a.vel[idx * 3 + 2] = vz / l * sp;
      const cv = colorVar ? 1 + (Math.random() - 0.5) * colorVar : 1;
      a.col[idx * 3] = color.r * cv; a.col[idx * 3 + 1] = color.g * cv; a.col[idx * 3 + 2] = color.b * cv;
      a.spawn[idx] = this.time;
      a.life[idx] = life * (0.7 + Math.random() * 0.6);
      a.size[idx] = size * (1 - sizeVar + Math.random() * sizeVar * 2);
      a.drag[idx] = drag;
    }
    this.dirty = true;
  }

  update(dt) {
    this.time += dt;
    this.material.uniforms.uTime.value = this.time;
    if (this.dirty) {
      for (const k of ['position', 'aVel', 'aColor', 'aSpawn', 'aLife', 'aSize', 'aDrag']) {
        this.geometry.attributes[k].needsUpdate = true;
      }
      this.dirty = false;
    }
  }
  dispose() { this.geometry.dispose(); this.material.dispose(); }
}

/**
 * Camera-anchored streak field — rain, snow, dust and speed particles.
 * Fully GPU driven: positions wrap around the camera in the vertex shader so
 * there is zero per-frame CPU cost regardless of particle count.
 */
/* ===========================================================================
 * CLOUD BANKS
 * ------------------------------------------------------------------------
 * The sky as something you fly THROUGH rather than something painted on the
 * inside of the dome.
 *
 * The sky shader already draws a convincing cloud band, but it is infinitely
 * far away: it never passes the car, never occludes a hostile, and never
 * gives the eye a fixed object to measure Mach 25 against. Which is a problem,
 * because at altitude with a distant horizon there is nothing else nearby —
 * the terrain is kilometres below and the sky does not move.
 *
 * These are real billboards in world space, banded into two or three layers,
 * drifting on the wind and wrapped around the camera the same way rain is, so
 * the field is always populated without ever being simulated beyond the box.
 * Flying through one is the cheapest sense of speed in the game.
 * ======================================================================== */
export class CloudField {
  constructor(count, texture, opts = {}) {
    this.count = count;
    const base = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.attributes.position = base.attributes.position;
    geo.attributes.uv = base.attributes.uv;
    const off = new Float32Array(count * 3);
    const seed = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      off[i * 3] = Math.random();
      /* Banded, not uniform. Real cloud sits in decks, and a uniform vertical
       * scatter reads as fog with lumps in it rather than as weather with a
       * base and a top you can climb over. Three decks, biased so the lowest
       * is the busiest. */
      const deck = Math.random();
      const band = deck < 0.5 ? 0.18 : deck < 0.82 ? 0.5 : 0.82;
      off[i * 3 + 1] = clamp01(band + (Math.random() - 0.5) * 0.16);
      off[i * 3 + 2] = Math.random();
      seed[i * 2] = Math.random();
      seed[i * 2 + 1] = 0.55 + Math.random() * 0.9;      // per-puff size
    }
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(off, 3));
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 2));
    geo.instanceCount = count;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geometry = geo;

    this.uniforms = {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uBox: { value: new THREE.Vector3(opts.box ?? 14000, opts.boxY ?? 3400, opts.box ?? 14000) },
      uDrift: { value: new THREE.Vector3() },
      uSize: { value: opts.size ?? 620 },
      uColor: { value: new THREE.Color(opts.color ?? 0xf2f6fa) },
      uShade: { value: new THREE.Color(opts.shade ?? 0x9fb0c2) },
      uOpacity: { value: 0 },
      uMap: { value: texture },
      /* Puffs nearer than this dissolve instead of slapping across the whole
       * screen as the car passes through one. Without it, entering a
       * cloud is a single frame of full-screen white. */
      uFadeNear: { value: opts.fadeNear ?? 900 },
      uBase: { value: opts.base ?? 1800 },   // world Y of the bottom deck
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true, depthWrite: false, blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */`
        attribute vec3 aOffset; attribute vec2 aSeed;
        uniform float uTime, uSize, uFadeNear, uBase;
        uniform vec3 uCam, uBox, uDrift;
        varying vec2 vUv; varying float vFade; varying float vLit;
        void main(){
          vUv = uv;
          vec3 world = aOffset * uBox + uDrift * uTime;
          // Wrap the field around the camera in X and Z only — the decks are
          // meant to stay at their altitude, not follow the car up.
          vec3 rel = world - uCam + uBox * 0.5;
          rel.x = mod(mod(rel.x, uBox.x) + uBox.x, uBox.x) - uBox.x * 0.5;
          rel.z = mod(mod(rel.z, uBox.z) + uBox.z, uBox.z) - uBox.z * 0.5;
          vec3 center = vec3(uCam.x + rel.x, uBase + aOffset.y * uBox.y, uCam.z + rel.z);

          float d = distance(center, uCam);
          vFade = smoothstep(0.0, uFadeNear, d) * (1.0 - smoothstep(uBox.x * 0.34, uBox.x * 0.5, d));
          // Higher decks catch more light.
          vLit = aOffset.y;

          float sz = uSize * aSeed.y;
          vec3 toCam = normalize(uCam - center);
          vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
          vec3 up = cross(toCam, right);
          vec3 wp = center + (right * position.x + up * position.y * 0.62) * sz;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform sampler2D uMap; uniform vec3 uColor, uShade; uniform float uOpacity;
        varying vec2 vUv; varying float vFade; varying float vLit;
        void main(){
          float a = texture2D(uMap, vUv).a * uOpacity * vFade;
          if (a < 0.004) discard;
          gl_FragColor = vec4(mix(uShade, uColor, 0.35 + vLit * 0.65), a);
        }`,
    });
    this.points = new THREE.Mesh(geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 3;
    this.time = 0;
  }

  setCount(n) { this.geometry.instanceCount = Math.max(0, Math.min(this.count, Math.floor(n))); }

  update(dt, camPos, windVec) {
    this.time += dt;
    this.uniforms.uTime.value = this.time;
    this.uniforms.uCam.value.copy(camPos);
    if (windVec) this.uniforms.uDrift.value.copy(windVec).multiplyScalar(3.2);
  }

  dispose() {
    this.points.parent?.remove(this.points);
    this.geometry.dispose();
    this.material.dispose();
  }
}

export class StreakField {
  constructor(count, texture, opts = {}) {
    this.count = count;
    const base = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.attributes.position = base.attributes.position;
    geo.attributes.uv = base.attributes.uv;
    const off = new Float32Array(count * 3);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      off[i * 3] = Math.random(); off[i * 3 + 1] = Math.random(); off[i * 3 + 2] = Math.random();
      seed[i] = Math.random();
    }
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(off, 3));
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 1));
    geo.instanceCount = count;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geometry = geo;
    // `base`'s attributes are now owned by `geo` — disposing it would pull the
    // buffers out from under the instanced geometry.

    this.uniforms = {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uBox: { value: new THREE.Vector3(opts.box ?? 260, opts.boxY ?? 200, opts.box ?? 260) },
      uVel: { value: new THREE.Vector3(0, -(opts.fallSpeed ?? 60), 0) },
      uSize: { value: new THREE.Vector2(opts.width ?? 0.16, opts.length ?? 5.5) },
      uColor: { value: new THREE.Color(opts.color ?? 0xbfd8ee) },
      uOpacity: { value: opts.opacity ?? 0.55 },
      uMap: { value: texture },
      uStretch: { value: opts.stretch ?? 1 },
      uSway: { value: opts.sway ?? 0 },
      uFadeNear: { value: opts.fadeNear ?? 4 },
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true, depthWrite: false,
      blending: opts.blending ?? THREE.NormalBlending,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */`
        attribute vec3 aOffset; attribute float aSeed;
        uniform float uTime, uStretch, uSway, uFadeNear;
        uniform vec3 uCam, uBox, uVel; uniform vec2 uSize;
        varying vec2 vUv; varying float vFade;
        void main(){
          vUv = uv;
          vec3 world = aOffset * uBox + uVel * uTime;
          world.x += sin(uTime * (0.6 + aSeed) + aSeed * 24.0) * uSway;
          // wrap the field around the camera so it is always populated
          vec3 rel = world - uCam + uBox * 0.5;
          rel = mod(mod(rel, uBox) + uBox, uBox) - uBox * 0.5;
          vec3 center = uCam + rel;

          vec3 vdir = normalize(uVel + vec3(0.0001));
          vec3 toCam = normalize(cameraPosition - center);
          vec3 right = normalize(cross(vdir, toCam));
          float len = uSize.y * uStretch;
          vec3 p = center + right * position.x * uSize.x + vdir * position.y * len;

          float d = length(center - cameraPosition);
          vFade = smoothstep(uFadeNear, uFadeNear * 3.0, d) * (1.0 - smoothstep(uBox.x * 0.35, uBox.x * 0.52, d));
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform sampler2D uMap; uniform vec3 uColor; uniform float uOpacity;
        varying vec2 vUv; varying float vFade;
        void main(){
          vec4 t = texture2D(uMap, vUv);
          float a = t.a * uOpacity * vFade;
          if (a < 0.004) discard;
          gl_FragColor = vec4(uColor, a);
        }`,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 8;
    this.mesh.visible = false;
  }

  setCount(n) {
    this.geometry.instanceCount = clamp(Math.floor(n), 0, this.count);
    this.mesh.visible = this.geometry.instanceCount > 0;
  }
  update(dt, camPos, windVec) {
    this.uniforms.uTime.value += dt;
    this.uniforms.uCam.value.copy(camPos);
    if (windVec) {
      this.uniforms.uVel.value.x = windVec.x;
      this.uniforms.uVel.value.z = windVec.z;
    }
  }
  dispose() { this.geometry.dispose(); this.material.dispose(); }
}

/** Expanding shell + ring + sparks. Pooled by VFX. */
class Explosion {
  constructor(mats) {
    this.group = new THREE.Group();
    this.life = 0; this.maxLife = 1;
    this.uniforms = {
      uT: { value: 0 },
      uColor: { value: new THREE.Color(0xffa040) },
    };
    const shellMat = new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      vertexShader: `varying vec3 vN; varying vec3 vV; uniform float uT;
        void main(){ vec3 p = position * (0.35 + uT * 1.5);
          vec4 wp = modelMatrix * vec4(p,1.0);
          vN = normalize(mat3(modelMatrix)*normal); vV = normalize(cameraPosition - wp.xyz);
          gl_Position = projectionMatrix * viewMatrix * wp; }`,
      fragmentShader: `varying vec3 vN; varying vec3 vV; uniform float uT; uniform vec3 uColor;
        void main(){ float f = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.8);
          float a = f * (1.0 - uT) * 1.4;
          vec3 c = mix(vec3(1.0,0.95,0.8), uColor, uT);
          gl_FragColor = vec4(c * (1.0 + (1.0-uT)*2.0), clamp(a,0.0,1.0)); }`,
    });
    this.shell = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 2), shellMat);

    const ringMat = new THREE.ShaderMaterial({
      uniforms: this.uniforms, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      vertexShader: `varying vec2 vUv; uniform float uT;
        void main(){ vUv = uv; vec3 p = position * (0.4 + uT * 5.0);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.0); }`,
      fragmentShader: `varying vec2 vUv; uniform float uT; uniform vec3 uColor;
        void main(){ float r = abs(vUv.x - 0.5) * 2.0;
          float band = smoothstep(1.0, 0.55, r) * smoothstep(0.0, 0.35, r);
          float a = band * (1.0 - uT) * 0.9;
          gl_FragColor = vec4(mix(vec3(1.0), uColor, uT) * 2.0, clamp(a,0.0,1.0)); }`,
    });
    this.ring = new THREE.Mesh(new THREE.RingGeometry(0.7, 1.0, 40), ringMat);
    this.group.add(this.shell, this.ring);
    this.group.visible = false;
    this.group.renderOrder = 9;
  }
  fire(pos, scale, color, normal) {
    this.group.position.copy(pos);
    this.group.scale.setScalar(scale);
    this.uniforms.uColor.value.set(color);
    this.uniforms.uT.value = 0;
    this.life = 0; this.maxLife = 0.85 + scale * 0.02;
    if (normal) this.ring.lookAt(normal.clone().add(pos));
    else this.ring.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    this.group.visible = true;
  }
  update(dt) {
    if (!this.group.visible) return false;
    this.life += dt;
    const t = this.life / this.maxLife;
    this.uniforms.uT.value = clamp01(t);
    if (t >= 1) { this.group.visible = false; return false; }
    return true;
  }
  dispose() { this.group.traverse((n) => { n.geometry?.dispose(); n.material?.dispose(); }); }
}

/* ===========================================================================
 * ROUTE GUIDANCE — translucent chevrons that show the line
 * ------------------------------------------------------------------------
 * A ladder of coloured arrows laid down the middle of the corridor ahead of
 * the player. They read at a glance where a minimap does not: the colour says
 * whether you are on the line, and the chevrons themselves say which way the
 * route bends next. One InstancedMesh, so the whole ladder is a single draw
 * call, and additive blending keeps them out of the way of the world behind.
 * ======================================================================== */

const GUIDE_COUNT = 22;
const GUIDE_SPACING = 46;       // metres between chevrons

function chevronGeometry() {
  // A V band pointing along -Z. Painted ON the deck and then tilted slightly
  // back toward the camera: laid perfectly flat it is nearly edge-on to a
  // chase camera two and a half metres up, which is about as visible as a
  // sheet of paper viewed from its edge.
  const w = 3.4, d = 5.0, t = 1.2;
  const v = new Float32Array([
    -w, 0, 0, 0, 0, -d, -w + t, 0, -t * 0.35,
    0, 0, -d, 0, 0, -d + t * 1.15, -w + t, 0, -t * 0.35,
    w, 0, 0, w - t, 0, -t * 0.35, 0, 0, -d,
    0, 0, -d, w - t, 0, -t * 0.35, 0, 0, -d + t * 1.15,
  ]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(v, 3));
  // Tilt the face back towards the chase camera (normal +Y swings towards +Z,
  // which is aft), then re-centre so the anchor sits in the middle of the
  // chevron rather than at its trailing edge.
  const tilt = 0.30;
  g.rotateX(tilt);
  g.translate(0, -Math.sin(tilt) * d * 0.5, Math.cos(tilt) * d * 0.5);
  g.computeVertexNormals();
  return g;
}

export class RouteGuide {
  constructor(scene) {
    this.geometry = chevronGeometry();
    // Normal blending, not additive: additive chevrons vanish against a bright
    // sky, which is most of the game. Transparent colour reads on any
    // background, and the brightest pulse still crosses the bloom threshold.
    this.material = new THREE.MeshBasicMaterial({
      transparent: true, opacity: 0.80, blending: THREE.NormalBlending,
      depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
    });
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, GUIDE_COUNT);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.visible = false;
    this.mesh.count = 0;
    scene.add(this.mesh);

    this.time = 0;
    this.enabled = true;
    this._m = new THREE.Matrix4();
    this._basis = new THREE.Matrix4();
    this._pos = new THREE.Vector3();
    this._scale = new THREE.Vector3();
    this._q = new THREE.Quaternion();
    this._c = new THREE.Color();
    this._sample = {};
    // Prime the instance colour attribute now: it does not exist until the
    // first setColorAt, and creating it mid-race forces a shader recompile on
    // exactly the frame the player is starting to move.
    const c0 = new THREE.Color(0x35f2c8);
    for (let i = 0; i < GUIDE_COUNT; i++) this.mesh.setColorAt(i, c0);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);

    this._onColour = new THREE.Color(0x35f2c8);
    this._driftColour = new THREE.Color(0xffc23d);
    this._offColour = new THREE.Color(0xff4d5e);
  }

  setEnabled(v) {
    this.enabled = v;
    if (!v) { this.mesh.visible = false; this.mesh.count = 0; }
  }

  /**
   * @param path        the route
   * @param distance    how far along the player is
   * @param corridorOut 0 on the line, 1 at the corridor wall, >1 outside it
   */
  update(dt, path, distance, corridorOut = 0) {
    if (!this.enabled || !path) { this.mesh.visible = false; return; }
    this.time += dt;
    this.mesh.visible = true;
    this.mesh.count = GUIDE_COUNT;

    const off = clamp01(corridorOut);
    // Green on the line, amber drifting, red outside the corridor.
    this._c.copy(off < 0.55 ? this._onColour : this._driftColour);
    if (off > 0.85) this._c.copy(this._offColour);

    for (let i = 0; i < GUIDE_COUNT; i++) {
      const d = distance + 26 + i * GUIDE_SPACING;
      const s = path.sample(d, this._sample);
      this._pos.copy(s.pos);
      /* Just clear of the tarmac. The chevrons are painted on the road rather
       * than hanging over it, which is what makes them read as the racing line
       * instead of as gates — and the small lift is only so they do not
       * z-fight with the deck they are lying on. */
      this._pos.addScaledVector(s.up, 0.10);
      this._basis.makeBasis(s.right, s.up, _guideFwd.copy(s.tangent).negate());
      this._q.setFromRotationMatrix(this._basis);
      // Bigger further out so they hold a roughly constant angular size,
      // with a gentle nod to how wide the corridor is here.
      const k = 1 + i * 0.055;
      this._scale.setScalar(k * clamp(s.radius / 28, 0.80, 1.25));
      this._m.compose(this._pos, this._q, this._scale);
      this.mesh.setMatrixAt(i, this._m);

      // A pulse of brightness travelling away from the player.
      const phase = (this.time * 0.9 - i * 0.22) % 1;
      const pulse = 0.42 + 0.58 * Math.pow(Math.max(0, 1 - Math.abs(phase - 0.35) * 3.4), 2);
      const fade = 1 - i / (GUIDE_COUNT + 3);
      // Peaks sit just over the bloom threshold, so the pulse travelling down
      // the corridor picks up a soft halo — the glow along the path.
      // Never fully dim: a guidance cue that fades to nothing between pulses
      // is worse than no cue at all.
      const a = 0.34 + 0.46 * pulse * fade + off * 0.22;
      this.mesh.setColorAt(i, _guideCol.copy(this._c).multiplyScalar(a));
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.parent?.remove(this.mesh);
  }
}

const _guideFwd = new THREE.Vector3();
const _guideCol = new THREE.Color();

export class VFX {
  constructor(scene, textures, materials, quality) {
    this.scene = scene;
    this.tex = textures;
    this.mats = materials;
    this.quality = quality;
    this.time = 0;

    const glow = textures.glow(128, 0.22);
    const streak = textures.streak();

    this.sparks = new BurstParticles(Math.max(400, quality.particleBudget), glow,
      { gravity: 14, scale: 380, blending: THREE.AdditiveBlending });
    this.smoke = new BurstParticles(Math.max(200, Math.floor(quality.particleBudget * 0.5)), textures.cloudPuff(128, 3),
      { gravity: -1.5, scale: 900, blending: THREE.NormalBlending });
    scene.add(this.sparks.points, this.smoke.points);

    /* Cloud banks. Budgeted off the same weather-particle allowance as rain,
     * at a fraction of the count: these are a few hundred very large
     * billboards rather than thousands of small ones, so they cost far less
     * than the number suggests and are switched off entirely by weather that
     * has no banks in it. */
    this.clouds = new CloudField(
      Math.max(40, Math.round(quality.weatherParticles * 0.5)),
      textures.cloudPuff(256, 11),
      /* Sized for a road slung between five hundred and two thousand metres
       * over the land: the base sits BELOW the deck so most of the bank is
       * something you look down into, which is the whole point of a sky road,
       * and the box reaches high enough that there is still weather above it. */
      { box: 15000, boxY: 3600, size: 620, base: 250 },
    );
    scene.add(this.clouds.points);

    this.rain = new StreakField(Math.max(64, quality.weatherParticles), streak,
      { box: 150, boxY: 120, fallSpeed: 26, width: 0.045, length: 1.6, color: 0xbfd8ee, opacity: 0.42, fadeNear: 2 });
    this.snow = new StreakField(Math.max(64, Math.floor(quality.weatherParticles * 0.8)), glow,
      { box: 190, boxY: 170, fallSpeed: 11, width: 0.5, length: 0.5, color: 0xffffff, opacity: 0.85, sway: 3.5, fadeNear: 2 });
    this.dust = new StreakField(Math.max(64, Math.floor(quality.weatherParticles * 0.7)), glow,
      { box: 260, boxY: 160, fallSpeed: 3, width: 2.6, length: 2.6, color: 0xd9a463, opacity: 0.16, sway: 8, fadeNear: 4 });
    this.speedField = new StreakField(Math.max(64, Math.floor(quality.particleBudget * 0.6)), streak,
      { box: 90, boxY: 46, fallSpeed: 0.01, width: 0.05, length: 7, color: 0xdfefff, opacity: 0.0, fadeNear: 2, blending: THREE.AdditiveBlending });
    scene.add(this.rain.mesh, this.snow.mesh, this.dust.mesh, this.speedField.mesh);

    this.explosions = [];
    this.explosionPool = [];
    for (let i = 0; i < 8; i++) {
      const e = new Explosion(materials);
      scene.add(e.group);
      this.explosionPool.push(e);
    }

    this.trails = [];
    this.weatherId = 'clear';
    this.windVec = new THREE.Vector3();
    this._tmp = new THREE.Vector3();
    this._col = new THREE.Color();
    /* ---- deferred effects --------------------------------------------------
     * A detonation is a SEQUENCE, not a frame. The flash is over before the
     * fireball has finished growing, the shockwave leaves after both, and the
     * casing cooks off a good half second later. Emitting all of that on one
     * frame is exactly what makes an explosion read as a puff: everything
     * arrives and decays together, so there is no order to it.
     *
     * This is the cheapest thing that fixes it — a small list of {t, fn} run
     * down as the clock advances. It is bounded by `_deferCap` because a wall
     * of simultaneous kills must not be able to queue unbounded work.
     * -------------------------------------------------------------------- */
    this._defer = [];
    this._deferCap = 160;
  }

  /** Run `fn` in `delay` seconds. Dropped silently if the queue is saturated. */
  after(delay, fn) {
    if (this._defer.length >= this._deferCap) return;
    this._defer.push({ t: delay, fn });
  }

  _runDeferred(dt) {
    if (!this._defer.length) return;
    let w = 0;
    for (let i = 0; i < this._defer.length; i++) {
      const d = this._defer[i];
      d.t -= dt;
      if (d.t > 0) { this._defer[w++] = d; continue; }
      try { d.fn(); } catch (e) { /* an effect must never break the frame */ }
    }
    this._defer.length = w;
  }

  createTrail(color, width, maxPoints, opts) {
    const t = new Trail(maxPoints ?? this.quality.trailSegments, width, color,
      { taper: 1.6, ...opts });
    this.scene.add(t.mesh);
    this.trails.push(t);
    return t;
  }
  removeTrail(t) {
    const i = this.trails.indexOf(t);
    if (i >= 0) this.trails.splice(i, 1);
    this.scene.remove(t.mesh);
    t.dispose();
  }

  setWeather(weatherId, severity = 1) {
    this.weatherId = weatherId;
    const w = WEATHER[weatherId] || WEATHER.clear;
    const budget = this.quality.weatherParticles * severity;
    const rate = w.precipRate;
    /* Cloud banks. `banks` is the multiplier the two cloud-structure states
     * carry; everything else gets a bank presence proportional to how cloudy
     * it is, so a clear sky has a handful of distant puffs and an overcast one
     * is genuinely something you fly through. Fog states get the most of all —
     * a fog bank IS cloud, it is just cloud at your altitude. */
    const banks = w.banks ?? (w.fog >= 1 ? 1.5 : clamp01(w.cloud) * 0.75);
    this.clouds.setCount(this.clouds.count * clamp01(banks * severity));
    this.clouds.uniforms.uOpacity.value = clamp01(0.16 + banks * 0.30);
    /* A fog bank sits ON the road; ordinary cloud fills the air under and
     * around it. Either way the deck is inside the weather rather than above
     * it, because a sky road with clear air all the way to the ground is a
     * sky road with no altitude in it. */
    this.clouds.uniforms.uBase.value = w.fog >= 1 ? 120 : 250;
    this.clouds.uniforms.uBox.value.y = w.fog >= 1 ? 1400 : 3600;
    this.rain.setCount(w.precip === 'rain' ? budget * rate : 0);
    this.snow.setCount(w.precip === 'snow' ? budget * 0.85 * rate : 0);
    this.dust.setCount(w.precip === 'dust' ? budget * 0.6 * rate : 0);
    this.rain.uniforms.uOpacity.value = 0.30 + rate * 0.30;
    this.snow.uniforms.uOpacity.value = 0.55 + rate * 0.35;
    this.dust.uniforms.uOpacity.value = 0.10 + rate * 0.14;
  }

  explode(pos, scale = 12, color = 0xffa040, normal = null) {
    const e = this.explosionPool.find((x) => !x.group.visible);
    if (e) e.fire(pos, scale, color, normal);
    this._col.set(color);
    this.sparks.emit(pos, Math.min(90, Math.round(scale * 3)), {
      speed: scale * 3.2, life: 0.8, size: 1.4, drag: 1.4, color: this._col, colorVar: 0.35, spread: 2,
    });
    this.smoke.emit(pos, Math.min(26, Math.round(scale)), {
      speed: scale * 0.9, life: 2.6, size: scale * 0.55, drag: 2.2,
      color: this._col.clone().multiplyScalar(0.25), spread: 2, sizeVar: 0.7,
    });
  }

  /**
   * A car coming apart.
   *
   * A single `explode()` reads as "a thing happened over there". A kill should
   * read as a car being destroyed, which is a sequence: the fuel cell goes
   * first as a white flash, the fireball blooms behind it, burning fuel and
   * bodywork are thrown ALONG the wreck's own velocity — not radially,
   * because it was doing four hundred when it died — and a black column is
   * left hanging over the deck.
   *
   * @param vel the dying car's velocity, so debris inherits its motion
   */
  carKill(pos, vel, color = 0xffa040, scale = 1) {
    // 1. Detonation: white core, then the coloured fireball a beat behind it.
    this.explode(pos, 6 * scale, 0xfff3d0);
    this.explode(pos, 9.5 * scale, 0xff8a2a);

    // 2. Bodywork, thrown forward with the wreck rather than in a neat sphere.
    this._col.set(0xffc266);
    const along = vel ? this._tmp.copy(vel).multiplyScalar(0.35) : null;
    this.sparks.emit(pos, 110, {
      speed: 44 * scale, life: 1.6, size: 0.7, drag: 0.9,
      color: this._col, colorVar: 0.45, spread: 2, dir: along,
    });
    // 3. Burning fuel — slower, redder, longer-lived.
    this._col.set(0xff5a1e);
    this.sparks.emit(pos, 60, {
      speed: 22 * scale, life: 2.8, size: 1.1, drag: 1.6,
      color: this._col, colorVar: 0.3, spread: 2,
    });
    // 4. The smoke column that hangs there afterwards.
    this._col.set(0x2c2c2e);
    this.smoke.emit(pos, 34, {
      speed: 15 * scale, life: 4.2, size: 7 * scale, drag: 1.8,
      color: this._col, spread: 2, sizeVar: 0.8,
    });
    this._col.set(0x6a5a52);
    this.smoke.emit(pos, 18, {
      speed: 7 * scale, life: 5.5, size: 11 * scale, drag: 2.4,
      color: this._col, spread: 2, sizeVar: 0.9,
    });
  }

  /**
   * A round leaving the rail.
   *
   * The old launch was a fireball at the pylon, which is the one thing a real
   * launch is NOT: a rocket motor lighting is a hard directional jet, not an
   * omnidirectional bloom. What sells it is the asymmetry — a short white
   * ignition flash at the nozzle, a cone of exhaust driven BACKWARD along the
   * rail, and then the thing a launch actually leaves behind: a wall of dense
   * grey smoke hanging in the air where the car used to be, drifting and
   * spreading long after the round has gone.
   *
   * @param pos   the pylon
   * @param dir   unit vector the round departs along
   * @param color the weapon's tint, used only for the motor itself
   */
  missileLaunch(pos, dir, color = 0xffb057) {
    // Copied for the same reason as warheadBlast: the burnout puff runs a
    // third of a second later, and the caller's vectors are scratch.
    const at = pos.clone();
    const fwd = dir.clone().normalize();
    const back = this._tmp.copy(fwd).multiplyScalar(-1);

    // 1. Ignition: white, hot, and over almost immediately.
    this._col.set(0xfff6e0);
    this.sparks.emit(at, 26, {
      speed: 130, life: 0.16, size: 2.2, drag: 5.0,
      color: this._col, colorVar: 0.2, spread: 0.5, dir: back,
    });
    // 2. The motor plume — tinted to the weapon, driven hard down the rail.
    this._col.set(color);
    this.sparks.emit(at, 40, {
      speed: 210, life: 0.42, size: 3.0, drag: 2.6,
      color: this._col, colorVar: 0.4, spread: 0.7, dir: back,
    });
    // 3. Efflux smoke: dense, grey, thrown back and then left hanging. This is
    //    the part that reads as a launch from outside the car.
    this._col.set(0xbfc4ca);
    for (let i = 0; i < 5; i++) {
      const q = at.clone().addScaledVector(fwd, -i * 9);
      this.smoke.emit(q, 7, {
        speed: 52 - i * 7, life: 2.4 + i * 0.5, size: 7 + i * 3.4, drag: 2.4,
        color: this._col, spread: 1.5, sizeVar: 0.8, dir: back,
      });
    }
    // 4. Burnout. The motor is not still lighting a third of a second later —
    //    it is a departing point source, and the smoke behind it goes cold.
    this.after(0.28, () => {
      const q = at.clone().addScaledVector(fwd, 120);
      this._col.set(0x9aa0a6);
      this.smoke.emit(q, 6, { speed: 18, life: 3.0, size: 14, drag: 2.6, color: this._col, spread: 1.8, sizeVar: 0.9 });
    });
  }

  /**
   * A warhead going off.
   *
   * Everything here used to happen on a single frame, which is why a
   * kilometre-wide blast read as a puff: the flash, the fireball, the smoke
   * and the debris all arrived together and all decayed together, so there was
   * no sequence to watch. A real detonation has an order and the order is most
   * of what makes it legible — you see the flash, then the fireball behind it,
   * then the ring leaving, then the smoke rising into the space it cleared.
   *
   * @param pos    detonation point
   * @param scale  fireball radius in metres
   * @param color  the round's tint
   * @param normal surface normal for a ground or structure strike, else null
   * @param vel    the victim's velocity, so debris carries its motion
   */
  warheadBlast(pos, scale = 40, color = 0xffa040, normal = null, vel = null) {
    /* Both are COPIED, not referenced. Everything below the first stage runs
     * on a later frame, by which point the caller's vectors have moved on —
     * `pos` is a scratch vector the projectile loop reuses, and `vel` belongs
     * to a car that is still flying, or has just stopped existing. */
    const p = pos.clone();
    const vc = vel ? vel.clone() : null;

    // t=0 — the charge. White, small, and the brightest thing in the frame.
    this.explode(p, scale * 0.55, 0xffffff, normal);
    this._col.set(0xfff4d6);
    this.sparks.emit(p, 40, { speed: scale * 9, life: 0.2, size: 2.0, drag: 5.5, color: this._col, spread: 2 });

    // t=40ms — the fireball, expanding into the space the flash lit.
    this.after(0.04, () => {
      this.explode(p, scale * 1.25, 0xffd489, normal);
      this._col.set(0xffb257);
      this.sparks.emit(p, 70, { speed: scale * 5.5, life: 0.9, size: 3.4, drag: 2.0, color: this._col, colorVar: 0.4, spread: 2 });
    });

    // t=90ms — the shockwave, and the round's own colour in the core.
    this.after(0.09, () => {
      this.explode(p, scale * 1.9, color, normal);
      // Debris carries the victim's motion: it was doing Mach 12 when it died.
      const along = vc ? this._tmp.copy(vc).multiplyScalar(0.3) : null;
      this._col.set(0xffc06a);
      this.sparks.emit(p, 90, {
        speed: scale * 4.2, life: 1.7, size: 2.8, drag: 1.0,
        color: this._col, colorVar: 0.45, spread: 2, dir: along,
      });
    });

    // t=180ms — burning fuel: slower, redder, and it falls.
    this.after(0.18, () => {
      this._col.set(0xff5a1e);
      this.sparks.emit(p, 46, { speed: scale * 1.8, life: 2.9, size: 4.6, drag: 1.6, color: this._col, colorVar: 0.3, spread: 2 });
    });

    // t=300ms — the column. Drawn upward because a fireball this size pulls
    // air up behind it, and left dark so it reads against a bright sky.
    this.after(0.30, () => {
      this._col.set(0x33333a);
      this.smoke.emit(p, 22, { speed: scale * 1.5, life: 4.4, size: scale * 0.9, drag: 1.9, color: this._col, spread: 2, sizeVar: 0.85 });
      this._col.set(0x6a5a52);
      this.smoke.emit(p, 12, { speed: scale * 0.7, life: 5.6, size: scale * 1.4, drag: 2.5, color: this._col, spread: 2, sizeVar: 0.9 });
    });

    // t=520ms — cook-off. The casing and whatever it was carrying, a beat
    // after everyone has stopped looking. Offset, so it is plainly a second
    // event rather than a louder part of the first.
    this.after(0.52, () => {
      const q = p.clone().add(this._tmp.set(
        (Math.random() - 0.5) * scale, (Math.random() - 0.2) * scale * 0.6, (Math.random() - 0.5) * scale));
      this.explode(q, scale * 0.5, 0xffa040);
    });
  }

  /** Trailing fire and smoke off a falling wreck. Called each frame while it drops. */
  wreckTrail(pos, scale = 1) {
    this._col.set(0x3a3a3c);
    this.smoke.emit(pos, 2, { speed: 12, life: 2.6, size: 14 * scale, drag: 2.0, color: this._col, spread: 1.6, sizeVar: 0.7 });
    this._col.set(0xff7a26);
    this.sparks.emit(pos, 3, { speed: 22, life: 0.9, size: 2.4, drag: 2.2, color: this._col, colorVar: 0.4, spread: 1.8 });
  }

  sparkBurst(pos, dir, amount = 18, color = 0xffcc66) {
    this._col.set(color);
    this.sparks.emit(pos, amount, {
      speed: 34, life: 0.5, size: 0.7, drag: 3.5, color: this._col, dir, spread: 1.4, colorVar: 0.3,
    });
  }

  smokePuff(pos, amount = 4, size = 3, color = 0x777777) {
    this._col.set(color);
    this.smoke.emit(pos, amount, { speed: 5, life: 2.2, size, drag: 2.5, color: this._col, spread: 1.6 });
  }

  setSpeedStreaks(intensity, velocity) {
    const u = this.speedField.uniforms;
    u.uOpacity.value = damp(u.uOpacity.value, clamp01(intensity) * 0.11, 6, 0.016);
    const n = Math.floor(this.speedField.count * clamp01(intensity));
    this.speedField.setCount(intensity > 0.02 ? n : 0);
    if (velocity && velocity.lengthSq() > 1) {
      u.uVel.value.copy(velocity).multiplyScalar(-0.22);
      u.uSize.value.y = 3 + Math.min(26, velocity.length() * 0.15);
    }
  }

  update(dt, camera, windVec) {
    this.time += dt;
    this._runDeferred(dt);
    this.sparks.update(dt);
    this.smoke.update(dt);
    const cp = camera.position;
    this.rain.update(dt, cp, windVec);
    this.snow.update(dt, cp, windVec);
    this.dust.update(dt, cp, windVec);
    this.speedField.update(dt, cp, null);
    this.clouds.update(dt, cp, windVec);
    for (const t of this.trails) t.build();
    for (const e of this.explosionPool) e.update(dt);
  }

  dispose() {
    this._defer.length = 0;
    this.sparks.dispose(); this.smoke.dispose();
    this.rain.dispose(); this.snow.dispose(); this.dust.dispose(); this.speedField.dispose();
    this.clouds.dispose();
    for (const e of this.explosionPool) e.dispose();
    for (const t of this.trails) t.dispose();
    this.trails.length = 0;
  }
}

/* ===========================================================================
 * RENDER SYSTEM — top-level façade
 * ======================================================================== */

export class RenderSystem {
  constructor(canvas, quality, device) {
    this.canvas = canvas;
    this.quality = quality;
    this.device = device;

    /* ---- context ---------------------------------------------------------
     * WebGL 2 is requested explicitly and the GPU is asked for by name. Both
     * matter: WebGL 2 gives us multisampled render targets, integer texture
     * formats and instancing without an extension dance, and the
     * high-performance hint is what moves the context onto the discrete GPU on
     * a laptop rather than leaving it on the integrated one.
     * ------------------------------------------------------------------- */
    const glAttribs = {
      alpha: false,
      depth: true,
      stencil: false,
      antialias: !device.isMobile && quality.preset.pixelRatio >= 1,
      powerPreference: 'high-performance',
      desynchronized: true,          // let the compositor run ahead of us
      preserveDrawingBuffer: false,
      failIfMajorPerformanceCaveat: false,
    };
    let context = null;
    try {
      context = canvas.getContext('webgl2', glAttribs);
    } catch (e) { context = null; }
    this.renderer = new THREE.WebGLRenderer({ canvas, context: context || undefined, ...glAttribs });
    this.webgl2 = !!(context || this.renderer.capabilities?.isWebGL2);
    this.renderer.setClearColor(0x0a0e14, 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // AgX holds saturated highlights — reheat plumes, gate energy, sun discs —
    // without the desaturated grey ACES pushes them to. Fall back if the
    // vendored three predates it.
    this.renderer.toneMapping = THREE.AgXToneMapping ?? THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    this.renderer.info.autoReset = true;
    // Precision matters most on the terrain, which is one huge continuous
    // surface; z-fighting there is the first artefact anyone notices.
    this.renderer.sortObjects = true;

    this.scene = new THREE.Scene();
    /* Near plane at 12 cm. The cockpit camera sits inside a car that is 4.6 m
     * long, so the car-scale 1.6 m near plane would have clipped away the
     * bonnet, the mirrors and most of the dashboard. */
    this.camera = new THREE.PerspectiveCamera(66, 16 / 9, 0.12, 42000);
    this.scene.add(this.camera);

    this.textures = new TextureFactory();
    /* Adopt the GPU's real anisotropy limit before anything is built, so every
     * texture is filtered as well as this machine can filter it. */
    this.textures.setAnisotropyCeiling(this.renderer.capabilities.getMaxAnisotropy?.() ?? 8);
    this.materials = new MaterialLibrary(this.textures);
    this.sky = new SkySystem(this.scene);
    this.lighting = new LightingSystem(this.scene);
    this.postfx = new PostFX(this.renderer, this.scene, this.camera, quality.preset);
    this.rig = new CameraRig(this.camera);
    // A camera cut is not motion — clear the blur's frame history with it.
    this.rig.onReset = () => this.postfx.resetMotion();
    this.carFactory = new CarFactory(this.materials, quality.preset);
    this.vfx = new VFX(this.scene, this.textures, this.materials, quality.preset);
    this.guide = new RouteGuide(this.scene);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.pmrem.compileEquirectangularShader();
    this.envTarget = null;
    this.envTimer = 0;

    this.scene.fog = new THREE.FogExp2(0xbcd4e8, 0.00012);
    this.viewRange = 20000;
    this.grade = {
      sat: 1.06, contrast: 1.06,
      lift: new THREE.Vector3(0, 0, 0),
      gain: new THREE.Vector3(1, 1, 1),
    };
    this._v = new THREE.Vector3();
    this._v2 = new THREE.Vector2();
    this.resize();
  }

  /**
   * Keep the drawing buffer in step with the live pixel ratio.
   *
   * Resolution is the single most effective lever the frame governor has, and
   * it was the one lever that did nothing: the detail ladder has moved a
   * `pixel` scalar from 1.00 down to 0.74 for as long as it has existed, and
   * nothing ever re-sized the buffer to match it. Called once a frame, acts
   * only when the ratio has actually moved — reallocating render targets is
   * expensive enough that it must not happen on noise.
   */
  syncResolution() {
    const want = this.quality.effectivePixelRatio;
    const have = this._appliedPixelRatio ?? 0;
    if (Math.abs(want - have) < 0.035) return false;
    this._appliedPixelRatio = want;
    this.resize();
    return true;
  }

  /* ---- sizing --------------------------------------------------------- */
  resize() {
    const w = Math.max(2, this.canvas.clientWidth || window.innerWidth);
    const h = Math.max(2, this.canvas.clientHeight || window.innerHeight);
    const pr = this.quality.effectivePixelRatio;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(Math.round(w * pr), Math.round(h * pr), false);
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.postfx.setSize(Math.round(w * pr), Math.round(h * pr));
    this.displaySize = { w, h };
    this._appliedPixelRatio = pr;
  }

  /* ---- quality -------------------------------------------------------- */
  applyQuality() {
    const p = this.quality.preset;
    this.renderer.shadowMap.enabled = !!p.shadows;
    this.lighting.setShadowQuality(p);
    this.postfx.applyPreset(p);
    this.resize();
  }

  /* ---- environment ---------------------------------------------------- */
  setVenue(biome, weatherId, timeId) {
    this.biome = biome;
    this.weatherId = weatherId;
    this.timeId = timeId;
    this.sky.configure(biome, weatherId, timeId);
    this.lighting.configure(this.sky, this.quality.preset);
    const w = WEATHER[weatherId] || WEATHER.clear;

    /* How far you can see, in metres. The road is slung between five hundred
     * and two thousand metres over the land, and a large part of what the
     * altitude is FOR is the view — so this stays long. It is the fog density
     * below, not the range, that does the work of a bad-weather day. */
    this.viewRange = 19000 * this.quality.viewDistance * lerp(0.35, 1.15, w.vis) * (biome.ceiling ? 0.35 : 1);
    this.scene.fog.color.copy(this.sky.fogColor);
    /* Aerial perspective should read as depth, not as a white sheet over the
     * mid-distance — keep terrain colour alive well past the near field.
     *
     * `w.fog` is the weather's own fog STRENGTH and it was going unused: every
     * state was fogged purely by its visibility figure, so a Fog Bank rated
     * 1.20 looked like ordinary haze and the difference between the fog states
     * and the clear ones was a number in a table nobody could see. It now
     * thickens the near field on top of the visibility range, which is what
     * makes flying into a bank feel like flying into something. */
    this.scene.fog.density = (2.35 / this.viewRange) * lerp(0.85, 2.4, clamp01((w.fog ?? 0.4) / 1.3));
    this.camera.far = clamp(this.viewRange * 1.5, 6000, WORLD.farPlane);
    this.camera.updateProjectionMatrix();
    this.renderer.setClearColor(this.sky.fogColor, 1);

    // Per-venue colour grade.
    const acc = new THREE.Color(biome.accent);
    this.grade.sat = w.sat * 1.16;
    this.grade.contrast = lerp(1.08, 1.18, 1 - w.vis);
    this.grade.lift.set(acc.r * 0.012, acc.g * 0.012, acc.b * 0.016);
    this.grade.gain.set(
      lerp(1, 1.03, acc.r), lerp(1, 1.01, acc.g), lerp(1, 1.05, acc.b),
    );
    // Bright, high-visibility conditions need to be pulled down or snowfields
    // and clear skies clip to white under ACES.
    this.renderer.toneMappingExposure = w.exposure * lerp(1.0, 0.86, clamp01(w.vis))
      * (biome.ceiling ? 1.55 : 1);

    this.vfx.setWeather(weatherId, 1);
    // The sea takes the sky it is under: sun angle, sun colour, the dome
    // gradient it reflects, the fog it fades into, and how rough the weather
    // has made it.
    this.materials.syncWater(this.sky, {
      color: this.sky.fogColor,
      near: this.viewRange * 0.12,
      far: this.viewRange * 1.05,
    }, lerp(0.55, 2.1, clamp01(w.wind ?? 0.3)));
    this.updateEnvMap(true);
  }

  updateEnvMap(force = false) {
    if (!this.quality.preset.reflections && !force) return;
    const size = this.quality.preset.envMapSize;
    try {
      const prev = this.envTarget;
      this.envTarget = this.pmrem.fromScene(this.sky.envScene, 0.02, 1, 200);
      this.scene.environment = this.envTarget.texture;
      this.materials.setEnvMap(this.envTarget.texture);
      if (prev) prev.dispose();
    } catch (err) {
      console.warn('[Render] env map generation failed:', err);
    }
  }

  /* ---- per-frame ------------------------------------------------------ */
  update(dt, state) {
    this.sky.update(dt, this.camera);
    this.materials.update(this.sky.uniforms.uTime.value);
    this.lighting.update(dt, state.focus || this.camera.position, this.sky.sunDirection,
      this.quality.scalars.shadowInterval);
    this.postfx.update(dt, {
      ...state,
      grade: this.grade,
      postIntensity: this.quality.postIntensity,
    });
    this.vfx.update(dt, this.camera, state.wind);

    if (this.quality.preset.reflections) {
      this.envTimer += dt;
      if (this.envTimer >= this.quality.envUpdateInterval) { this.envTimer = 0; this.updateEnvMap(); }
    }
  }

  render(dt) { this.postfx.render(dt); }

  /** Project a world point to normalised screen coords, with a behind flag. */
  projectToScreen(worldPos, out = { x: 0, y: 0, visible: false, behind: false, dist: 0 }) {
    this._v.copy(worldPos);
    const dist = this._v.distanceTo(this.camera.position);
    this._v.project(this.camera);
    out.behind = this._v.z > 1;
    out.dist = dist;
    out.x = (this._v.x * 0.5 + 0.5);
    out.y = (-this._v.y * 0.5 + 0.5);
    out.visible = !out.behind && out.x > -0.2 && out.x < 1.2 && out.y > -0.2 && out.y < 1.2;
    return out;
  }

  dispose() {
    this.vfx.dispose();
    this.guide.dispose();
    this.carFactory.dispose();
    this.postfx.dispose();
    this.sky.dispose();
    this.materials.dispose();
    this.pmrem.dispose();
    this.envTarget?.dispose();
    this.renderer.dispose();
  }
}
