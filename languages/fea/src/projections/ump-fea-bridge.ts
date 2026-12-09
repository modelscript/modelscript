// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NIST Unit Manufacturing Process (UMP / ASTM E3012) to FEA Structural Bridge.
 *
 * Projects an as-machined heightfield mesh and ASTM E3012 UMP telemetry into a
 * CalculiX/Abaqus-compatible `.inp` deck with clamped bottom fixture nodes,
 * concentrated cutting forces `(Fc, Ff, Fp)` at the active cutter contact patch,
 * thin-wall deflection/stress estimation, and a 3D verification overlay payload.
 */

/**
 * Structural match for `@modelscript/cad`'s `HeightfieldMeshExport` without coupling packages.
 */
export interface HeightfieldMeshExport {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly normals: Float32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

/**
 * Structural match for `@modelscript/cad`'s `AstmE3012UmpResult` without coupling packages.
 */
export interface AstmE3012UmpLike {
  readonly standard?: string | undefined;
  readonly programName?: string | undefined;
  readonly format?: string | undefined;
  readonly material: {
    readonly id: string;
    readonly name: string;
    readonly densityKgPerM3: number;
    readonly specificCuttingEnergyJPerMm3: number;
  };
  readonly inputs?:
    | {
        readonly stockVolumeMm3: number;
        readonly stockMassKg: number;
        readonly coolantVolumeL?: number | undefined;
      }
    | undefined;
  readonly transformations: {
    readonly peakMrrCm3Min: number;
    readonly avgMrrCm3Min: number;
    readonly peakCuttingPowerKw: number;
    readonly peakCuttingForceN: number;
    readonly peakSpindleTorqueNm: number;
  };
  readonly outputs?:
    | {
        readonly cycleTimeSec?: number | undefined;
        readonly cuttingTimeSec?: number | undefined;
        readonly swarfVolumeMm3?: number | undefined;
        readonly removedVolumePct?: number | undefined;
      }
    | undefined;
  readonly operations?:
    | readonly {
        readonly opLabel: string;
        readonly toolId: number;
        readonly toolDiameterMm: number;
        readonly peakCuttingForceN: number;
        readonly peakSpindleTorqueNm: number;
      }[]
    | undefined;
  readonly telemetry?:
    | readonly {
        readonly time: number;
        readonly stepIndex: number;
        readonly x_mm: number;
        readonly y_mm: number;
        readonly z_mm: number;
        readonly feedrate_mm_min: number;
        readonly spindle_rpm: number;
        readonly mrr_cm3_min: number;
        readonly cutting_power_kW: number;
        readonly removed_volume_pct: number;
      }[]
    | undefined;
}

export interface UmpFeaBridgeOptions {
  /** Young's modulus override in MPa (default inferred from UMP material preset). */
  youngsModulusMpa?: number | undefined;
  /** Poisson's ratio override (default inferred from UMP material preset). */
  poissonsRatio?: number | undefined;
  /** Material yield strength override in MPa (default inferred from UMP material preset). */
  yieldStrengthMpa?: number | undefined;
  /** Normalized machining progress in [0, 1] used to sample instantaneous cutting power/force. */
  stepProgress?: number | undefined;
  /** Maximum number of nodes emitted into the FEA deck (default: 128, minimum: 8). */
  maxNodesInDeck?: number | undefined;
}

export interface UmpFeaMetrics {
  readonly maxVonMisesMpa: number;
  readonly safetyFactor: number;
  readonly estimatedTipDeflectionUm: number;
  readonly activeForceN: number;
  readonly clampedNodeCount: number;
  readonly loadedNodeCount: number;
}

/**
 * Structural match for `@modelscript/cad`'s `SpatialPinDiagnostic`.
 */
export interface UmpFeaSpatialPin {
  id: string;
  position: [number, number, number];
  label: string;
  severity: "error" | "warning" | "info";
  contractId?: string | undefined;
  hypergraphThreadId?: number | undefined;
  clauseSummary?: string | undefined;
}

/**
 * Structural match for `@modelscript/cad`'s `CounterexampleWitnessState`.
 */
export interface UmpFeaCounterexampleWitness {
  time: number;
  contractId: string;
  metricName: string;
  threshold: number;
  actualValue: number;
  operator: string;
  witnessVector?: [number, number, number] | undefined;
  focusPoint: [number, number, number];
}

/**
 * Structurally compatible with `Verification3DOverlayPayload` (`@modelscript/cad`)
 * while providing `kind: "structural-fea"` and `pins` for thin-wall hotspot display.
 */
export interface UmpFeaVerificationOverlay {
  version: 1;
  kind: "structural-fea";
  isCertifiedSafe: boolean;
  verdict: "passed" | "violated" | "unknown";
  summary: string;
  worstMargin?: number | undefined;
  worstCaseTime?: number | undefined;
  counterexamples?: UmpFeaCounterexampleWitness[] | undefined;
  spatialPins: UmpFeaSpatialPin[];
  pins: UmpFeaSpatialPin[];
}

export interface UmpFeaProjectionResult {
  readonly deckText: string;
  readonly metrics: UmpFeaMetrics;
  readonly verificationOverlay: UmpFeaVerificationOverlay;
}

interface MaterialElasticDefaults {
  readonly youngsModulusMpa: number;
  readonly poissonsRatio: number;
  readonly yieldStrengthMpa: number;
}

const MATERIAL_ELASTIC_DEFAULTS: Readonly<Record<string, MaterialElasticDefaults>> = {
  "6061-T6": { youngsModulusMpa: 68_900, poissonsRatio: 0.33, yieldStrengthMpa: 276 },
  "7075-T6": { youngsModulusMpa: 71_700, poissonsRatio: 0.33, yieldStrengthMpa: 503 },
  "304-SS": { youngsModulusMpa: 193_000, poissonsRatio: 0.29, yieldStrengthMpa: 215 },
  "Ti-6Al-4V": { youngsModulusMpa: 113_800, poissonsRatio: 0.342, yieldStrengthMpa: 880 },
  "FR4-PCB": { youngsModulusMpa: 24_000, poissonsRatio: 0.14, yieldStrengthMpa: 310 },
};

function resolveElasticProperties(ump: AstmE3012UmpLike, options?: UmpFeaBridgeOptions): MaterialElasticDefaults {
  const matId = ump.material.id;
  const preset =
    MATERIAL_ELASTIC_DEFAULTS[matId] ??
    (matId.toUpperCase().includes("7075")
      ? MATERIAL_ELASTIC_DEFAULTS["7075-T6"]!
      : matId.toUpperCase().includes("304") || matId.toUpperCase().includes("STEEL")
        ? MATERIAL_ELASTIC_DEFAULTS["304-SS"]!
        : matId.toUpperCase().includes("TI")
          ? MATERIAL_ELASTIC_DEFAULTS["Ti-6Al-4V"]!
          : matId.toUpperCase().includes("FR4")
            ? MATERIAL_ELASTIC_DEFAULTS["FR4-PCB"]!
            : MATERIAL_ELASTIC_DEFAULTS["6061-T6"]!);

  const E =
    options?.youngsModulusMpa !== undefined && options.youngsModulusMpa > 0
      ? options.youngsModulusMpa
      : preset.youngsModulusMpa;
  const rawNu = options?.poissonsRatio !== undefined ? options.poissonsRatio : preset.poissonsRatio;
  const nu = Math.min(0.49, Math.max(-0.99, rawNu));
  const yieldStrengthMpa =
    options?.yieldStrengthMpa !== undefined && options.yieldStrengthMpa > 0
      ? options.yieldStrengthMpa
      : preset.yieldStrengthMpa;

  return { youngsModulusMpa: E, poissonsRatio: nu, yieldStrengthMpa };
}

function sanitizeCardIdentifier(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+/, "");
  if (cleaned.length === 0) return fallback;
  const upper = cleaned.toUpperCase();
  return /^[0-9]/.test(upper) ? `MAT_${upper}` : upper;
}

function formatNum(value: number, decimals = 4): string {
  if (!Number.isFinite(value)) return "0.0";
  const rounded = Number(value.toFixed(decimals));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Projects a machined stock heightfield mesh and ASTM E3012 UMP evaluation into
 * a structural CalculiX/Abaqus `.inp` deck, analytical thin-wall stress/deflection
 * metrics, and a 3D verification overlay payload.
 */
export function projectMachinedStockToFea(
  mesh: HeightfieldMeshExport,
  ump: AstmE3012UmpLike,
  toolPosition: readonly [number, number, number],
  options: UmpFeaBridgeOptions = {},
): UmpFeaProjectionResult {
  const elastic = resolveElasticProperties(ump, options);
  const maxNodesBudget = Math.max(8, Math.floor(options.maxNodesInDeck ?? 128));

  const count = Math.min(mesh.vertexCount, Math.floor(mesh.vertices.length / 3));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = mesh.vertices[i * 3]!;
    const y = mesh.vertices[i * 3 + 1]!;
    const z = mesh.vertices[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX) || count === 0) {
    minX = -25;
    maxX = 25;
    minY = -25;
    maxY = 25;
    minZ = -20;
    maxZ = 0;
  }

  const sizeX = Math.max(1e-3, maxX - minX);
  const sizeY = Math.max(1e-3, maxY - minY);
  const sizeZ = Math.max(0.5, maxZ - minZ);

  // Collect top-surface sample points to reconstruct carved contour accurately within node budget.
  const zFloorTol = Math.max(1e-4, sizeZ * 0.005);
  const topSamples: Array<{ x: number; y: number; z: number }> = [];
  const hasNormals = mesh.normals.length >= count * 3;
  for (let i = 0; i < count; i++) {
    const x = mesh.vertices[i * 3]!;
    const y = mesh.vertices[i * 3 + 1]!;
    const z = mesh.vertices[i * 3 + 2]!;
    const nz = hasNormals ? mesh.normals[i * 3 + 2]! : 0;
    if ((hasNormals && nz > -0.25) || z > minZ + zFloorTol) {
      topSamples.push({ x, y, z });
    }
  }
  if (topSamples.length === 0) {
    for (let i = 0; i < count; i++) {
      topSamples.push({
        x: mesh.vertices[i * 3]!,
        y: mesh.vertices[i * 3 + 1]!,
        z: mesh.vertices[i * 3 + 2]!,
      });
    }
  }

  // Choose structured (gx, gy) hex grid fitting 2 * gx * gy <= maxNodesBudget.
  const maxGridPoints = Math.max(4, Math.floor(maxNodesBudget / 2));
  const aspect = sizeX / sizeY;
  let gx = Math.max(2, Math.round(Math.sqrt(maxGridPoints * aspect)));
  let gy = Math.max(2, Math.floor(maxGridPoints / gx));
  while (gx * gy > maxGridPoints && (gx > 2 || gy > 2)) {
    if (gx >= gy && gx > 2) gx--;
    else if (gy > 2) gy--;
    else break;
  }
  if (gx < 2) gx = 2;
  if (gy < 2) gy = 2;

  const dx = sizeX / (gx - 1);
  const dy = sizeY / (gy - 1);
  const minCellHeight = Math.max(0.1, sizeZ * 0.02);

  // Sample local heightfield z(x, y) via nearest-neighbor search over topSamples.
  const gridTopZ = new Float64Array(gx * gy);
  for (let iy = 0; iy < gy; iy++) {
    const py = minY + iy * dy;
    for (let ix = 0; ix < gx; ix++) {
      const px = minX + ix * dx;
      let bestDistSq = Infinity;
      let bestZ = maxZ;
      for (let s = 0; s < topSamples.length; s++) {
        const pt = topSamples[s]!;
        const ddx = pt.x - px;
        const ddy = pt.y - py;
        const distSq = ddx * ddx + ddy * ddy;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          bestZ = pt.z;
        }
      }
      gridTopZ[iy * gx + ix] = Math.max(minZ + minCellHeight, bestZ);
    }
  }

  // Node numbering:
  //   Bottom fixture nodes: 1 .. gx*gy
  //   Top carved-surface nodes: gx*gy + 1 .. 2*gx*gy
  const topOffset = gx * gy;
  const clampedNodeIds: number[] = [];
  const topNodes: Array<{ id: number; x: number; y: number; z: number; ix: number; iy: number }> = [];
  const nodeLines: string[] = [];

  for (let iy = 0; iy < gy; iy++) {
    const py = minY + iy * dy;
    for (let ix = 0; ix < gx; ix++) {
      const px = minX + ix * dx;
      const idx = iy * gx + ix;
      const botId = idx + 1;
      clampedNodeIds.push(botId);
      nodeLines.push(`${botId}, ${formatNum(px)}, ${formatNum(py)}, ${formatNum(minZ)}`);
    }
  }

  for (let iy = 0; iy < gy; iy++) {
    const py = minY + iy * dy;
    for (let ix = 0; ix < gx; ix++) {
      const px = minX + ix * dx;
      const idx = iy * gx + ix;
      const topId = topOffset + idx + 1;
      const pz = gridTopZ[idx]!;
      topNodes.push({ id: topId, x: px, y: py, z: pz, ix, iy });
      nodeLines.push(`${topId}, ${formatNum(px)}, ${formatNum(py)}, ${formatNum(pz)}`);
    }
  }

  // Build C3D8 solid elements with canonical CCW bottom -> top ordering (positive Jacobian).
  const elementLines: string[] = [];
  let elemId = 1;
  for (let iy = 0; iy < gy - 1; iy++) {
    for (let ix = 0; ix < gx - 1; ix++) {
      const b00 = iy * gx + ix + 1;
      const b10 = iy * gx + (ix + 1) + 1;
      const b11 = (iy + 1) * gx + (ix + 1) + 1;
      const b01 = (iy + 1) * gx + ix + 1;
      const t00 = topOffset + b00;
      const t10 = topOffset + b10;
      const t11 = topOffset + b11;
      const t01 = topOffset + b01;
      elementLines.push(`${elemId++}, ${b00}, ${b10}, ${b11}, ${b01}, ${t00}, ${t10}, ${t11}, ${t01}`);
    }
  }

  // Determine active cutting force from UMP transformations & optional stepProgress telemetry.
  let activeForceN = Math.max(0, ump.transformations.peakCuttingForceN);
  if (
    options.stepProgress !== undefined &&
    ump.telemetry &&
    ump.telemetry.length > 0 &&
    ump.transformations.peakCuttingPowerKw > 1e-6
  ) {
    const clampedProg = Math.min(1, Math.max(0, options.stepProgress));
    const idx = Math.min(ump.telemetry.length - 1, Math.round(clampedProg * (ump.telemetry.length - 1)));
    const pt = ump.telemetry[idx]!;
    if (pt.cutting_power_kW > 0) {
      const ratio = Math.min(1.5, Math.max(0.05, pt.cutting_power_kW / ump.transformations.peakCuttingPowerKw));
      activeForceN = activeForceN * ratio;
    }
  }

  // Mechanistic milling cutting-force decomposition: (Fc, Ff, Fp) with ||F|| = activeForceN.
  const normFactor = Math.hypot(1.0, 0.45, 0.35);
  const fcN = activeForceN * (1.0 / normFactor);
  const ffN = activeForceN * (0.45 / normFactor);
  const fpN = -activeForceN * (0.35 / normFactor);

  // Locate active cutter contact patch on top surface near toolPosition.
  const toolDiameterMm = Math.max(1.0, ump.operations?.[0]?.toolDiameterMm ?? 6.0);
  const patchRadiusMm = Math.max(toolDiameterMm * 0.65, Math.hypot(dx, dy) * 0.85);
  const rankedByToolDist = topNodes
    .map((n) => ({
      node: n,
      dist: Math.hypot(n.x - toolPosition[0], n.y - toolPosition[1]),
    }))
    .sort((a, b) => a.dist - b.dist);

  let loadedNodes = rankedByToolDist.filter((entry) => entry.dist <= patchRadiusMm).map((entry) => entry.node);
  if (loadedNodes.length === 0 && rankedByToolDist.length > 0) {
    loadedNodes = [rankedByToolDist[0]!.node];
  } else if (loadedNodes.length > 8) {
    loadedNodes = loadedNodes.slice(0, 8);
  }

  // Evaluate local thin-wall / pocket-floor mechanics around the contact patch and find peak hotspot.
  let minLocalThicknessMm = sizeZ;
  let maxWallHeightMm = 0;
  let hotspotNode = loadedNodes[0] ?? topNodes[0]!;
  let bestHotspotScore = -1;

  for (const n of topNodes) {
    const floorThickness = Math.max(0.25, n.z - minZ);
    const idx = n.iy * gx + n.ix;
    const zL = gridTopZ[n.iy * gx + Math.max(0, n.ix - 1)]!;
    const zR = gridTopZ[n.iy * gx + Math.min(gx - 1, n.ix + 1)]!;
    const zD = gridTopZ[Math.max(0, n.iy - 1) * gx + n.ix]!;
    const zU = gridTopZ[Math.min(gy - 1, n.iy + 1) * gx + n.ix]!;
    const stepGrad = Math.max(Math.abs(zR - zL), Math.abs(zU - zD));
    if (floorThickness < minLocalThicknessMm) minLocalThicknessMm = floorThickness;
    if (stepGrad > maxWallHeightMm) maxWallHeightMm = stepGrad;

    const distToTool = Math.hypot(n.x - toolPosition[0], n.y - toolPosition[1]);
    const proximityWeight = 1 / (1 + distToTool / Math.max(2.0, toolDiameterMm));
    const thinnessFactor = sizeZ / floorThickness + stepGrad / Math.max(1.0, toolDiameterMm);
    const score = proximityWeight * thinnessFactor;
    if (score > bestHotspotScore) {
      bestHotspotScore = score;
      hotspotNode = n;
    }
    void idx;
  }

  // Analytical cantilever-plate + contact bearing stress/deflection estimate (linear in activeForceN).
  const loadedNodeCount = loadedNodes.length;
  const clampedNodeCount = clampedNodeIds.length;
  const effectiveThicknessMm = Math.max(0.5, Math.min(sizeZ, minLocalThicknessMm));
  const effectiveSpanMm = Math.max(toolDiameterMm, Math.max(maxWallHeightMm, sizeZ * 0.5));
  const effectiveWidthMm = Math.max(toolDiameterMm, patchRadiusMm * 2);

  const contactAreaMm2 = Math.max(1.0, Math.PI * Math.pow(toolDiameterMm * 0.5, 2) * 0.5);
  const sigmaBearingMpa = activeForceN / contactAreaMm2;
  const sigmaBendingMpa =
    (6 * activeForceN * effectiveSpanMm) / (effectiveWidthMm * effectiveThicknessMm * effectiveThicknessMm);
  const tauShearMpa = (1.5 * activeForceN) / (effectiveWidthMm * effectiveThicknessMm);
  const maxVonMisesMpa = Math.sqrt(Math.pow(sigmaBearingMpa + sigmaBendingMpa, 2) + 3 * tauShearMpa * tauShearMpa);

  const secondMomentMm4 = Math.max(1e-3, (effectiveWidthMm * Math.pow(effectiveThicknessMm, 3)) / 12);
  const bendingDeflectionMm =
    (activeForceN * Math.pow(effectiveSpanMm, 3)) / (3 * elastic.youngsModulusMpa * secondMomentMm4);
  const shearDeflectionMm =
    (activeForceN * (1 + elastic.poissonsRatio)) / (elastic.youngsModulusMpa * effectiveThicknessMm);
  const estimatedTipDeflectionUm = (bendingDeflectionMm + shearDeflectionMm) * 1000;

  const safetyFactor = maxVonMisesMpa > 1e-6 ? elastic.yieldStrengthMpa / maxVonMisesMpa : 999.0;

  // Build CalculiX / Abaqus .inp deck.
  const matName = sanitizeCardIdentifier(ump.material.id, "MACHINED_ALLOY");
  const progLabel = (ump.programName ?? "UMP_Machined_Part").replace(/[\r\n[\]]+/g, " ");
  const matLabel = ump.material.name.replace(/[\r\n[\]]+/g, " ");
  // Convert kg/m^3 -> tonne/mm^3 for consistent (mm, N, MPa, tonne) units.
  const densityTonneMm3 = Math.max(1e-12, ump.material.densityKgPerM3 * 1e-12);

  const clampedChunks: string[] = [];
  for (let i = 0; i < clampedNodeIds.length; i += 10) {
    clampedChunks.push(clampedNodeIds.slice(i, i + 10).join(", "));
  }
  const loadedChunks: string[] = [];
  for (let i = 0; i < loadedNodes.length; i += 10) {
    loadedChunks.push(
      loadedNodes
        .slice(i, i + 10)
        .map((n) => n.id)
        .join(", "),
    );
  }

  const perNodeFc = fcN / Math.max(1, loadedNodeCount);
  const perNodeFf = ffN / Math.max(1, loadedNodeCount);
  const perNodeFp = fpN / Math.max(1, loadedNodeCount);
  const cloadLines: string[] = [];
  for (const n of loadedNodes) {
    cloadLines.push(`${n.id}, 1, ${formatNum(perNodeFc, 4)}`);
    cloadLines.push(`${n.id}, 2, ${formatNum(perNodeFf, 4)}`);
    cloadLines.push(`${n.id}, 3, ${formatNum(perNodeFp, 4)}`);
  }

  const deckLines: string[] = [
    `*HEADING`,
    `ASTM E3012 UMP Structural FEA - ${progLabel} (${matLabel}) (Units: mm, N, MPa, tonne/mm3)`,
    `** Cutting Force Vector (N): Fc=${formatNum(fcN, 2)}, Ff=${formatNum(ffN, 2)}, Fp=${formatNum(fpN, 2)}`,
    `** Tool Position (mm): (${formatNum(toolPosition[0], 3)}, ${formatNum(toolPosition[1], 3)}, ${formatNum(toolPosition[2], 3)})`,
    `*NODE`,
    ...nodeLines,
    `*ELEMENT, TYPE=C3D8, ELSET=MACHINED_STOCK`,
    ...elementLines,
    `*NSET, NSET=FIXTURE_BASE`,
    ...clampedChunks,
    `*NSET, NSET=CUTTER_CONTACT`,
    ...loadedChunks,
    `*MATERIAL, NAME=${matName}`,
    `*ELASTIC`,
    `${formatNum(elastic.youngsModulusMpa, 2)}, ${formatNum(elastic.poissonsRatio, 4)}`,
    `*DENSITY`,
    `${densityTonneMm3.toExponential(4)}`,
    `*PLASTIC`,
    `${formatNum(elastic.yieldStrengthMpa, 2)}, 0.0`,
    `*SOLID SECTION, ELSET=MACHINED_STOCK, MATERIAL=${matName}`,
    `1.0`,
    `*BOUNDARY`,
    `FIXTURE_BASE, 1, 3`,
    `*STEP, NAME=CUTTING_LOAD_STEP`,
    `*STATIC`,
    `*CLOAD`,
    ...cloadLines,
    `*END STEP`,
    ``,
  ];

  // Build Verification3DOverlayPayload-compatible overlay.
  const isCertifiedSafe = safetyFactor >= 1.0;
  const severity: "error" | "warning" | "info" = safetyFactor < 1.0 ? "error" : safetyFactor < 1.5 ? "warning" : "info";
  const hotspotPos: [number, number, number] = [
    Number(hotspotNode.x.toFixed(3)),
    Number(hotspotNode.y.toFixed(3)),
    Number(hotspotNode.z.toFixed(3)),
  ];

  const hotspotPin: UmpFeaSpatialPin = {
    id: "ump_fea_thin_wall_hotspot",
    position: hotspotPos,
    label: `Peak Stress ${maxVonMisesMpa.toFixed(1)} MPa (SF ${safetyFactor.toFixed(2)}, Defl ${estimatedTipDeflectionUm.toFixed(1)} um)`,
    severity,
    contractId: "ump_structural_yield_margin",
    clauseSummary: `Active cutting force ${activeForceN.toFixed(1)} N on ${effectiveThicknessMm.toFixed(2)} mm effective wall vs ${elastic.yieldStrengthMpa.toFixed(0)} MPa yield`,
  };

  const pins = [hotspotPin];
  const counterexamples: UmpFeaCounterexampleWitness[] = isCertifiedSafe
    ? []
    : [
        {
          time: options.stepProgress ?? 1,
          contractId: "ump_structural_yield_margin",
          metricName: "von Mises Stress (MPa)",
          threshold: elastic.yieldStrengthMpa,
          actualValue: Number(maxVonMisesMpa.toFixed(3)),
          operator: "<=",
          witnessVector: [fcN, ffN, fpN],
          focusPoint: hotspotPos,
        },
      ];

  const verificationOverlay: UmpFeaVerificationOverlay = {
    version: 1,
    kind: "structural-fea",
    isCertifiedSafe,
    verdict: isCertifiedSafe ? "passed" : "violated",
    summary: isCertifiedSafe
      ? `Machined stock passes yield check: ${maxVonMisesMpa.toFixed(1)} MPa <= ${elastic.yieldStrengthMpa.toFixed(0)} MPa (SF ${safetyFactor.toFixed(2)})`
      : `Thin-wall yield exceeded: ${maxVonMisesMpa.toFixed(1)} MPa > ${elastic.yieldStrengthMpa.toFixed(0)} MPa (SF ${safetyFactor.toFixed(2)})`,
    worstMargin: Number((elastic.yieldStrengthMpa - maxVonMisesMpa).toFixed(3)),
    worstCaseTime: options.stepProgress ?? 1,
    counterexamples,
    spatialPins: pins,
    pins,
  };

  return {
    deckText: deckLines.join("\n"),
    metrics: {
      maxVonMisesMpa: Number(maxVonMisesMpa.toFixed(4)),
      safetyFactor: Number(safetyFactor.toFixed(4)),
      estimatedTipDeflectionUm: Number(estimatedTipDeflectionUm.toFixed(4)),
      activeForceN: Number(activeForceN.toFixed(4)),
      clampedNodeCount,
      loadedNodeCount,
    },
    verificationOverlay,
  };
}
