// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Power Grid Scene Extractor for `@modelscript/psse`.
 *
 * Converts any PSS/E `.raw` network (with optional v34/v35 `SUBSTATION` lat/lon
 * coordinates and solved AC power-flow overlay) into procedural 3D `CadComponent[]`
 * meshes and a 3-stop camera tour for `@modelscript/cad-viewer`.
 */

import { parseRaw } from "./parser/raw-parser.js";
import { solvePowerFlow, type PowerFlowSolution } from "./solver/ac-powerflow.js";
import type { PsseCase } from "./types.js";

export interface Psse3dProceduralMesh {
  vertices: number[];
  indices: number[];
  normals: number[];
  color: [number, number, number, number];
  metallic: number;
  roughness: number;
}

export interface Psse3dComponent {
  name: string;
  shapeType: string;
  cad: {
    uri: string;
    position: [number, number, number];
    rotation: [number, number, number];
  };
  ports: never[];
  proceduralMesh: Psse3dProceduralMesh;
  defaults: Record<string, unknown>;
}

export interface Psse3dCameraTourStop {
  id: string;
  label: string;
  subtitle?: string;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number;
  easing?: "auto" | "linear" | "ease-in" | "ease-out" | "smooth";
}

export interface Psse3dCameraTour {
  id: string;
  title: string;
  sourceFormat: "psse";
  stops: Psse3dCameraTourStop[];
  loop: boolean;
}

export interface Psse3dScene {
  components: Psse3dComponent[];
  tour: Psse3dCameraTour | null;
}

function appendQuad(
  vertices: number[],
  normals: number[],
  indices: number[],
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  n: [number, number, number],
): void {
  const base = vertices.length / 3;
  vertices.push(...p0, ...p1, ...p2, ...p3);
  normals.push(...n, ...n, ...n, ...n);
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function buildBoxMesh(
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: [number, number, number, number],
  metallic = 0.25,
  roughness = 0.45,
): Psse3dProceduralMesh {
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // +Y top
  appendQuad(vertices, normals, indices, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
  // -Y bottom
  appendQuad(vertices, normals, indices, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
  // +Z front
  appendQuad(vertices, normals, indices, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
  // -Z back
  appendQuad(vertices, normals, indices, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
  // +X right
  appendQuad(vertices, normals, indices, [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
  // -X left
  appendQuad(vertices, normals, indices, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);

  return { vertices, indices, normals, color, metallic, roughness };
}

function buildBeamMesh(
  a: [number, number, number],
  b: [number, number, number],
  halfWidth: number,
  halfHeight: number,
  color: [number, number, number, number],
  metallic = 0.35,
  roughness = 0.38,
): Psse3dProceduralMesh {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-5) {
    return buildBoxMesh(a[0], a[1], a[2], halfWidth * 2, halfHeight * 2, halfWidth * 2, color, metallic, roughness);
  }
  const ux = dx / len;
  const uy = dy / len;
  const uz = dz / len;

  // Orthonormal frame (side = u x up, normal = side x u)
  let sx = -uz;
  let sy = 0;
  let sz = ux;
  const sLen = Math.hypot(sx, sy, sz);
  if (sLen < 1e-4) {
    sx = 1;
    sy = 0;
    sz = 0;
  } else {
    sx /= sLen;
    sy /= sLen;
    sz /= sLen;
  }
  const nx = sy * uz - sz * uy;
  const ny = sz * ux - sx * uz;
  const nz = sx * uy - sy * ux;

  const pt = (end: [number, number, number], sw: number, nh: number): [number, number, number] => [
    end[0] + sx * sw + nx * nh,
    end[1] + sy * sw + ny * nh,
    end[2] + sz * sw + nz * nh,
  ];

  const a0 = pt(a, -halfWidth, -halfHeight);
  const a1 = pt(a, halfWidth, -halfHeight);
  const a2 = pt(a, halfWidth, halfHeight);
  const a3 = pt(a, -halfWidth, halfHeight);

  const b0 = pt(b, -halfWidth, -halfHeight);
  const b1 = pt(b, halfWidth, -halfHeight);
  const b2 = pt(b, halfWidth, halfHeight);
  const b3 = pt(b, -halfWidth, halfHeight);

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  appendQuad(vertices, normals, indices, a3, a2, b2, b3, [nx, ny, nz]);
  appendQuad(vertices, normals, indices, a0, b0, b1, a1, [-nx, -ny, -nz]);
  appendQuad(vertices, normals, indices, a1, b1, b2, a2, [sx, sy, sz]);
  appendQuad(vertices, normals, indices, a0, a3, b3, b0, [-sx, -sy, -sz]);
  appendQuad(vertices, normals, indices, b0, b3, b2, b1, [ux, uy, uz]);
  appendQuad(vertices, normals, indices, a0, a1, a2, a3, [-ux, -uy, -uz]);

  return { vertices, indices, normals, color, metallic, roughness };
}

function kvColorRgba(baseKv: number): [number, number, number, number] {
  if (baseKv >= 345) return [0.9, 0.22, 0.21, 1]; // Red EHV 400/500 kV
  if (baseKv >= 200) return [0.98, 0.55, 0.0, 1]; // Orange 225/230 kV
  if (baseKv >= 115) return [0.12, 0.53, 0.9, 1]; // Blue 138/115 kV
  if (baseKv >= 60) return [0.26, 0.63, 0.28, 1]; // Green 69 kV
  return [0.22, 0.74, 0.97, 1]; // Cyan sub-transmission
}

function voltageHealthRgba(vm: number): [number, number, number, number] {
  if (vm < 0.95 || vm > 1.05) return [0.94, 0.27, 0.27, 1]; // Red violation
  if (vm < 0.97 || vm > 1.03) return [0.96, 0.62, 0.04, 1]; // Amber marginal
  return [0.06, 0.73, 0.51, 1]; // Emerald healthy
}

function voltageElevationY(baseKv: number): number {
  if (baseKv >= 345) return 2.5;
  if (baseKv >= 200) return 1.5;
  if (baseKv >= 115) return 0.95;
  return 0.6;
}

function computeWorldBusPositions(parsed: PsseCase): Map<number, { x: number; z: number }> {
  const positions = new Map<number, { x: number; z: number }>();
  const buses = Array.from(parsed.buses.values());
  if (buses.length === 0) return positions;

  const busGeo = new Map<number, { lat: number; lon: number; subKey: string }>();
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const sub of parsed.substations ?? []) {
    if (typeof sub.lati !== "number" || typeof sub.long !== "number" || (!sub.lati && !sub.long)) continue;
    const subKey = `${sub.lati.toFixed(5)}:${sub.long.toFixed(5)}`;
    for (const nd of sub.nodes ?? []) {
      if (nd.ibus > 0) {
        busGeo.set(nd.ibus, { lat: sub.lati, lon: sub.long, subKey });
        if (sub.lati < minLat) minLat = sub.lati;
        if (sub.lati > maxLat) maxLat = sub.lati;
        if (sub.long < minLon) minLon = sub.long;
        if (sub.long > maxLon) maxLon = sub.long;
      }
    }
  }

  if (busGeo.size > 0 && Number.isFinite(minLat) && Number.isFinite(minLon)) {
    const avgLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
    const cosLat = Math.max(0.25, Math.cos(avgLatRad));
    const spanLat = Math.max(0.01, maxLat - minLat);
    const spanLon = Math.max(0.01, maxLon - minLon);
    const worldSpanX = 32;
    const worldSpanZ = Math.min(28, Math.max(12, worldSpanX * (spanLat / (spanLon * cosLat))));

    const grouped = new Map<string, number[]>();
    const subCenter = new Map<string, { x: number; z: number }>();
    for (const [busNum, geo] of busGeo) {
      const arr = grouped.get(geo.subKey) ?? [];
      arr.push(busNum);
      grouped.set(geo.subKey, arr);
      if (!subCenter.has(geo.subKey)) {
        const x = ((geo.lon - minLon) / spanLon - 0.5) * worldSpanX;
        const z = (0.5 - (geo.lat - minLat) / spanLat) * worldSpanZ;
        subCenter.set(geo.subKey, { x, z });
      }
    }

    const subKeys = Array.from(subCenter.keys()).sort();
    const minDist = 2.0;
    for (let iter = 0; iter < 12; iter++) {
      let moved = false;
      for (let a = 0; a < subKeys.length; a++) {
        for (let b = a + 1; b < subKeys.length; b++) {
          const pA = subCenter.get(subKeys[a]!)!;
          const pB = subCenter.get(subKeys[b]!)!;
          const dx = pB.x - pA.x;
          const dz = pB.z - pA.z;
          const dist = Math.hypot(dx, dz);
          if (dist < minDist) {
            const nx = dist > 0.01 ? dx / dist : 0.7;
            const nz = dist > 0.01 ? dz / dist : 0.7;
            const push = (minDist - dist) * 0.35;
            pA.x -= nx * push;
            pA.z -= nz * push;
            pB.x += nx * push;
            pB.z += nz * push;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    for (const [subKey, group] of grouped.entries()) {
      group.sort((a, b) => (parsed.buses.get(b)?.baseKv ?? 0) - (parsed.buses.get(a)?.baseKv ?? 0) || a - b);
      const center = subCenter.get(subKey)!;
      for (let idx = 0; idx < group.length; idx++) {
        const dz = group.length > 1 ? (idx - (group.length - 1) / 2) * 1.15 : 0;
        positions.set(group[idx]!, { x: center.x, z: center.z + dz });
      }
    }
  }

  // Fallback voltage-tier grid for any buses without substation lat/lon
  const unpositioned = buses.filter((b) => !positions.has(b.i)).sort((a, b) => b.baseKv - a.baseKv || a.i - b.i);
  if (unpositioned.length > 0) {
    const cols = Math.max(2, Math.ceil(Math.sqrt(unpositioned.length)));
    const spacing = 3.6;
    const rows = Math.ceil(unpositioned.length / cols);
    for (let idx = 0; idx < unpositioned.length; idx++) {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      positions.set(unpositioned[idx]!.i, {
        x: (c - (cols - 1) / 2) * spacing,
        z: (r - (rows - 1) / 2) * spacing,
      });
    }
  }

  return positions;
}

/**
 * Extracts a procedural 3D power-grid assembly and overview camera tour from a PSS/E `.raw` document.
 */
export function extractPsse3dScene(rawText: string): Psse3dScene {
  const parsed = parseRaw(rawText);
  let pf: PowerFlowSolution | null = null;
  if (parsed.buses.size > 0 && parsed.buses.size <= 500) {
    try {
      pf = solvePowerFlow(parsed, { algorithm: "newton_raphson", maxIterations: 40 });
    } catch {
      pf = null;
    }
  }

  const busPos = computeWorldBusPositions(parsed);
  if (busPos.size === 0) {
    return { components: [], tour: null };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of busPos.values()) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  const pfBusMap = new Map<number, PowerFlowSolution["buses"][number]>();
  for (const b of pf?.buses ?? []) {
    pfBusMap.set(b.busNumber, b);
  }
  const pfBranchMap = new Map<string, PowerFlowSolution["branches"][number]>();
  for (const br of pf?.branches ?? []) {
    const ckt = (br.ckt ?? "1").trim() || "1";
    pfBranchMap.set(`${br.fromBus}_${br.toBus}_${ckt}`, br);
    pfBranchMap.set(`${br.toBus}_${br.fromBus}_${ckt}`, br);
  }

  const components: Psse3dComponent[] = [];
  const docUri = "psse://grid3d";

  // 1. Ground baseplate
  const spanX = Math.max(8, maxX - minX + 6);
  const spanZ = Math.max(8, maxZ - minZ + 6);
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  components.push({
    name: "GridBasePlate",
    shapeType: "box",
    cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
    ports: [],
    proceduralMesh: buildBoxMesh(cx, -0.09, cz, spanX, 0.14, spanZ, [0.11, 0.14, 0.2, 1], 0.1, 0.85),
    defaults: { buses: parsed.buses.size, converged: pf?.converged ?? false },
  });

  // 2. Bus substation pads & voltage-profile pillars
  for (const bus of parsed.buses.values()) {
    const p = busPos.get(bus.i);
    if (!p) continue;
    const safeName = (bus.name || `Bus${bus.i}`).trim().replace(/[^a-zA-Z0-9_-]/g, "_");
    const vm = pfBusMap.get(bus.i)?.vm ?? bus.vm ?? 1.0;
    const va = pfBusMap.get(bus.i)?.va ?? bus.va ?? 0.0;
    const padColor = kvColorRgba(bus.baseKv);
    const pillarColor = voltageHealthRgba(vm);
    const pillarH = Math.max(0.35, Math.min(4.5, 0.6 + (vm - 0.85) * 14.0));

    components.push({
      name: `Bus_${bus.i}_${safeName}`,
      shapeType: "box",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildBoxMesh(p.x, 0.08, p.z, 0.95, 0.16, 0.95, padColor, 0.35, 0.4),
      defaults: { busNumber: bus.i, baseKv: bus.baseKv, vm, va },
    });

    components.push({
      name: `Voltage_${bus.i}_${safeName}`,
      shapeType: "box",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildBoxMesh(p.x, 0.16 + pillarH / 2, p.z, 0.38, pillarH, 0.38, pillarColor, 0.2, 0.35),
      defaults: { busNumber: bus.i, vmPu: vm, vaDeg: va },
    });
  }

  // 3. Generator plant towers (height scaled by active MW)
  const genOffsetIdx = new Map<number, number>();
  for (const g of parsed.generators) {
    if (g.stat === 0) continue;
    const p = busPos.get(g.i);
    if (!p) continue;
    const idx = genOffsetIdx.get(g.i) ?? 0;
    genOffsetIdx.set(g.i, idx + 1);
    const towerH = Math.max(0.6, Math.min(4.8, 0.6 + Math.abs(g.pg) / 140));
    const gx = p.x + 0.52 + idx * 0.42;
    const gz = p.z - 0.42;
    components.push({
      name: `Gen_${g.i}_${(g.id || "1").trim()}`,
      shapeType: "box",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildBoxMesh(gx, 0.1 + towerH / 2, gz, 0.34, towerH, 0.34, [0.16, 0.85, 0.62, 1], 0.4, 0.3),
      defaults: { busNumber: g.i, pgMw: g.pg, qgMvar: g.qg },
    });
  }

  // 4. Elevated transmission lines
  const corridorCounts = new Map<string, number>();
  for (const br of parsed.branches) {
    if (br.st === 0) continue;
    const toBus = Math.abs(br.j);
    const p1 = busPos.get(br.i);
    const p2 = busPos.get(toBus);
    if (!p1 || !p2) continue;

    const busI = parsed.buses.get(br.i);
    const baseKv = busI?.baseKv ?? 230;
    const elevY = voltageElevationY(baseKv);
    const ckt = (br.ckt ?? "1").trim() || "1";
    const key = br.i < toBus ? `${br.i}_${toBus}` : `${toBus}_${br.i}`;
    const parIdx = corridorCounts.get(key) ?? 0;
    corridorCounts.set(key, parIdx + 1);

    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const len = Math.hypot(dx, dz) || 1;
    const off = (parIdx === 0 ? 0 : parIdx % 2 === 1 ? 0.18 : -0.18) * Math.ceil(parIdx / 2);
    const ox = (-dz / len) * off;
    const oz = (dx / len) * off;

    const pfBr = pfBranchMap.get(`${br.i}_${toBus}_${ckt}`);
    const loadPct = pfBr?.loadingPercent ?? 0;
    const lineColor: [number, number, number, number] =
      loadPct >= 100 ? [0.94, 0.27, 0.27, 1] : loadPct >= 80 ? [0.96, 0.62, 0.04, 1] : kvColorRgba(baseKv);

    components.push({
      name: `Line_${br.i}_${toBus}_${ckt}`,
      shapeType: "box",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildBeamMesh(
        [p1.x + ox, elevY, p1.z + oz],
        [p2.x + ox, elevY, p2.z + oz],
        baseKv >= 345 ? 0.085 : 0.06,
        baseKv >= 345 ? 0.07 : 0.05,
        lineColor,
        0.45,
        0.32,
      ),
      defaults: { fromBus: br.i, toBus, ckt, loadingPercent: loadPct },
    });
  }

  // 5. Autotransformer connectors between voltage tiers
  for (const xf of parsed.transformers) {
    if (xf.stat === 0) continue;
    const p1 = busPos.get(xf.i);
    const p2 = busPos.get(xf.j);
    if (!p1 || !p2) continue;
    const y1 = voltageElevationY(parsed.buses.get(xf.i)?.baseKv ?? 400);
    const y2 = voltageElevationY(parsed.buses.get(xf.j)?.baseKv ?? 230);
    const ckt = (xf.ckt ?? "1").trim() || "1";
    components.push({
      name: `Xfmr_${xf.i}_${xf.j}_${ckt}`,
      shapeType: "box",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildBeamMesh([p1.x, y1, p1.z], [p2.x, y2, p2.z], 0.11, 0.11, [0.75, 0.45, 0.98, 1], 0.5, 0.3),
      defaults: { fromBus: xf.i, toBus: xf.j, ckt },
    });
  }

  const radius = Math.max(spanX, spanZ) * 0.72;
  const tour: Psse3dCameraTour = {
    id: `psse:${parsed.buses.size}:${parsed.branches.length}`,
    title: parsed.title1?.trim() || "PSS/E 3D Grid Topology",
    sourceFormat: "psse",
    loop: true,
    stops: [
      {
        id: "psse-overview",
        label: "Network Overview",
        subtitle: `${parsed.buses.size} buses · ${parsed.branches.length} lines`,
        position: [cx, radius * 0.65, cz + radius * 0.95],
        target: [cx, 1.0, cz],
        durationSec: 2.2,
        holdSec: 1.5,
        easing: "smooth",
      },
      {
        id: "psse-east-sweep",
        label: "East–West Corridor",
        subtitle: "Voltage profile pillars & elevated kV tiers",
        position: [cx + radius * 0.85, radius * 0.42, cz + radius * 0.55],
        target: [cx, 1.1, cz],
        durationSec: 2.6,
        holdSec: 1.2,
        easing: "smooth",
      },
      {
        id: "psse-west-sweep",
        label: "North–South Spine",
        subtitle: "Generation towers & transformer links",
        position: [cx - radius * 0.8, radius * 0.48, cz - radius * 0.6],
        target: [cx, 1.1, cz],
        durationSec: 2.6,
        holdSec: 1.2,
        easing: "smooth",
      },
    ],
  };

  return { components, tour };
}
