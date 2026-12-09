// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/qif — NIST UMP (ASTM E3012) & As-Machined Heightfield Metrology Bridge.
 *
 * Connects simulated as-machined heightfields and ASTM E3012 UMP evaluations to
 * ISO 23952 / QIF 3.0 metrology plans, `G38.2` touch-probing toolpaths, and
 * 3D GD&T Feature Control Frame overlays:
 * 1. `computeMachinedDeviationField`: Computes signed gouge/leftover deviations across
 *    the machined Z heightfield against an analytical or grid nominal target.
 * 2. `generateQifInspectionPlanFromUmp`: Synthesizes a valid QIF 3.0 XML document
 *    (`<QIFDocument>` with `<Characteristics>`, `<MeasurementsResults>`, `PASS`/`FAIL`),
 *    `G38.2`-style probing segments, and a `GdtOverlayPayload`-compatible inspection summary.
 */

export interface UmpMaterialPresetLike {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly specificCuttingEnergyJPerMm3: number;
  readonly embodiedCo2KgPerKg: number;
  readonly rawStockCostUsdPerKg: number;
  readonly taylorC: number;
  readonly taylorN: number;
}

export interface UmpOperationSummaryLike {
  readonly opLabel: string;
  readonly toolId: number;
  readonly toolDiameterMm: number;
  readonly cycleTimeSec: number;
  readonly cutTimeSec: number;
  readonly energyKwh: number;
  readonly co2Kg: number;
  readonly removedVolumeMm3: number;
  readonly peakCuttingForceN: number;
  readonly peakSpindleTorqueNm: number;
  readonly toolWearFraction: number;
  readonly surfaceRoughnessRaUm: number;
}

export interface AstmE3012UmpLike {
  readonly standard: string;
  readonly programName: string;
  readonly format: string;
  readonly material: UmpMaterialPresetLike;
  readonly inputs: {
    readonly stockVolumeMm3: number;
    readonly stockMassKg: number;
    readonly stockEmbodiedCo2Kg: number;
    readonly electricalEnergyKwh: number;
    readonly coolantVolumeL: number;
    readonly toolCount: number;
  };
  readonly ppi: {
    readonly segmentCount: number;
    readonly cutSegmentCount: number;
    readonly rapidSegmentCount: number;
    readonly plungeSegmentCount: number;
    readonly toolIds: readonly number[];
  };
  readonly transformations: {
    readonly peakMrrCm3Min: number;
    readonly avgMrrCm3Min: number;
    readonly peakCuttingPowerKw: number;
    readonly peakCuttingForceN: number;
    readonly peakSpindleTorqueNm: number;
    readonly estimatedRaUm: number;
    readonly maxToolWearFraction: number;
  };
  readonly outputs: {
    readonly cycleTimeSec: number;
    readonly cuttingTimeSec: number;
    readonly rapidTimeSec: number;
    readonly totalEnergyKwh: number;
    readonly activeCuttingEnergyKwh: number;
    readonly idleAndSpindleEnergyKwh: number;
    readonly scope2Co2Kg: number;
    readonly swarfVolumeMm3: number;
    readonly swarfMassKg: number;
    readonly finalPartMassKg: number;
    readonly removedVolumePct: number;
    readonly buyToFlyRatio: number;
    readonly unitCostUsd: number;
    readonly energyCostUsd: number;
    readonly machineCostUsd: number;
    readonly toolWearCostUsd: number;
    readonly materialCostUsd: number;
    readonly coolantCostUsd: number;
  };
  readonly operations: readonly UmpOperationSummaryLike[];
  readonly telemetry?: readonly unknown[] | undefined;
  readonly collisions?: readonly unknown[] | undefined;
}

export interface HeightfieldMeshExportLike {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly normals: Float32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export interface MachinedDeviationPoint {
  readonly x: number;
  readonly y: number;
  readonly nominalZ: number;
  readonly machinedZ: number;
  readonly deviationMm: number;
  readonly status: "PASS" | "MARGINAL" | "FAIL";
}

export interface MachinedDeviationResult {
  readonly minDeviationMm: number;
  readonly maxDeviationMm: number;
  readonly rmsDeviationMm: number;
  readonly gougeCount: number;
  readonly leftoverCount: number;
  readonly sampleCount: number;
  readonly points: readonly MachinedDeviationPoint[];
}

export interface QifProbingSegment {
  readonly kind: "rapid" | "plunge";
  readonly start: [number, number, number];
  readonly end: [number, number, number];
  readonly toolId: number;
  readonly opLabel: string;
}

export interface UmpGdtFeatureSummary {
  readonly id: string;
  readonly label: string;
  readonly characteristic: string;
  readonly toleranceMm: number;
  readonly measuredMm: number;
  readonly status: "PASS" | "MARGINAL" | "FAIL";
  readonly anchor: readonly [number, number, number];
}

export interface UmpGdtOverlayPayload {
  readonly datums: readonly {
    readonly label: string;
    readonly name: string;
    readonly anchor: readonly [number, number, number];
    readonly normal?: readonly [number, number, number] | undefined;
    readonly sourceRef?: string | undefined;
  }[];
  readonly callouts: readonly {
    readonly id: string;
    readonly label: string;
    readonly characteristic: string;
    readonly symbol: string;
    readonly tolerance: number;
    readonly unit: string;
    readonly datums: readonly { readonly label: string }[];
    readonly anchor: readonly [number, number, number];
    readonly measured?: number | undefined;
    readonly status?: "PASS" | "MARGINAL" | "FAIL" | undefined;
    readonly sourceRef?: string | undefined;
    readonly note?: string | undefined;
  }[];
  readonly features: readonly UmpGdtFeatureSummary[];
  readonly overallStatus: "PASS" | "MARGINAL" | "FAIL";
  readonly passedCount: number;
  readonly failedCount: number;
}

export interface QifUmpInspectionPlan {
  readonly qifXml: string;
  readonly probingSegments: QifProbingSegment[];
  readonly gdtOverlay: UmpGdtOverlayPayload;
}

/**
 * Evaluates signed Z-heightfield machining deviations against a nominal reference surface
 * (either a matching `Float32Array` or analytical `(x, y) => z` callback), classifying
 * gouges (`machinedZ < nominalZ - tol`) and leftovers (`machinedZ > nominalZ + tol`).
 */
export function computeMachinedDeviationField(
  machinedZ: Float32Array,
  nx: number,
  ny: number,
  stockBounds: { min: readonly [number, number, number]; max: readonly [number, number, number] },
  nominalZTarget: Float32Array | ((x: number, y: number) => number),
  toleranceMm = 0.05,
): MachinedDeviationResult {
  const safeNx = Math.max(0, Math.floor(nx));
  const safeNy = Math.max(0, Math.floor(ny));
  const tol = Math.max(1e-6, Math.abs(Number.isFinite(toleranceMm) ? toleranceMm : 0.05));

  if (safeNx === 0 || safeNy === 0 || machinedZ.length === 0) {
    return {
      minDeviationMm: 0,
      maxDeviationMm: 0,
      rmsDeviationMm: 0,
      gougeCount: 0,
      leftoverCount: 0,
      sampleCount: 0,
      points: [],
    };
  }

  const minX = stockBounds.min[0];
  const minY = stockBounds.min[1];
  const sizeX = stockBounds.max[0] - minX;
  const sizeY = stockBounds.max[1] - minY;
  const dx = safeNx > 1 ? sizeX / (safeNx - 1) : 0;
  const dy = safeNy > 1 ? sizeY / (safeNy - 1) : 0;
  const isCallback = typeof nominalZTarget === "function";

  const points: MachinedDeviationPoint[] = [];
  let minDeviation = Infinity;
  let maxDeviation = -Infinity;
  let sumSq = 0;
  let gougeCount = 0;
  let leftoverCount = 0;

  for (let iy = 0; iy < safeNy; iy++) {
    const y = minY + iy * dy;
    for (let ix = 0; ix < safeNx; ix++) {
      const idx = iy * safeNx + ix;
      if (idx >= machinedZ.length) break;

      const x = minX + ix * dx;
      const mz = machinedZ[idx]!;
      const nz = isCallback ? nominalZTarget(x, y) : (nominalZTarget[idx] ?? mz);
      const deviationMm = mz - nz;
      const absDev = Math.abs(deviationMm);

      if (mz < nz - tol) {
        gougeCount++;
      } else if (mz > nz + tol) {
        leftoverCount++;
      }

      const status: "PASS" | "MARGINAL" | "FAIL" = absDev > tol ? "FAIL" : absDev > tol * 0.75 ? "MARGINAL" : "PASS";

      if (deviationMm < minDeviation) minDeviation = deviationMm;
      if (deviationMm > maxDeviation) maxDeviation = deviationMm;
      sumSq += deviationMm * deviationMm;

      points.push({
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        nominalZ: Number(nz.toFixed(6)),
        machinedZ: Number(mz.toFixed(6)),
        deviationMm: Number(deviationMm.toFixed(6)),
        status,
      });
    }
  }

  const sampleCount = points.length;
  if (sampleCount === 0) {
    return {
      minDeviationMm: 0,
      maxDeviationMm: 0,
      rmsDeviationMm: 0,
      gougeCount: 0,
      leftoverCount: 0,
      sampleCount: 0,
      points: [],
    };
  }

  return {
    minDeviationMm: Number(minDeviation.toFixed(6)),
    maxDeviationMm: Number(maxDeviation.toFixed(6)),
    rmsDeviationMm: Number(Math.sqrt(sumSq / sampleCount).toFixed(6)),
    gougeCount,
    leftoverCount,
    sampleCount,
    points,
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function selectProbeIndices(points: readonly MachinedDeviationPoint[], maxProbes = 16): number[] {
  if (points.length === 0) return [];
  const chosen = new Set<number>();

  // Always include worst gouge and worst leftover indices if present
  let minIdx = 0;
  let maxIdx = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.deviationMm < points[minIdx]!.deviationMm) minIdx = i;
    if (points[i]!.deviationMm > points[maxIdx]!.deviationMm) maxIdx = i;
  }
  chosen.add(minIdx);
  chosen.add(maxIdx);

  // Uniformly sample across the grid up to maxProbes
  const targetCount = Math.min(points.length, Math.max(4, maxProbes));
  const step = Math.max(1, Math.floor(points.length / targetCount));
  for (let i = 0; i < points.length && chosen.size < targetCount; i += step) {
    chosen.add(i);
  }

  return Array.from(chosen).sort((a, b) => a - b);
}

/**
 * Generates a QIF 3.0 XML inspection plan + measurement results, `G38.2` touch-probing
 * toolpath segments, and a `GdtOverlayPayload`-compatible quality summary from an
 * ASTM E3012 UMP evaluation and computed heightfield deviation field.
 */
export function generateQifInspectionPlanFromUmp(
  ump: AstmE3012UmpLike,
  deviation: MachinedDeviationResult,
  options: { toleranceMm?: number | undefined; partName?: string | undefined } = {},
): QifUmpInspectionPlan {
  const tol = Math.max(1e-4, Math.abs(options.toleranceMm ?? 0.05));
  const partName = (options.partName ?? ump.programName ?? "MachinedPart").trim() || "MachinedPart";

  // 1. Sample inspection points and generate G38.2 probing segments
  const probeIndices = selectProbeIndices(deviation.points, 16);
  const probeToolId = ump.ppi.toolIds.length > 0 ? Math.max(...ump.ppi.toolIds, 98) + 1 : 99;
  const maxSurfaceZ = deviation.points.reduce((m, p) => Math.max(m, p.nominalZ, p.machinedZ), 0) + 10.0;
  const safeZ = Number(maxSurfaceZ.toFixed(3));

  const probingSegments: QifProbingSegment[] = [];
  if (probeIndices.length > 0) {
    const firstPt = deviation.points[probeIndices[0]!]!;
    let prevX = firstPt.x;
    let prevY = firstPt.y;

    for (const idx of probeIndices) {
      const pt = deviation.points[idx]!;
      probingSegments.push({
        kind: "rapid",
        start: [prevX, prevY, safeZ],
        end: [pt.x, pt.y, safeZ],
        toolId: probeToolId,
        opLabel: "G38.2 Probe Approach",
      });
      probingSegments.push({
        kind: "plunge",
        start: [pt.x, pt.y, safeZ],
        end: [pt.x, pt.y, pt.machinedZ],
        toolId: probeToolId,
        opLabel: "G38.2 Probe Touch",
      });
      probingSegments.push({
        kind: "rapid",
        start: [pt.x, pt.y, pt.machinedZ],
        end: [pt.x, pt.y, safeZ],
        toolId: probeToolId,
        opLabel: "G38.2 Probe Retract",
      });
      prevX = pt.x;
      prevY = pt.y;
    }
  }

  // 2. Compute anchors and GD&T characteristic metrics
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let worstGougePt: MachinedDeviationPoint | undefined;
  let worstLeftoverPt: MachinedDeviationPoint | undefined;

  for (const pt of deviation.points) {
    sumX += pt.x;
    sumY += pt.y;
    sumZ += pt.nominalZ;
    if (!worstGougePt || pt.deviationMm < worstGougePt.deviationMm) worstGougePt = pt;
    if (!worstLeftoverPt || pt.deviationMm > worstLeftoverPt.deviationMm) worstLeftoverPt = pt;
  }

  const nPts = Math.max(1, deviation.points.length);
  const centerAnchor: [number, number, number] =
    deviation.points.length > 0
      ? [Number((sumX / nPts).toFixed(3)), Number((sumY / nPts).toFixed(3)), Number((sumZ / nPts).toFixed(3))]
      : [0, 0, 0];
  const gougeAnchor: [number, number, number] = worstGougePt
    ? [worstGougePt.x, worstGougePt.y, worstGougePt.machinedZ]
    : centerAnchor;
  const leftoverAnchor: [number, number, number] = worstLeftoverPt
    ? [worstLeftoverPt.x, worstLeftoverPt.y, worstLeftoverPt.machinedZ]
    : centerAnchor;

  const maxAbsDev = Number(Math.max(Math.abs(deviation.minDeviationMm), Math.abs(deviation.maxDeviationMm)).toFixed(6));
  const gougeDepth = Number(Math.max(0, -deviation.minDeviationMm).toFixed(6));
  const leftoverHeight = Number(Math.max(0, deviation.maxDeviationMm).toFixed(6));
  const rmsDev = Number(Math.abs(deviation.rmsDeviationMm).toFixed(6));

  const classifyStatus = (measured: number, forceFail = false): "PASS" | "MARGINAL" | "FAIL" => {
    if (forceFail || measured > tol + 1e-9) return "FAIL";
    if (measured > tol * 0.75 + 1e-9) return "MARGINAL";
    return "PASS";
  };

  interface CharSpec {
    id: string;
    qpId: string;
    xmlTag: "ProfileOfSurfaceCharacteristicNominal" | "FlatnessCharacteristicNominal";
    characteristic: "profile_surface" | "flatness";
    symbol: string;
    label: string;
    featureId: string;
    measured: number;
    status: "PASS" | "MARGINAL" | "FAIL";
    qifStatus: "PASS" | "FAIL";
    anchor: readonly [number, number, number];
    devVec: readonly [number, number, number];
  }

  const profileStatus = classifyStatus(maxAbsDev, deviation.gougeCount > 0 || deviation.leftoverCount > 0);
  const flatnessStatus = classifyStatus(rmsDev);
  const gougeStatus = classifyStatus(gougeDepth, deviation.gougeCount > 0);
  const leftoverStatus = classifyStatus(leftoverHeight, deviation.leftoverCount > 0);

  const charSpecs: CharSpec[] = [
    {
      id: "C_SURFACE_PROFILE",
      qpId: "30000000-0000-4000-8000-000000000001",
      xmlTag: "ProfileOfSurfaceCharacteristicNominal",
      characteristic: "profile_surface",
      symbol: "⌓",
      label: `${partName}_SurfaceProfile`,
      featureId: "F_MACHINED_SURF",
      measured: maxAbsDev,
      status: profileStatus,
      qifStatus: maxAbsDev > tol + 1e-9 ? "FAIL" : "PASS",
      anchor: centerAnchor,
      devVec: [
        0,
        0,
        Number(
          (Math.abs(deviation.maxDeviationMm) >= Math.abs(deviation.minDeviationMm)
            ? deviation.maxDeviationMm
            : deviation.minDeviationMm
          ).toFixed(6),
        ),
      ],
    },
    {
      id: "C_FLATNESS_RMS",
      qpId: "30000000-0000-4000-8000-000000000002",
      xmlTag: "FlatnessCharacteristicNominal",
      characteristic: "flatness",
      symbol: "⏥",
      label: `${partName}_SurfaceFlatness`,
      featureId: "F_MACHINED_SURF",
      measured: rmsDev,
      status: flatnessStatus,
      qifStatus: rmsDev > tol + 1e-9 ? "FAIL" : "PASS",
      anchor: centerAnchor,
      devVec: [0, 0, rmsDev],
    },
    {
      id: "C_GOUGE_ENVELOPE",
      qpId: "30000000-0000-4000-8000-000000000003",
      xmlTag: "ProfileOfSurfaceCharacteristicNominal",
      characteristic: "profile_surface",
      symbol: "⌓",
      label: "Gouge_Envelope",
      featureId: "F_MACHINED_SURF",
      measured: gougeDepth,
      status: gougeStatus,
      qifStatus: gougeDepth > tol + 1e-9 ? "FAIL" : "PASS",
      anchor: gougeAnchor,
      devVec: [0, 0, -gougeDepth],
    },
    {
      id: "C_LEFTOVER_ENVELOPE",
      qpId: "30000000-0000-4000-8000-000000000004",
      xmlTag: "ProfileOfSurfaceCharacteristicNominal",
      characteristic: "profile_surface",
      symbol: "⌓",
      label: "Leftover_Envelope",
      featureId: "F_MACHINED_SURF",
      measured: leftoverHeight,
      status: leftoverStatus,
      qifStatus: leftoverHeight > tol + 1e-9 ? "FAIL" : "PASS",
      anchor: leftoverAnchor,
      devVec: [0, 0, leftoverHeight],
    },
  ];

  // 3. Emit QIF 3.0 XML document
  const deviceUncertainty = Number(Math.min(0.002, tol / 20).toFixed(6));
  const probingCount = Math.max(4, probeIndices.length);
  const escapedPartName = escapeXml(partName);

  const xmlLines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<QIFDocument versionQIF="3.0.0" qpId="a0000000-0000-4000-8000-000000000001">`,
    `  <Header>`,
    `    <Application><Name>ModelScript UMP-QIF Metrology Bridge</Name></Application>`,
    `    <PartName>${escapedPartName}</PartName>`,
    `    <FileUnits><PrimaryUnits><LinearUnit><UnitName>mm</UnitName></LinearUnit></PrimaryUnits></FileUnits>`,
    `  </Header>`,
    `  <DatumDefinitions>`,
    `    <DatumDefinition id="D_A" qpId="10000000-0000-4000-8000-000000000001">`,
    `      <DatumLabel>A</DatumLabel>`,
    `      <FeatureNominalIds><Id>F_DATUM_A</Id></FeatureNominalIds>`,
    `    </DatumDefinition>`,
    `  </DatumDefinitions>`,
    `  <Features>`,
    `    <PlaneFeatureNominal id="F_DATUM_A" qpId="20000000-0000-4000-8000-000000000001">`,
    `      <Name>PrimaryStockDatumPlane</Name>`,
    `      <Location>${centerAnchor[0]} ${centerAnchor[1]} ${centerAnchor[2]}</Location>`,
    `      <Normal>0 0 1</Normal>`,
    `      <ProbingPoints>4</ProbingPoints>`,
    `    </PlaneFeatureNominal>`,
    `    <PlaneFeatureNominal id="F_MACHINED_SURF" qpId="20000000-0000-4000-8000-000000000002">`,
    `      <Name>${escapedPartName}_MachinedSurface</Name>`,
    `      <Location>${centerAnchor[0]} ${centerAnchor[1]} ${centerAnchor[2]}</Location>`,
    `      <Normal>0 0 1</Normal>`,
    `      <ProbingPoints>${probingCount}</ProbingPoints>`,
    `    </PlaneFeatureNominal>`,
    `  </Features>`,
    `  <Characteristics>`,
  ];

  for (let i = 0; i < charSpecs.length; i++) {
    const c = charSpecs[i]!;
    xmlLines.push(`    <${c.xmlTag} id="${c.id}" qpId="${c.qpId}" balloonNumber="${i + 1}">`);
    xmlLines.push(`      <Name>${escapeXml(c.label)}</Name>`);
    xmlLines.push(`      <ToleranceValue>${tol}</ToleranceValue>`);
    xmlLines.push(`      <MaterialCondition>RFS</MaterialCondition>`);
    if (c.characteristic !== "flatness") {
      xmlLines.push(`      <DatumReferenceFrame>`);
      xmlLines.push(`        <DatumReference precedence="1"><DatumLabel>A</DatumLabel></DatumReference>`);
      xmlLines.push(`      </DatumReferenceFrame>`);
    }
    xmlLines.push(`      <FeatureNominalIds><Id>${c.featureId}</Id></FeatureNominalIds>`);
    xmlLines.push(`      <MeasurementDeviceId>CMM_UMP_1</MeasurementDeviceId>`);
    xmlLines.push(`    </${c.xmlTag}>`);
  }

  xmlLines.push(`  </Characteristics>`);
  xmlLines.push(`  <MeasurementResources>`);
  xmlLines.push(`    <MeasurementDevice id="CMM_UMP_1" qpId="40000000-0000-4000-8000-000000000001" deviceType="CMM">`);
  xmlLines.push(`      <Name>UMP_TouchProbe_G38_2</Name>`);
  xmlLines.push(`      <CalibrationUncertainty>${deviceUncertainty}</CalibrationUncertainty>`);
  xmlLines.push(`    </MeasurementDevice>`);
  xmlLines.push(`  </MeasurementResources>`);
  xmlLines.push(`  <Plan>`);
  for (let i = 0; i < charSpecs.length; i++) {
    const c = charSpecs[i]!;
    xmlLines.push(
      `    <PlanStep id="STEP_${i + 1}" stepNumber="${i + 1}" featureId="${c.featureId}" characteristicId="${c.id}" deviceId="CMM_UMP_1" probingPointCount="${probingCount}"/>`,
    );
  }
  xmlLines.push(`  </Plan>`);
  xmlLines.push(`  <MeasurementsResults>`);
  for (let i = 0; i < charSpecs.length; i++) {
    const c = charSpecs[i]!;
    xmlLines.push(
      `    <GeometricCharacteristicActual id="ACT_${i + 1}" characteristicNominalId="${c.id}" partSerialNumber="${escapedPartName}-001">`,
    );
    xmlLines.push(`      <MeasuredValue>${c.measured}</MeasuredValue>`);
    xmlLines.push(`      <DeviationVector>${c.devVec[0]} ${c.devVec[1]} ${c.devVec[2]}</DeviationVector>`);
    xmlLines.push(`      <Status>${c.qifStatus}</Status>`);
    xmlLines.push(`    </GeometricCharacteristicActual>`);
  }
  xmlLines.push(`  </MeasurementsResults>`);
  xmlLines.push(`</QIFDocument>`);

  const qifXml = xmlLines.join("\n");

  // 4. Build GdtOverlayPayload-compatible object
  const features: UmpGdtFeatureSummary[] = charSpecs.map((c) => ({
    id: c.id,
    label: c.label,
    characteristic: c.characteristic,
    toleranceMm: tol,
    measuredMm: c.measured,
    status: c.status,
    anchor: c.anchor,
  }));

  const failedCount = features.filter((f) => f.status === "FAIL").length;
  const passedCount = features.length - failedCount;
  const overallStatus: "PASS" | "MARGINAL" | "FAIL" =
    failedCount > 0 ? "FAIL" : features.some((f) => f.status === "MARGINAL") ? "MARGINAL" : "PASS";

  const gdtOverlay: UmpGdtOverlayPayload = {
    datums: [
      {
        label: "A",
        name: "PrimaryStockDatumPlane",
        anchor: centerAnchor,
        normal: [0, 0, 1],
        sourceRef: "D_A",
      },
    ],
    callouts: charSpecs.map((c) => ({
      id: c.id,
      label: c.label,
      characteristic: c.characteristic,
      symbol: c.symbol,
      tolerance: tol,
      unit: "mm",
      datums: c.characteristic !== "flatness" ? [{ label: "A" }] : [],
      anchor: c.anchor,
      measured: c.measured,
      status: c.status,
      sourceRef: c.id,
      note: `${c.label}: measured=${c.measured.toFixed(4)}mm (tol=${tol}mm, gouges=${deviation.gougeCount}, leftovers=${deviation.leftoverCount})`,
    })),
    features,
    overallStatus,
    passedCount,
    failedCount,
  };

  return {
    qifXml,
    probingSegments,
    gdtOverlay,
  };
}
