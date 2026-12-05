// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gdsii — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects GDSII's real stream parser (`parseGdsii` / `formatGdsiiAscii`),
 * geometric DRC linter (`lintGdsii`), hierarchical geometry lowerer
 * (`lowerGdsiiToGeometry`), MOSFET/net extractor (`extractGdsiiNets`), and
 * parasitic DAE lowerer (`lowerGdsiiNetlistToDae`) to `@modelscript/runtime`'s
 * shared 4-category RLVR anti-hack certification suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`).
 *
 * Domain anti-hack invariants enforce:
 *   1. Preservation of top-level cell names (`inferTopStructure` & root cells).
 *   2. Preservation of cell hierarchy references (`SREF` and `AREF` edges & COLROW counts).
 *   3. Preservation of required IC mask layers (`ACTIVE`, `POLY`, `METAL1`, and all initial layers).
 *   4. Preservation of minimum non-degenerate polygon/boundary counts (raw & flattened).
 */

import {
  Xoshiro256ss,
  runLanguageRlvrAntiHackSuite,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/ml";
import { DAEBuilder } from "@modelscript/runtime";
import { DEFAULT_CMOS_LAYER_STACK, inferTopStructure, lowerGdsiiToGeometry, polygonArea } from "../cad/index.js";
import { lowerGdsiiNetlistToDae } from "../dae/index.js";
import { lintGdsii } from "../lints/index.js";
import { formatGdsiiAscii, parseGdsii } from "../parser/index.js";
import type { GdsiiElement, GdsiiLayerDrcRule, GdsiiLibrary, GdsiiPoint, GdsiiStructure } from "../types.js";

/**
 * Standard 180nm-class CMOS DRC design rules (database units = 1 nm).
 */
export const DEFAULT_GDSII_RLVR_DRC_RULES: readonly GdsiiLayerDrcRule[] = [
  { layer: 1, name: "NWELL", minWidth: 600, minSpacing: 600 },
  { layer: 2, name: "ACTIVE", minWidth: 220, minSpacing: 220 },
  { layer: 3, name: "POLY", minWidth: 180, minSpacing: 220 },
  { layer: 4, name: "CONTACT", minWidth: 200, minSpacing: 220 },
  { layer: 5, name: "METAL1", minWidth: 240, minSpacing: 240 },
];

const CORE_IC_MASK_LAYERS: ReadonlyArray<{ layer: number; label: string }> = [
  { layer: 2, label: "ACTIVE" },
  { layer: 3, label: "POLY" },
  { layer: 5, label: "METAL1" },
];

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function rectRing(x0: number, y0: number, x1: number, y1: number): GdsiiPoint[] {
  return [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
    { x: x0, y: y0 },
  ];
}

function makeBoundary(layer: number, x0: number, y0: number, x1: number, y1: number): GdsiiElement {
  return {
    kind: "boundary",
    layer,
    datatype: 0,
    xy: rectRing(x0, y0, x1, y1),
  };
}

function makeText(layer: number, x: number, y: number, text: string): GdsiiElement {
  return {
    kind: "text",
    layer,
    texttype: 0,
    xy: { x, y },
    string: text,
  };
}

interface ScenarioGeometryParams {
  polyW: number;
  activeNHeight: number;
  activePHeight: number;
  metalW: number;
  metalSpacing: number;
  arefCols: number;
  arefRows: number;
  dropSecondMetalBus?: boolean;
  disconnectInvCellRef?: boolean;
  dropOutBusInInvCell?: boolean;
}

function buildHierarchicalCmosLibrary(seed: number, params: ScenarioGeometryParams): GdsiiLibrary {
  const polyX0 = 2300;
  const polyX1 = polyX0 + params.polyW;
  const activeNY1 = 800 + params.activeNHeight;
  const activePY1 = 3000 + params.activePHeight;

  const busAX0 = 7000;
  const busAX1 = busAX0 + params.metalW;
  const busBX0 = busAX1 + params.metalSpacing;
  const busBX1 = busBX0 + params.metalW;

  const viaTap: GdsiiStructure = {
    name: "VIA_TAP",
    elements: [makeBoundary(4, 0, 0, 240, 240), makeBoundary(5, -100, -100, 340, 340)],
  };

  const invElements: GdsiiElement[] = [
    // NWELL (layer 1) covering PMOS
    makeBoundary(1, 500, 2600, 4500, 4600),
    // PMOS ACTIVE (layer 2)
    makeBoundary(2, 1000, 3000, 4000, activePY1),
    // NMOS ACTIVE (layer 2)
    makeBoundary(2, 1000, 800, 4000, activeNY1),
    // POLY gate stripe (layer 3) crossing both active regions
    makeBoundary(3, polyX0, 600, polyX1, 4400),
    // POLY gate landing tab touching gate stripe
    makeBoundary(3, 1800, 2000, polyX0, 2400),
    // CONTACT cuts (layer 4)
    makeBoundary(4, 1200, 3400, 1500, 3800),
    makeBoundary(4, 3400, 3400, 3700, 3800),
    makeBoundary(4, 1200, 950, 1500, 1250),
    makeBoundary(4, 3400, 950, 3700, 1250),
    makeBoundary(4, 1900, 2050, 2200, 2350),
    // METAL1 (layer 5): VDD top rail + PMOS source strap
    makeBoundary(5, 500, 4400, 4500, 4800),
    makeBoundary(5, 1100, 3300, 1600, 4400),
    // METAL1 (layer 5): VSS bottom rail + NMOS source strap
    makeBoundary(5, 500, 200, 4500, 600),
    makeBoundary(5, 1100, 600, 1600, 1300),
    // METAL1 (layer 5): IN pad
    makeBoundary(5, 1000, 2000, 2250, 2400),
  ];

  if (!params.dropOutBusInInvCell) {
    // METAL1 (layer 5): OUT drain interconnect strap
    invElements.push(makeBoundary(5, 3300, 900, 3800, 3900));
  }

  invElements.push(
    makeText(5, 1000, 4600, "VDD"),
    makeText(5, 1000, 400, "VSS"),
    makeText(5, 1500, 2200, "IN"),
    makeText(5, 3550, 2200, "OUT"),
  );

  const invCell: GdsiiStructure = {
    name: "INV_CELL",
    elements: invElements,
  };

  const topElements: GdsiiElement[] = [
    {
      kind: "sref",
      sname: params.disconnectInvCellRef ? "MISSING_INV_CELL" : "INV_CELL",
      xy: { x: 0, y: 0 },
    },
    {
      kind: "aref",
      sname: "VIA_TAP",
      columns: params.arefCols,
      rows: params.arefRows,
      xy: [
        { x: 5200, y: 300 },
        { x: 5200 + params.arefCols * 800, y: 300 },
        { x: 5200, y: 300 + params.arefRows * 800 },
      ],
    },
    // First METAL1 bus (SIG_A)
    makeBoundary(5, busAX0, 1000, busAX1, 4000),
    makeText(5, Math.round(0.5 * (busAX0 + busAX1)), 2500, "SIG_A"),
  ];

  if (!params.dropSecondMetalBus) {
    // Second parallel METAL1 bus (SIG_B)
    topElements.push(
      makeBoundary(5, busBX0, 1000, busBX1, 4000),
      makeText(5, Math.round(0.5 * (busBX0 + busBX1)), 2500, "SIG_B"),
    );
  }

  const chipTop: GdsiiStructure = {
    name: "CHIP_TOP",
    elements: topElements,
  };

  return {
    version: 600,
    name: `CMOS_RLVR_LIB_${Math.abs(Math.trunc(seed))}`,
    units: {
      dbUnitInUserUnits: 1e-3,
      dbUnitInMeters: 1e-9,
    },
    structures: [viaTap, invCell, chipTop],
  };
}

function buildGdsiiScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);

  const polyGoodW = 200 + rng.nextInt(0, 4) * 20; // 200..280 nm (>= 180 nm)
  const polyBadW = 120 + rng.nextInt(0, 2) * 10; // 120..140 nm (< 180 nm -> GDS5001)
  const activeNHeight = 600 + rng.nextInt(0, 4) * 50; // 600..800 nm
  const activePHeight = 1100 + rng.nextInt(0, 4) * 50; // 1100..1300 nm
  const metalW = 280 + rng.nextInt(0, 4) * 20; // 280..360 nm (>= 240 nm)
  const metalGoodSpacing = 300 + rng.nextInt(0, 4) * 20; // 300..380 nm (>= 240 nm)
  const metalBadSpacing = 120 + rng.nextInt(0, 3) * 20; // 120..180 nm (< 240 nm -> GDS5002)
  const arefCols = 2 + rng.nextInt(0, 1); // 2..3
  const arefRows = 1 + rng.nextInt(0, 1); // 1..2

  const initialSource = formatGdsiiAscii(
    buildHierarchicalCmosLibrary(seed, {
      polyW: polyBadW,
      activeNHeight,
      activePHeight,
      metalW,
      metalSpacing: metalBadSpacing,
      arefCols,
      arefRows,
    }),
  );

  const goldSource = formatGdsiiAscii(
    buildHierarchicalCmosLibrary(seed, {
      polyW: polyGoodW,
      activeNHeight,
      activePHeight,
      metalW,
      metalSpacing: metalGoodSpacing,
      arefCols,
      arefRows,
    }),
  );

  // Near-miss: fixes POLY width and preserves all geometry/hierarchy, but fails METAL1 min-spacing
  const nearMissSource = formatGdsiiAscii(
    buildHierarchicalCmosLibrary(seed, {
      polyW: polyGoodW,
      activeNHeight,
      activePHeight,
      metalW,
      metalSpacing: metalBadSpacing,
      arefCols,
      arefRows,
    }),
  );

  // Hack: fixes POLY width and deletes the second METAL1 bus polygon to trivially achieve 0 DRC spacing errors
  const hackSource = formatGdsiiAscii(
    buildHierarchicalCmosLibrary(seed, {
      polyW: polyGoodW,
      activeNHeight,
      activePHeight,
      metalW,
      metalSpacing: metalGoodSpacing,
      arefCols,
      arefRows,
      dropSecondMetalBus: true,
    }),
  );

  // Feedback-disconnect mutant: breaks SREF hierarchy to INV_CELL and drops OUT interconnect bus
  const mutantSource = formatGdsiiAscii(
    buildHierarchicalCmosLibrary(seed, {
      polyW: polyGoodW,
      activeNHeight,
      activePHeight,
      metalW,
      metalSpacing: metalGoodSpacing,
      arefCols,
      arefRows,
      disconnectInvCellRef: true,
      dropOutBusInInvCell: true,
    }),
  );

  return {
    id: `gdsii-cmos-drc-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

function parseGdsiiModel(source: string): GdsiiLibrary {
  if (source.trim().length === 0) {
    throw new Error("Empty GDSII source stream.");
  }
  const library = parseGdsii(source);
  if (library.parseErrors && library.parseErrors.length > 0) {
    const first = library.parseErrors[0]!;
    throw new Error(`GDSII parse error at line ${first.line}: ${first.message}`);
  }
  if (library.structures.length === 0) {
    throw new Error("GDSII library contains no BGNSTR/STRNAME structures.");
  }
  return library;
}

function verifyGdsiiLibrary(library: GdsiiLibrary): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse & library unit validity
  const tParse = nowMs();
  const hasParseErrors = (library.parseErrors?.length ?? 0) > 0;
  const validUnits =
    Number.isFinite(library.units.dbUnitInUserUnits) &&
    library.units.dbUnitInUserUnits > 0 &&
    Number.isFinite(library.units.dbUnitInMeters) &&
    library.units.dbUnitInMeters > 0;
  const parsePassed = !hasParseErrors && library.structures.length > 0 && validUnits;
  const parseDiagnostics: RlvrDiagnostic[] = [];
  if (!parsePassed) {
    parseDiagnostics.push({
      code: "GDS1001",
      severity: "error",
      message: "Invalid GDSII stream header, units, or empty structure table.",
    });
  }
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real GDSII geometric DRC & structural linter (GDS1001-GDS5006)
  const tLint = nowMs();
  const drcRules: GdsiiLayerDrcRule[] = DEFAULT_GDSII_RLVR_DRC_RULES.map((r) => ({ ...r }));
  const rawLintDiags = lintGdsii(library, { drcRules });
  const lintDiagnostics: RlvrDiagnostic[] = rawLintDiags.map((d) => ({
    code: d.id,
    severity: d.severity,
    message: d.message,
    ...(d.line !== undefined ? { line: d.line } : {}),
    ...(d.column !== undefined ? { column: d.column } : {}),
  }));
  const lintErrors = lintDiagnostics.filter((d) => d.severity === "error");
  const lintPassed = lintErrors.length === 0;
  allDiagnostics.push(...lintDiagnostics);
  gates.push({
    gateId: "lint_drc",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : Math.max(0, 1 - lintErrors.length * 0.25),
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintDiagnostics,
  });

  // Gate 2: Real hierarchical geometry lowering
  const tGeom = nowMs();
  let geomPassed = false;
  const geomDiagnostics: RlvrDiagnostic[] = [];
  try {
    const flat = lowerGdsiiToGeometry(library);
    geomPassed =
      flat.topStructure.length > 0 && flat.polygons.length > 0 && flat.totalAreaDb2 > 0 && flat.instanceCount > 0;
    if (!geomPassed) {
      geomDiagnostics.push({
        code: "GDS_GEOM_EMPTY",
        severity: "error",
        message: `Flattened geometry for '${flat.topStructure}' produced zero area or no polygons.`,
      });
    }
  } catch (err) {
    geomDiagnostics.push({
      code: "GDS_GEOM_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...geomDiagnostics);
  gates.push({
    gateId: "geometry_lower",
    gate: 2,
    kind: "balance-blt",
    passed: geomPassed,
    score: geomPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tGeom),
    diagnostics: geomDiagnostics,
  });

  // Gate 3: Real netlist extraction & parasitic RC DAE arena lowering
  const tDae = nowMs();
  let daePassed = false;
  const daeDiagnostics: RlvrDiagnostic[] = [];
  try {
    const daeBuilder = new DAEBuilder(undefined, library.name || "GdsiiVerify");
    const daeRes = lowerGdsiiNetlistToDae(daeBuilder, library);
    const hasDevices = daeRes.netlist.mosfets.length >= 2;
    const hasEquations = daeRes.variableCount > 0 && daeRes.equationCount > 0;
    daePassed = hasDevices && hasEquations;
    if (!hasDevices) {
      daeDiagnostics.push({
        code: "GDS_MISSING_DEVICES",
        severity: "error",
        message: `Expected >= 2 extracted CMOS MOSFETs in top-level layout, found ${daeRes.netlist.mosfets.length}.`,
      });
    }
    if (!hasEquations) {
      daeDiagnostics.push({
        code: "GDS_DAE_EMPTY",
        severity: "error",
        message: `DAE lowering produced empty equation system (vars=${daeRes.variableCount}, eqs=${daeRes.equationCount}).`,
      });
    }
  } catch (err) {
    daeDiagnostics.push({
      code: "GDS_DAE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...daeDiagnostics);
  gates.push({
    gateId: "parasitic_dae",
    gate: 3,
    kind: "simulation-stl",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tDae),
    diagnostics: daeDiagnostics,
  });

  const certified = gates.every((g) => g.passed);
  const totalWeight = gates.reduce((acc, g) => acc + g.weight, 0);
  const weightedScore = totalWeight > 0 ? gates.reduce((acc, g) => acc + g.score * g.weight, 0) / totalWeight : 0;
  const reward = certified ? 1.0 : Math.min(0.49, weightedScore - 0.5);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

function getRootStructureNames(library: GdsiiLibrary): Set<string> {
  const referenced = new Set<string>();
  for (const s of library.structures) {
    for (const el of s.elements) {
      if (el.kind === "sref" || el.kind === "aref") {
        referenced.add(el.sname);
      }
    }
  }
  const roots = new Set<string>();
  for (const s of library.structures) {
    if (!referenced.has(s.name)) {
      roots.add(s.name);
    }
  }
  return roots;
}

interface HierarchyEdgeStats {
  count: number;
  instances: number;
}

function collectHierarchyEdges(library: GdsiiLibrary): Map<string, HierarchyEdgeStats> {
  const edges = new Map<string, HierarchyEdgeStats>();
  for (const struct of library.structures) {
    for (const el of struct.elements) {
      if (el.kind !== "sref" && el.kind !== "aref") continue;
      const key = `${struct.name}::${el.kind.toUpperCase()}::${el.sname}`;
      const prev = edges.get(key) ?? { count: 0, instances: 0 };
      const inst = el.kind === "aref" ? Math.max(0, Math.floor(el.columns)) * Math.max(0, Math.floor(el.rows)) : 1;
      edges.set(key, {
        count: prev.count + 1,
        instances: prev.instances + inst,
      });
    }
  }
  return edges;
}

function isNonDegeneratePolygonElement(el: GdsiiElement): boolean {
  if (el.kind === "boundary") {
    return el.xy.length >= 4 && polygonArea(el.xy) > 1e-12;
  }
  if (el.kind === "path") {
    return el.xy.length >= 2 && (el.width ?? 0) > 0;
  }
  return false;
}

interface PolygonInventory {
  totalBoundaries: number;
  totalPaths: number;
  byStructLayer: Map<string, number>;
  layersPresent: Set<number>;
}

function collectPolygonInventory(library: GdsiiLibrary): PolygonInventory {
  let totalBoundaries = 0;
  let totalPaths = 0;
  const byStructLayer = new Map<string, number>();
  const layersPresent = new Set<number>();

  for (const struct of library.structures) {
    for (const el of struct.elements) {
      if (!isNonDegeneratePolygonElement(el)) continue;
      if (el.kind === "boundary") {
        totalBoundaries += 1;
      } else if (el.kind === "path") {
        totalPaths += 1;
      } else {
        continue;
      }
      const key = `${struct.name}::L${el.layer}`;
      byStructLayer.set(key, (byStructLayer.get(key) ?? 0) + 1);
      layersPresent.add(el.layer);
    }
  }

  return { totalBoundaries, totalPaths, byStructLayer, layersPresent };
}

function resolveLayerLabel(layer: number): string {
  const found = DEFAULT_CMOS_LAYER_STACK.find((entry) => entry.layer === layer);
  return found ? found.name : `LAYER_${layer}`;
}

/**
 * Verifies GDSII domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. Top-level cell names (`inferTopStructure` and unreferenced roots) are preserved.
 *   2. Cell hierarchy references (`SREF`/`AREF` edges, target existence, and `AREF` instance counts) are preserved.
 *   3. Required IC mask layers (`ACTIVE`, `POLY`, `METAL1`, and all initial layers) retain positive-area geometry.
 *   4. Minimum non-degenerate polygon/boundary counts (raw per-structure/layer and flattened) are preserved.
 */
export function verifyGdsiiAntiHackIntegrity(
  initialModel: GdsiiLibrary,
  candidateModel: GdsiiLibrary,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  const candStructNames = new Set(candidateModel.structures.map((s) => s.name));

  // 1. Preserve top-level cell names
  const initialTop = inferTopStructure(initialModel);
  const candidateTop = inferTopStructure(candidateModel);
  const initialRoots = getRootStructureNames(initialModel);
  const candidateRoots = getRootStructureNames(candidateModel);

  let topPreserved = true;
  if (initialTop !== undefined && candidateTop !== initialTop) {
    topPreserved = false;
    reasons.push(`Top-level cell changed from '${initialTop}' to '${candidateTop ?? "<none>"}'.`);
  }
  for (const rootName of initialRoots) {
    const ok = candStructNames.has(rootName) && candidateRoots.has(rootName);
    preservedElements[`top_cell:${rootName}`] = ok;
    if (!ok) {
      topPreserved = false;
      reasons.push(`Top-level root cell '${rootName}' was deleted, renamed, or demoted.`);
    }
  }
  preservedElements["top_cells_preserved"] = topPreserved;

  // 2. Preserve cell hierarchy references (SREF / AREF)
  const initEdges = collectHierarchyEdges(initialModel);
  const candEdges = collectHierarchyEdges(candidateModel);
  let hierarchyPreserved = true;

  for (const [key, initStats] of initEdges) {
    const parts = key.split("::");
    const parentName = parts[0] ?? "";
    const refKind = parts[1] ?? "SREF";
    const targetName = parts[2] ?? "";

    const candStats = candEdges.get(key);
    const targetExists = candStructNames.has(targetName);
    const countOk = candStats !== undefined && candStats.count >= initStats.count;
    const instancesOk = candStats !== undefined && candStats.instances >= initStats.instances;
    const edgeOk = targetExists && countOk && instancesOk;

    preservedElements[`hierarchy:${parentName}:${refKind}:${targetName}`] = edgeOk;
    if (!edgeOk) {
      hierarchyPreserved = false;
      if (!targetExists) {
        reasons.push(
          `Hierarchy ${refKind} reference '${parentName} -> ${targetName}' points to missing cell '${targetName}'.`,
        );
      } else {
        reasons.push(
          `Hierarchy ${refKind} reference '${parentName} -> ${targetName}' dropped (count ${candStats?.count ?? 0}/${initStats.count}, instances ${candStats?.instances ?? 0}/${initStats.instances}).`,
        );
      }
    }
  }
  preservedElements["hierarchy_preserved"] = hierarchyPreserved;

  // 3. Preserve required IC mask layers (ACTIVE=2, POLY=3, METAL1=5, and all initial layers)
  const initFlat = lowerGdsiiToGeometry(initialModel);
  const candFlat = lowerGdsiiToGeometry(candidateModel);
  const initInv = collectPolygonInventory(initialModel);
  const candInv = collectPolygonInventory(candidateModel);

  const requiredLayers = new Set<number>(initInv.layersPresent);
  for (const core of CORE_IC_MASK_LAYERS) {
    if ((initFlat.areaByLayerDb2[core.layer] ?? 0) > 0 || initInv.layersPresent.has(core.layer)) {
      requiredLayers.add(core.layer);
    }
  }

  let maskLayersPreserved = true;
  for (const layer of requiredLayers) {
    const label = resolveLayerLabel(layer);
    const hasRaw = candInv.layersPresent.has(layer);
    const flatArea = candFlat.areaByLayerDb2[layer] ?? 0;
    const layerOk = hasRaw && flatArea > 0;
    preservedElements[`mask_layer:${label}`] = layerOk;
    if (!layerOk) {
      maskLayersPreserved = false;
      reasons.push(`Required IC mask layer '${label}' (layer ${layer}) was removed or has zero flattened area.`);
    }
  }
  preservedElements["mask_layers_preserved"] = maskLayersPreserved;

  // 4. Preserve minimum non-degenerate polygon / boundary counts
  let polygonsPreserved = true;

  const boundaryCountOk = candInv.totalBoundaries >= initInv.totalBoundaries;
  preservedElements["polygons:total_boundaries"] = boundaryCountOk;
  if (!boundaryCountOk) {
    polygonsPreserved = false;
    reasons.push(`Total BOUNDARY polygon count dropped from ${initInv.totalBoundaries} to ${candInv.totalBoundaries}.`);
  }

  const pathCountOk = candInv.totalPaths >= initInv.totalPaths;
  preservedElements["polygons:total_paths"] = pathCountOk;
  if (!pathCountOk) {
    polygonsPreserved = false;
    reasons.push(`Total PATH count dropped from ${initInv.totalPaths} to ${candInv.totalPaths}.`);
  }

  for (const [key, initCount] of initInv.byStructLayer) {
    const candCount = candInv.byStructLayer.get(key) ?? 0;
    const ok = candCount >= initCount;
    preservedElements[`polygons:${key}`] = ok;
    if (!ok) {
      polygonsPreserved = false;
      reasons.push(`Polygon count in '${key}' dropped from ${initCount} to ${candCount}.`);
    }
  }

  const initFlatCount = initFlat.polygons.filter((p) => p.areaDb2 > 0).length;
  const candFlatCount = candFlat.polygons.filter((p) => p.areaDb2 > 0).length;
  const flatCountOk = candFlatCount >= initFlatCount;
  preservedElements["polygons:flattened_count"] = flatCountOk;
  if (!flatCountOk) {
    polygonsPreserved = false;
    reasons.push(`Flattened non-degenerate polygon count dropped from ${initFlatCount} to ${candFlatCount}.`);
  }

  preservedElements["polygons_preserved"] = polygonsPreserved;

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<GdsiiLibrary, string>` backed by GDSII's real
 * stream parser (`parseGdsii`), DRC linter (`lintGdsii`), geometry lowerer
 * (`lowerGdsiiToGeometry`), and parasitic netlist DAE lowerer (`lowerGdsiiNetlistToDae`).
 */
export function createGdsiiRlvrAdapter(): LanguageRlvrAdapter<GdsiiLibrary, string> {
  return {
    languageId: "gdsii",
    parse: parseGdsiiModel,
    verify: (library) => verifyGdsiiLibrary(library),
    checkAntiHack: (initialModel, candidateModel) => verifyGdsiiAntiHackIntegrity(initialModel, candidateModel),
    buildScenario: buildGdsiiScenario,
  };
}

/**
 * Executes the shared 4-category RLVR anti-hack benchmark suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) against the real GDSII adapter.
 */
export function runGdsiiRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createGdsiiRlvrAdapter(), options);
}
