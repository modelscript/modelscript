// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fab-Calibrated DFM/DFA Rulepacks & Manufacturability Audit Engine.
 *
 * Calibrates DRC, fab DFM, assembly DFA, cost-cliff detection, and CM-specific
 * CPL pick-and-place rotation offsets against real PCB fabricator capabilities.
 */

import type { BomEntry, PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "../gerber.js";
import {
  CM_ADVANCED_HDI_RULES,
  CM_STANDARD_RULES,
  runDRC,
  type DRCPad,
  type DRCResult,
  type DRCViolation,
  type DesignRules,
  type DfaComponentInfo,
} from "./drc.js";
import type { Point2D, RenderTrace, RenderVia } from "./renderer.js";

// ── Public Types ──

export type FabProfileId =
  | "jlcpcb-standard-2l"
  | "jlcpcb-standard-4l"
  | "jlcpcb-hdi"
  | "pcbway-standard"
  | "sierra-proto"
  | "oshpark-2l"
  | "eurocircuits-std";

export interface FabCapabilityProfile {
  id: FabProfileId;
  name: string;
  version: string;
  tier: "standard" | "advanced" | "hdi";
  rules: DesignRules;
  solderMaskMinBridgeMm: number;
  minSilkscreenWidthMm: number;
  minDrillToDrillMm: number;
  minDrillToCopperMm: number;
  maxDrillAspectRatio: number;
  defaultBoardThicknessMm: number;
  maxLayers: number;
  supportsVippoWithoutUpcharge: boolean;
  vScoreMlccKeepoutMm: number;
  costCliffs: {
    minStandardTraceMm: number;
    minStandardClearanceMm: number;
    minStandardViaDrillMm: number;
    maxStandardLayers: number;
  };
  cplRotationOffsetsDeg: Record<string, number>;
}

export type DfmFixActionType =
  | "widen_trace"
  | "nudge_clearance"
  | "enlarge_drill"
  | "enlarge_annular_ring"
  | "move_via_out_of_pad"
  | "move_component_from_edge"
  | "rotate_cpl_offset"
  | "add_thermal_relief"
  | "switch_fab_profile"
  | "manual_review";

export interface DfmFixAction {
  type: DfmFixActionType;
  summary: string;
  params: Record<string, number | string>;
}

export interface FabDfmFinding {
  id: string;
  code: string;
  category: "drc" | "fab_dfm" | "dfa" | "cost_cliff" | "cpl_orientation";
  severity: "error" | "warning" | "info";
  rule: string;
  message: string;
  position?: Point2D | undefined;
  affectedObjects: string[];
  fixProposal: DfmFixAction;
}

export interface FabDfmOptions {
  profileId?: FabProfileId | undefined;
  boardThicknessMm?: number | undefined;
  layerCount?: number | undefined;
  checkCplOrientation?: boolean | undefined;
  checkCostCliffs?: boolean | undefined;
}

export interface CplCorrectionEntry {
  refDes: string;
  footprint: string;
  recommendedOffsetDeg: number;
  reason: string;
}

export interface FabDfmReport {
  profileId: FabProfileId;
  profileVersion: string;
  passed: boolean;
  fabReadinessScore: number;
  estimatedTier: "standard" | "advanced" | "hdi";
  errorCount: number;
  warningCount: number;
  infoCount: number;
  findings: FabDfmFinding[];
  drc: DRCResult;
  costCliffTriggers: string[];
  cplCorrections: CplCorrectionEntry[];
}

// ── Fab Profiles ──

const BASE_ASIAN_CM_CPL_OFFSETS: Record<string, number> = {
  "SOT-23": 180,
  SOT23: 180,
  QFN: 270,
  LQFP: 270,
  TQFP: 270,
  SOIC: 90,
  SOP: 90,
  TSSOP: 90,
  "SOD-123": 180,
  SOD123: 180,
  USB_C: 0,
  "USB-C": 0,
};

const BASE_WESTERN_CM_CPL_OFFSETS: Record<string, number> = {
  "SOT-23": 0,
  SOT23: 0,
  QFN: 270,
  LQFP: 270,
  TQFP: 270,
  SOIC: 90,
  SOP: 90,
  TSSOP: 90,
  "SOD-123": 180,
  SOD123: 180,
  USB_C: 0,
  "USB-C": 0,
};

export const FAB_PROFILES: Readonly<Record<FabProfileId, FabCapabilityProfile>> = {
  "jlcpcb-standard-2l": {
    id: "jlcpcb-standard-2l",
    name: "JLCPCB Standard 2-Layer",
    version: "2025.1",
    tier: "standard",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.127,
      minTraceWidth: 0.127,
      minViaDrill: 0.3,
      minAnnularRing: 0.1,
      boardEdgeClearance: 0.3,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.1,
    minSilkscreenWidthMm: 0.15,
    minDrillToDrillMm: 0.5,
    minDrillToCopperMm: 0.25,
    maxDrillAspectRatio: 8,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 2,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 2.5,
    costCliffs: {
      minStandardTraceMm: 0.127,
      minStandardClearanceMm: 0.127,
      minStandardViaDrillMm: 0.3,
      maxStandardLayers: 2,
    },
    cplRotationOffsetsDeg: { ...BASE_ASIAN_CM_CPL_OFFSETS },
  },
  "jlcpcb-standard-4l": {
    id: "jlcpcb-standard-4l",
    name: "JLCPCB Standard 4-Layer",
    version: "2025.1",
    tier: "standard",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.1,
      minTraceWidth: 0.1,
      minViaDrill: 0.2,
      minAnnularRing: 0.1,
      boardEdgeClearance: 0.3,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.08,
    minSilkscreenWidthMm: 0.15,
    minDrillToDrillMm: 0.45,
    minDrillToCopperMm: 0.2,
    maxDrillAspectRatio: 10,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 4,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 2.5,
    costCliffs: {
      minStandardTraceMm: 0.127,
      minStandardClearanceMm: 0.127,
      minStandardViaDrillMm: 0.3,
      maxStandardLayers: 4,
    },
    cplRotationOffsetsDeg: { ...BASE_ASIAN_CM_CPL_OFFSETS },
  },
  "jlcpcb-hdi": {
    id: "jlcpcb-hdi",
    name: "JLCPCB Advanced HDI (6+ Layer)",
    version: "2025.1",
    tier: "hdi",
    rules: {
      ...CM_ADVANCED_HDI_RULES,
      minClearance: 0.075,
      minTraceWidth: 0.075,
      minViaDrill: 0.15,
      minAnnularRing: 0.075,
      boardEdgeClearance: 0.2,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.075,
    minSilkscreenWidthMm: 0.12,
    minDrillToDrillMm: 0.35,
    minDrillToCopperMm: 0.15,
    maxDrillAspectRatio: 12,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 16,
    supportsVippoWithoutUpcharge: true,
    vScoreMlccKeepoutMm: 2.0,
    costCliffs: {
      minStandardTraceMm: 0.127,
      minStandardClearanceMm: 0.127,
      minStandardViaDrillMm: 0.3,
      maxStandardLayers: 4,
    },
    cplRotationOffsetsDeg: { ...BASE_ASIAN_CM_CPL_OFFSETS },
  },
  "pcbway-standard": {
    id: "pcbway-standard",
    name: "PCBWay Standard",
    version: "2025.1",
    tier: "standard",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.15,
      minTraceWidth: 0.15,
      minViaDrill: 0.3,
      minAnnularRing: 0.125,
      boardEdgeClearance: 0.3,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.1,
    minSilkscreenWidthMm: 0.15,
    minDrillToDrillMm: 0.5,
    minDrillToCopperMm: 0.25,
    maxDrillAspectRatio: 8,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 4,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 2.5,
    costCliffs: {
      minStandardTraceMm: 0.15,
      minStandardClearanceMm: 0.15,
      minStandardViaDrillMm: 0.3,
      maxStandardLayers: 2,
    },
    cplRotationOffsetsDeg: { ...BASE_ASIAN_CM_CPL_OFFSETS },
  },
  "sierra-proto": {
    id: "sierra-proto",
    name: "Sierra Circuits Proto",
    version: "2025.1",
    tier: "advanced",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.1,
      minTraceWidth: 0.1,
      minViaDrill: 0.2,
      minAnnularRing: 0.1,
      boardEdgeClearance: 0.25,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.09,
    minSilkscreenWidthMm: 0.13,
    minDrillToDrillMm: 0.4,
    minDrillToCopperMm: 0.2,
    maxDrillAspectRatio: 10,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 8,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 2.0,
    costCliffs: {
      minStandardTraceMm: 0.127,
      minStandardClearanceMm: 0.127,
      minStandardViaDrillMm: 0.25,
      maxStandardLayers: 4,
    },
    cplRotationOffsetsDeg: { ...BASE_WESTERN_CM_CPL_OFFSETS },
  },
  "oshpark-2l": {
    id: "oshpark-2l",
    name: "OSH Park 2-Layer",
    version: "2025.1",
    tier: "standard",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.1524,
      minTraceWidth: 0.1524,
      minViaDrill: 0.254,
      minAnnularRing: 0.127,
      boardEdgeClearance: 0.381,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.1,
    minSilkscreenWidthMm: 0.15,
    minDrillToDrillMm: 0.5,
    minDrillToCopperMm: 0.254,
    maxDrillAspectRatio: 8,
    defaultBoardThicknessMm: 1.6,
    maxLayers: 2,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 3.0,
    costCliffs: {
      minStandardTraceMm: 0.1524,
      minStandardClearanceMm: 0.1524,
      minStandardViaDrillMm: 0.254,
      maxStandardLayers: 2,
    },
    cplRotationOffsetsDeg: { ...BASE_WESTERN_CM_CPL_OFFSETS },
  },
  "eurocircuits-std": {
    id: "eurocircuits-std",
    name: "Eurocircuits Standard (Class 6C)",
    version: "2025.1",
    tier: "standard",
    rules: {
      ...CM_STANDARD_RULES,
      minClearance: 0.15,
      minTraceWidth: 0.15,
      minViaDrill: 0.25,
      minAnnularRing: 0.125,
      boardEdgeClearance: 0.3,
      checkAcidTraps: true,
      checkCopperBalance: true,
      checkTombstoning: true,
      checkIctTestpointCoverage: false,
      checkReflowShadowing: true,
    },
    solderMaskMinBridgeMm: 0.1,
    minSilkscreenWidthMm: 0.15,
    minDrillToDrillMm: 0.45,
    minDrillToCopperMm: 0.25,
    maxDrillAspectRatio: 8,
    defaultBoardThicknessMm: 1.55,
    maxLayers: 4,
    supportsVippoWithoutUpcharge: false,
    vScoreMlccKeepoutMm: 2.5,
    costCliffs: {
      minStandardTraceMm: 0.15,
      minStandardClearanceMm: 0.15,
      minStandardViaDrillMm: 0.3,
      maxStandardLayers: 4,
    },
    cplRotationOffsetsDeg: { ...BASE_WESTERN_CM_CPL_OFFSETS },
  },
};

export function getFabProfile(id: FabProfileId): FabCapabilityProfile {
  const profile = FAB_PROFILES[id];
  if (!profile) {
    throw new Error(`Unknown fab capability profile: ${String(id)}`);
  }
  return profile;
}

// ── Audit Engine ──

/**
 * Run a fab-calibrated DFM, DFA, DRC, cost-cliff, and CPL rotation audit on a PCB layout.
 */
export function runFabDfmAudit(layout: PCBLayout, options?: FabDfmOptions): FabDfmReport {
  const profile = getFabProfile(options?.profileId ?? "jlcpcb-standard-2l");
  const boardThicknessMm = options?.boardThicknessMm ?? profile.defaultBoardThicknessMm;
  const checkCplOrientation = options?.checkCplOrientation ?? true;
  const checkCostCliffs = options?.checkCostCliffs ?? true;

  const findings: FabDfmFinding[] = [];
  let findingIdx = 0;
  const nextId = (): string => `FAB-${findingIdx++}`;

  // 1. Convert PCBLayout -> DRCInput and run core DRC
  const renderTraces = buildPolylineTraces(layout.traces);
  const drcPads = convertPadsToDrcPads(layout);
  const renderVias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill * 0.5 + v.annularRing,
    drillRadius: v.drill * 0.5,
    netId: v.net,
    selected: false,
  }));
  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const outlineHoles: Point2D[][] | undefined = layout.outline?.holes?.map((hole) => hole.map(([x, y]) => ({ x, y })));

  const expectedNets = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    expectedNets.set(
      net.id,
      net.pins.map((p) => p.name),
    );
  }

  const components = buildDfaComponents(layout);
  const keepoutZones = layout.keepouts?.map((k) => ({
    layer: k.layer,
    vertices: k.vertices.map(([x, y]) => ({ x, y })),
    ...(k.noTracks !== undefined ? { noTracks: k.noTracks } : {}),
    ...(k.noVias !== undefined ? { noVias: k.noVias } : {}),
  }));
  const silkscreenSegments = extractSilkscreenSegments(layout);

  const drc = runDRC({
    traces: renderTraces,
    pads: drcPads,
    vias: renderVias,
    boardOutline,
    rules: profile.rules,
    expectedNets,
    solderMaskMinBridgeMm: profile.solderMaskMinBridgeMm,
    ...(components.length > 0 ? { components } : {}),
    ...(outlineHoles !== undefined && outlineHoles.length > 0 ? { outlineHoles } : {}),
    ...(keepoutZones !== undefined && keepoutZones.length > 0 ? { keepoutZones } : {}),
    ...(silkscreenSegments.length > 0 ? { silkscreenSegments } : {}),
  });

  for (const violation of drc.violations) {
    findings.push(mapDrcViolationToFinding(violation, profile, nextId()));
  }

  // 2. Silkscreen minimum stroke width check
  for (const seg of silkscreenSegments) {
    if (seg.width > 0 && seg.width < profile.minSilkscreenWidthMm) {
      findings.push({
        id: nextId(),
        code: "FAB-SILK-WIDTH",
        category: "fab_dfm",
        severity: "warning",
        rule: "min-silkscreen-width",
        message: `Silkscreen stroke width ${seg.width.toFixed(3)}mm on ${seg.layer} is below ${profile.name} minimum ${profile.minSilkscreenWidthMm.toFixed(3)}mm.`,
        position: { x: (seg.start.x + seg.end.x) * 0.5, y: (seg.start.y + seg.end.y) * 0.5 },
        affectedObjects: [seg.layer],
        fixProposal: {
          type: "widen_trace",
          summary: `Increase silkscreen stroke width to at least ${profile.minSilkscreenWidthMm.toFixed(3)}mm.`,
          params: {
            currentWidthMm: seg.width,
            targetWidthMm: profile.minSilkscreenWidthMm,
          },
        },
      });
    }
  }

  // 3. Drill aspect ratio check (boardThicknessMm / drill > maxDrillAspectRatio)
  for (const via of layout.vias) {
    if (via.drill <= 0) continue;
    const aspectRatio = boardThicknessMm / via.drill;
    if (aspectRatio > profile.maxDrillAspectRatio) {
      const targetDrillMm = Math.max(
        profile.rules.minViaDrill,
        Number((boardThicknessMm / profile.maxDrillAspectRatio).toFixed(3)),
      );
      findings.push({
        id: nextId(),
        code: "FAB-DRILL-ASPECT-RATIO",
        category: "fab_dfm",
        severity: "error",
        rule: "max-drill-aspect-ratio",
        message: `Via drill ${via.drill.toFixed(3)}mm on net '${via.net}' yields aspect ratio ${aspectRatio.toFixed(1)}:1 (> ${profile.maxDrillAspectRatio}:1 max for ${boardThicknessMm.toFixed(2)}mm board).`,
        position: { x: via.center[0], y: via.center[1] },
        affectedObjects: [via.net],
        fixProposal: {
          type: "enlarge_drill",
          summary: `Enlarge via drill to >= ${targetDrillMm.toFixed(3)}mm or reduce board thickness to keep aspect ratio <= ${profile.maxDrillAspectRatio}:1.`,
          params: {
            currentDrillMm: via.drill,
            targetDrillMm,
            aspectRatio: Number(aspectRatio.toFixed(2)),
            maxAspectRatio: profile.maxDrillAspectRatio,
          },
        },
      });
    }
  }

  // 4. Drill-to-drill spacing check (via-to-via, via-to-PTH, PTH-to-PTH)
  const drillFeatures: Array<{ x: number; y: number; radius: number; label: string }> = [];
  for (let i = 0; i < layout.vias.length; i++) {
    const v = layout.vias[i]!;
    if (v.drill > 0) {
      drillFeatures.push({ x: v.center[0], y: v.center[1], radius: v.drill * 0.5, label: v.net || `via-${i}` });
    }
  }
  for (const pad of layout.pads) {
    const d = effectivePadDrill(pad);
    if (d > 0) {
      drillFeatures.push({ x: pad.center[0], y: pad.center[1], radius: d * 0.5, label: pad.component || pad.net });
    }
  }
  for (let i = 0; i < drillFeatures.length; i++) {
    const a = drillFeatures[i]!;
    for (let j = i + 1; j < drillFeatures.length; j++) {
      const b = drillFeatures[j]!;
      const wallToWall = Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius;
      if (wallToWall < profile.minDrillToDrillMm) {
        findings.push({
          id: nextId(),
          code: "FAB-DRILL-TO-DRILL",
          category: "fab_dfm",
          severity: "error",
          rule: "min-drill-to-drill",
          message: `Drill-to-drill wall spacing ${wallToWall.toFixed(3)}mm between '${a.label}' and '${b.label}' is below ${profile.minDrillToDrillMm.toFixed(3)}mm.`,
          position: { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 },
          affectedObjects: [a.label, b.label],
          fixProposal: {
            type: "nudge_clearance",
            summary: `Increase hole-to-hole wall spacing to at least ${profile.minDrillToDrillMm.toFixed(3)}mm to prevent drill breakage.`,
            params: {
              currentWallToWallMm: Number(wallToWall.toFixed(4)),
              requiredMm: profile.minDrillToDrillMm,
            },
          },
        });
      }
    }
  }

  // 5. Drill-to-copper check (via drill wall to unrelated pad/trace)
  for (const via of layout.vias) {
    if (via.drill <= 0) continue;
    const drillR = via.drill * 0.5;
    const vc: Point2D = { x: via.center[0], y: via.center[1] };

    for (const pad of drcPads) {
      if (pad.netId === via.net) continue;
      const distToCopper = pointToPadDist(vc, pad) - drillR;
      if (distToCopper < profile.minDrillToCopperMm) {
        findings.push({
          id: nextId(),
          code: "FAB-DRILL-TO-COPPER",
          category: "fab_dfm",
          severity: "error",
          rule: "min-drill-to-copper",
          message: `Via drill wall on '${via.net}' is ${distToCopper.toFixed(3)}mm from unrelated pad ${pad.component}.${pad.pinName} (< ${profile.minDrillToCopperMm.toFixed(3)}mm).`,
          position: { x: (vc.x + pad.center.x) * 0.5, y: (vc.y + pad.center.y) * 0.5 },
          affectedObjects: [via.net, pad.component, pad.netId],
          fixProposal: {
            type: "nudge_clearance",
            summary: `Move via or pad so drill-wall-to-copper spacing is at least ${profile.minDrillToCopperMm.toFixed(3)}mm.`,
            params: {
              currentClearanceMm: Number(distToCopper.toFixed(4)),
              requiredMm: profile.minDrillToCopperMm,
            },
          },
        });
      }
    }

    for (const trace of layout.traces) {
      if (trace.net === via.net) continue;
      const distToCopper =
        pointToSegmentDist(vc, { x: trace.start[0], y: trace.start[1] }, { x: trace.end[0], y: trace.end[1] }) -
        trace.width * 0.5 -
        drillR;
      if (distToCopper < profile.minDrillToCopperMm) {
        findings.push({
          id: nextId(),
          code: "FAB-DRILL-TO-COPPER",
          category: "fab_dfm",
          severity: "error",
          rule: "min-drill-to-copper",
          message: `Via drill wall on '${via.net}' is ${distToCopper.toFixed(3)}mm from unrelated trace '${trace.net}' (< ${profile.minDrillToCopperMm.toFixed(3)}mm).`,
          position: vc,
          affectedObjects: [via.net, trace.net],
          fixProposal: {
            type: "nudge_clearance",
            summary: `Reroute trace '${trace.net}' or move via so drill-wall-to-copper spacing is >= ${profile.minDrillToCopperMm.toFixed(3)}mm.`,
            params: {
              currentClearanceMm: Number(distToCopper.toFixed(4)),
              requiredMm: profile.minDrillToCopperMm,
            },
          },
        });
      }
    }
  }

  // 6. Via-in-pad (VIPPO) detection
  const smdPads = layout.pads.filter((p) => effectivePadDrill(p) <= 0);
  let hasVippo = false;
  for (const via of layout.vias) {
    for (const pad of smdPads) {
      if (isViaInsideSmdPad(via, pad)) {
        hasVippo = true;
        if (!profile.supportsVippoWithoutUpcharge) {
          findings.push({
            id: nextId(),
            code: "FAB-VIPPO",
            category: "fab_dfm",
            severity: "warning",
            rule: "via-in-pad",
            message: `Via on net '${via.net}' is placed inside SMD pad of ${pad.component}; ${profile.name} requires plugged/capped VIPPO upcharge or risks solder wicking.`,
            position: { x: via.center[0], y: via.center[1] },
            affectedObjects: [pad.component, via.net],
            fixProposal: {
              type: "move_via_out_of_pad",
              summary: `Fan out via outside SMD pad of ${pad.component} (dog-bone) or upgrade to an HDI VIPPO profile.`,
              params: {
                padCenterX: pad.center[0],
                padCenterY: pad.center[1],
                padWidth: pad.width,
                padHeight: pad.height,
                viaX: via.center[0],
                viaY: via.center[1],
              },
            },
          });
        }
        break;
      }
    }
  }

  // 7. Depanelization stress (MLCC / BGA near board outline edge)
  if (boardOutline.length >= 3) {
    const padCentroids = computeComponentPadCentroids(layout.pads);
    for (const comp of layout.netlist.components) {
      const footprint = comp.placement?.footprint ?? layout.bom?.[comp.name]?.footprint ?? "";
      const center = comp.placement ? { x: comp.placement.x, y: comp.placement.y } : padCentroids.get(comp.name);
      if (!center) continue;

      const isMlcc = /^C\d+/i.test(comp.name) && !/cp_elec|radial/i.test(footprint);
      const isBga = /bga/i.test(footprint);
      if (!isMlcc && !isBga) continue;

      const edgeDist = minDistToPolygon(center, boardOutline);
      if (edgeDist < profile.vScoreMlccKeepoutMm) {
        findings.push({
          id: nextId(),
          code: isBga ? "DFA-BGA-EDGE-STRESS" : "DFA-MLCC-EDGE-STRESS",
          category: "dfa",
          severity: "warning",
          rule: "depanelization-edge-keepout",
          message: `${isBga ? "BGA" : "MLCC"} ${comp.name} is ${edgeDist.toFixed(2)}mm from board outline edge (< ${profile.vScoreMlccKeepoutMm.toFixed(2)}mm keepout), risking flex cracking during V-score/depanelization.`,
          position: center,
          affectedObjects: [comp.name],
          fixProposal: {
            type: "move_component_from_edge",
            summary: `Move ${comp.name} inward to at least ${profile.vScoreMlccKeepoutMm.toFixed(2)}mm from the board edge.`,
            params: {
              requiredKeepoutMm: profile.vScoreMlccKeepoutMm,
              currentEdgeDistMm: Number(edgeDist.toFixed(4)),
              refDes: comp.name,
            },
          },
        });
      }
    }
  }

  // 8. Layer count & Cost-tier cliff audit
  const layerCount = inferLayerCount(layout, options?.layerCount);
  if (layerCount > profile.maxLayers) {
    findings.push({
      id: nextId(),
      code: "FAB-EXCEEDS-MAX-LAYERS",
      category: "fab_dfm",
      severity: "error",
      rule: "max-layer-count",
      message: `Design uses ${layerCount} copper layers, exceeding ${profile.name} maximum of ${profile.maxLayers} layers.`,
      affectedObjects: ["Stackup"],
      fixProposal: {
        type: "switch_fab_profile",
        summary: `Switch to a fab profile supporting >= ${layerCount} copper layers (e.g. 'jlcpcb-standard-4l' or 'jlcpcb-hdi').`,
        params: {
          currentLayers: layerCount,
          maxLayers: profile.maxLayers,
        },
      },
    });
  }

  const costCliffTriggers: string[] = [];
  let minTraceFound = Infinity;
  for (const t of layout.traces) {
    if (t.width < minTraceFound) minTraceFound = t.width;
  }
  let minViaDrillFound = Infinity;
  for (const v of layout.vias) {
    if (v.drill > 0 && v.drill < minViaDrillFound) minViaDrillFound = v.drill;
  }
  const minClearanceFound = computeMinimumCopperClearance(renderTraces, drcPads, renderVias);

  if (checkCostCliffs) {
    if (minTraceFound < profile.costCliffs.minStandardTraceMm) {
      const trigger = `trace-width:${minTraceFound.toFixed(3)}mm<${profile.costCliffs.minStandardTraceMm.toFixed(3)}mm`;
      costCliffTriggers.push(trigger);
      findings.push({
        id: nextId(),
        code: "COST-CLIFF-TRACE-WIDTH",
        category: "cost_cliff",
        severity: "info",
        rule: "cost-cliff-trace-width",
        message: `Minimum trace width ${minTraceFound.toFixed(3)}mm crosses below standard pricing threshold ${profile.costCliffs.minStandardTraceMm.toFixed(3)}mm.`,
        affectedObjects: ["Traces"],
        fixProposal: {
          type: "widen_trace",
          summary: `Widen traces to >= ${profile.costCliffs.minStandardTraceMm.toFixed(3)}mm to stay within standard pricing tier.`,
          params: {
            currentMinWidthMm: Number(minTraceFound.toFixed(4)),
            targetWidthMm: profile.costCliffs.minStandardTraceMm,
          },
        },
      });
    }

    if (minClearanceFound < profile.costCliffs.minStandardClearanceMm) {
      const trigger = `clearance:${minClearanceFound.toFixed(3)}mm<${profile.costCliffs.minStandardClearanceMm.toFixed(3)}mm`;
      costCliffTriggers.push(trigger);
      findings.push({
        id: nextId(),
        code: "COST-CLIFF-CLEARANCE",
        category: "cost_cliff",
        severity: "info",
        rule: "cost-cliff-clearance",
        message: `Minimum copper clearance ${minClearanceFound.toFixed(3)}mm crosses below standard pricing threshold ${profile.costCliffs.minStandardClearanceMm.toFixed(3)}mm.`,
        affectedObjects: ["Clearance"],
        fixProposal: {
          type: "nudge_clearance",
          summary: `Increase copper clearance to >= ${profile.costCliffs.minStandardClearanceMm.toFixed(3)}mm to avoid advanced process upcharges.`,
          params: {
            currentMinClearanceMm: Number(minClearanceFound.toFixed(4)),
            targetClearanceMm: profile.costCliffs.minStandardClearanceMm,
          },
        },
      });
    }

    if (minViaDrillFound < profile.costCliffs.minStandardViaDrillMm) {
      const trigger = `via-drill:${minViaDrillFound.toFixed(3)}mm<${profile.costCliffs.minStandardViaDrillMm.toFixed(3)}mm`;
      costCliffTriggers.push(trigger);
      findings.push({
        id: nextId(),
        code: "COST-CLIFF-VIA-DRILL",
        category: "cost_cliff",
        severity: "info",
        rule: "cost-cliff-via-drill",
        message: `Minimum via drill ${minViaDrillFound.toFixed(3)}mm crosses below standard pricing threshold ${profile.costCliffs.minStandardViaDrillMm.toFixed(3)}mm.`,
        affectedObjects: ["Vias"],
        fixProposal: {
          type: "enlarge_drill",
          summary: `Enlarge via drills to >= ${profile.costCliffs.minStandardViaDrillMm.toFixed(3)}mm to remain on standard drill pricing.`,
          params: {
            currentMinDrillMm: Number(minViaDrillFound.toFixed(4)),
            targetDrillMm: profile.costCliffs.minStandardViaDrillMm,
          },
        },
      });
    }

    if (layerCount > profile.costCliffs.maxStandardLayers) {
      const trigger = `layers:${layerCount}>${profile.costCliffs.maxStandardLayers}`;
      costCliffTriggers.push(trigger);
      findings.push({
        id: nextId(),
        code: "COST-CLIFF-LAYERS",
        category: "cost_cliff",
        severity: "info",
        rule: "cost-cliff-layer-count",
        message: `Layer count (${layerCount}) exceeds ${profile.name} standard tier limit of ${profile.costCliffs.maxStandardLayers} layers.`,
        affectedObjects: ["Stackup"],
        fixProposal: {
          type: "switch_fab_profile",
          summary: `Switch to a ${layerCount}-layer capable profile or consolidate routing onto ${profile.costCliffs.maxStandardLayers} layers.`,
          params: {
            currentLayers: layerCount,
            maxStandardLayers: profile.costCliffs.maxStandardLayers,
          },
        },
      });
    }

    if (hasVippo) {
      costCliffTriggers.push("vippo:via-in-pad");
      if (profile.supportsVippoWithoutUpcharge) {
        findings.push({
          id: nextId(),
          code: "COST-CLIFF-VIPPO",
          category: "cost_cliff",
          severity: "info",
          rule: "cost-cliff-vippo",
          message: "Via-in-pad (VIPPO) detected; requires HDI plugged & capped via process.",
          affectedObjects: ["Vias"],
          fixProposal: {
            type: "move_via_out_of_pad",
            summary: "Fan out vias outside SMD pads if targeting a lower-cost standard PCB tier.",
            params: {},
          },
        });
      }
    }
  }

  let estimatedTier: "standard" | "advanced" | "hdi" = "standard";
  if (hasVippo || layerCount >= 6 || minTraceFound < 0.09 || minClearanceFound < 0.09 || minViaDrillFound < 0.2) {
    estimatedTier = "hdi";
  } else if (costCliffTriggers.length > 0) {
    estimatedTier = "advanced";
  }

  // 9. CPL rotation offset audit
  const cplCorrections: CplCorrectionEntry[] = [];
  if (checkCplOrientation) {
    const offsetKeys = Object.entries(profile.cplRotationOffsetsDeg).sort((a, b) => b[0].length - a[0].length);
    for (const comp of layout.netlist.components) {
      const footprint = comp.placement?.footprint ?? layout.bom?.[comp.name]?.footprint;
      if (!footprint) continue;
      const fpLower = footprint.toLowerCase();
      for (const [pattern, offsetDeg] of offsetKeys) {
        if (!fpLower.includes(pattern.toLowerCase())) continue;
        if (offsetDeg !== 0) {
          const reason = `${profile.name} tape-and-reel convention applies a ${offsetDeg}° CPL offset for '${footprint}' (matched '${pattern}').`;
          cplCorrections.push({
            refDes: comp.name,
            footprint,
            recommendedOffsetDeg: offsetDeg,
            reason,
          });
          findings.push({
            id: nextId(),
            code: "CPL-ROTATION-OFFSET",
            category: "cpl_orientation",
            severity: "info",
            rule: "cpl-rotation-offset",
            message: `Component ${comp.name} (${footprint}) needs a ${offsetDeg}° CPL rotation offset for ${profile.name}.`,
            ...(comp.placement ? { position: { x: comp.placement.x, y: comp.placement.y } } : {}),
            affectedObjects: [comp.name],
            fixProposal: {
              type: "rotate_cpl_offset",
              summary: `Apply ${offsetDeg}° rotation offset to ${comp.name} (${footprint}) in CPL output.`,
              params: {
                refDes: comp.name,
                footprint,
                offsetDeg,
                currentAngleDeg: comp.placement?.angle ?? 0,
                correctedAngleDeg: ((((comp.placement?.angle ?? 0) + offsetDeg) % 360) + 360) % 360,
              },
            },
          });
        }
        break;
      }
    }
  }

  // 10. Compute final score and summary counts
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const f of findings) {
    if (f.severity === "error") errorCount++;
    else if (f.severity === "warning") warningCount++;
    else infoCount++;
  }
  const fabReadinessScore = Math.max(0, Math.min(100, 100 - errorCount * 12 - warningCount * 4 - infoCount * 1));

  return {
    profileId: profile.id,
    profileVersion: profile.version,
    passed: errorCount === 0,
    fabReadinessScore,
    estimatedTier,
    errorCount,
    warningCount,
    infoCount,
    findings,
    drc,
    costCliffTriggers,
    cplCorrections,
  };
}

// ── Layout Conversion Helpers ──

function pointsClose(a: Point2D, b: Point2D, eps = 1e-5): boolean {
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
}

/**
 * Chain connected TraceSegments sharing (net, layer, width) into RenderTrace polylines
 * so DRC checks (including acid-trap angle detection) operate across segment bends.
 */
function buildPolylineTraces(segments: TraceSegment[]): RenderTrace[] {
  const groups = new Map<string, TraceSegment[]>();
  for (const seg of segments) {
    const key = `${seg.net}\0${seg.layer}\0${seg.width.toFixed(6)}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(seg);
  }

  const out: RenderTrace[] = [];
  for (const group of groups.values()) {
    const used = new Array<boolean>(group.length).fill(false);
    for (let i = 0; i < group.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      const seed = group[i]!;
      const pts: Point2D[] = [
        { x: seed.start[0], y: seed.start[1] },
        { x: seed.end[0], y: seed.end[1] },
      ];

      let extended = true;
      while (extended) {
        extended = false;
        const head = pts[0]!;
        const tail = pts[pts.length - 1]!;
        for (let j = 0; j < group.length; j++) {
          if (used[j]) continue;
          const cand = group[j]!;
          const cStart: Point2D = { x: cand.start[0], y: cand.start[1] };
          const cEnd: Point2D = { x: cand.end[0], y: cand.end[1] };
          if (pointsClose(tail, cStart)) {
            pts.push(cEnd);
            used[j] = true;
            extended = true;
            break;
          }
          if (pointsClose(tail, cEnd)) {
            pts.push(cStart);
            used[j] = true;
            extended = true;
            break;
          }
          if (pointsClose(head, cEnd)) {
            pts.unshift(cStart);
            used[j] = true;
            extended = true;
            break;
          }
          if (pointsClose(head, cStart)) {
            pts.unshift(cEnd);
            used[j] = true;
            extended = true;
            break;
          }
        }
      }

      out.push({
        points: pts,
        width: seed.width,
        layer: seed.layer,
        netId: seed.net,
        selected: false,
      });
    }
  }
  return out;
}

function convertPadsToDrcPads(layout: PCBLayout): DRCPad[] {
  // Build lookup of (component, netId) -> unused local pin names from netlist
  const pinPool = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    for (const pin of net.pins) {
      const key = `${pin.component}\0${net.id}`;
      let list = pinPool.get(key);
      if (!list) {
        list = [];
        pinPool.set(key, list);
      }
      list.push(pin.localName);
    }
  }

  const compPadCounts = new Map<string, number>();
  return layout.pads.map((p) => {
    const compCount = (compPadCounts.get(p.component) ?? 0) + 1;
    compPadCounts.set(p.component, compCount);

    const pool = pinPool.get(`${p.component}\0${p.net}`);
    const pinName = pool && pool.length > 0 ? pool.shift()! : String(compCount);

    const drill = effectivePadDrill(p);
    const padType = drill > 0 ? (p.plated === false ? "np_thru_hole" : "thru_hole") : "smd";

    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName,
      selected: false,
      type: padType,
      ...(p.layers !== undefined ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
    };
  });
}

function extractBomHeightMm(bomEntry: BomEntry | undefined, footprint: string): number | undefined {
  if (bomEntry) {
    const rawHeight = (bomEntry as unknown as Record<string, unknown>)["heightMm"];
    if (typeof rawHeight === "number" && Number.isFinite(rawHeight)) {
      return rawHeight;
    }
  }
  const fp = footprint.toLowerCase();
  if (fp.includes("cp_elec") || fp.includes("radial") || fp.includes("inductor_smd")) return 5.0;
  if (fp.includes("0201") || fp.includes("0402")) return 0.5;
  if (fp.includes("0603")) return 0.8;
  if (fp.includes("0805")) return 1.0;
  return undefined;
}

function buildDfaComponents(layout: PCBLayout): DfaComponentInfo[] {
  const out: DfaComponentInfo[] = [];
  for (const comp of layout.netlist.components) {
    if (!comp.placement) continue;
    const bomEntry = layout.bom?.[comp.name];
    const footprint = comp.placement.footprint ?? bomEntry?.footprint ?? "";
    const heightMm = extractBomHeightMm(bomEntry, footprint);
    out.push({
      name: comp.name,
      footprint,
      center: { x: comp.placement.x, y: comp.placement.y },
      ...(heightMm !== undefined ? { heightMm } : {}),
    });
  }
  return out;
}

function extractSilkscreenSegments(
  layout: PCBLayout,
): Array<{ layer: string; start: Point2D; end: Point2D; width: number }> {
  if (!layout.graphicLines || layout.graphicLines.length === 0) return [];
  const out: Array<{ layer: string; start: Point2D; end: Point2D; width: number }> = [];
  for (const line of layout.graphicLines) {
    const l = line.layer.toLowerCase();
    if (!l.includes("silk")) continue;
    out.push({
      layer: line.layer,
      start: { x: line.start[0], y: line.start[1] },
      end: { x: line.end[0], y: line.end[1] },
      width: line.width,
    });
  }
  return out;
}

function mapDrcViolationToFinding(v: DRCViolation, profile: FabCapabilityProfile, id: string): FabDfmFinding {
  switch (v.rule) {
    case "min-trace-width":
      return {
        id,
        code: "DRC-TRACE-WIDTH",
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "widen_trace",
          summary: `Widen trace on net '${v.affectedObjects[0] ?? ""}' to at least ${profile.rules.minTraceWidth.toFixed(3)}mm.`,
          params: {
            targetWidthMm: profile.rules.minTraceWidth,
            netId: v.affectedObjects[0] ?? "",
          },
        },
      };
    case "copper-clearance":
      return {
        id,
        code: "DRC-CLEARANCE",
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "nudge_clearance",
          summary: `Increase copper-to-copper spacing to at least ${profile.rules.minClearance.toFixed(3)}mm.`,
          params: {
            minClearanceMm: profile.rules.minClearance,
          },
        },
      };
    case "min-via-drill":
      return {
        id,
        code: "DRC-VIA-DRILL",
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "enlarge_drill",
          summary: `Enlarge via drill to at least ${profile.rules.minViaDrill.toFixed(3)}mm.`,
          params: {
            targetDrillMm: profile.rules.minViaDrill,
          },
        },
      };
    case "min-annular-ring":
      return {
        id,
        code: "DRC-ANNULAR-RING",
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "enlarge_annular_ring",
          summary: `Increase via pad outer diameter so annular ring is >= ${profile.rules.minAnnularRing.toFixed(3)}mm.`,
          params: {
            targetAnnularRingMm: profile.rules.minAnnularRing,
          },
        },
      };
    case "board-edge-clearance":
      return {
        id,
        code: "DRC-EDGE-CLEARANCE",
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "move_component_from_edge",
          summary: `Move feature inward to maintain >= ${profile.rules.boardEdgeClearance.toFixed(3)}mm clearance from board edge.`,
          params: {
            requiredClearanceMm: profile.rules.boardEdgeClearance,
          },
        },
      };
    case "tombstoning-risk":
      return {
        id,
        code: "DFA-TOMBSTONING",
        category: "dfa",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "add_thermal_relief",
          summary: `Add thermal relief spokes or balance trace widths on ${v.affectedObjects[0] ?? "component"} pads to prevent tombstoning.`,
          params: {
            component: v.affectedObjects[0] ?? "",
          },
        },
      };
    case "reflow-shadow":
      return {
        id,
        code: "DFA-REFLOW-SHADOW",
        category: "dfa",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "manual_review",
          summary:
            "Increase spacing (>= 4.0mm) between tall and low-profile components or orient parallel to reflow airflow.",
          params: {
            minSpacingMm: 4.0,
          },
        },
      };
    case "courtyard-overlap":
      return {
        id,
        code: "DFA-COURTYARD-OVERLAP",
        category: "dfa",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "nudge_clearance",
          summary: "Separate overlapping component courtyards to ensure SMT nozzle clearance.",
          params: {},
        },
      };
    case "acid-trap":
      return {
        id,
        code: "DFM-ACID-TRAP",
        category: "fab_dfm",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "manual_review",
          summary: `Chamfer or reroute acute trace bend to >= ${profile.rules.minAcidTrapAngleDeg ?? 90}° to prevent acid traps.`,
          params: {
            minAngleDeg: profile.rules.minAcidTrapAngleDeg ?? 90,
          },
        },
      };
    case "copper-imbalance":
      return {
        id,
        code: "DFM-COPPER-IMBALANCE",
        category: "fab_dfm",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "manual_review",
          summary: "Add balanced copper pours or thieving dots across top and bottom layers to prevent reflow warpage.",
          params: {
            maxImbalanceRatio: profile.rules.maxCopperImbalanceRatio ?? 0.3,
          },
        },
      };
    case "solder-mask-bridge":
      return {
        id,
        code: "DFM-MASK-BRIDGE",
        category: "fab_dfm",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "nudge_clearance",
          summary: `Increase pad spacing or reduce solder mask expansion to preserve >= ${profile.solderMaskMinBridgeMm.toFixed(3)}mm solder mask web.`,
          params: {
            minBridgeMm: profile.solderMaskMinBridgeMm,
          },
        },
      };
    case "silkscreen-over-pad":
      return {
        id,
        code: "DFM-SILK-OVER-PAD",
        category: "fab_dfm",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "manual_review",
          summary: "Clip or move silkscreen graphics clear of exposed solder pads.",
          params: {},
        },
      };
    default:
      return {
        id,
        code: `DRC-${v.rule.toUpperCase()}`,
        category: "drc",
        severity: v.severity,
        rule: v.rule,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
        fixProposal: {
          type: "manual_review",
          summary: v.message,
          params: {},
        },
      };
  }
}

// ── Geometry & Inspection Helpers ──

function effectivePadDrill(pad: PadDefinition): number {
  if (pad.drillWidth !== undefined && pad.drillHeight !== undefined) {
    const minDim = Math.min(pad.drillWidth, pad.drillHeight);
    if (minDim > 0) {
      return pad.drill > 0 ? Math.min(pad.drill, minDim) : minDim;
    }
  }
  return pad.drill;
}

function isViaInsideSmdPad(via: ViaDefinition, pad: PadDefinition): boolean {
  const dx = via.center[0] - pad.center[0];
  const dy = via.center[1] - pad.center[1];
  if (pad.rotation && Math.abs(pad.rotation % 360) > 1e-4) {
    const rad = (-pad.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const lx = dx * cos - dy * sin;
    const ly = dx * sin + dy * cos;
    return Math.abs(lx) <= pad.width / 2 && Math.abs(ly) <= pad.height / 2;
  }
  return Math.abs(dx) <= pad.width / 2 && Math.abs(dy) <= pad.height / 2;
}

function computeComponentPadCentroids(pads: PadDefinition[]): Map<string, Point2D> {
  const accum = new Map<string, { sx: number; sy: number; count: number }>();
  for (const p of pads) {
    if (!p.component) continue;
    let entry = accum.get(p.component);
    if (!entry) {
      entry = { sx: 0, sy: 0, count: 0 };
      accum.set(p.component, entry);
    }
    entry.sx += p.center[0];
    entry.sy += p.center[1];
    entry.count++;
  }
  const out = new Map<string, Point2D>();
  for (const [comp, e] of accum) {
    out.set(comp, { x: e.sx / e.count, y: e.sy / e.count });
  }
  return out;
}

function inferLayerCount(layout: PCBLayout, explicitLayerCount?: number): number {
  if (explicitLayerCount !== undefined && explicitLayerCount > 0) {
    return explicitLayerCount;
  }
  const stackupCopper = layout.stackup?.filter((s) => s.type === "CONDUCTOR").length ?? 0;
  const copperLayers = new Set<string>();
  const addLayer = (layer: string): void => {
    const l = layer.trim().toLowerCase();
    if (!l || l === "*.cu" || l === "all") return;
    if (l.includes("copper") || l.endsWith(".cu") || l === "top" || l === "bottom") {
      copperLayers.add(l);
    }
  };
  for (const t of layout.traces) addLayer(t.layer);
  for (const p of layout.pads) {
    addLayer(p.layer);
    if (p.layers) {
      for (const l of p.layers) addLayer(l);
    }
  }
  for (const z of layout.zones ?? []) addLayer(z.layer);
  for (const neg of layout.negativePlaneLayers ?? []) addLayer(neg);

  let inferred = Math.max(2, stackupCopper, copperLayers.size);
  for (const l of copperLayers) {
    if (l.includes("inner") || /^in\d+\.cu$/.test(l)) {
      inferred = Math.max(inferred, 4);
    }
  }
  return inferred;
}

function pointToPadDist(pt: Point2D, pad: DRCPad): number {
  if (pad.shape === "circle") {
    return Math.hypot(pt.x - pad.center.x, pt.y - pad.center.y) - pad.width * 0.5;
  }
  const hx = pad.width * 0.5;
  const hy = pad.height * 0.5;
  const dx = Math.abs(pt.x - pad.center.x) - hx;
  const dy = Math.abs(pt.y - pad.center.y) - hy;
  if (dx > 0 || dy > 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function minDistToPolygon(point: Point2D, polygon: Point2D[]): number {
  let minDist = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!;
    const b = polygon[(i + 1) % polygon.length]!;
    const d = pointToSegmentDist(point, a, b);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function segmentsIntersect(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const ccw = (p1: Point2D, p2: Point2D, p3: Point2D) => (p3.y - p1.y) * (p2.x - p1.x) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function segmentToSegmentDist(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDist(a1, b1, b2),
    pointToSegmentDist(a2, b1, b2),
    pointToSegmentDist(b1, a1, a2),
    pointToSegmentDist(b2, a1, a2),
  );
}

function padToPadClearance(p1: DRCPad, p2: DRCPad): number {
  if (p1.shape === "circle" && p2.shape === "circle") {
    return Math.hypot(p1.center.x - p2.center.x, p1.center.y - p2.center.y) - p1.width * 0.5 - p2.width * 0.5;
  }
  const dx = Math.abs(p1.center.x - p2.center.x) - (p1.width * 0.5 + p2.width * 0.5);
  const dy = Math.abs(p1.center.y - p2.center.y) - (p1.height * 0.5 + p2.height * 0.5);
  if (dx > 0 || dy > 0) {
    return Math.hypot(Math.max(0, dx), Math.max(0, dy));
  }
  return Math.max(dx, dy);
}

function minTraceToTraceClearance(t1: RenderTrace, t2: RenderTrace): number {
  let minDist = Infinity;
  const halfWidths = t1.width * 0.5 + t2.width * 0.5;
  for (let i = 0; i < t1.points.length - 1; i++) {
    const a1 = t1.points[i]!;
    const a2 = t1.points[i + 1]!;
    for (let j = 0; j < t2.points.length - 1; j++) {
      const b1 = t2.points[j]!;
      const b2 = t2.points[j + 1]!;
      const d = segmentToSegmentDist(a1, a2, b1, b2) - halfWidths;
      if (d < minDist) minDist = d;
    }
  }
  return minDist;
}

function minTraceToPadClearance(trace: RenderTrace, pad: DRCPad): number {
  let minDist = Infinity;
  const halfTrace = trace.width * 0.5;
  for (const pt of trace.points) {
    const d = pointToPadDist(pt, pad) - halfTrace;
    if (d < minDist) minDist = d;
  }
  for (let i = 0; i < trace.points.length - 1; i++) {
    const a = trace.points[i]!;
    const b = trace.points[i + 1]!;
    if (pad.shape === "circle") {
      const d = pointToSegmentDist(pad.center, a, b) - halfTrace - pad.width * 0.5;
      if (d < minDist) minDist = d;
    } else {
      const hx = pad.width * 0.5;
      const hy = pad.height * 0.5;
      const corners: [Point2D, Point2D, Point2D, Point2D] = [
        { x: pad.center.x - hx, y: pad.center.y - hy },
        { x: pad.center.x + hx, y: pad.center.y - hy },
        { x: pad.center.x + hx, y: pad.center.y + hy },
        { x: pad.center.x - hx, y: pad.center.y + hy },
      ];
      for (let e = 0; e < 4; e++) {
        const d = segmentToSegmentDist(a, b, corners[e]!, corners[(e + 1) % 4]!) - halfTrace;
        if (d < minDist) minDist = d;
      }
    }
  }
  return minDist;
}

function computeMinimumCopperClearance(traces: RenderTrace[], pads: DRCPad[], vias: RenderVia[]): number {
  let minClr = Infinity;

  for (let i = 0; i < traces.length; i++) {
    const t1 = traces[i]!;
    for (let j = i + 1; j < traces.length; j++) {
      const t2 = traces[j]!;
      if (t1.layer !== t2.layer || t1.netId === t2.netId) continue;
      const d = minTraceToTraceClearance(t1, t2);
      if (d < minClr) minClr = d;
    }
    for (const pad of pads) {
      if (t1.layer !== pad.layer || t1.netId === pad.netId) continue;
      const d = minTraceToPadClearance(t1, pad);
      if (d < minClr) minClr = d;
    }
  }

  for (let i = 0; i < pads.length; i++) {
    const p1 = pads[i]!;
    for (let j = i + 1; j < pads.length; j++) {
      const p2 = pads[j]!;
      if (p1.layer !== p2.layer || p1.netId === p2.netId) continue;
      const d = padToPadClearance(p1, p2);
      if (d < minClr) minClr = d;
    }
  }

  for (let i = 0; i < vias.length; i++) {
    const v1 = vias[i]!;
    for (let j = i + 1; j < vias.length; j++) {
      const v2 = vias[j]!;
      if (v1.netId === v2.netId) continue;
      const d = Math.hypot(v1.center.x - v2.center.x, v1.center.y - v2.center.y) - v1.outerRadius - v2.outerRadius;
      if (d < minClr) minClr = d;
    }
    for (const pad of pads) {
      if (v1.netId === pad.netId) continue;
      const d = pointToPadDist(v1.center, pad) - v1.outerRadius;
      if (d < minClr) minClr = d;
    }
    for (const tr of traces) {
      if (v1.netId === tr.netId) continue;
      for (let k = 0; k < tr.points.length - 1; k++) {
        const d = pointToSegmentDist(v1.center, tr.points[k]!, tr.points[k + 1]!) - tr.width * 0.5 - v1.outerRadius;
        if (d < minClr) minClr = d;
      }
    }
  }

  return minClr;
}
