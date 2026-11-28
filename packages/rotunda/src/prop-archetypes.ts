// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

/**
 * Sculpted, beveled, vertex-shaded 3D architectural, furniture, botanical, and landmark
 * geometry builders for the Engineering Rotunda VR environments.
 *
 * Art direction: Refined Meta Quest 2 Home Worlds (Desert Terrace / Classic Home / Cascadia / Studio).
 *  - Warm architectural materials: dark American walnut, honed warm travertine, woven oatmeal bouclé,
 *    cognac saddle leather, matte blackened architectural bronze, brushed anodized pewter, and muted botanicals.
 *  - Multi-material zones + vertical sky-bounce GI + floor-contact ambient occlusion are baked directly
 *    into non-indexed sRGB vertex colors (`color` attribute), enabling complete multi-part furniture,
 *    studio pods, trees, and landmarks to render in a SINGLE `THREE.InstancedMesh` draw call on Quest 2/3.
 */

const SCRATCH_COLOR = new THREE.Color();
const SCRATCH_POS = new THREE.Vector3();
const SCRATCH_NORM = new THREE.Vector3();

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export interface VertexShadeOptions {
  /** Base hex color of this sub-part. */
  color: string;
  /** World/model-local Y where floor contact AO darkens vertices (default 0). */
  aoFloorY?: number | undefined;
  /** Vertical span (meters) over which floor AO fades out (default 0.35). */
  aoHeight?: number | undefined;
  /** Strength of floor contact darkening in [0, 0.5] (default 0.18). */
  aoStrength?: number | undefined;
  /** Strength of top-vs-bottom Hemisphere GI bounce gradient (default 0.12). */
  giStrength?: number | undefined;
  /** Optional spherical canopy center — bends normals outward & shades sun-top vs shadow-belly. */
  foliageCenter?: readonly [number, number, number] | undefined;
  /** Normal-bending blend factor [0..1] toward radial canopy normal (default 0.68). */
  foliageNormalBlend?: number | undefined;
}

/**
 * Normalizes any `BufferGeometry` to non-indexed layout `(position, normal, uv, color)`
 * and bakes smooth sRGB vertex colors with top-down GI bounce + floor contact AO.
 */
export function bakePartGeometry(raw: THREE.BufferGeometry, opts: VertexShadeOptions): THREE.BufferGeometry {
  const geom = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();

  if (!geom.getAttribute("normal")) {
    geom.computeVertexNormals();
  }

  const pos = geom.getAttribute("position") as THREE.BufferAttribute;
  const norm = geom.getAttribute("normal") as THREE.BufferAttribute;
  const count = pos.count;

  if (!geom.getAttribute("uv")) {
    geom.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  } else {
    for (const key of Object.keys(geom.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv") {
        geom.deleteAttribute(key);
      }
    }
  }

  SCRATCH_COLOR.set(opts.color);
  const baseR = SCRATCH_COLOR.r;
  const baseG = SCRATCH_COLOR.g;
  const baseB = SCRATCH_COLOR.b;

  const aoFloorY = opts.aoFloorY ?? 0;
  const aoHeight = Math.max(0.02, opts.aoHeight ?? 0.35);
  const aoStrength = opts.aoStrength ?? 0.18;
  const giStrength = opts.giStrength ?? 0.12;
  const foliageCenter = opts.foliageCenter;
  const foliageBlend = opts.foliageNormalBlend ?? 0.68;

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const y = pos.getY(i);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanY = Math.max(0.01, maxY - minY);

  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    let nx = norm.getX(i);
    let ny = norm.getY(i);
    let nz = norm.getZ(i);

    if (foliageCenter) {
      const rx = x - foliageCenter[0];
      const ry = y - foliageCenter[1];
      const rz = z - foliageCenter[2];
      const rLen = Math.hypot(rx, ry, rz) || 1;
      nx = nx * (1 - foliageBlend) + (rx / rLen) * foliageBlend;
      ny = ny * (1 - foliageBlend) + (ry / rLen) * foliageBlend;
      nz = nz * (1 - foliageBlend) + (rz / rLen) * foliageBlend;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
      norm.setXYZ(i, nx, ny, nz);
    }

    const aoT = clamp01((y - aoFloorY) / aoHeight);
    const aoFactor = 1 - aoStrength * (1 - aoT) * (1 - aoT);

    const localH = clamp01((y - minY) / spanY);
    const hemiBounce = 1 + giStrength * (ny * 0.55 + (localH - 0.45) * 0.45);

    let r = baseR * aoFactor * hemiBounce;
    let g = baseG * aoFactor * hemiBounce;
    let b = baseB * aoFactor * hemiBounce;

    if (foliageCenter) {
      // Warm golden-hour sunlit crown -> cool atmospheric slate-sage underside
      const sunCrown = clamp01(ny * 0.5 + 0.5);
      r *= 0.84 + sunCrown * 0.3;
      g *= 0.86 + sunCrown * 0.24;
      b *= 0.9 + sunCrown * 0.14;
    }

    colors[i * 3] = clamp01(r);
    colors[i * 3 + 1] = clamp01(g);
    colors[i * 3 + 2] = clamp01(b);
  }

  if (foliageCenter) {
    norm.needsUpdate = true;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geom;
}

/** Merges multiple pre-baked sub-part geometries into a single draw-call geometry and disposes inputs. */
export function mergePartGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (parts.length === 0) {
    return new THREE.BufferGeometry();
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) {
    p.dispose();
  }
  if (!merged) {
    return new THREE.BufferGeometry();
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * Builds a chamfered/rounded 3D box (extruded rounded 2D profile + bevel) positioned at `(x, y, z)`.
 */
export function createRoundedBoxPart(
  w: number,
  h: number,
  d: number,
  radius: number,
  pos: readonly [number, number, number],
  shade: VertexShadeOptions,
  rot?: readonly [number, number, number] | undefined,
): THREE.BufferGeometry {
  const bevel = Math.min(radius * 0.45, w * 0.16, h * 0.16, d * 0.16, 0.028);
  const innerW = Math.max(0.004, w - bevel * 2);
  const innerD = Math.max(0.004, d - bevel * 2);
  const innerH = Math.max(0.004, h - bevel * 2);
  const r = Math.min(Math.max(0.002, radius - bevel), innerW * 0.46, innerD * 0.46);

  const hw = innerW * 0.5;
  const hd = innerD * 0.5;
  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: innerH,
    bevelEnabled: bevel > 0.001,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 4,
  });
  geom.rotateX(-Math.PI / 2);
  geom.translate(0, -innerH * 0.5, 0);

  if (rot) {
    const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rot[0], rot[1], rot[2]));
    geom.applyMatrix4(m);
  }
  geom.translate(pos[0], pos[1], pos[2]);
  geom.computeVertexNormals();
  return bakePartGeometry(geom, shade);
}

export function createCylinderPart(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  segments: number,
  pos: readonly [number, number, number],
  shade: VertexShadeOptions,
  rot?: readonly [number, number, number] | undefined,
): THREE.BufferGeometry {
  const geom = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments, 1);
  if (rot) {
    const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rot[0], rot[1], rot[2]));
    geom.applyMatrix4(m);
  }
  geom.translate(pos[0], pos[1], pos[2]);
  return bakePartGeometry(geom, shade);
}

/** Builds a curved tapered organic trunk or branch along 3D control points. */
function createTaperedBranchPart(
  points: readonly (readonly [number, number, number])[],
  rBottom: number,
  rTop: number,
  radialSegments: number,
  tubularSegments: number,
  color: string,
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
  const frames = curve.computeFrenetFrames(tubularSegments, false);
  const ringVerts = radialSegments + 1;
  const vertCount = (tubularSegments + 1) * ringVerts;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices: number[] = [];

  for (let i = 0; i <= tubularSegments; i++) {
    const t = i / tubularSegments;
    const pt = curve.getPointAt(t, SCRATCH_POS);
    const N = frames.normals[i]!;
    const B = frames.binormals[i]!;
    const rootFlare = i === 0 ? 1.28 : i === 1 ? 1.08 : 1.0;
    const radius = (rBottom + (rTop - rBottom) * Math.pow(t, 0.78)) * rootFlare;

    for (let j = 0; j <= radialSegments; j++) {
      const v = (j / radialSegments) * Math.PI * 2;
      const sin = Math.sin(v);
      const cos = Math.cos(v);
      SCRATCH_NORM.set(cos * N.x + sin * B.x, cos * N.y + sin * B.y, cos * N.z + sin * B.z).normalize();

      const idx = i * ringVerts + j;
      positions[idx * 3] = pt.x + radius * SCRATCH_NORM.x;
      positions[idx * 3 + 1] = pt.y + radius * SCRATCH_NORM.y;
      positions[idx * 3 + 2] = pt.z + radius * SCRATCH_NORM.z;
      normals[idx * 3] = SCRATCH_NORM.x;
      normals[idx * 3 + 1] = SCRATCH_NORM.y;
      normals[idx * 3 + 2] = SCRATCH_NORM.z;
      uvs[idx * 2] = j / radialSegments;
      uvs[idx * 2 + 1] = t;
    }
  }

  for (let i = 0; i < tubularSegments; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * ringVerts + j;
      const b = (i + 1) * ringVerts + j;
      const c = (i + 1) * ringVerts + (j + 1);
      const d = i * ringVerts + (j + 1);
      indices.push(a, b, d, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);

  return bakePartGeometry(geom, { color, aoFloorY: 0, aoHeight: 0.7, aoStrength: 0.25, giStrength: 0.14 });
}

/** Builds a soft, sculpted organic foliage lobe with gentle surface undulation and spherical normal bending. */
function createCanopyLobePart(
  center: readonly [number, number, number],
  scale: readonly [number, number, number],
  color: string,
  canopyGlobalCenter: readonly [number, number, number],
  seed: number,
  detail = 2,
): THREE.BufferGeometry {
  const geom = new THREE.IcosahedronGeometry(0.5, detail);
  const pos = geom.getAttribute("position") as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const billow =
      1 + 0.11 * Math.sin(x * 7.2 + seed) * Math.cos(z * 6.8 - seed * 0.7) + 0.07 * Math.sin(y * 8.5 + seed * 1.3);
    const bellyFlatten = y < 0 ? 0.76 : 1.0;
    pos.setXYZ(
      i,
      center[0] + x * scale[0] * billow,
      center[1] + y * scale[1] * billow * bellyFlatten,
      center[2] + z * scale[2] * billow,
    );
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  return bakePartGeometry(geom, {
    color,
    aoFloorY: canopyGlobalCenter[1] - scale[1] * 0.9,
    aoHeight: scale[1] * 1.6,
    aoStrength: 0.2,
    giStrength: 0.18,
    foliageCenter: canopyGlobalCenter,
    foliageNormalBlend: 0.76,
  });
}

/* -------------------------------------------------------------------------- */
/*  1. Quest 2 Home Botanical & Tree Archetypes (Muted Olive, Birch & Cedar)  */
/* -------------------------------------------------------------------------- */

/** Mediterranean Olive / Umbrella Oak Tree (~4.8m tall, muted sage-olive Quest Home palette). */
export function createParkBroadleafTreeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bark = "#59483b";

  parts.push(
    createTaperedBranchPart(
      [
        [0, 0, 0],
        [0.06, 0.85, 0.03],
        [0.02, 1.75, -0.04],
        [-0.08, 2.55, 0.02],
      ],
      0.24,
      0.11,
      8,
      7,
      bark,
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [0.03, 1.65, -0.02],
        [0.52, 2.25, 0.34],
        [0.98, 2.72, 0.56],
      ],
      0.11,
      0.045,
      6,
      5,
      bark,
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [-0.02, 1.78, 0.0],
        [-0.58, 2.35, -0.32],
        [-1.05, 2.82, -0.48],
      ],
      0.1,
      0.045,
      6,
      5,
      bark,
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [0.0, 1.9, 0.02],
        [0.24, 2.5, -0.58],
        [0.42, 2.95, -0.96],
      ],
      0.09,
      0.04,
      6,
      5,
      bark,
    ),
  );

  const crownCenter: [number, number, number] = [0, 3.35, 0];
  parts.push(createCanopyLobePart([0, 3.65, 0], [2.75, 1.65, 2.65], "#566f53", crownCenter, 1.1));
  parts.push(createCanopyLobePart([1.05, 3.05, 0.58], [1.95, 1.25, 1.85], "#627b5d", crownCenter, 2.4));
  parts.push(createCanopyLobePart([-1.08, 3.12, -0.48], [1.98, 1.28, 1.88], "#4c634a", crownCenter, 3.7));
  parts.push(createCanopyLobePart([0.38, 3.22, -0.98], [1.78, 1.18, 1.72], "#688262", crownCenter, 5.1));
  parts.push(createCanopyLobePart([-0.46, 2.98, 0.92], [1.72, 1.14, 1.68], "#526a4f", crownCenter, 6.3));
  parts.push(createCanopyLobePart([0.12, 4.22, 0.08], [1.65, 1.05, 1.62], "#728c6b", crownCenter, 7.9));

  return mergePartGeometries(parts);
}

/** Multi-stem Silver Birch / Aspen Tree with chalk-bark stems & warm golden-sage canopy (~5.2m tall). */
export function createSilverBirchTreeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const birchBark = "#dcd7cd";

  parts.push(
    createTaperedBranchPart(
      [
        [-0.08, 0, 0.04],
        [-0.22, 1.3, 0.1],
        [-0.36, 2.7, 0.14],
        [-0.44, 3.8, 0.18],
      ],
      0.13,
      0.045,
      7,
      7,
      birchBark,
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [0.08, 0, -0.03],
        [0.26, 1.25, -0.12],
        [0.42, 2.55, -0.2],
        [0.52, 3.55, -0.26],
      ],
      0.11,
      0.04,
      7,
      7,
      "#d2ccc0",
    ),
  );

  const crown: [number, number, number] = [0.02, 3.75, -0.02];
  parts.push(createCanopyLobePart([-0.42, 3.95, 0.18], [1.75, 1.55, 1.68], "#738b59", crown, 11.2));
  parts.push(createCanopyLobePart([0.52, 3.68, -0.24], [1.68, 1.48, 1.62], "#809864", crown, 13.5));
  parts.push(createCanopyLobePart([0.04, 4.55, 0.0], [1.52, 1.32, 1.48], "#8ca36e", crown, 15.8));
  parts.push(createCanopyLobePart([-0.15, 3.05, -0.32], [1.38, 1.08, 1.35], "#657d4d", crown, 17.1));

  return mergePartGeometries(parts);
}

/** Sculpted Cascadia Alpine Cedar / Conifer (~5.4m tall). */
export function createSculptedPineTreeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(
    createTaperedBranchPart(
      [
        [0, 0, 0],
        [0.03, 1.2, 0.02],
        [-0.02, 2.8, -0.01],
        [0, 4.4, 0],
      ],
      0.2,
      0.05,
      7,
      6,
      "#4f3b2d",
    ),
  );

  const crown: [number, number, number] = [0, 3.0, 0];
  const tiers: readonly { y: number; w: number; h: number; col: string; seed: number }[] = [
    { y: 1.55, w: 2.45, h: 1.05, col: "#2a473b", seed: 21.1 },
    { y: 2.35, w: 2.08, h: 1.0, col: "#315244", seed: 23.4 },
    { y: 3.12, w: 1.68, h: 0.96, col: "#385d4d", seed: 25.7 },
    { y: 3.82, w: 1.26, h: 0.92, col: "#416958", seed: 28.2 },
    { y: 4.45, w: 0.82, h: 0.88, col: "#4b7663", seed: 30.9 },
  ];
  for (const tier of tiers) {
    parts.push(createCanopyLobePart([0, tier.y, 0], [tier.w, tier.h, tier.w], tier.col, crown, tier.seed, 2));
  }

  return mergePartGeometries(parts);
}

/** Indoor Architectural Olive Tree in a Honed Travertine & Bronze Planter (`1.0` = ~2.55m tall). */
export function createPottedIndoorTreeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createCylinderPart(0.41, 0.32, 0.66, 22, [0, 0.35, 0], { color: "#e5dfd3", aoStrength: 0.26 }));
  parts.push(createCylinderPart(0.33, 0.33, 0.04, 20, [0, 0.02, 0], { color: "#272a30", aoStrength: 0.35 }));
  parts.push(createCylinderPart(0.43, 0.43, 0.045, 22, [0, 0.67, 0], { color: "#efeae0", aoStrength: 0.08 }));
  parts.push(createCylinderPart(0.38, 0.38, 0.03, 18, [0, 0.69, 0], { color: "#3d3229", aoStrength: 0.1 }));

  parts.push(
    createTaperedBranchPart(
      [
        [0, 0.68, 0],
        [0.05, 1.18, 0.03],
        [-0.04, 1.68, -0.02],
      ],
      0.072,
      0.034,
      7,
      6,
      "#634d3a",
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [0.02, 1.32, 0.02],
        [0.32, 1.72, 0.18],
      ],
      0.04,
      0.02,
      6,
      4,
      "#634d3a",
    ),
  );
  parts.push(
    createTaperedBranchPart(
      [
        [-0.02, 1.4, -0.01],
        [-0.28, 1.78, -0.16],
      ],
      0.038,
      0.018,
      6,
      4,
      "#634d3a",
    ),
  );

  const crown: [number, number, number] = [0, 2.02, 0];
  parts.push(createCanopyLobePart([-0.04, 2.08, 0], [1.06, 0.7, 1.02], "#5f755d", crown, 41.2, 2));
  parts.push(createCanopyLobePart([0.34, 1.88, 0.18], [0.74, 0.52, 0.72], "#6d846a", crown, 43.7, 2));
  parts.push(createCanopyLobePart([-0.3, 1.92, -0.16], [0.72, 0.5, 0.7], "#526850", crown, 46.1, 2));

  return mergePartGeometries(parts);
}

/* -------------------------------------------------------------------------- */
/*  2. Meta Quest 2 Home Villa Lounge & Terrace Furniture                     */
/* -------------------------------------------------------------------------- */

/** Low-Profile Architectural Dark-Walnut & Oatmeal-Bouclé Quest Home Lounge Sofa (`2.42m` wide). */
export function createHorizonLoungeSofaGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const walnut = "#4d3525";
  const bronze = "#252830";
  const boucleShell = "#ded8ce";
  const boucleCushion = "#ebe6dd";
  const cognacPillow = "#785036";
  const charcoalPillow = "#3d434d";

  // Floating dark-walnut architectural platform plinth + recessed blackened-bronze feet
  parts.push(createRoundedBoxPart(2.42, 0.1, 0.98, 0.035, [0, 0.13, 0], { color: walnut, aoStrength: 0.3 }));
  for (const lx of [-1.06, 1.06]) {
    for (const lz of [-0.36, 0.36]) {
      parts.push(createCylinderPart(0.028, 0.02, 0.08, 10, [lx, 0.04, lz], { color: bronze, aoStrength: 0.36 }));
    }
  }

  // Tailored low architectural armrests & wrap-around bouclé back shell
  parts.push(createRoundedBoxPart(0.22, 0.48, 0.98, 0.07, [-1.1, 0.41, 0], { color: boucleShell }));
  parts.push(createRoundedBoxPart(0.22, 0.48, 0.98, 0.07, [1.1, 0.41, 0], { color: boucleShell }));
  parts.push(createRoundedBoxPart(2.42, 0.56, 0.2, 0.07, [0, 0.45, -0.39], { color: boucleShell }));

  // 3 Deep plush oatmeal-bouclé seat & back cushions
  for (const cx of [-0.64, 0, 0.64]) {
    parts.push(
      createRoundedBoxPart(0.63, 0.18, 0.76, 0.06, [cx, 0.27, 0.06], { color: boucleCushion, aoFloorY: 0.17 }),
    );
    parts.push(
      createRoundedBoxPart(
        0.62,
        0.38,
        0.17,
        0.06,
        [cx, 0.53, -0.23],
        { color: boucleCushion, aoFloorY: 0.33 },
        [-0.16, 0, 0],
      ),
    );
  }

  // Tailored cognac saddle-leather & charcoal-linen accent cushions
  parts.push(
    createRoundedBoxPart(0.35, 0.32, 0.12, 0.055, [-0.82, 0.51, -0.06], { color: charcoalPillow }, [-0.2, 0.35, 0.1]),
  );
  parts.push(
    createRoundedBoxPart(0.35, 0.32, 0.12, 0.055, [0.82, 0.51, -0.06], { color: cognacPillow }, [-0.2, -0.35, -0.1]),
  );

  return mergePartGeometries(parts);
}

/** Monolithic Honed Travertine & Dark-Walnut Coffee Table with Linen Monograph & Stoneware (`1.38m × 0.76m`). */
export function createLoungeCoffeeTableGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createRoundedBoxPart(1.38, 0.06, 0.76, 0.14, [0, 0.37, 0], { color: "#ebe5da", aoFloorY: 0.32 }));
  parts.push(createRoundedBoxPart(0.09, 0.34, 0.54, 0.025, [-0.46, 0.17, 0], { color: "#4d3525", aoStrength: 0.3 }));
  parts.push(createRoundedBoxPart(0.09, 0.34, 0.54, 0.025, [0.46, 0.17, 0], { color: "#4d3525", aoStrength: 0.3 }));
  // Neutral linen-bound architecture monograph stack + matte stoneware vessel (zero bright primary colors)
  parts.push(createRoundedBoxPart(0.34, 0.038, 0.26, 0.01, [-0.28, 0.42, 0.04], { color: "#474d57" }, [0, 0.08, 0]));
  parts.push(createRoundedBoxPart(0.29, 0.032, 0.22, 0.01, [-0.27, 0.455, 0.04], { color: "#ded8cc" }, [0, -0.05, 0]));
  parts.push(createCylinderPart(0.13, 0.095, 0.09, 18, [0.28, 0.445, -0.04], { color: "#cfc6b9" }));
  parts.push(createCanopyLobePart([0.28, 0.52, -0.04], [0.22, 0.13, 0.22], "#63785e", [0.28, 0.52, -0.04], 9.2, 1));
  return mergePartGeometries(parts);
}

/* -------------------------------------------------------------------------- */
/*  3. Executive Architectural Design Studio Desks, Leather Chairs & Rooms    */
/* -------------------------------------------------------------------------- */

/** Tailored Cognac Saddle-Leather & Blackened-Bronze Studio Task Chair (Vitra / Eames silhouette). */
export function createErgonomicTaskChairGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bronze = "#23262e";
  const cognacLeather = "#664632";
  const espressoShell = "#3b2a20";

  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const mx = Math.sin(a) * 0.16;
    const mz = Math.cos(a) * 0.16;
    parts.push(
      createRoundedBoxPart(0.038, 0.03, 0.32, 0.012, [mx, 0.062, mz], { color: bronze, aoStrength: 0.32 }, [0, a, 0]),
    );
    parts.push(
      createCylinderPart(0.024, 0.024, 0.034, 8, [Math.sin(a) * 0.3, 0.024, Math.cos(a) * 0.3], { color: "#181a20" }, [
        0,
        a,
        Math.PI / 2,
      ]),
    );
  }
  parts.push(createCylinderPart(0.026, 0.03, 0.36, 12, [0, 0.24, 0], { color: bronze }));

  // Tailored saddle-leather seat + walnut/espresso outer back shell + bronze loop armrests
  parts.push(createRoundedBoxPart(0.49, 0.075, 0.47, 0.04, [0, 0.46, 0.02], { color: cognacLeather, aoFloorY: 0.4 }));
  parts.push(createRoundedBoxPart(0.055, 0.32, 0.036, 0.014, [0, 0.61, -0.22], { color: bronze }, [0.12, 0, 0]));
  parts.push(createRoundedBoxPart(0.45, 0.48, 0.05, 0.042, [0, 0.8, -0.23], { color: espressoShell }, [0.1, 0, 0]));
  parts.push(createRoundedBoxPart(0.42, 0.43, 0.032, 0.036, [0, 0.8, -0.21], { color: cognacLeather }, [0.1, 0, 0]));

  for (const sx of [-0.255, 0.255]) {
    parts.push(createRoundedBoxPart(0.03, 0.21, 0.036, 0.01, [sx, 0.565, -0.02], { color: bronze }));
    parts.push(createRoundedBoxPart(0.062, 0.028, 0.24, 0.014, [sx, 0.67, 0.0], { color: cognacLeather }));
  }

  return mergePartGeometries(parts);
}

/**
 * Architectural Design Studio Workstation Pod (`2.08m × 1.85m`, low `1.14m` bouclé acoustic screens):
 * Oiled American walnut L-desk, warm-taupe bouclé acoustic dividers with blackened-bronze trim,
 * matte-charcoal credenza, sleek 32" dark-bezel Studio Display, space-grey keyboard & brass task lamp.
 */
export function createOfficeCubiclePodGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bouclePanel = "#dad4c9";
  const bronzeTrim = "#262930";
  const walnut = "#593d2b";
  const charcoal = "#2c313a";
  const brass = "#b89b67";

  // Low-profile 1.14m architectural bouclé acoustic screens (keeps studio sightlines airy & calm)
  parts.push(
    createRoundedBoxPart(2.04, 1.12, 0.068, 0.022, [0, 0.56, -0.88], { color: bouclePanel, aoStrength: 0.25 }),
  );
  parts.push(createRoundedBoxPart(2.06, 0.032, 0.078, 0.012, [0, 1.135, -0.88], { color: bronzeTrim, aoFloorY: 1.1 }));
  parts.push(
    createRoundedBoxPart(0.068, 1.12, 1.78, 0.022, [-0.99, 0.56, -0.02], { color: bouclePanel, aoStrength: 0.25 }),
  );
  parts.push(
    createRoundedBoxPart(0.078, 0.032, 1.8, 0.012, [-0.99, 1.135, -0.02], { color: bronzeTrim, aoFloorY: 1.1 }),
  );
  parts.push(
    createRoundedBoxPart(0.068, 0.96, 0.92, 0.022, [0.99, 0.48, -0.44], { color: bouclePanel, aoStrength: 0.25 }),
  );

  // Dark American Walnut L-Desk + Blackened-Bronze Sled Legs + Matte Charcoal Filing Credenza
  parts.push(createRoundedBoxPart(1.9, 0.044, 0.76, 0.02, [0, 0.74, -0.47], { color: walnut, aoFloorY: 0.7 }));
  parts.push(createRoundedBoxPart(0.66, 0.044, 0.9, 0.02, [-0.62, 0.74, 0.34], { color: walnut, aoFloorY: 0.7 }));
  parts.push(
    createRoundedBoxPart(0.048, 0.72, 0.66, 0.012, [0.88, 0.36, -0.47], { color: bronzeTrim, aoStrength: 0.3 }),
  );
  parts.push(
    createRoundedBoxPart(0.56, 0.048, 0.048, 0.012, [-0.62, 0.36, 0.73], { color: bronzeTrim, aoStrength: 0.3 }),
  );

  parts.push(createRoundedBoxPart(0.42, 0.64, 0.56, 0.022, [0.58, 0.34, -0.47], { color: charcoal, aoStrength: 0.28 }));
  for (const dy of [0.2, 0.38, 0.55]) {
    parts.push(createRoundedBoxPart(0.16, 0.014, 0.02, 0.005, [0.58, dy, -0.185], { color: brass, aoStrength: 0 }));
  }

  // Sleek 32" Ultrawide Architectural Studio Display on anodized stand (calm dark-mode CAD viewport)
  parts.push(
    createRoundedBoxPart(0.18, 0.012, 0.16, 0.015, [0.08, 0.768, -0.68], { color: "#94a3b8", aoFloorY: 0.75 }),
  );
  parts.push(createRoundedBoxPart(0.055, 0.26, 0.02, 0.008, [0.08, 0.89, -0.71], { color: "#94a3b8", aoFloorY: 0.76 }));
  parts.push(createRoundedBoxPart(0.76, 0.43, 0.022, 0.012, [0.08, 1.07, -0.68], { color: "#181b22", aoFloorY: 0.86 }));
  parts.push(
    createRoundedBoxPart(0.73, 0.4, 0.006, 0.006, [0.08, 1.07, -0.667], {
      color: "#223044",
      aoStrength: 0,
      giStrength: 0.05,
    }),
  );

  // Space-grey aluminum keyboard + trackpad + stoneware espresso cup + brushed-brass desk lamp
  parts.push(
    createRoundedBoxPart(0.36, 0.014, 0.125, 0.008, [0.08, 0.77, -0.32], { color: "#cbd5e1", aoFloorY: 0.75 }),
  );
  parts.push(createRoundedBoxPart(0.11, 0.01, 0.11, 0.008, [0.36, 0.768, -0.32], { color: "#cbd5e1", aoFloorY: 0.75 }));
  parts.push(createCylinderPart(0.038, 0.032, 0.085, 14, [0.58, 0.804, -0.3], { color: "#dfd8cc", aoFloorY: 0.75 }));

  parts.push(createCylinderPart(0.085, 0.09, 0.018, 16, [-0.68, 0.77, -0.64], { color: bronzeTrim, aoFloorY: 0.75 }));
  parts.push(
    createCylinderPart(0.01, 0.01, 0.42, 8, [-0.68, 0.97, -0.64], { color: brass, aoFloorY: 0.75 }, [0.18, 0, -0.15]),
  );
  parts.push(
    createCylinderPart(0.11, 0.13, 0.055, 18, [-0.6, 1.15, -0.56], { color: brass, aoFloorY: 1.0 }, [0.25, 0, -0.15]),
  );

  return mergePartGeometries(parts);
}

/** Architectural Fluted Dark-Walnut & Honed-Travertine Hydration Pedestal (`1.28m` tall — replaces plastic jug cooler). */
export function createOfficeWaterCoolerGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createRoundedBoxPart(0.42, 0.98, 0.4, 0.035, [0, 0.49, 0], { color: "#4d3525", aoStrength: 0.28 }));
  parts.push(createRoundedBoxPart(0.43, 0.3, 0.41, 0.03, [0, 1.13, 0], { color: "#e8e2d6", aoFloorY: 0.98 }));
  parts.push(createRoundedBoxPart(0.28, 0.22, 0.14, 0.016, [0, 1.12, 0.14], { color: "#272a30", aoFloorY: 1.0 }));
  parts.push(createRoundedBoxPart(0.26, 0.014, 0.12, 0.006, [0, 1.015, 0.14], { color: "#b89b67", aoStrength: 0 }));
  parts.push(createCylinderPart(0.012, 0.012, 0.09, 10, [0, 1.19, 0.14], { color: "#b89b67", aoStrength: 0 }));
  return mergePartGeometries(parts);
}

/** Boat-Shaped Dark American Walnut & Fluted Travertine Conference Table (`3.4m × 1.24m`). */
export function createConferenceTableGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createRoundedBoxPart(3.4, 0.055, 1.24, 0.24, [0, 0.74, 0], { color: "#543927", aoFloorY: 0.7 }));
  parts.push(createRoundedBoxPart(1.35, 0.012, 0.13, 0.02, [0, 0.77, 0], { color: "#272a30", aoStrength: 0 }));
  parts.push(createCylinderPart(0.26, 0.28, 0.71, 22, [-0.95, 0.355, 0], { color: "#dfd9ce", aoStrength: 0.3 }));
  parts.push(createCylinderPart(0.26, 0.28, 0.71, 22, [0.95, 0.355, 0], { color: "#dfd9ce", aoStrength: 0.3 }));
  return mergePartGeometries(parts);
}

/* -------------------------------------------------------------------------- */
/*  4. Clean-Tech Industrial Design Loft & Robotics Archetypes                */
/* -------------------------------------------------------------------------- */

/** Sleek Monochrome Autonomous Logistics Carrier (`1.16m × 0.8m` in Matte Graphite & Brushed Anodized Silver). */
export function createWarehouseAgvGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createRoundedBoxPart(1.16, 0.11, 0.8, 0.12, [0, 0.085, 0], { color: "#1c2026", aoStrength: 0.35 }));
  parts.push(createRoundedBoxPart(1.1, 0.21, 0.74, 0.1, [0, 0.235, 0], { color: "#cfd6df", aoFloorY: 0.12 }));
  parts.push(createRoundedBoxPart(0.94, 0.036, 0.62, 0.06, [0, 0.365, 0], { color: "#2b303a", aoFloorY: 0.34 }));
  parts.push(createCylinderPart(0.072, 0.082, 0.085, 16, [0.36, 0.425, 0], { color: "#181c22", aoFloorY: 0.38 }));
  parts.push(createCylinderPart(0.074, 0.074, 0.02, 16, [0.36, 0.435, 0], { color: "#94a3b8", aoStrength: 0 }));
  return mergePartGeometries(parts);
}

/** Industrial Design Prototyping Workbench (`2.2m` wide) in Oiled Walnut, Matte Graphite & Brushed Aluminum. */
export function createLabWorkbenchGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const graphite = "#262a33";
  const walnut = "#735139";

  for (const lx of [-1.02, 1.02]) {
    parts.push(createRoundedBoxPart(0.058, 0.86, 0.76, 0.014, [lx, 0.43, 0], { color: graphite, aoStrength: 0.3 }));
  }
  parts.push(createRoundedBoxPart(2.02, 0.034, 0.68, 0.014, [0, 0.24, 0], { color: "#363c47", aoStrength: 0.22 }));
  parts.push(createRoundedBoxPart(2.22, 0.058, 0.86, 0.022, [0, 0.88, 0], { color: walnut, aoFloorY: 0.84 }));

  // Matte graphite acoustic/tool backboard + warm 3000K linear task luminaire
  parts.push(createRoundedBoxPart(2.14, 0.82, 0.042, 0.018, [0, 1.32, -0.38], { color: "#323842", aoFloorY: 0.9 }));
  parts.push(createRoundedBoxPart(2.18, 0.042, 0.3, 0.016, [0, 1.75, -0.26], { color: graphite, aoFloorY: 1.68 }));
  parts.push(createRoundedBoxPart(1.86, 0.016, 0.1, 0.008, [0, 1.724, -0.24], { color: "#ffedd5", aoStrength: 0 }));

  // Precision aluminum benchtop analyzer + power unit + brushed-aluminum machined parts trays
  parts.push(createRoundedBoxPart(0.46, 0.28, 0.24, 0.022, [-0.56, 1.05, -0.14], { color: "#d5dce4", aoFloorY: 0.9 }));
  parts.push(
    createRoundedBoxPart(0.32, 0.19, 0.014, 0.008, [-0.59, 1.06, -0.018], { color: "#141820", aoStrength: 0 }),
  );
  parts.push(createRoundedBoxPart(0.32, 0.21, 0.25, 0.018, [-0.06, 1.015, -0.14], { color: "#222730", aoFloorY: 0.9 }));

  const trayTones = ["#9aa4b2", "#cbd5e1", "#9aa4b2", "#cbd5e1"];
  for (let i = 0; i < 4; i++) {
    parts.push(
      createRoundedBoxPart(0.18, 0.11, 0.22, 0.016, [0.34 + i * 0.21, 0.965, -0.18], {
        color: trayTones[i]!,
        aoFloorY: 0.9,
      }),
    );
  }

  return mergePartGeometries(parts);
}

/* -------------------------------------------------------------------------- */
/*  5. Large-Scale Outdoor Engineering Landmarks (Turbines, Bridge, Yachts)   */
/* -------------------------------------------------------------------------- */

/** Utility-Scale Wind Turbine Tower + Streamlined Nacelle (`1.0` = `22m` hub height). */
export function createWindTurbineTowerGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createCylinderPart(1.6, 1.85, 0.6, 20, [0, 0.3, 0], { color: "#cbd5e1", aoStrength: 0.28 }));
  parts.push(
    createCylinderPart(0.46, 1.05, 21.6, 20, [0, 11.1, 0], {
      color: "#f5f4f0",
      aoFloorY: 0.3,
      aoHeight: 4.5,
      aoStrength: 0.22,
    }),
  );
  parts.push(createRoundedBoxPart(1.38, 1.42, 3.65, 0.38, [0, 22.1, -0.45], { color: "#faf9f6", aoFloorY: 21.2 }));
  parts.push(createCylinderPart(0.12, 0.12, 0.2, 10, [0, 22.9, -1.6], { color: "#d97706", aoStrength: 0 }));
  return mergePartGeometries(parts);
}

/** 3-Blade Wind Turbine Rotor + Spinner Hub (`10.5m` blade radius; origin at hub center, spins around Z). */
export function createWindTurbineRotorGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(
    createCylinderPart(0.08, 0.68, 1.45, 18, [0, 0, 0.65], { color: "#faf9f6", aoStrength: 0.08 }, [Math.PI / 2, 0, 0]),
  );
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const sin = Math.sin(a);
    const cos = Math.cos(a);
    parts.push(
      createCylinderPart(0.22, 0.28, 1.6, 12, [sin * 0.9, cos * 0.9, 0.2], { color: "#f1f0ec", aoStrength: 0.08 }, [
        0,
        0,
        -a,
      ]),
    );
    parts.push(
      createRoundedBoxPart(
        0.62,
        9.4,
        0.14,
        0.06,
        [sin * 5.8, cos * 5.8, 0.22],
        { color: "#faf9f6", aoStrength: 0.05, giStrength: 0.14 },
        [0, 0.18, -a],
      ),
    );
  }
  return mergePartGeometries(parts);
}

/** Modern Cable-Stayed Bridge Spanning the Distant Lake Narrows (`68m` span, `19m` twin A-pylons). */
export function createCableStayedBridgeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const concrete = "#efede8";
  const deckCol = "#dedad2";
  const cableCol = "#cbd5e1";

  parts.push(createRoundedBoxPart(68, 0.75, 4.6, 0.2, [0, 5.4, 0], { color: deckCol, aoFloorY: 4.8 }));

  for (const px of [-16, 16]) {
    parts.push(
      createRoundedBoxPart(2.6, 6.2, 5.2, 0.4, [px, 2.6, 0], {
        color: "#c8c4bc",
        aoFloorY: 0,
        aoHeight: 2.5,
        aoStrength: 0.3,
      }),
    );
    parts.push(
      createRoundedBoxPart(0.85, 14.8, 0.9, 0.18, [px, 12.4, -1.35], { color: concrete, aoFloorY: 5.4 }, [0.09, 0, 0]),
    );
    parts.push(
      createRoundedBoxPart(0.85, 14.8, 0.9, 0.18, [px, 12.4, 1.35], { color: concrete, aoFloorY: 5.4 }, [-0.09, 0, 0]),
    );
    parts.push(createRoundedBoxPart(1.0, 0.7, 2.2, 0.15, [px, 15.2, 0], { color: concrete, aoFloorY: 14.8 }));
    parts.push(createRoundedBoxPart(1.0, 1.1, 1.4, 0.2, [px, 19.4, 0], { color: concrete, aoFloorY: 18.8 }));

    for (const side of [-1, 1]) {
      for (let c = 1; c <= 4; c++) {
        const anchorX = px + side * (3.6 * c);
        const topY = 15.8 + c * 0.85;
        const dx = anchorX - px;
        const dy = 5.6 - topY;
        const len = Math.hypot(dx, dy);
        const ang = Math.atan2(dx, -dy);
        parts.push(
          createCylinderPart(
            0.055,
            0.055,
            len,
            6,
            [(px + anchorX) * 0.5, (topY + 5.6) * 0.5, 0],
            { color: cableCol, aoStrength: 0 },
            [0, 0, -ang],
          ),
        );
      }
    }
  }

  return mergePartGeometries(parts);
}

/** Graceful Teak-and-Ivory Lake Sailing Yacht with Broadside Cambered Linen Mainsail & Jib (`5.6m` hull). */
export function createLakeSailboatGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(
    createRoundedBoxPart(1.45, 0.42, 5.4, 0.28, [0, 0.18, 0], { color: "#f5f2eb", aoFloorY: -0.1, aoStrength: 0.24 }),
  );
  parts.push(createRoundedBoxPart(1.05, 0.2, 1.8, 0.12, [0, 0.42, 0.15], { color: "#6e4b32", aoFloorY: 0.3 }));
  parts.push(createCylinderPart(0.032, 0.05, 6.8, 10, [0, 3.6, 0.45], { color: "#dcd8cf", aoStrength: 0.05 }));
  parts.push(
    createCylinderPart(0.028, 0.032, 2.7, 8, [0, 1.0, -0.9], { color: "#dcd8cf", aoStrength: 0.05 }, [
      Math.PI / 2,
      0,
      0,
    ]),
  );

  const sailGeom = new THREE.BufferGeometry();
  const sailVerts = new Float32Array([
    // Mainsail (both faces)
    0.0, 6.75, 0.42, 0.22, 1.05, -2.25, 0.0, 1.05, 0.42, 0.0, 6.75, 0.42, 0.0, 1.05, 0.42, 0.22, 1.05, -2.25,
    // Foresail jib (both faces)
    0.0, 5.95, 0.52, 0.0, 0.88, 0.52, -0.18, 0.76, 2.55, 0.0, 5.95, 0.52, -0.18, 0.76, 2.55, 0.0, 0.88, 0.52,
  ]);
  sailGeom.setAttribute("position", new THREE.BufferAttribute(sailVerts, 3));
  sailGeom.computeVertexNormals();
  parts.push(bakePartGeometry(sailGeom, { color: "#faf7f0", aoStrength: 0.04, giStrength: 0.18 }));

  return mergePartGeometries(parts);
}

/** Architectural Limestone Observatory Dome (`9.5m` diameter) for a distant scenic bluff. */
export function createObservatoryDomeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createCylinderPart(4.8, 5.1, 2.8, 24, [0, 1.4, 0], { color: "#eae5dc", aoStrength: 0.26 }));
  parts.push(createCylinderPart(5.0, 5.0, 0.25, 24, [0, 2.85, 0], { color: "#cbc5ba", aoFloorY: 2.6 }));

  const dome = new THREE.IcosahedronGeometry(4.45, 2);
  const pos = dome.getAttribute("position") as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    pos.setY(i, 2.85 + Math.max(-0.2, y * 0.88));
  }
  pos.needsUpdate = true;
  dome.computeVertexNormals();
  parts.push(
    bakePartGeometry(dome, { color: "#f7f4ed", aoFloorY: 2.6, aoHeight: 3.2, aoStrength: 0.14, giStrength: 0.2 }),
  );

  parts.push(createRoundedBoxPart(0.95, 3.6, 4.65, 0.2, [0, 4.6, 0.1], { color: "#2b303a", aoFloorY: 2.8 }));
  return mergePartGeometries(parts);
}

/**
 * Multi-layered 360° Horizon Mountain & Foothill Vista Ring (`innerR` + `outerR`)
 * with aerial-perspective atmospheric mist baked into vertex colors.
 */
export function createPanoramicMountainRingGeometry(
  radius: number,
  baseY: number,
  minHeight: number,
  maxHeight: number,
  ridgeColorHex: string,
  hazeColorHex: string,
  seed: number,
  segments = 96,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const ridgeCol = new THREE.Color(ridgeColorHex);
  const hazeCol = new THREE.Color(hazeColorHex);
  const snowCol = new THREE.Color("#f8fafc");
  const tmpTop = new THREE.Color();

  const ridgeHAt = (i: number): number => {
    const u = (i % segments) / segments;
    const a = u * Math.PI * 2;
    const w1 = 0.5 + 0.5 * Math.sin(a * 3 + seed);
    const w2 = 0.5 + 0.5 * Math.cos(a * 7 - seed * 1.7);
    const w3 = 0.5 + 0.5 * Math.sin(a * 13 + seed * 2.9);
    const shaped = Math.pow(w1 * 0.52 + w2 * 0.32 + w3 * 0.16, 1.25);
    return minHeight + (maxHeight - minHeight) * shaped;
  };

  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    const h0 = ridgeHAt(i);
    const h1 = ridgeHAt(i + 1);

    const x0 = Math.cos(a0) * radius;
    const z0 = Math.sin(a0) * radius;
    const x1 = Math.cos(a1) * radius;
    const z1 = Math.sin(a1) * radius;

    const top0 = baseY + h0;
    const top1 = baseY + h1;

    positions.push(x0, baseY, z0, x0, top0, z0, x1, top1, z1);
    positions.push(x0, baseY, z0, x1, top1, z1, x1, baseY, z1);

    const snowMix0 = clamp01(
      (h0 - (minHeight + (maxHeight - minHeight) * 0.68)) / Math.max(1, (maxHeight - minHeight) * 0.3),
    );
    const snowMix1 = clamp01(
      (h1 - (minHeight + (maxHeight - minHeight) * 0.68)) / Math.max(1, (maxHeight - minHeight) * 0.3),
    );

    tmpTop.copy(ridgeCol).lerp(snowCol, snowMix0 * 0.42);
    const r0 = tmpTop.r;
    const g0 = tmpTop.g;
    const b0 = tmpTop.b;

    tmpTop.copy(ridgeCol).lerp(snowCol, snowMix1 * 0.42);
    const r1 = tmpTop.r;
    const g1 = tmpTop.g;
    const b1 = tmpTop.b;

    colors.push(
      hazeCol.r,
      hazeCol.g,
      hazeCol.b,
      r0,
      g0,
      b0,
      r1,
      g1,
      b1,
      hazeCol.r,
      hazeCol.g,
      hazeCol.b,
      r1,
      g1,
      b1,
      hazeCol.r,
      hazeCol.g,
      hazeCol.b,
    );
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}
