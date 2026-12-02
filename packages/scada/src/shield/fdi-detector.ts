// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stage 0: Physics-Based Cyber-Physical False Data Injection (FDI) Detector.
 * Cross-checks live PMU/RTU telemetry against Kirchhoff's Power Balance & Voltage-Angle physics
 * to detect spoofed or replayed sensor readings before trusting state for supervisory writes.
 */

import type { ElectricTopologyModel } from "../types.js";

export interface FdiMeasurementFrame {
  busNetPowerMw?: Record<string, number> | undefined;
  branchPowerFromMw?: Record<string, number> | undefined;
  pmuBusAnglesDeg?: Record<string, number> | undefined;
}

export interface FdiBusResidual {
  busId: string;
  residualMw: number;
  thresholdMw: number;
  compromised: boolean;
}

export interface FdiAssessmentResult {
  clean: boolean;
  compromisedBusIds: string[];
  residuals: FdiBusResidual[];
  summary: string;
}

/**
 * Evaluates nodal Kirchhoff power balance and PMU angle-flow consistency.
 */
export class PhysicsFdiDetector {
  private readonly toleranceMw: number;

  constructor(toleranceMw = 5.0) {
    this.toleranceMw = toleranceMw;
  }

  public evaluate(topology: ElectricTopologyModel, telemetry?: FdiMeasurementFrame): FdiAssessmentResult {
    const residuals: FdiBusResidual[] = [];
    const compromisedBusIds: string[] = [];

    for (const bus of topology.buses) {
      const genMw = topology.generators
        .filter((g) => g.busId === bus.busId && g.inService)
        .reduce((acc, g) => acc + g.pMw, 0);

      const expectedNetInjectionMw = genMw - bus.pLoadMw;
      const measuredNetInjectionMw = telemetry?.busNetPowerMw?.[bus.busId] ?? expectedNetInjectionMw;

      // Sum outgoing branch flows from this bus
      let netBranchOutflowMw = 0;
      for (const br of topology.branches) {
        if (!br.inService) continue;
        const measuredFlow = telemetry?.branchPowerFromMw?.[br.branchId] ?? br.pFlowMw ?? 0;
        if (br.fromBusId === bus.busId) {
          netBranchOutflowMw += measuredFlow;
        } else if (br.toBusId === bus.busId) {
          netBranchOutflowMw -= measuredFlow;
        }
      }

      // Check PMU angle consistency vs branch flow when PMU angles are supplied
      let angleMismatchMw = 0;
      if (telemetry?.pmuBusAnglesDeg) {
        const thetaI = telemetry.pmuBusAnglesDeg[bus.busId];
        if (thetaI !== undefined) {
          for (const br of topology.branches) {
            if (!br.inService || br.xPu <= 0) continue;
            const otherBus = br.fromBusId === bus.busId ? br.toBusId : br.toBusId === bus.busId ? br.fromBusId : null;
            if (!otherBus) continue;
            const thetaJ = telemetry.pmuBusAnglesDeg[otherBus];
            if (thetaJ === undefined) continue;
            const sign = br.fromBusId === bus.busId ? 1 : -1;
            const dcExpectedMw = sign * (((thetaI - thetaJ) * Math.PI) / 180 / br.xPu) * topology.baseMva;
            const reportedFlow = telemetry.branchPowerFromMw?.[br.branchId] ?? br.pFlowMw;
            if (reportedFlow !== undefined) {
              angleMismatchMw = Math.max(angleMismatchMw, Math.abs(reportedFlow - dcExpectedMw));
            }
          }
        }
      }

      // Kirchhoff nodal residual: |P_net_measured - P_branch_outflow| + any PMU angle contradiction
      const kclResidual =
        telemetry?.busNetPowerMw?.[bus.busId] !== undefined || telemetry?.branchPowerFromMw !== undefined
          ? Math.abs(measuredNetInjectionMw - netBranchOutflowMw)
          : 0;
      const totalResidual = Math.max(kclResidual, angleMismatchMw);
      const compromised = totalResidual > this.toleranceMw;

      residuals.push({
        busId: bus.busId,
        residualMw: Number(totalResidual.toFixed(3)),
        thresholdMw: this.toleranceMw,
        compromised,
      });

      if (compromised) {
        compromisedBusIds.push(bus.busId);
      }
    }

    const clean = compromisedBusIds.length === 0;
    return {
      clean,
      compromisedBusIds,
      residuals,
      summary: clean
        ? "Kirchhoff KCL & PMU angle-flow consistency verified across all buses."
        : `Cyber-Physical FDI detected on bus(es): ${compromisedBusIds.join(", ")} (Kirchhoff conservation violated).`,
    };
  }
}
