/**
 * Rig a structured car model: one whose wheels are already separate meshes.
 *
 * The fused-shell cutter in tools/rig-wheels.mjs exists because AI-generated
 * cars arrive as one welded blob. A model authored properly does not need
 * cutting — its wheels are their own objects and only need FINDING, splitting
 * out of whatever group they were collected into, and re-parenting so each can
 * steer and spin on its own.
 *
 * Usage:  node tools/rig-porsche.mjs <source.glb> [id] [outDir]
 * e.g.    node tools/rig-porsche.mjs Porsche_911.glb porsche Assets/3d/vehicles
 *
 * Writes <id>.glb (LOD0), <id>.lod1.glb and rig.json into outDir.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRDracoMeshCompression } from '@gltf-transform/extensions';
import { simplify, weld, dedup, prune, textureCompress, resample } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import draco3d from 'draco3dgltf';
import sharp from 'sharp';

await MeshoptSimplifier.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
  'draco3d.decoder': await draco3d.createDecoderModule(),
  'draco3d.encoder': await draco3d.createEncoderModule(),
});

/* ---- tiny 4x4 helpers, column-major like glTF ------------------------- */
const ident = () => [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3];
  }
  return o;
}
function trs(t, q, s) {
  const [x,y,z,w] = q;
  const x2=x+x, y2=y+y, z2=z+z;
  const xx=x*x2, xy=x*y2, xz=x*z2, yy=y*y2, yz=y*z2, zz=z*z2, wx=w*x2, wy=w*y2, wz=w*z2;
  return [
    (1-(yy+zz))*s[0], (xy+wz)*s[0], (xz-wy)*s[0], 0,
    (xy-wz)*s[1], (1-(xx+zz))*s[1], (yz+wx)*s[1], 0,
    (xz+wy)*s[2], (yz-wx)*s[2], (1-(xx+yy))*s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}
const xf = (m, p) => [
  m[0]*p[0] + m[4]*p[1] + m[8]*p[2] + m[12],
  m[1]*p[0] + m[5]*p[1] + m[9]*p[2] + m[13],
  m[2]*p[0] + m[6]*p[1] + m[10]*p[2] + m[14],
];
const xfDir = (m, p) => [
  m[0]*p[0] + m[4]*p[1] + m[8]*p[2],
  m[1]*p[0] + m[5]*p[1] + m[9]*p[2],
  m[2]*p[0] + m[6]*p[1] + m[10]*p[2],
];

const SRC = process.argv[2], ID = process.argv[3] || 'porsche', OUT = process.argv[4] || './out911';
await fs.mkdir(OUT, { recursive: true });

for (const lod of [0, 1]) {
  const doc = await io.read(SRC);
  const root = doc.getRoot();

  /* ---- world transforms ------------------------------------------------ */
  const world = new Map();
  const walk = (n, m) => {
    const w = mul(m, trs(n.getTranslation(), n.getRotation(), n.getScale()));
    world.set(n, w);
    for (const c of n.listChildren()) walk(c, w);
  };
  for (const sc of root.listScenes()) for (const n of sc.listChildren()) walk(n, ident());

  /* ---- collect every primitive in world space -------------------------- */
  const items = [];        // { mat, pos[], nrm[], uv[], idx[], centre }
  for (const node of root.listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const m = world.get(node); if (!m) continue;
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute('POSITION'); if (!P) continue;
      const N = prim.getAttribute('NORMAL'), U = prim.getAttribute('TEXCOORD_0');
      const I = prim.getIndices();
      const n = P.getCount();
      const pos = new Float32Array(n*3), nrm = N ? new Float32Array(n*3) : null,
            uv = U ? new Float32Array(n*2) : null;
      const a = [0,0,0], c = [0,0,0];
      for (let i = 0; i < n; i++) {
        P.getElement(i, a); const v = xf(m, a);
        pos[i*3]=v[0]; pos[i*3+1]=v[1]; pos[i*3+2]=v[2];
        c[0]+=v[0]; c[1]+=v[1]; c[2]+=v[2];
        if (N) { N.getElement(i, a); const d = xfDir(m, a);
          const L = Math.hypot(d[0],d[1],d[2])||1;
          nrm[i*3]=d[0]/L; nrm[i*3+1]=d[1]/L; nrm[i*3+2]=d[2]/L; }
        if (U) { U.getElement(i, a); uv[i*2]=a[0]; uv[i*2+1]=a[1]; }
      }
      const idx = I ? Array.from({length:I.getCount()}, (_,k)=>I.getScalar(k))
                    : Array.from({length:n}, (_,k)=>k);
      items.push({ mat: prim.getMaterial(), pos, nrm, uv, idx,
        centre: [c[0]/n, c[1]/n, c[2]/n], nodeName: node.getName()||'' });
    }
  }

  /* ---- overall bounds, and the scale that makes the car 1 unit long ---- */
  let mn=[1e9,1e9,1e9], mx=[-1e9,-1e9,-1e9];
  for (const it of items) for (let i=0;i<it.pos.length;i+=3)
    for (let d=0;d<3;d++){ const v=it.pos[i+d]; if(v<mn[d])mn[d]=v; if(v>mx[d])mx[d]=v; }
  const span = [mx[0]-mn[0], mx[1]-mn[1], mx[2]-mn[2]];
  const lengthAxis = span[2] >= span[0] ? 2 : 0;
  const K = 1 / span[lengthAxis];                 // normalise: car is 1 unit long
  const off = [ (mx[0]+mn[0])/2, mn[1], (mx[2]+mn[2])/2 ];   // centre X/Z, floor Y

  for (const it of items) {
    for (let i=0;i<it.pos.length;i+=3) {
      it.pos[i]   = (it.pos[i]   - off[0]) * K;
      it.pos[i+1] = (it.pos[i+1] - off[1]) * K;
      it.pos[i+2] = (it.pos[i+2] - off[2]) * K;
    }
    it.centre = [(it.centre[0]-off[0])*K, (it.centre[1]-off[1])*K, (it.centre[2]-off[2])*K];
  }

  /* ---- which primitives are wheels ------------------------------------
   * Name first — this model collects them under a "Combined_Wheels" group, so
   * anything descended from a wheel-named node is a wheel. Then split the set
   * into four by which quadrant each piece sits in. */
  const isWheelPart = (it) => /wheel|tyre|tire|rim|brake|caliper|disc(?!harge)|hub/i.test(it.nodeName);
  const wheelItems = items.filter(isWheelPart);
  const bodyItems = items.filter((it) => !isWheelPart(it));

  // Wheel bounds give the axle heights and the quadrant split point.
  let wmn=[1e9,1e9,1e9], wmx=[-1e9,-1e9,-1e9];
  for (const it of wheelItems) for (let i=0;i<it.pos.length;i+=3)
    for (let d=0;d<3;d++){ const v=it.pos[i+d]; if(v<wmn[d])wmn[d]=v; if(v>wmx[d])wmx[d]=v; }
  const midX = (wmx[0]+wmn[0])/2, midZ = (wmx[2]+wmn[2])/2;

  const buckets = { FL:[], FR:[], RL:[], RR:[] };
  for (const it of wheelItems) {
    const left = it.centre[0] < midX;
    const front = it.centre[2] > midZ;             // +Z is the authored nose
    buckets[(front ? 'F' : 'R') + (left ? 'L' : 'R')].push(it);
  }

  /* ---- per-wheel axle and radius, measured ---------------------------- */
  const axle = {};
  for (const k of Object.keys(buckets)) {
    let a=[1e9,1e9,1e9], b=[-1e9,-1e9,-1e9];
    for (const it of buckets[k]) for (let i=0;i<it.pos.length;i+=3)
      for (let d=0;d<3;d++){ const v=it.pos[i+d]; if(v<a[d])a[d]=v; if(v>b[d])b[d]=v; }
    axle[k] = {
      x: (a[0]+b[0])/2, y: (a[1]+b[1])/2, z: (a[2]+b[2])/2,
      radius: Math.max(b[1]-a[1], b[2]-a[2]) / 2,
      width: b[0]-a[0],
      tris: buckets[k].reduce((n,it)=>n+it.idx.length/3, 0),
    };
  }

  /* ---- build the output document -------------------------------------- */
  const outDoc = doc;                              // reuse buffers/materials
  for (const m of root.listMeshes()) m.dispose();
  for (const sc of root.listScenes()) for (const n of [...sc.listChildren()]) sc.removeChild(n);
  for (const n of root.listNodes()) n.dispose();
  const buf = root.listBuffers()[0];

  const buildMesh = (name, list, origin) => {
    const byMat = new Map();
    for (const it of list) {
      if (!byMat.has(it.mat)) byMat.set(it.mat, []);
      byMat.get(it.mat).push(it);
    }
    const mesh = outDoc.createMesh(name);
    for (const [mat, group] of byMat) {
      const P=[], N=[], T=[], I=[];
      for (const it of group) {
        const base = P.length/3;
        for (let i=0;i<it.pos.length;i+=3) {
          P.push(it.pos[i]-origin[0], it.pos[i+1]-origin[1], it.pos[i+2]-origin[2]);
        }
        if (it.nrm) for (let i=0;i<it.nrm.length;i++) N.push(it.nrm[i]);
        else for (let i=0;i<it.pos.length;i+=3) N.push(0,1,0);
        if (it.uv) for (let i=0;i<it.uv.length;i++) T.push(it.uv[i]);
        else for (let i=0;i<it.pos.length;i+=3) T.push(0,0);
        for (const k of it.idx) I.push(base + k);
      }
      const p = outDoc.createPrimitive().setMaterial(mat)
        .setAttribute('POSITION', outDoc.createAccessor().setType('VEC3').setArray(new Float32Array(P)).setBuffer(buf))
        .setAttribute('NORMAL', outDoc.createAccessor().setType('VEC3').setArray(new Float32Array(N)).setBuffer(buf))
        .setAttribute('TEXCOORD_0', outDoc.createAccessor().setType('VEC2').setArray(new Float32Array(T)).setBuffer(buf))
        .setIndices(outDoc.createAccessor().setType('SCALAR').setArray(new Uint32Array(I)).setBuffer(buf));
      mesh.addPrimitive(p);
    }
    return mesh;
  };

  const scene = root.listScenes()[0];
  const carRoot = outDoc.createNode('CarRoot');
  scene.addChild(carRoot);
  carRoot.addChild(outDoc.createNode('Car_Body').setMesh(buildMesh('Car_Body', bodyItems, [0,0,0])));

  const report = [];
  for (const k of ['FL','FR','RL','RR']) {
    const a = axle[k];
    const mesh = buildMesh('Wheel_' + k, buckets[k], [a.x, a.y, a.z]);
    const wheelNode = outDoc.createNode('Wheel_' + k).setMesh(mesh);
    if (k[0] === 'F') {
      const pivot = outDoc.createNode('Steer_' + k).setTranslation([a.x, a.y, a.z]);
      pivot.addChild(wheelNode);
      carRoot.addChild(pivot);
    } else {
      wheelNode.setTranslation([a.x, a.y, a.z]);
      carRoot.addChild(wheelNode);
    }
    report.push(`${k} r=${a.radius.toFixed(4)} @(${a.x.toFixed(3)},${a.z.toFixed(3)}) tris=${a.tris}`);
  }

  const triCount = () => root.listMeshes().flatMap(m=>m.listPrimitives())
    .reduce((n,p)=>n + (p.getIndices()?p.getIndices().getCount():p.getAttribute('POSITION').getCount())/3, 0);
  const before = triCount();
  const target = lod === 0 ? 62000 : 11000;

  await outDoc.transform(
    dedup(),
    weld({ tolerance: 0.00004 }),
    simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, target/before),
      error: lod === 0 ? 0.0014 : 0.030, lockBorder: false }),
    resample(), prune(),
    textureCompress({ encoder: sharp, targetFormat: 'webp',
      resize: [lod === 0 ? 1024 : 256, lod === 0 ? 1024 : 256], quality: lod === 0 ? 84 : 68 }),
  );
  outDoc.createExtension(KHRDracoMeshCompression).setRequired(true)
    .setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER,
      quantizationBits: { POSITION: 14, NORMAL: 10, TEX_COORD: 12 } });

  const name = lod === 0 ? `${ID}.glb` : `${ID}.lod1.glb`;
  const bytes = await io.writeBinary(outDoc);
  await fs.writeFile(path.join(OUT, name), bytes);
  console.log(`${name.padEnd(18)} tris ${Math.round(before)} -> ${Math.round(triCount())}  ${(bytes.length/1048576).toFixed(2)} MB`);
  console.log('   ', report.join('  '));
  if (lod === 0) {
    await fs.writeFile(path.join(OUT, 'rig.json'), JSON.stringify({
      [ID]: { modelLength: 1, wheels: ['FL','FR','RL','RR'].map(k => ({ name:k, steer:k[0]==='F', ...axle[k] })) },
    }, null, 2) + '\n');
  }
}
