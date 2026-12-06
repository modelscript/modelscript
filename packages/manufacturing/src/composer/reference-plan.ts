// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "../reference-catalog.js";
import type { ProcessPlanDefinition } from "./process-graph.js";

/**
 * Builds the reference 4-stage Ti-6Al-4V aerospace bracket Process Plan:
 * LPBF Additive Build -> Vacuum Stress Relief -> Finish 3-Axis CNC Milling -> QIF Inspection.
 */
export function createReferenceTi64BracketPlan(fidelity: ManufacturingFidelity = "L0-dae"): ProcessPlanDefinition {
  return {
    id: "ti64-bracket-lpbf-ht-cnc",
    name: "@mfg-plan/ti64-bracket-lpbf-ht-cnc",
    version: "0.1.0",
    entryNodeId: "op-10-lpbf",
    carbonIntensityKgPerKwh: 0.4,
    nodes: [
      {
        id: "op-10-lpbf",
        kind: "ump",
        fidelity,
        binding: {
          ump: REFERENCE_UMPS.lpbfAdditive,
          materials: { powderMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { lpbfMachine: REFERENCE_TOOLS.eosM290Lpbf },
        },
        parameters: {
          laserPowerW: 280,
          scanSpeedMmS: 1200,
          hatchSpacingMm: 0.14,
          layerThicknessMm: 0.03,
          buildVolumeMm3: 44500,
        },
        next: "op-20-heat-treat",
      },
      {
        id: "op-20-heat-treat",
        kind: "ump",
        fidelity,
        binding: {
          ump: REFERENCE_UMPS.vacuumHeatTreat,
          materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { furnace: REFERENCE_TOOLS.vacuumFurnace1200c },
        },
        parameters: {
          soakTempK: 1003,
          soakTimeMin: 120,
          rampRateKMin: 10,
        },
        next: "op-30-finish-cnc",
      },
      {
        id: "op-30-finish-cnc",
        kind: "ump",
        fidelity,
        binding: {
          ump: REFERENCE_UMPS.cnc3AxisMilling,
          materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
        },
        parameters: {
          spindleRpm: 4500,
          feedMmMin: 600,
          axialDepthMm: 1.2,
          radialDepthMm: 4.0,
          volumeToRemoveMm3: 2500,
        },
        next: "op-40-qif-inspect",
      },
      {
        id: "op-40-qif-inspect",
        kind: "inspect",
        onFailNext: "op-30-finish-cnc",
        maxReworkLoops: 1,
      },
    ],
  };
}
