// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stage 1: Formal Substation Discrete Interlock & Switching-Order Prover.
 * Verifies bay-level & substation-wide safety invariants:
 *   1. No closing a breaker/switch onto a grounded bus (`EarthSwitch == CLOSED => Breaker == OPEN`).
 *   2. No closing an earth switch onto an energized bus.
 *   3. No opening a non-load-break disconnector while carrying load current.
 *   4. Synchrocheck invariant before paralleling two energized islands.
 */

import type { ElectricTopologyModel, SupervisoryCommand } from "../types.js";

export interface InterlockCheckOptions {
  maxSyncDeltaVmPu?: number | undefined;
  maxSyncDeltaAngleDeg?: number | undefined;
  loadBreakThresholdMw?: number | undefined;
}

export interface InterlockVerificationResult {
  safe: boolean;
  violatedInvariant?: string | undefined;
  counterexampleTrace?: string[] | undefined;
  summary: string;
}

export class SubstationInterlockProver {
  private readonly maxSyncDeltaVmPu: number;
  private readonly maxSyncDeltaAngleDeg: number;
  private readonly loadBreakThresholdMw: number;

  constructor(options?: InterlockCheckOptions) {
    this.maxSyncDeltaVmPu = options?.maxSyncDeltaVmPu ?? 0.05;
    this.maxSyncDeltaAngleDeg = options?.maxSyncDeltaAngleDeg ?? 15.0;
    this.loadBreakThresholdMw = options?.loadBreakThresholdMw ?? 0.5;
  }

  public verify(topology: ElectricTopologyModel, command: SupervisoryCommand): InterlockVerificationResult {
    const dev = topology.breakers.find((b) => b.deviceId === command.targetDeviceId);

    if (
      command.kind !== "BREAKER_CLOSE" &&
      command.kind !== "BREAKER_OPEN" &&
      command.kind !== "DISCONNECTOR_CLOSE" &&
      command.kind !== "DISCONNECTOR_OPEN"
    ) {
      return {
        safe: true,
        summary: `No discrete switching interlock applicable to ${command.kind}.`,
      };
    }

    if (!dev) {
      return {
        safe: false,
        violatedInvariant: "DEVICE_EXISTS",
        counterexampleTrace: [`Target switching device '${command.targetDeviceId}' not found in topology.`],
        summary: `Unknown switching device '${command.targetDeviceId}'.`,
      };
    }

    const fromBus = topology.buses.find((b) => b.busId === dev.fromBusId);
    const toBus = topology.buses.find((b) => b.busId === dev.toBusId);

    // Invariant 1 & 2: Energized Bus Grounding Lock
    if (command.kind === "BREAKER_CLOSE" || command.kind === "DISCONNECTOR_CLOSE") {
      if (dev.kind === "ESW") {
        if (fromBus?.isEnergized || toBus?.isEnergized) {
          return {
            safe: false,
            violatedInvariant: "INV_NO_GROUND_ENERGIZED_BUS",
            counterexampleTrace: [
              `Command: CLOSE EarthSwitch '${dev.deviceId}'`,
              `State: Bus '${fromBus?.busId ?? dev.fromBusId}' isEnergized=${Boolean(fromBus?.isEnergized)}`,
              `Fault: Closing earth switch onto energized conductor creates bolted 3-phase ground fault.`,
            ],
            summary: `Interlock BLOCKED: Cannot close earth switch '${dev.deviceId}' onto energized bus.`,
          };
        }
      } else {
        // Closing a breaker/disconnector onto a grounded bus or closed linked earth switch
        const linkedEsw = dev.earthSwitchLinkedId
          ? topology.breakers.find((b) => b.deviceId === dev.earthSwitchLinkedId)
          : undefined;
        if (linkedEsw?.closed || fromBus?.isGrounded || toBus?.isGrounded) {
          return {
            safe: false,
            violatedInvariant: "INV_NO_CLOSE_ONTO_GROUND",
            counterexampleTrace: [
              `Command: ${command.kind} '${dev.deviceId}'`,
              `State: linkedEarthSwitch('${linkedEsw?.deviceId ?? "bus-ground"}') = CLOSED`,
              `Bus '${fromBus?.busId}': isGrounded=${Boolean(fromBus?.isGrounded)}, Bus '${toBus?.busId}': isGrounded=${Boolean(toBus?.isGrounded)}`,
            ],
            summary: `Interlock BLOCKED: Closing '${dev.deviceId}' would energize a grounded section.`,
          };
        }

        // Invariant 4: Synchrocheck if both sides are energized and disconnected
        if (fromBus && toBus && fromBus.isEnergized && toBus.isEnergized) {
          const dVm = Math.abs(fromBus.vmPu - toBus.vmPu);
          const dAngle = Math.abs(fromBus.vaDeg - toBus.vaDeg);
          if (dVm > this.maxSyncDeltaVmPu || dAngle > this.maxSyncDeltaAngleDeg) {
            return {
              safe: false,
              violatedInvariant: "INV_SYNCHROCHECK_25",
              counterexampleTrace: [
                `Command: ${command.kind} '${dev.deviceId}'`,
                `Synchrocheck ΔV=${dVm.toFixed(3)} pu (max ${this.maxSyncDeltaVmPu}), Δθ=${dAngle.toFixed(1)}° (max ${this.maxSyncDeltaAngleDeg}°)`,
              ],
              summary: `Synchrocheck (ANSI 25) BLOCKED: ΔV=${dVm.toFixed(3)} pu or Δθ=${dAngle.toFixed(1)}° exceeds limits.`,
            };
          }
        }
      }
    }

    // Invariant 3: Disconnector Load-Break Lock
    if (command.kind === "DISCONNECTOR_OPEN" && !dev.loadBreakCapable) {
      const parallelFlowMw = topology.branches
        .filter(
          (br) =>
            br.inService &&
            ((br.fromBusId === dev.fromBusId && br.toBusId === dev.toBusId) ||
              (br.fromBusId === dev.toBusId && br.toBusId === dev.fromBusId)),
        )
        .reduce((acc, br) => Math.max(acc, Math.abs(br.pFlowMw ?? 0)), 0);

      if (parallelFlowMw > this.loadBreakThresholdMw) {
        return {
          safe: false,
          violatedInvariant: "INV_NO_OPEN_DISCONNECTOR_UNDER_LOAD",
          counterexampleTrace: [
            `Command: DISCONNECTOR_OPEN '${dev.deviceId}' (loadBreakCapable=false)`,
            `Measured bay flow = ${parallelFlowMw.toFixed(2)} MW > ${this.loadBreakThresholdMw} MW threshold`,
          ],
          summary: `Interlock BLOCKED: Cannot open non-load-break disconnector '${dev.deviceId}' under ${parallelFlowMw.toFixed(2)} MW load.`,
        };
      }
    }

    return {
      safe: true,
      summary: `All discrete substation interlock invariants (grounding, load-break, ANSI 25 synchrocheck) satisfied for '${dev.deviceId}'.`,
    };
  }
}
