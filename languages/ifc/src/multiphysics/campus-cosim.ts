// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Campus Utility Co-Simulation Network Extractor.
 *
 * Synthesizes coupled multi-domain campus utility models directly from an IFC document:
 * - **EPANET** (`.inp` hydraulic water network from pipes, fittings, and ports)
 * - **OpenDSS** (`.dss` electrical distribution circuit from electrical equipment & space load density)
 * - **SWMM** (`.inp` stormwater runoff subcatchments from `IFCSITE` & roof `IFCSLAB` footprints)
 * - **SSP** (`SystemStructureDescription` XML coupling IFC thermal zones, EPANET, OpenDSS, and SWMM FMUs)
 */

import { compileIfcToMeshes } from "@modelscript/cad/ifc-compiler";
import { extractParamString } from "../ifc-utils.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcSerializedMesh } from "../types.js";

/** EPANET water distribution synthesis output. */
export interface EpanetNetworkExport {
  inp: string;
  reservoirCount: number;
  junctionCount: number;
  pipeCount: number;
  totalDemandLps: number;
}

/** OpenDSS electrical distribution synthesis output. */
export interface OpenDssNetworkExport {
  dss: string;
  circuitName: string;
  lineCount: number;
  loadCount: number;
  totalKw: number;
  totalKva: number;
}

/** EPA SWMM stormwater runoff synthesis output. */
export interface SwmmNetworkExport {
  inp: string;
  subcatchmentCount: number;
  totalAreaHa: number;
  roofAreaM2: number;
  siteAreaM2: number;
  weightedImpervPct: number;
}

/** FMI/SSP `SystemStructureDescription` XML output. */
export interface SspCosimExport {
  xml: string;
  componentCount: number;
  connectionCount: number;
}

/** Combined campus utility co-simulation bundle returned by {@link extractCampusUtilityNetworks}. */
export interface IfcCampusCosimResult {
  projectName: string;
  epanet: EpanetNetworkExport;
  opendss: OpenDssNetworkExport;
  swmm: SwmmNetworkExport;
  ssp: SspCosimExport;
}

interface SpaceSummary {
  id: number;
  name: string;
  areaM2: number;
  volumeM3: number;
  centroid: [number, number, number];
}

function sanitizeId(raw: string, fallback: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95;
    out += ok ? raw[i]! : "_";
  }
  return out.length > 0 ? out : fallback;
}

function escapeXmlAttr(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function getQuantityNumber(index: IfcDocumentIndex, entityId: number, qName: string): number | undefined {
  for (const qto of index.quantitiesByElementId.get(entityId) ?? []) {
    const q = qto.quantities[qName];
    if (q && Number.isFinite(q.value)) return q.value;
  }
  return undefined;
}

function getPropertyNumber(index: IfcDocumentIndex, entityId: number, propName: string): number | undefined {
  for (const pset of index.propertySetsByElementId.get(entityId) ?? []) {
    const prop = pset.properties[propName];
    if (prop && typeof prop.value === "number" && Number.isFinite(prop.value)) return prop.value;
  }
  return undefined;
}

function meshCentroid(
  mesh: IfcSerializedMesh | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  if (!mesh) return fallback;
  return [
    0.5 * (mesh.aabb.min[0] + mesh.aabb.max[0]),
    0.5 * (mesh.aabb.min[1] + mesh.aabb.max[1]),
    0.5 * (mesh.aabb.min[2] + mesh.aabb.max[2]),
  ];
}

function buildSpaceSummaries(index: IfcDocumentIndex, meshById: Map<number, IfcSerializedMesh>): SpaceSummary[] {
  const out: SpaceSummary[] = [];
  for (const sp of index.entitiesByType.get("IFCSPACE") ?? []) {
    const mesh = meshById.get(sp.id);
    const name = extractParamString(sp.args[2]) ?? sp.rawId;
    const qArea = getQuantityNumber(index, sp.id, "NetFloorArea") ?? getQuantityNumber(index, sp.id, "GrossFloorArea");
    const qVol = getQuantityNumber(index, sp.id, "GrossVolume") ?? getQuantityNumber(index, sp.id, "NetVolume");
    const areaM2 =
      qArea ??
      (mesh ? Math.max((mesh.aabb.max[0] - mesh.aabb.min[0]) * (mesh.aabb.max[1] - mesh.aabb.min[1]), 1.0) : 25.0);
    const volumeM3 =
      qVol ??
      (mesh
        ? Math.max(
            (mesh.aabb.max[0] - mesh.aabb.min[0]) *
              (mesh.aabb.max[1] - mesh.aabb.min[1]) *
              (mesh.aabb.max[2] - mesh.aabb.min[2]),
            3.0,
          )
        : areaM2 * 3.0);
    out.push({
      id: sp.id,
      name,
      areaM2,
      volumeM3,
      centroid: meshCentroid(mesh, [out.length * 5, 0, 0]),
    });
  }
  return out;
}

function isWaterOrPipePort(index: IfcDocumentIndex, portId: number): boolean {
  const port = index.entitiesById.get(portId);
  if (!port) return false;
  const sysType = (extractParamString(port.args[8]) ?? "").toUpperCase();
  const portName = (extractParamString(port.args[2]) ?? "").toLowerCase();
  if (sysType === "AIRCONDITIONING" || portName.includes("duct")) return false;
  if (
    sysType.includes("WATER") ||
    sysType.includes("PLUMBING") ||
    sysType.includes("HEATING") ||
    sysType.includes("COOLING") ||
    sysType.includes("FIRE") ||
    portName.includes("pipe") ||
    portName.includes("water")
  ) {
    return true;
  }
  return false;
}

function synthesizeEpanet(
  index: IfcDocumentIndex,
  meshById: Map<number, IfcSerializedMesh>,
  spaces: readonly SpaceSummary[],
  projectName: string,
): EpanetNetworkExport {
  const pipeEntities = index.entitiesByType.get("IFCPIPESEGMENT") ?? [];
  const fittingEntities = index.entitiesByType.get("IFCPIPEFITTING") ?? [];
  const tankEntities = index.entitiesByType.get("IFCTANK") ?? [];
  const sanitaryEntities = index.entitiesByType.get("IFCSANITARYTERMINAL") ?? [];
  const valveEntities = index.entitiesByType.get("IFCVALVE") ?? [];
  const pumpEntities = index.entitiesByType.get("IFCPUMP") ?? [];

  interface JunctionRow {
    id: string;
    elev: number;
    demandLps: number;
    x: number;
    y: number;
  }
  interface ReservoirRow {
    id: string;
    head: number;
    x: number;
    y: number;
  }
  interface PipeRow {
    id: string;
    node1: string;
    node2: string;
    lengthM: number;
    diameterMm: number;
    roughness: number;
  }

  const junctions: JunctionRow[] = [];
  const reservoirs: ReservoirRow[] = [];
  const pipes: PipeRow[] = [];
  const junctionByEntityId = new Map<number, string>();

  // Reservoirs from IFCTANK or campus supply main
  if (tankEntities.length > 0) {
    for (const tk of tankEntities) {
      const m = meshById.get(tk.id);
      const [x, y, z] = meshCentroid(m, [0, 0, 20]);
      const id = sanitizeId(`RES_${extractParamString(tk.args[2]) ?? tk.id}`, `RES_${tk.id}`);
      reservoirs.push({ id, head: Math.max(25, z + 20), x, y });
      junctionByEntityId.set(tk.id, id);
    }
  } else {
    reservoirs.push({ id: "RES_CAMPUS_MAIN", head: 40.0, x: -5.0, y: 0.0 });
  }

  // Junctions from fittings, valves, pumps, sanitary terminals
  for (const ent of [...fittingEntities, ...valveEntities, ...pumpEntities, ...sanitaryEntities]) {
    const m = meshById.get(ent.id);
    const [x, y, z] = meshCentroid(m, [junctions.length * 3, 0, 0]);
    const id = sanitizeId(`J_${extractParamString(ent.args[2]) ?? ent.id}_${ent.id}`, `J_${ent.id}`);
    const isTerminal = ent.type === "IFCSANITARYTERMINAL";
    const demandLps = isTerminal ? 0.15 : 0.02;
    junctions.push({ id, elev: z, demandLps, x, y });
    junctionByEntityId.set(ent.id, id);
  }

  // Extract explicit pipe segments and port connections
  const pipeConnectedPairs = new Set<string>();
  for (const conn of index.portConnections) {
    if (
      conn.relatingElementId === undefined ||
      conn.relatedElementId === undefined ||
      (!isWaterOrPipePort(index, conn.relatingPortId) &&
        !junctionByEntityId.has(conn.relatingElementId) &&
        !junctionByEntityId.has(conn.relatedElementId) &&
        !pipeEntities.some((p) => p.id === conn.relatingElementId || p.id === conn.relatedElementId))
    ) {
      continue;
    }

    const ensureNodeForElement = (elemId: number): string => {
      const existing = junctionByEntityId.get(elemId);
      if (existing) return existing;
      const ent = index.entitiesById.get(elemId);
      const m = meshById.get(elemId);
      const [x, y, z] = meshCentroid(m, [junctions.length * 3, 2, 0]);
      const id = sanitizeId(`J_${ent ? (extractParamString(ent.args[2]) ?? elemId) : elemId}_${elemId}`, `J_${elemId}`);
      junctions.push({ id, elev: z, demandLps: 0.05, x, y });
      junctionByEntityId.set(elemId, id);
      return id;
    };

    const n1 = ensureNodeForElement(conn.relatingElementId);
    const n2 = ensureNodeForElement(conn.relatedElementId);
    if (n1 !== n2) {
      const key = `${n1}->${n2}`;
      if (!pipeConnectedPairs.has(key)) {
        pipeConnectedPairs.add(key);
        const elemEnt =
          pipeEntities.find((p) => p.id === conn.relatingElementId || p.id === conn.relatedElementId) ??
          index.entitiesById.get(conn.relatingElementId);
        const m = elemEnt ? meshById.get(elemEnt.id) : undefined;
        const lengthM = m
          ? Math.max(
              1.0,
              Math.hypot(m.aabb.max[0] - m.aabb.min[0], m.aabb.max[1] - m.aabb.min[1], m.aabb.max[2] - m.aabb.min[2]),
            )
          : 5.0;
        const diamMm = getPropertyNumber(index, elemEnt?.id ?? -1, "NominalDiameter") ?? 100;
        pipes.push({
          id: sanitizeId(`P_${pipes.length + 1}`, `P_${pipes.length + 1}`),
          node1: n1,
          node2: n2,
          lengthM,
          diameterMm: Math.max(15, diamMm),
          roughness: 130,
        });
      }
    }
  }

  // Emit each IFCPIPESEGMENT not already represented via portConnections
  for (const pipeEnt of pipeEntities) {
    const m = meshById.get(pipeEnt.id);
    const pName = extractParamString(pipeEnt.args[2]) ?? `${pipeEnt.id}`;
    const minPt = m ? m.aabb.min : ([0, 0, 0] as [number, number, number]);
    const maxPt = m ? m.aabb.max : ([5, 0.1, 0.1] as [number, number, number]);
    const dx = maxPt[0] - minPt[0];
    const dy = maxPt[1] - minPt[1];
    const dz = maxPt[2] - minPt[2];
    const lengthM = Math.max(0.5, Math.max(dx, dy, dz));
    const minorDims = [dx, dy, dz].sort((a, b) => a - b);
    const diameterMm =
      getPropertyNumber(index, pipeEnt.id, "NominalDiameter") ?? Math.max(20, Math.round(minorDims[1]! * 1000));

    const startId = sanitizeId(`J_${pName}_A_${pipeEnt.id}`, `J_${pipeEnt.id}_A`);
    const endId = sanitizeId(`J_${pName}_B_${pipeEnt.id}`, `J_${pipeEnt.id}_B`);
    junctions.push({ id: startId, elev: minPt[2], demandLps: 0.0, x: minPt[0], y: minPt[1] });
    junctions.push({ id: endId, elev: maxPt[2], demandLps: 0.1, x: maxPt[0], y: maxPt[1] });
    pipes.push({
      id: sanitizeId(`P_${pName}_${pipeEnt.id}`, `P_${pipeEnt.id}`),
      node1: startId,
      node2: endId,
      lengthM,
      diameterMm,
      roughness: 130,
    });

    // Tie first pipe segment to supply reservoir
    if (pipes.length === 1 && reservoirs.length > 0) {
      pipes.push({
        id: `P_FEED_${pipeEnt.id}`,
        node1: reservoirs[0]!.id,
        node2: startId,
        lengthM: 10.0,
        diameterMm: Math.max(diameterMm, 100),
        roughness: 130,
      });
    }
  }

  // Connect space domestic water demands if no pipe segments exist (or add zone demands)
  if (pipeEntities.length === 0) {
    const riserId = "J_BLDG_RISER";
    junctions.push({ id: riserId, elev: 0.0, demandLps: 0.05, x: 0.0, y: 0.0 });
    pipes.push({
      id: "P_MAIN_SERVICE",
      node1: reservoirs[0]!.id,
      node2: riserId,
      lengthM: 15.0,
      diameterMm: 100,
      roughness: 130,
    });

    for (const sp of spaces) {
      const jId = sanitizeId(`J_SPACE_${sp.name}_${sp.id}`, `J_SPACE_${sp.id}`);
      const demandLps = Math.max(0.02, sp.areaM2 * 0.004);
      junctions.push({
        id: jId,
        elev: sp.centroid[2],
        demandLps,
        x: sp.centroid[0],
        y: sp.centroid[1],
      });
      pipes.push({
        id: sanitizeId(`P_BRANCH_${sp.name}_${sp.id}`, `P_BRANCH_${sp.id}`),
        node1: riserId,
        node2: jId,
        lengthM: Math.max(2.0, Math.hypot(sp.centroid[0], sp.centroid[1], sp.centroid[2])),
        diameterMm: 50,
        roughness: 130,
      });
    }
  }

  const totalDemandLps = junctions.reduce((acc, j) => acc + j.demandLps, 0);

  const lines: string[] = [
    "[TITLE]",
    `ModelScript Campus EPANET Water Network - ${projectName}`,
    "",
    "[JUNCTIONS]",
    ";ID               Elev        Demand      Pattern",
    ...junctions.map((j) => `${j.id.padEnd(18)}${j.elev.toFixed(2).padEnd(12)}${j.demandLps.toFixed(4).padEnd(12)}`),
    "",
    "[RESERVOIRS]",
    ";ID               Head        Pattern",
    ...reservoirs.map((r) => `${r.id.padEnd(18)}${r.head.toFixed(2).padEnd(12)}`),
    "",
    "[PIPES]",
    ";ID               Node1             Node2             Length      Diameter    Roughness   MinorLoss   Status",
    ...pipes.map(
      (p) =>
        `${p.id.padEnd(18)}${p.node1.padEnd(18)}${p.node2.padEnd(18)}${p.lengthM.toFixed(2).padEnd(12)}${p.diameterMm.toFixed(1).padEnd(12)}${p.roughness.toFixed(1).padEnd(12)}0           Open`,
    ),
    "",
    "[COORDINATES]",
    ";Node             X-Coord           Y-Coord",
    ...reservoirs.map((r) => `${r.id.padEnd(18)}${r.x.toFixed(3).padEnd(18)}${r.y.toFixed(3)}`),
    ...junctions.map((j) => `${j.id.padEnd(18)}${j.x.toFixed(3).padEnd(18)}${j.y.toFixed(3)}`),
    "",
    "[END]",
  ];

  return {
    inp: `${lines.join("\n")}\n`,
    reservoirCount: reservoirs.length,
    junctionCount: junctions.length,
    pipeCount: pipes.length,
    totalDemandLps,
  };
}

function synthesizeOpenDss(
  index: IfcDocumentIndex,
  meshById: Map<number, IfcSerializedMesh>,
  spaces: readonly SpaceSummary[],
  projectName: string,
): OpenDssNetworkExport {
  const circuitName = sanitizeId(projectName, "CampusMicrogrid");
  const linesOut: string[] = [];
  const loadsOut: string[] = [];
  let totalKw = 0;

  // Extract explicit electrical distribution elements
  const elecTypes = [
    "IFCCABLECARRIERSEGMENT",
    "IFCCABLESEGMENT",
    "IFCELECTRICDISTRIBUTIONBOARD",
    "IFCELECTRICAPPLIANCE",
    "IFCLIGHTFIXTURE",
    "IFCOUTLET",
    "IFCTRANSFORMER",
  ] as const;

  const feederEntities: IfcEntityRecord[] = [];
  const loadEntities: IfcEntityRecord[] = [];
  for (const t of elecTypes) {
    for (const ent of index.entitiesByType.get(t) ?? []) {
      if (t === "IFCCABLECARRIERSEGMENT" || t === "IFCCABLESEGMENT" || t === "IFCELECTRICDISTRIBUTIONBOARD") {
        feederEntities.push(ent);
      } else if (t !== "IFCTRANSFORMER") {
        loadEntities.push(ent);
      }
    }
  }

  // Main feeder line from MainBus to BuildingBus
  linesOut.push("New Line.L_CampusFeeder bus1=MainBus bus2=BldgMainBus phases=3 length=0.050 units=km r1=0.12 x1=0.08");

  for (const fEnt of feederEntities) {
    const fName = sanitizeId(extractParamString(fEnt.args[2]) ?? `${fEnt.id}`, `Feeder_${fEnt.id}`);
    const m = meshById.get(fEnt.id);
    const lenKm = m
      ? Math.max(
          0.005,
          Math.max(m.aabb.max[0] - m.aabb.min[0], m.aabb.max[1] - m.aabb.min[1], m.aabb.max[2] - m.aabb.min[2]) / 1000,
        )
      : 0.015;
    linesOut.push(
      `New Line.L_${fName}_${fEnt.id} bus1=BldgMainBus bus2=Panel_${fName}_${fEnt.id} phases=3 length=${lenKm.toFixed(4)} units=km r1=0.18 x1=0.09`,
    );
  }

  for (const lEnt of loadEntities) {
    const lName = sanitizeId(extractParamString(lEnt.args[2]) ?? `${lEnt.id}`, `Load_${lEnt.id}`);
    const powerW =
      getPropertyNumber(index, lEnt.id, "Power") ??
      getPropertyNumber(index, lEnt.id, "ActivePower") ??
      (lEnt.type === "IFCLIGHTFIXTURE" ? 120 : 800);
    const kw = Math.max(0.05, powerW / 1000);
    totalKw += kw;
    loadsOut.push(
      `New Load.LD_${lName}_${lEnt.id} bus1=BldgMainBus phases=3 kv=0.48 kw=${kw.toFixed(3)} pf=0.92 model=1`,
    );
  }

  // Space floor-area load density (ASHRAE 90.1 / typical office lighting + plug + HVAC auxiliary ~18 W/m²)
  for (const sp of spaces) {
    const sName = sanitizeId(sp.name, `Space_${sp.id}`);
    const loadDensityWPerM2 =
      getPropertyNumber(index, sp.id, "LightingPowerDensity") ??
      (sp.name.toLowerCase().includes("corridor") ? 10.0 : 20.0);
    const kw = Math.max(0.1, (sp.areaM2 * loadDensityWPerM2) / 1000);
    totalKw += kw;
    const busName = `Bus_${sName}_${sp.id}`;
    linesOut.push(
      `New Line.L_${sName}_${sp.id} bus1=BldgMainBus bus2=${busName} phases=3 length=0.020 units=km r1=0.15 x1=0.08`,
    );
    loadsOut.push(`New Load.LD_${sName}_${sp.id} bus1=${busName} phases=3 kv=0.48 kw=${kw.toFixed(3)} pf=0.92 model=1`);
  }

  if (loadsOut.length === 0) {
    totalKw = 5.0;
    loadsOut.push("New Load.LD_BaseBuilding bus1=BldgMainBus phases=3 kv=0.48 kw=5.000 pf=0.92 model=1");
  }

  const pf = 0.92;
  const totalKva = totalKw / pf;
  const txKva = Math.max(50, Math.ceil((totalKva * 1.5) / 25) * 25);

  const dssLines: string[] = [
    `! ModelScript OpenDSS Electrical Distribution Model - ${projectName}`,
    "Clear",
    `New Circuit.${circuitName} basekv=13.8 pu=1.00 phases=3 bus1=SourceBus`,
    `New Transformer.T_Main phases=3 windings=2 buses=(SourceBus, MainBus) conns=(delta, wye) kvs=(13.8, 0.48) kvas=(${txKva}, ${txKva}) %loadloss=1.0 xhl=4.5`,
    ...linesOut,
    ...loadsOut,
    "Set Voltagebases=(13.8, 0.48)",
    "Calcvoltagebases",
    "Solve",
  ];

  return {
    dss: `${dssLines.join("\n")}\n`,
    circuitName,
    lineCount: linesOut.length,
    loadCount: loadsOut.length,
    totalKw,
    totalKva,
  };
}

function synthesizeSwmm(
  index: IfcDocumentIndex,
  meshById: Map<number, IfcSerializedMesh>,
  projectName: string,
): SwmmNetworkExport {
  interface Subcatchment {
    name: string;
    outlet: string;
    areaHa: number;
    impervPct: number;
    widthM: number;
    slopePct: number;
  }

  const subcatchments: Subcatchment[] = [];
  let roofAreaM2 = 0;
  let siteAreaM2 = 0;

  // 1. Roof slabs -> high-imperviousness catchments
  const slabs = index.entitiesByType.get("IFCSLAB") ?? [];
  let maxSlabZ = -Infinity;
  for (const s of slabs) {
    const m = meshById.get(s.id);
    if (m && m.aabb.max[2] > maxSlabZ) maxSlabZ = m.aabb.max[2];
  }

  for (const s of slabs) {
    const sName = extractParamString(s.args[2]) ?? s.rawId;
    const predefined = (extractParamString(s.args[8]) ?? "").toUpperCase();
    const m = meshById.get(s.id);
    const isRoof =
      predefined === "ROOF" ||
      sName.toLowerCase().includes("roof") ||
      (slabs.length > 1 && m !== undefined && Math.abs(m.aabb.max[2] - maxSlabZ) <= 0.1 && m.aabb.min[2] > 0.5);

    if (!isRoof) continue;

    const areaM2 =
      getQuantityNumber(index, s.id, "GrossArea") ??
      getQuantityNumber(index, s.id, "NetArea") ??
      (m ? Math.max((m.aabb.max[0] - m.aabb.min[0]) * (m.aabb.max[1] - m.aabb.min[1]), 1.0) : 42.0);
    roofAreaM2 += areaM2;

    subcatchments.push({
      name: sanitizeId(`SC_ROOF_${sName}_${s.id}`, `SC_ROOF_${s.id}`),
      outlet: "J_STORM_1",
      areaHa: Math.max(0.001, areaM2 / 10000),
      impervPct: 98.0,
      widthM: Math.max(1.0, Math.sqrt(areaM2)),
      slopePct: 2.0,
    });
  }

  // 2. IFCSITE footprints -> surrounding pervious/landscaped catchments
  const sites = index.entitiesByType.get("IFCSITE") ?? [];
  const fallbackBuildingFootprintM2 = Math.max(roofAreaM2, 42.0);
  for (const site of sites) {
    const siteName = extractParamString(site.args[2]) ?? site.rawId;
    const m = meshById.get(site.id);
    const rawSiteArea =
      getQuantityNumber(index, site.id, "GrossArea") ??
      getPropertyNumber(index, site.id, "SiteArea") ??
      (m
        ? Math.max((m.aabb.max[0] - m.aabb.min[0]) * (m.aabb.max[1] - m.aabb.min[1]), 50.0)
        : fallbackBuildingFootprintM2 * 3.0);
    const netGroundArea = Math.max(20.0, rawSiteArea - roofAreaM2 * 0.5);
    siteAreaM2 += netGroundArea;

    subcatchments.push({
      name: sanitizeId(`SC_SITE_${siteName}_${site.id}`, `SC_SITE_${site.id}`),
      outlet: "J_STORM_1",
      areaHa: Math.max(0.002, netGroundArea / 10000),
      impervPct: 35.0,
      widthM: Math.max(2.0, Math.sqrt(netGroundArea)),
      slopePct: 1.5,
    });
  }

  if (subcatchments.length === 0) {
    siteAreaM2 = 150.0;
    subcatchments.push({
      name: "SC_CAMPUS_SITE",
      outlet: "J_STORM_1",
      areaHa: 0.015,
      impervPct: 50.0,
      widthM: 12.25,
      slopePct: 1.5,
    });
  }

  const totalAreaHa = subcatchments.reduce((acc, s) => acc + s.areaHa, 0);
  const weightedImpervPct =
    totalAreaHa > 0 ? subcatchments.reduce((acc, s) => acc + s.areaHa * s.impervPct, 0) / totalAreaHa : 50.0;

  const swmmLines: string[] = [
    "[TITLE]",
    `ModelScript EPA SWMM Campus Runoff Model - ${projectName}`,
    "",
    "[OPTIONS]",
    "FLOW_UNITS           CMS",
    "INFILTRATION         HORTON",
    "FLOW_ROUTING         KINWAVE",
    "START_DATE           01/01/2026",
    "START_TIME           00:00:00",
    "END_DATE             01/01/2026",
    "END_TIME             06:00:00",
    "REPORT_STEP          00:15:00",
    "WET_STEP             00:05:00",
    "DRY_STEP             01:00:00",
    "ROUTING_STEP         00:01:00",
    "",
    "[RAINGAGES]",
    ";;Name           Format    Interval SCF      Source",
    "RG_DESIGN        INTENSITY 0:05     1.0      TIMESERIES TS_DESIGN_STORM",
    "",
    "[SUBCATCHMENTS]",
    ";;Name           RainGage         Outlet           Area     %Imperv  Width    %Slope   CurbLen",
    ...subcatchments.map(
      (sc) =>
        `${sc.name.padEnd(17)}RG_DESIGN        ${sc.outlet.padEnd(17)}${sc.areaHa.toFixed(4).padEnd(9)}${sc.impervPct.toFixed(1).padEnd(9)}${sc.widthM.toFixed(2).padEnd(9)}${sc.slopePct.toFixed(2).padEnd(9)}0`,
    ),
    "",
    "[SUBAREAS]",
    ";;Subcatchment   N-Imperv   N-Perv     S-Imperv   S-Perv     PctZero    RouteTo",
    ...subcatchments.map((sc) => `${sc.name.padEnd(17)}0.012      0.100      1.5        4.0        25         OUTLET`),
    "",
    "[INFILTRATION]",
    ";;Subcatchment   MaxRate    MinRate    Decay      DryTime    MaxInfil",
    ...subcatchments.map((sc) => `${sc.name.padEnd(17)}75.0       5.0        4.0        7          0`),
    "",
    "[OUTFALLS]",
    ";;Name           Elevation  Type       StageData        Gated",
    "OF_MUNICIPAL     0.0        FREE                        NO",
    "",
    "[JUNCTIONS]",
    ";;Name           Elevation  MaxDepth   InitDepth  SurDepth   Aponded",
    "J_STORM_1        1.5        2.0        0.0        0.0        0.0",
    "",
    "[CONDUITS]",
    ";;Name           FromNode         ToNode           Length     Roughness  InOffset   OutOffset",
    "C_OUTFALL_1      J_STORM_1        OF_MUNICIPAL     50.0       0.013      0.0        0.0",
    "",
    "[XSECTIONS]",
    ";;Link           Shape        Geom1            Geom2      Geom3      Geom4      Barrels",
    "C_OUTFALL_1      CIRCULAR     0.45             0          0          0          1",
    "",
    "[TIMESERIES]",
    "TS_DESIGN_STORM  0:00  5.0",
    "TS_DESIGN_STORM  0:30  25.0",
    "TS_DESIGN_STORM  1:00  45.0",
    "TS_DESIGN_STORM  2:00  15.0",
    "TS_DESIGN_STORM  4:00  0.0",
  ];

  return {
    inp: `${swmmLines.join("\n")}\n`,
    subcatchmentCount: subcatchments.length,
    totalAreaHa,
    roofAreaM2,
    siteAreaM2,
    weightedImpervPct,
  };
}

function synthesizeSspXml(
  projectName: string,
  spaces: readonly SpaceSummary[],
  epanet: EpanetNetworkExport,
  opendss: OpenDssNetworkExport,
  swmm: SwmmNetworkExport,
): SspCosimExport {
  const safeProj = escapeXmlAttr(projectName);

  const thermalConnectors: string[] = [];
  for (const sp of spaces) {
    const sId = escapeXmlAttr(sanitizeId(sp.name, `Space_${sp.id}`));
    thermalConnectors.push(
      `          <ssd:Connector name="T_zone_${sId}" kind="output"><ssc:Real/></ssd:Connector>`,
      `          <ssd:Connector name="Q_hvac_${sId}" kind="output"><ssc:Real/></ssd:Connector>`,
    );
  }
  thermalConnectors.push(
    `          <ssd:Connector name="P_elec_demand_kw" kind="output"><ssc:Real unit="kW"/></ssd:Connector>`,
    `          <ssd:Connector name="m_water_demand_lps" kind="output"><ssc:Real unit="L/s"/></ssd:Connector>`,
  );

  const connections: Array<{
    startElement: string;
    startConnector: string;
    endElement: string;
    endConnector: string;
  }> = [
    {
      startElement: "IFC_ThermalZones",
      startConnector: "P_elec_demand_kw",
      endElement: "OpenDSS_PowerGrid",
      endConnector: "P_building_load_kw",
    },
    {
      startElement: "IFC_ThermalZones",
      startConnector: "m_water_demand_lps",
      endElement: "EPANET_WaterNetwork",
      endConnector: "demand_total_lps",
    },
    {
      startElement: "SWMM_Stormwater",
      startConnector: "runoff_harvest_lps",
      endElement: "EPANET_WaterNetwork",
      endConnector: "inflow_rainwater_lps",
    },
    {
      startElement: "OpenDSS_PowerGrid",
      startConnector: "V_pu_min",
      endElement: "EPANET_WaterNetwork",
      endConnector: "pump_voltage_pu",
    },
  ];

  const xmlLines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon" version="1.0" name="' +
      safeProj +
      '_CampusCosim">',
    `  <ssd:System name="${safeProj}_CampusSystem">`,
    "    <ssd:Elements>",
    '      <ssd:Component name="IFC_ThermalZones" type="application/x-fmu-sharedlibrary" source="resources/IfcThermalZones.fmu">',
    "        <ssd:Connectors>",
    ...thermalConnectors,
    "        </ssd:Connectors>",
    "      </ssd:Component>",
    '      <ssd:Component name="EPANET_WaterNetwork" type="application/x-fmu-sharedlibrary" source="resources/EpanetNetwork.fmu">',
    "        <ssd:Connectors>",
    '          <ssd:Connector name="demand_total_lps" kind="input"><ssc:Real unit="L/s"/></ssd:Connector>',
    '          <ssd:Connector name="inflow_rainwater_lps" kind="input"><ssc:Real unit="L/s"/></ssd:Connector>',
    '          <ssd:Connector name="pump_voltage_pu" kind="input"><ssc:Real/></ssd:Connector>',
    '          <ssd:Connector name="pressure_min_m" kind="output"><ssc:Real unit="m"/></ssd:Connector>',
    "        </ssd:Connectors>",
    "        <ssd:ParameterBindings>",
    `          <!-- junctions=${epanet.junctionCount} pipes=${epanet.pipeCount} baselineDemandLps=${epanet.totalDemandLps.toFixed(3)} -->`,
    "        </ssd:ParameterBindings>",
    "      </ssd:Component>",
    '      <ssd:Component name="OpenDSS_PowerGrid" type="application/x-fmu-sharedlibrary" source="resources/OpenDssGrid.fmu">',
    "        <ssd:Connectors>",
    '          <ssd:Connector name="P_building_load_kw" kind="input"><ssc:Real unit="kW"/></ssd:Connector>',
    '          <ssd:Connector name="P_total_kw" kind="output"><ssc:Real unit="kW"/></ssd:Connector>',
    '          <ssd:Connector name="V_pu_min" kind="output"><ssc:Real/></ssd:Connector>',
    "        </ssd:Connectors>",
    "        <ssd:ParameterBindings>",
    `          <!-- circuit=${escapeXmlAttr(opendss.circuitName)} loads=${opendss.loadCount} totalKw=${opendss.totalKw.toFixed(3)} -->`,
    "        </ssd:ParameterBindings>",
    "      </ssd:Component>",
    '      <ssd:Component name="SWMM_Stormwater" type="application/x-fmu-sharedlibrary" source="resources/SwmmRunoff.fmu">',
    "        <ssd:Connectors>",
    '          <ssd:Connector name="rainfall_mm_hr" kind="input"><ssc:Real unit="mm/h"/></ssd:Connector>',
    '          <ssd:Connector name="runoff_harvest_lps" kind="output"><ssc:Real unit="L/s"/></ssd:Connector>',
    '          <ssd:Connector name="runoff_total_cms" kind="output"><ssc:Real unit="m3/s"/></ssd:Connector>',
    "        </ssd:Connectors>",
    "        <ssd:ParameterBindings>",
    `          <!-- subcatchments=${swmm.subcatchmentCount} totalAreaHa=${swmm.totalAreaHa.toFixed(4)} weightedImpervPct=${swmm.weightedImpervPct.toFixed(1)} -->`,
    "        </ssd:ParameterBindings>",
    "      </ssd:Component>",
    "    </ssd:Elements>",
    "    <ssd:Connections>",
    ...connections.map(
      (c) =>
        `      <ssd:Connection startElement="${c.startElement}" startConnector="${c.startConnector}" endElement="${c.endElement}" endConnector="${c.endConnector}"/>`,
    ),
    "    </ssd:Connections>",
    "  </ssd:System>",
    '  <ssd:DefaultExperiment startTime="0" stopTime="86400"/>',
    "</ssd:SystemStructureDescription>",
  ];

  return {
    xml: `${xmlLines.join("\n")}\n`,
    componentCount: 4,
    connectionCount: connections.length,
  };
}

/**
 * Extracts coupled campus utility models (EPANET water, OpenDSS power, SWMM stormwater,
 * and SSP `SystemStructureDescription` FMU co-simulation architecture) from an IFC model.
 */
export function extractCampusUtilityNetworks(
  index: IfcDocumentIndex,
  meshes?: readonly IfcSerializedMesh[],
): IfcCampusCosimResult {
  const meshById = new Map<number, IfcSerializedMesh>();
  if (meshes) {
    for (const m of meshes) {
      meshById.set(m.id, m);
    }
  }

  // Ensure spaces and utility elements have AABBs even when caller omits meshes or compiled without spaces
  const needsCompile =
    !meshes ||
    (index.entitiesByType.get("IFCSPACE") ?? []).some((s) => !meshById.has(s.id)) ||
    (index.entitiesByType.get("IFCPIPESEGMENT") ?? []).some((p) => !meshById.has(p.id)) ||
    (index.entitiesByType.get("IFCSLAB") ?? []).some((s) => !meshById.has(s.id));

  if (needsCompile) {
    const compiled = compileIfcToMeshes(index, { includeSpaces: true, applyVoids: false });
    for (const m of compiled) {
      if (!meshById.has(m.id)) {
        meshById.set(m.id, m);
      }
    }
  }

  const projectName = extractParamString(index.entitiesByType.get("IFCPROJECT")?.[0]?.args[2]) ?? "CampusModel";
  const spaces = buildSpaceSummaries(index, meshById);

  const epanet = synthesizeEpanet(index, meshById, spaces, projectName);
  const opendss = synthesizeOpenDss(index, meshById, spaces, projectName);
  const swmm = synthesizeSwmm(index, meshById, projectName);
  const ssp = synthesizeSspXml(projectName, spaces, epanet, opendss, swmm);

  return {
    projectName,
    epanet,
    opendss,
    swmm,
    ssp,
  };
}
