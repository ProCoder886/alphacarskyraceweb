/**
 * rig-wheels.mjs — cut the wheels out of a fused car shell and rebuild it as a
 * drivable rig.
 *
 * The cars this game ships with arrived as Tripo3D output: one mesh, one
 * primitive, one material, and — the part that matters — ONE connected
 * component, with the wheels welded into the bodywork. There is nothing to
 * separate, so "split by loose parts" in Blender returns the whole car. This
 * cuts them out geometrically instead.
 *
 *   1. Decimate the shell whole (join/flatten would undo any split, so they
 *      run first and the cut happens on the finished geometry).
 *   2. Find each wheel from its contact patch — the tyres are the only thing
 *      that reaches the ground, so a 4-means over the ground band lands on the
 *      four footprints. The footprint's width IS the tyre width.
 *   3. Find the radius by walking up the column over each patch to the first
 *      run of empty bins: below it is tyre, above it is arch.
 *   4. Take every triangle lying WHOLLY inside that cylinder.
 *   5. Re-parent as CarRoot / Body / FL_Steer > FL_Wheel / … and write a
 *      rig.json beside the models with the geometry in model units.
 *
 * The wheel parameters are fitted once on the full-resolution source and
 * reused for every LOD: on a decimated shell the arch gap is sparse enough to
 * mis-read, and a radius that differed between LOD0 and LOD1 would move the
 * wheel pivots the moment the LOD switched.
 *
 * Usage:
 *   node tools/rig-wheels.mjs <source-dir> [out-dir]
 *
 * Requires @gltf-transform/core, @gltf-transform/extensions,
 * @gltf-transform/functions, meshoptimizer, draco3dgltf and sharp.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import { simplify, weld, dedup, prune, textureCompress, resample, flatten, join } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import draco3d from 'draco3dgltf';
import sharp from 'sharp';

await MeshoptSimplifier.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'draco3d.decoder': await draco3d.createDecoderModule(),
  'draco3d.encoder': await draco3d.createEncoderModule(),
});

/* Either a directory of sources with the map below, or a single file named on
 * the command line as `--one <file> <id>`. */
const ONE = process.argv[2] === '--one' ? { src: process.argv[3], id: process.argv[4] } : null;
const SRC = ONE ? path.dirname(ONE.src) : process.argv[2];
if (!SRC) {
  console.error('usage: node tools/rig-wheels.mjs <source-dir> [out-dir]');
  console.error('       node tools/rig-wheels.mjs --one <file.glb> <car-id> [out-dir]');
  process.exit(1);
}
const OUT = (ONE ? process.argv[5] : process.argv[3]) || 'Assets/3d/vehicles';
await fs.mkdir(OUT, { recursive: true });

const RIG = {};
/* Source file → car id in js/config.js. The names are whatever the generator
 * produced; the ids are the game's. */
const JOBS = ONE ? [{ src: path.basename(ONE.src), id: ONE.id }] : [
  { src: 'blue_sports_car_3d_modeloptimized.glb',  id: 'apex'    },
  { src: 'red_sports_car_3d_modeloptimized.glb',   id: 'vulcan'  },
  { src: 'green_sports_car_3d_modeloptimized.glb', id: 'venom'   },
  { src: 'sports_car_3d_modeloptimized_1.glb',     id: 'phantom' },
];

const triCount = (doc) => doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())
  .reduce((n, p) => n + (p.getIndices() ? p.getIndices().getCount() : p.getAttribute('POSITION').getCount()) / 3, 0);

/** Find the four wheels: contact patches give x/z, a vertical profile gives the radius. */
function fitWheels(pos) {
  const nv = pos.length / 3;
  let yMax = 0, xMax = 0, zMin = 1e9, zMax = -1e9;
  for (let i = 0; i < nv; i++) {
    yMax = Math.max(yMax, pos[i * 3 + 1]); xMax = Math.max(xMax, Math.abs(pos[i * 3]));
    zMin = Math.min(zMin, pos[i * 3 + 2]); zMax = Math.max(zMax, pos[i * 3 + 2]);
  }
  // Only the tyres reach the ground, so the ground band IS the four contact patches.
  const pts = [];
  for (let i = 0; i < nv; i++) if (pos[i * 3 + 1] < yMax * 0.02) pts.push([pos[i * 3], pos[i * 3 + 2]]);
  let c = [[-xMax * 0.8, zMax * 0.55], [xMax * 0.8, zMax * 0.55], [-xMax * 0.8, zMin * 0.55], [xMax * 0.8, zMin * 0.55]];
  for (let it = 0; it < 40; it++) {
    const sum = c.map(() => [0, 0, 0]);
    for (const [x, z] of pts) {
      let best = 0, bd = 1e9;
      for (let k = 0; k < 4; k++) { const d = (x - c[k][0]) ** 2 + (z - c[k][1]) ** 2; if (d < bd) { bd = d; best = k; } }
      sum[best][0] += x; sum[best][1] += z; sum[best][2]++;
    }
    c = c.map((old, k) => (sum[k][2] ? [sum[k][0] / sum[k][2], sum[k][1] / sum[k][2]] : old));
  }
  // Radius: walk up the column over each patch to the first gap. Below it is
  // tyre, above it is arch.
  return c.map(([wx, wz]) => {
    const bins = 60, dy = yMax / bins, hist = new Int32Array(bins);
    for (let i = 0; i < nv; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (Math.abs(x - wx) > 0.16 * xMax || Math.abs(z - wz) > 0.05 * (zMax - zMin)) continue;
      const b = Math.floor(y / dy); if (b >= 0 && b < bins) hist[b]++;
    }
    /* The tyre runs from the ground to 2R, then there is a clear gap, then the
     * arch. A single empty bin is noise on a decimated mesh, so the tyre top is
     * the first RUN of empty bins — and the scan starts above the quarter mark
     * so the tread's own sparse patches cannot end it early. */
    let top = bins - 1;
    for (let b = Math.floor(bins * 0.25); b < bins - 1; b++) {
      if (hist[b] === 0 && hist[b + 1] === 0) { top = b; break; }
    }
    /* Tyre width, straight off the contact patch: the footprint on the ground
     * is exactly as wide as the tyre. Guessing this instead — an axial band
     * twice too wide — is what reached inboard past the tyre and pulled the
     * sill and its arch junction in with the wheel. */
    let mnX = 1e9, mxX = -1e9;
    for (let i = 0; i < nv; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (y > yMax * 0.025) continue;
      if (Math.hypot(x - wx, z - wz) > 0.09) continue;
      if (x < mnX) mnX = x; if (x > mxX) mxX = x;
    }
    return { x: wx, z: wz, r: (top * dy) / 2, hw: (mxX - mnX) / 2 };
  });
}

for (const job of JOBS) {
  /* Fit the wheels on the FULL-RESOLUTION mesh, once. On a decimated shell the
   * arch gap is sparse enough to mis-read, and a radius that differs between
   * LOD0 and LOD1 would move the wheel pivots the moment the LOD switched. */
  const probe = await io.read(path.join(SRC, job.src));
  const fitted = fitWheels(probe.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('POSITION').getArray());
  // One radius per axle: left and right are the same wheel on any real car, and
  // averaging the pair removes the last of the scan noise.
  const byZ = [...fitted].sort((a, b) => b.z - a.z);
  const axleR = [ (byZ[0].r + byZ[1].r) / 2, (byZ[2].r + byZ[3].r) / 2 ];
  for (const w of fitted) w.r = (w.z >= (byZ[1].z + byZ[2].z) / 2) ? axleR[0] : axleR[1];

  for (const lod of [0, 1]) {
    const doc = await io.read(path.join(SRC, job.src));
    /* Read the vehicle metadata NOW, before the transforms: `flatten()`
     * collapses the node hierarchy and takes CarRoot's extras with it. A model
     * authored to the html5-racing-vehicle-v1 schema keeps its tuning here, so
     * the game has one place to read it from rather than the same numbers
     * written down twice. */
    const srcVehicle = (() => {
      for (const n of doc.getRoot().listNodes()) {
        const ex = n.getExtras?.();
        if (ex && ex.vehicle) return ex;
      }
      return null;
    })();
    const before = triCount(doc);
    const target = lod === 0 ? 46000 : 9000;

    // Decimate the shell whole — join/flatten would undo any split, so they run
    // here and the cut happens afterwards on the finished geometry.
    await doc.transform(
      dedup(), flatten(), join(), weld({ tolerance: 0.00005 }),
      simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, target / before), error: lod === 0 ? 0.0012 : 0.006, lockBorder: false }),
      resample(), prune(),
    );

    const mesh = doc.getRoot().listMeshes()[0];
    const prim = mesh.listPrimitives()[0];
    const pos = prim.getAttribute('POSITION').getArray();
    const nrm = prim.getAttribute('NORMAL')?.getArray();
    const uv = prim.getAttribute('TEXCOORD_0')?.getArray();
    const idx = prim.getIndices().getArray();
    const nt = idx.length / 3;

    const wheels = fitted;
    const order = wheels.map((w, i) => i).sort((a, b) =>
      (wheels[b].z - wheels[a].z) || (wheels[a].x - wheels[b].x));
    // Front pair first (larger z), left before right within each pair.
    const front = order.slice(0, 2).sort((a, b) => wheels[a].x - wheels[b].x);
    const rear = order.slice(2).sort((a, b) => wheels[a].x - wheels[b].x);
    const named = [
      { name: 'FL', w: wheels[front[0]], steer: true },
      { name: 'FR', w: wheels[front[1]], steer: true },
      { name: 'RL', w: wheels[rear[0]], steer: false },
      { name: 'RR', w: wheels[rear[1]], steer: false },
    ];

    /* The cut: everything strictly inside the tyre's own radius and the tyre's
     * own width is wheel; everything else is body.
     *
     * ALL THREE vertices must be inside, not the centroid. Testing the centroid
     * looks equivalent and is not: on a mesh decimated to 46k triangles the ones
     * around an arch are large, so a triangle centred just inside the cut can
     * reach a third of the wheel radius outside it. That produced a clean disc
     * with a spiky star of bodywork around it, and the spikes were what flailed
     * when the wheel turned. Requiring containment guarantees each wheel group
     * fits inside its own cylinder — it comes out round to within 3% — and the
     * straddling triangles stay on the body, leaving a seam the arch hides.
     *
     * Sidewalls bulge a little past the tread, hence the margin on the width. */
    const AXIAL_K = 1.30, RADIAL_K = 1.00;
    const inCyl = (t, w) => {
      for (let k = 0; k < 3; k++) {
        const v = idx[t * 3 + k];
        if (Math.abs(pos[v * 3] - w.x) > w.hw * AXIAL_K) return false;
        if (Math.hypot(pos[v * 3 + 1] - w.r, pos[v * 3 + 2] - w.z) > w.r * RADIAL_K) return false;
      }
      return true;
    };

    const groups = [[], [], [], [], []];         // 0..3 wheels, 4 body
    for (let t = 0; t < nt; t++) {
      let g = 4;
      for (let k = 0; k < 4; k++) if (inCyl(t, named[k].w)) { g = k; break; }
      groups[g].push(t);
    }

    // Rebuild one primitive per group, re-centring each wheel on its own axle
    // so `rotation.x` spins it about the axle rather than about the car.
    const buf = doc.getRoot().listBuffers()[0];
    const material = prim.getMaterial();
    const makePrim = (tris, offset) => {
      const remap = new Map();
      const P = [], N = [], T = [], I = [];
      for (const t of tris) for (let k = 0; k < 3; k++) {
        const v = idx[t * 3 + k];
        let r = remap.get(v);
        if (r === undefined) {
          r = remap.size; remap.set(v, r);
          P.push(pos[v * 3] - offset[0], pos[v * 3 + 1] - offset[1], pos[v * 3 + 2] - offset[2]);
          if (nrm) N.push(nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2]);
          if (uv) T.push(uv[v * 2], uv[v * 2 + 1]);
        }
        I.push(r);
      }
      const p = doc.createPrimitive().setMaterial(material)
        .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(P)).setBuffer(buf))
        .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(I)).setBuffer(buf));
      if (nrm) p.setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(new Float32Array(N)).setBuffer(buf));
      if (uv) p.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(new Float32Array(T)).setBuffer(buf));
      return p;
    };

    const scene = doc.getRoot().listScenes()[0];
    for (const n of root_nodes(doc)) scene.removeChild(n);
    const carRoot = doc.createNode('CarRoot');
    if (srcVehicle) carRoot.setExtras(srcVehicle);
    scene.addChild(carRoot);

    const bodyMesh = doc.createMesh('Car_Body').addPrimitive(makePrim(groups[4], [0, 0, 0]));
    carRoot.addChild(doc.createNode('Car_Body').setMesh(bodyMesh));

    const report = [];
    named.forEach((nw, k) => {
      const off = [nw.w.x, nw.w.r, nw.w.z];
      /* Names follow the html5-racing-vehicle-v1 schema — CarRoot / Car_Body /
       * Wheel_FL … — so a model authored to that convention drops straight in.
       * These wheels carry real geometry rather than being empty markers,
       * which is the difference between a wheel that turns and one that
       * cannot. */
      const m = doc.createMesh('Wheel_' + nw.name).addPrimitive(makePrim(groups[k], off));
      const wheelNode = doc.createNode('Wheel_' + nw.name).setMesh(m);
      if (nw.steer) {
        const pivot = doc.createNode('Steer_' + nw.name).setTranslation(off);
        pivot.addChild(wheelNode);
        carRoot.addChild(pivot);
      } else {
        wheelNode.setTranslation(off);
        carRoot.addChild(wheelNode);
      }
      report.push(`${nw.name} r=${nw.w.r.toFixed(4)} hw=${nw.w.hw.toFixed(3)} tris=${groups[k].length}`);
    });

    mesh.dispose(); prim.dispose();

    await doc.transform(
      prune(),
      textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [lod === 0 ? 1024 : 256, lod === 0 ? 1024 : 256], quality: lod === 0 ? 86 : 70 }),
    );
    doc.createExtension(KHRDracoMeshCompression).setRequired(true)
      .setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER, quantizationBits: { POSITION: 14, NORMAL: 10, TEX_COORD: 12 } });

    const name = lod === 0 ? `${job.id}.glb` : `${job.id}.lod1.glb`;
    const bytes = await io.writeBinary(doc);
    await fs.writeFile(path.join(OUT, name), bytes);
    if (lod === 0) {
      /* Hand the wheel geometry to the game in the model's own units. The
       * loader scales the car to its design length, so the physics multiplies
       * these by the same factor and gets real metres. */
      const span = Math.max(...[...Array(pos.length / 3)].map((_, i) => pos[i * 3 + 2]))
                 - Math.min(...[...Array(pos.length / 3)].map((_, i) => pos[i * 3 + 2]));
      RIG[job.id] = {
        /* What the source declared about itself, verbatim. Where it disagrees
         * with the geometry — the schema's wheel radius is a generic 0.33 m
         * and this mesh's are 0.53 and 0.69 — the MEASURED numbers below win,
         * because those are the wheels the player can actually see. */
        declared: srcVehicle ? srcVehicle.vehicle : null,
        modelLength: +span.toFixed(4),
        wheels: named.map((nw) => ({
          name: nw.name, steer: nw.steer,
          x: +nw.w.x.toFixed(4), y: +nw.w.r.toFixed(4), z: +nw.w.z.toFixed(4),
          radius: +nw.w.r.toFixed(4), width: +(nw.w.hw * 2).toFixed(4),
        })),
      };
    }
    console.log(`${name.padEnd(18)} body=${groups[4].length} ${report.join(' ')} ${(bytes.length / 1048576).toFixed(2)} MB`);
  }
}

function yHeight(pos) { let y = 0; for (let i = 1; i < pos.length; i += 3) if (pos[i] > y) y = pos[i]; return y; }
function root_nodes(doc) { return [...doc.getRoot().listScenes()[0].listChildren()]; }

await fs.writeFile(path.join(OUT, 'rig.json'), JSON.stringify(RIG, null, 2) + '\n');
console.log('wrote rig.json');
