// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Power Grid Scene Extractor for `@modelscript/psse`.
 *
 * Converts any PSS/E `.raw` network (with optional v34/v35 `SUBSTATION` lat/lon
 * coordinates and solved AC power-flow overlay) into SOTA procedural 3D `CadComponent[]`
 * meshes (IDW voltage-contour terrain, catenary conductors, differentiated plant silhouettes,
 * dual-bushing transformers, and floating hub callout metadata) and a 3-stop camera tour
 * for `@modelscript/cad-viewer`.
 */

import {
  buildCatenaryTubeMesh,
  buildGeneratorSilhouetteMesh,
  buildLoadPyramidMesh,
  buildRingPadMesh,
  buildTransformerBlockMesh,
  buildTransmissionTowerMesh,
  buildVoltageGaugeMesh,
  buildVoltageTerrainMesh,
  classifyPsse3dGenKind,
  type Psse3dProceduralMesh,
  type PsseTerrainBusPoint,
  type PsseTerrainGeoContext,
} from "./cad-primitives.js";
import { parseRaw } from "./parser/raw-parser.js";
import { solvePowerFlow, type PowerFlowSolution } from "./solver/ac-powerflow.js";
import type { PsseCase } from "./types.js";

export type { Psse3dProceduralMesh };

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

function voltageElevationY(baseKv: number, sceneScale = 1): number {
  const vs = Math.max(0.48, Math.min(1.22, sceneScale));
  if (baseKv >= 345) return 2.4 * vs;
  if (baseKv >= 200) return 1.5 * vs;
  if (baseKv >= 115) return 0.95 * vs;
  return 0.62 * vs;
}

function voltageGaugeHeight(vm: number): number {
  return Math.max(0.35, Math.min(4.5, 0.6 + (vm - 0.85) * 14.0));
}

function clampVal(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes the largest clean visual scale factor per bus relative to overall map span,
 * nearest-neighbor spacing, local bus density, and attached equipment count.
 */
export function computeAdaptiveGridLayoutScales(
  busPos: ReadonlyMap<number, { x: number; z: number }>,
  equipmentCounts: ReadonlyMap<number, number>,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
): { busScale: Map<number, number>; sceneScale: number } {
  const busIds = Array.from(busPos.keys());
  const busScale = new Map<number, number>();
  if (busIds.length === 0) {
    return { busScale, sceneScale: 1.0 };
  }

  const mapSpan = Math.max(6, bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ);
  const sMax = clampVal(0.055 * mapSpan, 0.48, 1.15);
  const sMin = clampVal(0.016 * mapSpan, 0.2, 0.42);
  const neighborRadius = 2.5 * sMax;

  const rawMap = new Map<number, number>();
  const neighborLists = new Map<number, number[]>();

  for (const idA of busIds) {
    const pA = busPos.get(idA)!;
    let d1 = Infinity;
    let kR = 0;
    const nbrs: number[] = [];

    for (const idB of busIds) {
      if (idA === idB) continue;
      const pB = busPos.get(idB)!;
      const dist = Math.hypot(pB.x - pA.x, pB.z - pA.z);
      if (dist < d1) d1 = dist;
      if (dist <= neighborRadius) {
        kR++;
        nbrs.push(idB);
      }
    }

    if (!Number.isFinite(d1)) d1 = mapSpan;
    const eqCount = Math.max(1, equipmentCounts.get(idA) ?? 1);
    const rClear = (0.44 * d1) / Math.sqrt(1 + 0.35 * (eqCount - 1));
    const sRaw = Math.min(sMax, rClear) / (1 + 0.08 * Math.max(0, kR - 2));
    rawMap.set(idA, clampVal(sRaw, sMin, sMax));
    neighborLists.set(idA, nbrs);
  }

  const sortedRaw = Array.from(rawMap.values()).sort((a, b) => a - b);
  const p20Idx = Math.min(sortedRaw.length - 1, Math.floor(sortedRaw.length * 0.2));
  const sceneScale = clampVal(sortedRaw[p20Idx] ?? sMax, sMin, sMax);
  const loBound = Math.max(sMin, 0.8 * sceneScale);
  const hiBound = Math.min(sMax, 1.25 * sceneScale);

  for (const id of busIds) {
    const ownRaw = rawMap.get(id) ?? sceneScale;
    const nbrs = neighborLists.get(id) ?? [];
    let sum = ownRaw;
    for (const nb of nbrs) {
      sum += rawMap.get(nb) ?? sceneScale;
    }
    const avgNbr = sum / (1 + nbrs.length);
    const blended = 0.65 * ownRaw + 0.35 * avgNbr;
    busScale.set(id, clampVal(blended, loBound, hiBound));
  }

  return { busScale, sceneScale };
}

/**
 * Selects up to `count` azimuth angles around a substation falling inside the widest open
 * angular sectors away from outgoing line/transformer azimuths.
 */
export function pickFreeSectorAngles(occupiedAngles: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  const twoPi = Math.PI * 2;
  if (occupiedAngles.length === 0) {
    return Array.from({ length: count }, (_, idx) => -Math.PI / 4 + (idx * twoPi) / Math.max(4, count));
  }

  const sorted = occupiedAngles.map((a) => ((a % twoPi) + twoPi) % twoPi).sort((a, b) => a - b);

  const gaps: Array<{ start: number; width: number }> = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!;
    const end = i + 1 < sorted.length ? sorted[i + 1]! : sorted[0]! + twoPi;
    const width = Math.max(0.05, end - start);
    gaps.push({ start, width });
  }

  const slotCounts = gaps.map(() => 0);
  for (let s = 0; s < count; s++) {
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < gaps.length; i++) {
      const score = gaps[i]!.width / (slotCounts[i]! + 1);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    slotCounts[bestIdx]!++;
  }

  const result: number[] = [];
  for (let i = 0; i < gaps.length; i++) {
    const slots = slotCounts[i]!;
    if (slots === 0) continue;
    const g = gaps[i]!;
    for (let k = 1; k <= slots; k++) {
      result.push((g.start + (g.width * k) / (slots + 1)) % twoPi);
    }
  }
  return result.slice(0, count);
}

function computeWorldBusPositions(parsed: PsseCase): {
  positions: Map<number, { x: number; z: number }>;
  geoContext: PsseTerrainGeoContext | null;
} {
  const positions = new Map<number, { x: number; z: number }>();
  const buses = Array.from(parsed.buses.values());
  if (buses.length === 0) return { positions, geoContext: null };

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

  let geoContext: PsseTerrainGeoContext | null = null;
  if (busGeo.size > 0 && Number.isFinite(minLat) && Number.isFinite(minLon)) {
    const avgLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
    const cosLat = Math.max(0.25, Math.cos(avgLatRad));
    const spanLat = Math.max(0.01, maxLat - minLat);
    const spanLon = Math.max(0.01, maxLon - minLon);
    const worldSpanX = 32;
    const worldSpanZ = Math.min(28, Math.max(12, worldSpanX * (spanLat / (spanLon * cosLat))));

    const projectLonLat = (lon: number, lat: number) => ({
      x: ((lon - minLon) / spanLon - 0.5) * worldSpanX,
      z: (0.5 - (lat - minLat) / spanLat) * worldSpanZ,
    });
    geoContext = { minLon, maxLon, minLat, maxLat, projectLonLat };

    const grouped = new Map<string, number[]>();
    const subCenter = new Map<string, { x: number; z: number }>();
    for (const [busNum, geo] of busGeo) {
      const arr = grouped.get(geo.subKey) ?? [];
      arr.push(busNum);
      grouped.set(geo.subKey, arr);
      if (!subCenter.has(geo.subKey)) {
        subCenter.set(geo.subKey, projectLonLat(geo.lon, geo.lat));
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

  return { positions, geoContext };
}

/**
 * Extracts a SOTA procedural 3D power-grid assembly and overview camera tour from a PSS/E `.raw` document.
 */
export function extractPsse3dScene(rawText: string): Psse3dScene {
  const parsed = parseRaw(rawText);
  let pf: PowerFlowSolution | null = null;
  if (parsed.buses.size > 0 && parsed.buses.size <= 500) {
    try {
      pf = solvePowerFlow(parsed, { algorithm: "newton_raphson", adjustTaps: true, adjustSwitchedShunts: true });
    } catch {
      pf = null;
    }
  }

  const { positions: busPos, geoContext } = computeWorldBusPositions(parsed);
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
    pfBranchMap.set(`${br.toBus}_${br.fromBus}_${ckt}`, {
      ...br,
      fromBus: br.toBus,
      toBus: br.fromBus,
      pFromMw: br.pToMw,
      qFromMvar: br.qToMvar,
      pToMw: br.pFromMw,
      qToMvar: br.qFromMvar,
    });
  }

  const genMwByBus = new Map<number, number>();
  for (const g of parsed.generators) {
    if (g.stat === 0) continue;
    genMwByBus.set(g.i, (genMwByBus.get(g.i) ?? 0) + Math.abs(g.pg));
  }
  const loadMwByBus = new Map<number, number>();
  for (const l of parsed.loads) {
    if (l.status === 0) continue;
    loadMwByBus.set(l.i, (loadMwByBus.get(l.i) ?? 0) + Math.abs(l.pl));
  }

  // Select up to 5 geographically spaced major hub buses for crisp 3D <Html> callout badges
  const hubCandidates = Array.from(parsed.buses.values())
    .map((bus) => {
      const p = busPos.get(bus.i);
      if (!p) return null;
      const genMw = genMwByBus.get(bus.i) ?? 0;
      const loadMw = loadMwByBus.get(bus.i) ?? 0;
      const typeBoost = bus.ide === 3 ? 800 : bus.ide === 2 ? 300 : 0;
      const score = bus.baseKv * 2 + genMw + loadMw + typeBoost;
      return { bus, p, score };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.score - a.score);

  const selectedHubBuses = new Set<number>();
  const selectedHubCoords: Array<{ x: number; z: number }> = [];
  for (const cand of hubCandidates) {
    if (selectedHubBuses.size >= 5) break;
    const tooClose = selectedHubCoords.some((c) => Math.hypot(c.x - cand.p.x, c.z - cand.p.z) < 7.2);
    if (tooClose) continue;
    selectedHubBuses.add(cand.bus.i);
    selectedHubCoords.push(cand.p);
  }

  const components: Psse3dComponent[] = [];
  const docUri = "psse://grid3d";

  // 1. Subdivided vertex-colored IDW voltage-contour terrain (+ border & Euphrates trace)
  const terrainBusPoints: PsseTerrainBusPoint[] = [];
  for (const bus of parsed.buses.values()) {
    const p = busPos.get(bus.i);
    if (!p) continue;
    const vm = pfBusMap.get(bus.i)?.vm ?? bus.vm ?? 1.0;
    terrainBusPoints.push({ x: p.x, z: p.z, vm });
  }
  const terrainParts = buildVoltageTerrainMesh(terrainBusPoints, { minX, maxX, minZ, maxZ }, geoContext);
  components.push({
    name: "GridTerrain",
    shapeType: "terrain",
    cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
    ports: [],
    proceduralMesh: terrainParts.terrain,
    defaults: { buses: parsed.buses.size, converged: pf?.converged ?? false },
  });
  if (terrainParts.border) {
    components.push({
      name: "GridBorder",
      shapeType: "polyline",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: terrainParts.border,
      defaults: { role: "border" },
    });
  }
  if (terrainParts.river) {
    components.push({
      name: "GridRiver",
      shapeType: "polyline",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: terrainParts.river,
      defaults: { role: "waterway", name: "Euphrates" },
    });
  }

  // Compute local density + equipment-aware scales and occupied line azimuths per bus
  const equipmentCounts = new Map<number, number>();
  const branchAnglesByBus = new Map<number, number[]>();
  const addEquip = (busId: number) => {
    equipmentCounts.set(busId, (equipmentCounts.get(busId) ?? 1) + 1);
  };
  const addBranchAngle = (fromId: number, toId: number) => {
    const p1 = busPos.get(fromId);
    const p2 = busPos.get(toId);
    if (!p1 || !p2) return;
    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    if (Math.hypot(dx, dz) < 1e-4) return;
    const a1 = branchAnglesByBus.get(fromId) ?? [];
    a1.push(Math.atan2(dz, dx));
    branchAnglesByBus.set(fromId, a1);
    const a2 = branchAnglesByBus.get(toId) ?? [];
    a2.push(Math.atan2(-dz, -dx));
    branchAnglesByBus.set(toId, a2);
  };

  for (const g of parsed.generators) {
    if (g.stat !== 0) addEquip(g.i);
  }
  for (const l of parsed.loads) {
    if (l.status !== 0 && Math.abs(l.pl) >= 20) addEquip(l.i);
  }
  for (const xf of parsed.transformers) {
    if (xf.stat !== 0) {
      addEquip(xf.i);
      addEquip(xf.j);
      addBranchAngle(xf.i, xf.j);
    }
  }
  for (const br of parsed.branches) {
    if (br.st !== 0) {
      addBranchAngle(br.i, Math.abs(br.j));
    }
  }

  const { busScale, sceneScale } = computeAdaptiveGridLayoutScales(busPos, equipmentCounts, {
    minX,
    maxX,
    minZ,
    maxZ,
  });

  // 2. Realistic H-frame Substation Switchyards & Slim Corner Voltage-Profile Gauges
  const nominalGaugeScale = 0.55 + 0.45 * sceneScale;
  const nominalY = 0.19 + voltageGaugeHeight(1.0) * nominalGaugeScale;
  for (const bus of parsed.buses.values()) {
    const p = busPos.get(bus.i);
    if (!p) continue;
    const s = busScale.get(bus.i) ?? sceneScale;
    const rawName = (bus.name || `Bus ${bus.i}`).trim();
    const safeName = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
    const vm = pfBusMap.get(bus.i)?.vm ?? bus.vm ?? 1.0;
    const va = pfBusMap.get(bus.i)?.va ?? bus.va ?? 0.0;
    const padColor = kvColorRgba(bus.baseKv);
    const pillarColor = voltageHealthRgba(vm);
    const pillarH = voltageGaugeHeight(vm) * (0.55 + 0.45 * s);
    const isHubLabel = selectedHubBuses.has(bus.i);

    components.push({
      name: `Bus_${bus.i}_${safeName}`,
      shapeType: "substation",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildRingPadMesh(p.x, 0.075, p.z, s * 0.58, padColor),
      defaults: {
        busNumber: bus.i,
        displayName: rawName,
        baseKv: bus.baseKv,
        vm,
        va,
        busScale: s,
        ...(isHubLabel
          ? {
              isHubLabel: true,
              labelPos: [
                p.x,
                Math.max(voltageElevationY(bus.baseKv, sceneScale), 0.19 + pillarH) + 0.42 * s + 0.18,
                p.z,
              ],
            }
          : {}),
      },
    });

    components.push({
      name: `Voltage_${bus.i}_${safeName}`,
      shapeType: "cylinder",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildVoltageGaugeMesh(p.x + s * 0.52, 0.19, p.z + s * 0.36, pillarH, nominalY, pillarColor, s),
      defaults: { busNumber: bus.i, vmPu: vm, vaDeg: va },
    });
  }

  // 3 & 4. Group active Generators and Major Load Bays per bus and place cleanly in free angular sectors
  const activeGensByBus = new Map<number, typeof parsed.generators>();
  for (const g of parsed.generators) {
    if (g.stat === 0) continue;
    const arr = activeGensByBus.get(g.i) ?? [];
    arr.push(g);
    activeGensByBus.set(g.i, arr);
  }
  const activeLoadsByBus = new Map<number, typeof parsed.loads>();
  for (const l of parsed.loads) {
    if (l.status === 0 || Math.abs(l.pl) < 20) continue;
    const arr = activeLoadsByBus.get(l.i) ?? [];
    arr.push(l);
    activeLoadsByBus.set(l.i, arr);
  }

  for (const bus of parsed.buses.values()) {
    const p = busPos.get(bus.i);
    if (!p) continue;
    const s = busScale.get(bus.i) ?? sceneScale;
    const gens = activeGensByBus.get(bus.i) ?? [];
    const loads = activeLoadsByBus.get(bus.i) ?? [];
    const totalUnits = gens.length + loads.length;
    if (totalUnits === 0) continue;

    const angles = pickFreeSectorAngles(branchAnglesByBus.get(bus.i) ?? [], totalUnits);
    const busName = bus.name;
    let slot = 0;

    for (let gi = 0; gi < gens.length; gi++) {
      const g = gens[gi]!;
      const ang = angles[slot] ?? -Math.PI / 4 + slot * 0.9;
      slot++;
      const dist = s * (1.28 + Math.floor(gi / 2) * 0.52);
      const gx = p.x + Math.cos(ang) * dist;
      const gz = p.z + Math.sin(ang) * dist;
      const genKind = classifyPsse3dGenKind(busName, g.id, g.pg);
      components.push({
        name: `Gen_${g.i}_${(g.id || "1").trim()}`,
        shapeType: `generator_${genKind}`,
        cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
        ports: [],
        proceduralMesh: buildGeneratorSilhouetteMesh(genKind, gx, gz, g.pg, s * 0.95),
        defaults: { busNumber: g.i, genKind, pgMw: g.pg, qgMvar: g.qg },
      });
    }

    for (let li = 0; li < loads.length; li++) {
      const l = loads[li]!;
      const ang = angles[slot] ?? Math.PI * 0.75 + slot * 0.9;
      slot++;
      const dist = s * (1.2 + Math.floor(li / 2) * 0.46);
      const lx = p.x + Math.cos(ang) * dist;
      const lz = p.z + Math.sin(ang) * dist;
      components.push({
        name: `Load_${l.i}_${(l.id || "1").trim()}`,
        shapeType: "load",
        cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
        ports: [],
        proceduralMesh: buildLoadPyramidMesh(lx, lz, l.pl, s * 0.9),
        defaults: { busNumber: l.i, plMw: l.pl, qlMvar: l.ql },
      });
    }
  }

  // 5. Elevated Catenary Transmission Lines + GPU-Instanced Lattice Transmission Towers
  const tower400Template = buildTransmissionTowerMesh(voltageElevationY(400, sceneScale), true);
  const tower230Template = buildTransmissionTowerMesh(voltageElevationY(230, sceneScale), false);
  const beadRadius = Math.max(0.045, Math.min(0.095, sceneScale * 0.105));
  const corridorCounts = new Map<string, number>();

  for (const br of parsed.branches) {
    if (br.st === 0) continue;
    const toBus = Math.abs(br.j);
    const p1 = busPos.get(br.i);
    const p2 = busPos.get(toBus);
    if (!p1 || !p2) continue;

    const busI = parsed.buses.get(br.i);
    const baseKv = busI?.baseKv ?? 230;
    const elevY = voltageElevationY(baseKv, sceneScale);
    const ckt = (br.ckt ?? "1").trim() || "1";
    const key = br.i < toBus ? `${br.i}_${toBus}` : `${toBus}_${br.i}`;
    const parIdx = corridorCounts.get(key) ?? 0;
    corridorCounts.set(key, parIdx + 1);

    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const len = Math.hypot(dx, dz) || 1;
    const off =
      (parIdx === 0 ? 0 : parIdx % 2 === 1 ? 0.16 : -0.16) * Math.ceil(parIdx / 2) * Math.max(0.65, sceneScale);
    const ox = (-dz / len) * off;
    const oz = (dx / len) * off;

    const pfBr = pfBranchMap.get(`${br.i}_${toBus}_${ckt}`);
    const loadPct = pfBr?.loadingPercent ?? 0;
    const pFromMw = pfBr?.pFromMw ?? 0;
    const lineColor: [number, number, number, number] =
      loadPct >= 100 ? [0.94, 0.27, 0.27, 1] : loadPct >= 80 ? [0.96, 0.62, 0.04, 1] : kvColorRgba(baseKv);

    const startPt: [number, number, number] = [p1.x + ox, elevY, p1.z + oz];
    const endPt: [number, number, number] = [p2.x + ox, elevY, p2.z + oz];
    const sag = Math.min(0.36 * Math.max(0.65, sceneScale), len * 0.036);
    const tubeRadius = (baseKv >= 345 ? 0.054 : 0.038) * Math.max(0.58, sceneScale);

    components.push({
      name: `Line_${br.i}_${toBus}_${ckt}`,
      shapeType: "catenary",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildCatenaryTubeMesh(startPt, endPt, sag, tubeRadius, 10, lineColor),
      defaults: {
        fromBus: br.i,
        toBus,
        ckt,
        loadingPercent: loadPct,
        pFromMw,
        p1: startPt,
        p2: endPt,
        sag,
        beadRadius,
      },
    });

    // Place lattice pylons along primary circuit corridors so parallel lines share tower right-of-way cleanly
    if (parIdx === 0 && len > 3.8 * Math.max(0.55, sceneScale)) {
      const fracs = len > 8.2 * Math.max(0.55, sceneScale) ? [0.34, 0.66] : [0.5];
      const yawDeg = (Math.atan2(dx, dz) * 180) / Math.PI;
      const is400 = baseKv >= 345;
      const towerTemplate = is400 ? tower400Template : tower230Template;
      for (let ti = 0; ti < fracs.length; ti++) {
        const f = fracs[ti]!;
        const tx = p1.x + dx * f + ox;
        const tz = p1.z + dz * f + oz;
        components.push({
          name: `Tower_${br.i}_${toBus}_${ti + 1}`,
          shapeType: "lattice_tower",
          cad: { uri: docUri, position: [tx, 0, tz], rotation: [0, yawDeg, 0] },
          ports: [],
          proceduralMesh: towerTemplate,
          defaults: { fromBus: br.i, toBus, baseKv },
        });
      }
    }
  }

  // 6. Concrete-Bunded Autotransformer Substations bridging voltage tiers
  for (const xf of parsed.transformers) {
    if (xf.stat === 0) continue;
    const p1 = busPos.get(xf.i);
    const p2 = busPos.get(xf.j);
    if (!p1 || !p2) continue;
    const kv1 = parsed.buses.get(xf.i)?.baseKv ?? 400;
    const kv2 = parsed.buses.get(xf.j)?.baseKv ?? 230;
    const y1 = voltageElevationY(kv1, sceneScale);
    const y2 = voltageElevationY(kv2, sceneScale);
    const c1 = kvColorRgba(kv1);
    const c2 = kvColorRgba(kv2);
    const sAvg = ((busScale.get(xf.i) ?? sceneScale) + (busScale.get(xf.j) ?? sceneScale)) / 2;
    const ckt = (xf.ckt ?? "1").trim() || "1";
    components.push({
      name: `Xfmr_${xf.i}_${xf.j}_${ckt}`,
      shapeType: "transformer",
      cad: { uri: docUri, position: [0, 0, 0], rotation: [0, 0, 0] },
      ports: [],
      proceduralMesh: buildTransformerBlockMesh(
        [p1.x, p1.z],
        y1,
        [p2.x, p2.z],
        y2,
        [c1[0], c1[1], c1[2]],
        [c2[0], c2[1], c2[2]],
        sAvg,
      ),
      defaults: { fromBus: xf.i, toBus: xf.j, ckt },
    });
  }

  const spanX = Math.max(8, maxX - minX + 6);
  const spanZ = Math.max(8, maxZ - minZ + 6);
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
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
        subtitle: "Voltage profile gauges & catenary kV tiers",
        position: [cx + radius * 0.85, radius * 0.42, cz + radius * 0.55],
        target: [cx, 1.1, cz],
        durationSec: 2.6,
        holdSec: 1.2,
        easing: "smooth",
      },
      {
        id: "psse-west-sweep",
        label: "North–South Spine",
        subtitle: "Generation silhouettes & transformer substations",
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
