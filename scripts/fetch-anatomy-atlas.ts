// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pull-on-build CLI & helper to fetch and convert official OpenSim human skeleton meshes
 * (`opensim-org/opensim-models`, Apache-2.0 `.vtp` -> `.glb`) and the full-body
 * Z-Anatomy écorché atlas (`male.glb`, CC-BY-SA) into `apps/docs/docs/public/assets/anatomy/`
 * (gitignored so heavy binaries are never committed to Git).
 *
 * Usage:
 *   npx tsx scripts/fetch-anatomy-atlas.ts
 *   npx tsx scripts/fetch-anatomy-atlas.ts --manifest-only
 */

import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OPENSIM_GEOMETRY_RAW = "https://raw.githubusercontent.com/opensim-org/opensim-models/master/Geometry";
const Z_ANATOMY_MALE_GLB_URL =
  "https://raw.githubusercontent.com/SirwanAfifi/anatomy-atlas/main/public/assets/anatomy/male.glb";

interface BoneGlbRecipe {
  readonly targetName: string;
  readonly fmaId: string;
  readonly vtpFiles: readonly string[];
  readonly optionalVtpFiles?: readonly string[];
}

const OPENSIM_SKELETON_RECIPES: readonly BoneGlbRecipe[] = [
  {
    targetName: "pelvis",
    fmaId: "FMA:9578",
    vtpFiles: ["r_pelvis.vtp", "l_pelvis.vtp"],
    optionalVtpFiles: ["sacrum.vtp"],
  },
  {
    targetName: "torso",
    fmaId: "FMA:13478",
    vtpFiles: ["hat_spine.vtp", "hat_ribs_scap.vtp", "hat_skull.vtp"],
    optionalVtpFiles: ["hat_jaw.vtp"],
  },
  { targetName: "femur_r", fmaId: "FMA:24474", vtpFiles: ["r_femur.vtp"] },
  { targetName: "femur_l", fmaId: "FMA:24474", vtpFiles: ["l_femur.vtp"] },
  { targetName: "tibia_r", fmaId: "FMA:24476", vtpFiles: ["r_tibia.vtp"], optionalVtpFiles: ["r_fibula.vtp"] },
  { targetName: "tibia_l", fmaId: "FMA:24476", vtpFiles: ["l_tibia.vtp"], optionalVtpFiles: ["l_fibula.vtp"] },
  { targetName: "foot_r", fmaId: "FMA:9664", vtpFiles: ["r_foot.vtp"], optionalVtpFiles: ["r_bofoot.vtp"] },
  { targetName: "foot_l", fmaId: "FMA:9664", vtpFiles: ["l_foot.vtp"], optionalVtpFiles: ["l_bofoot.vtp"] },
  { targetName: "humerus_r", fmaId: "FMA:13303", vtpFiles: ["r_humerus.vtp"] },
  { targetName: "humerus_l", fmaId: "FMA:13303", vtpFiles: ["l_humerus.vtp"] },
  { targetName: "forearm_r", fmaId: "FMA:9663", vtpFiles: ["r_radius.vtp", "r_ulna.vtp"] },
  { targetName: "forearm_l", fmaId: "FMA:9663", vtpFiles: ["l_radius.vtp", "l_ulna.vtp"] },
];

function parseNumericTagData(xml: string, regex: RegExp): number[] {
  const m = regex.exec(xml);
  if (!m?.[1]) return [];
  const tokens = m[1].trim().split(/\s+/);
  const out = new Array<number>(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    out[i] = Number(tokens[i]);
  }
  return out;
}

/**
 * Parses an ASCII VTK PolyData (`.vtp`) file and transforms points from ISB OpenSim
 * `(x_ant, y_up, z_right)` into Three.js `(x_left = -z, y_up = y, z_ant = x)`.
 */
function parseAsciiVtpToThreeTriangles(vtpXml: string): { positions: number[]; indices: number[] } {
  const pointsSection = /<Points>([\s\S]*?)<\/Points>/i.exec(vtpXml)?.[1] ?? "";
  const rawPts = parseNumericTagData(
    pointsSection,
    /<DataArray[^>]*format=["']ascii["'][^>]*>([\s\S]*?)<\/DataArray>/i,
  );
  if (rawPts.length < 9) return { positions: [], indices: [] };

  const polysSection = /<Polys>([\s\S]*?)<\/Polys>/i.exec(vtpXml)?.[1] ?? "";
  const conn = parseNumericTagData(
    polysSection,
    /<DataArray[^>]*Name=["']connectivity["'][^>]*format=["']ascii["'][^>]*>([\s\S]*?)<\/DataArray>/i,
  );
  const offsets = parseNumericTagData(
    polysSection,
    /<DataArray[^>]*Name=["']offsets["'][^>]*format=["']ascii["'][^>]*>([\s\S]*?)<\/DataArray>/i,
  );

  const positions: number[] = new Array<number>(rawPts.length);
  for (let i = 0; i + 2 < rawPts.length; i += 3) {
    const ox = rawPts[i]!;
    const oy = rawPts[i + 1]!;
    const oz = rawPts[i + 2]!;
    positions[i] = oz === 0 ? 0 : -oz;
    positions[i + 1] = oy;
    positions[i + 2] = ox;
  }

  const indices: number[] = [];
  let start = 0;
  for (let p = 0; p < offsets.length; p++) {
    const end = offsets[p]!;
    if (end - start >= 3) {
      const i0 = conn[start]!;
      // Fan-triangulate polygons while preserving right-handed winding after det=+1 rotation
      for (let k = start + 1; k + 1 < end; k++) {
        indices.push(i0, conn[k]!, conn[k + 1]!);
      }
    }
    start = end;
  }

  return { positions, indices };
}

function computeSmoothNormals(positions: ArrayLike<number>, indices: readonly number[]): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 3;
    const b = indices[i + 1]! * 3;
    const c = indices[i + 2]! * 3;
    const abx = positions[b]! - positions[a]!;
    const aby = positions[b + 1]! - positions[a + 1]!;
    const abz = positions[b + 2]! - positions[a + 2]!;
    const acx = positions[c]! - positions[a]!;
    const acy = positions[c + 1]! - positions[a + 1]!;
    const acz = positions[c + 2]! - positions[a + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const idx of [a, b, c]) {
      normals[idx] = normals[idx]! + nx;
      normals[idx + 1] = normals[idx + 1]! + ny;
      normals[idx + 2] = normals[idx + 2]! + nz;
    }
  }
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
    normals[i] = normals[i]! / len;
    normals[i + 1] = normals[i + 1]! / len;
    normals[i + 2] = normals[i + 2]! / len;
  }
  return normals;
}

/**
 * Serializes indexed 3D triangles + smooth normals + warm bone PBR material into a valid
 * uncompressed glTF 2.0 binary `.glb` buffer (loadable directly by Three.js `GLTFLoader`).
 */
export function writeGlbFromMesh(
  name: string,
  positionsIn: readonly number[],
  indicesIn: readonly number[],
  baseColor: readonly [number, number, number, number] = [0.91, 0.87, 0.79, 1.0],
): Buffer {
  const posArr = new Float32Array(positionsIn);
  const normArr = computeSmoothNormals(posArr, indicesIn);
  const idxArr = new Uint32Array(indicesIn);

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i + 2 < posArr.length; i += 3) {
    const x = posArr[i]!,
      y = posArr[i + 1]!,
      z = posArr[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const posBytes = Buffer.from(posArr.buffer, posArr.byteOffset, posArr.byteLength);
  const normBytes = Buffer.from(normArr.buffer, normArr.byteOffset, normArr.byteLength);
  const idxBytes = Buffer.from(idxArr.buffer, idxArr.byteOffset, idxArr.byteLength);
  const binRaw = Buffer.concat([posBytes, normBytes, idxBytes]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = binPad > 0 ? Buffer.concat([binRaw, Buffer.alloc(binPad, 0)]) : binRaw;

  const vertCount = posArr.length / 3;
  const gltf = {
    asset: { version: "2.0", generator: "ModelScript OpenSim VTP-to-GLB Stage" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    materials: [
      {
        name: `${name}_BoneMat`,
        pbrMetallicRoughness: {
          baseColorFactor: [...baseColor],
          metallicFactor: 0.04,
          roughnessFactor: 0.56,
        },
        doubleSided: true,
      },
    ],
    meshes: [
      {
        name,
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length, byteLength: normBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length + normBytes.length, byteLength: idxBytes.length, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertCount,
        type: "VEC3",
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: vertCount,
        type: "VEC3",
      },
      {
        bufferView: 2,
        componentType: 5125,
        count: idxArr.length,
        type: "SCALAR",
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).size > 1024;
  } catch {
    return false;
  }
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function copyDirTree(srcDir: string, destDir: string): number {
  if (!existsSync(srcDir)) return 0;
  mkdirSync(destDir, { recursive: true });
  let count = 0;
  const manifestPath = join(srcDir, "manifest.json");
  if (existsSync(manifestPath)) {
    copyFileSync(manifestPath, join(destDir, "manifest.json"));
    count++;
  }
  for (const sub of ["opensim", "z-anatomy"]) {
    const subSrc = join(srcDir, sub);
    if (!existsSync(subSrc)) continue;
    const subDest = join(destDir, sub);
    mkdirSync(subDest, { recursive: true });
    for (const file of readdirFiles(subSrc)) {
      copyFileSync(join(subSrc, file), join(subDest, file));
      count++;
    }
  }
  return count;
}

import { readdirSync } from "node:fs";
function readdirFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => d.name);
}

export interface StageAnatomyOptions {
  readonly repoRoot?: string | undefined;
  readonly distAssetsDir?: string | undefined;
  readonly manifestOnly?: boolean | undefined;
}

export async function stageAnatomyAtlasAssets(opts?: StageAnatomyOptions): Promise<{
  readonly outDir: string;
  readonly stagedGlbs: number;
  readonly cachedGlbs: number;
}> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = opts?.repoRoot ?? resolve(scriptDir, "..");
  const outDir = join(repoRoot, "apps/docs/docs/public/assets/anatomy");
  const opensimDir = join(outDir, "opensim");
  const zAnatomyDir = join(outDir, "z-anatomy");
  mkdirSync(opensimDir, { recursive: true });
  mkdirSync(zAnatomyDir, { recursive: true });

  const manifest = {
    atlasId: "modelscript-anatomy-atlas",
    version: "2026.12",
    sources: {
      opensimSkeleton: { license: "Apache-2.0", origin: "opensim-org/opensim-models" },
      zAnatomyEcorche: { license: "CC-BY-SA-4.0", origin: "Z-Anatomy / SirwanAfifi/anatomy-atlas" },
    },
    opensimBones: OPENSIM_SKELETON_RECIPES.map((r) => ({
      bodyName: r.targetName,
      fmaId: r.fmaId,
      uri: `/assets/anatomy/opensim/${r.targetName}.glb`,
    })),
    fullBodyEcorche: {
      uri: "/assets/anatomy/z-anatomy/male.glb",
    },
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  let stagedGlbs = 0;
  let cachedGlbs = 0;

  if (!opts?.manifestOnly && process.env["OFFLINE"] !== "1") {
    for (const recipe of OPENSIM_SKELETON_RECIPES) {
      const destGlb = join(opensimDir, `${recipe.targetName}.glb`);
      if (isNonEmptyFile(destGlb)) {
        cachedGlbs++;
        continue;
      }
      const mergedPos: number[] = [];
      const mergedIdx: number[] = [];
      const files = [...recipe.vtpFiles, ...(recipe.optionalVtpFiles ?? [])];
      for (const vtpName of files) {
        const xml = await fetchText(`${OPENSIM_GEOMETRY_RAW}/${vtpName}`);
        if (!xml) continue;
        const { positions, indices } = parseAsciiVtpToThreeTriangles(xml);
        if (positions.length === 0 || indices.length === 0) continue;
        const vBase = mergedPos.length / 3;
        mergedPos.push(...positions);
        for (const idx of indices) mergedIdx.push(vBase + idx);
      }
      if (mergedPos.length > 0 && mergedIdx.length > 0) {
        const glb = writeGlbFromMesh(recipe.targetName, mergedPos, mergedIdx);
        writeFileSync(destGlb, glb);
        stagedGlbs++;
      }
    }

    const zGlbPath = join(zAnatomyDir, "male.glb");
    if (isNonEmptyFile(zGlbPath)) {
      cachedGlbs++;
    } else {
      try {
        const res = await fetch(Z_ANATOMY_MALE_GLB_URL);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 1024) {
            writeFileSync(zGlbPath, buf);
            stagedGlbs++;
          }
        }
      } catch {
        // Offline or unreachable — skip gracefully without failing docs build
      }
    }
  }

  if (opts?.distAssetsDir) {
    copyDirTree(outDir, opts.distAssetsDir);
  }

  return { outDir, stagedGlbs, cachedGlbs };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const manifestOnly = process.argv.includes("--manifest-only");
  stageAnatomyAtlasAssets({ manifestOnly })
    .then(({ outDir, stagedGlbs, cachedGlbs }) => {
      console.log(
        `[fetch-anatomy-atlas] Ready in ${outDir} (${stagedGlbs} downloaded/converted, ${cachedGlbs} cached)`,
      );
    })
    .catch((err) => {
      console.error("[fetch-anatomy-atlas] Failed:", err);
      process.exit(1);
    });
}
