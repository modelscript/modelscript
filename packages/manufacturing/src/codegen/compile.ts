// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanUqResult } from "../analysis/uq.js";
import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import type { WorkpieceState } from "../types.js";
import { emitAasV3JsonForProcessPlan } from "./aasx-emitter.js";
import { emitGcodeForProcessPlan } from "./gcode-emitter.js";
import { emitPlcOpenXmlForProcessPlan, emitRos2TrajectoryForProcessPlan } from "./plc-robot-emitter.js";
import { emitQifPlanXmlForProcessPlan } from "./qif-plan-emitter.js";

export type CompileTarget = "gcode" | "plcopen" | "ros2" | "qif" | "aasx";

export interface CompiledArtifact {
  target: CompileTarget;
  filename: string;
  mimeType: string;
  content: string;
}

export interface CompileProcessPlanOptions {
  uqResult?: ProcessPlanUqResult | undefined;
}

/**
 * Compiles a validated `ProcessPlanDefinition` and `WorkpieceState` into
 * shop-floor execution artifacts for the requested target formats.
 */
export function compileProcessPlanArtifacts(
  plan: ProcessPlanDefinition,
  workpiece: WorkpieceState,
  targets: readonly CompileTarget[],
  options?: CompileProcessPlanOptions,
): readonly CompiledArtifact[] {
  const artifacts: CompiledArtifact[] = [];
  const seen = new Set<CompileTarget>();

  for (const target of targets) {
    if (seen.has(target)) continue;
    seen.add(target);

    switch (target) {
      case "gcode":
        artifacts.push({
          target,
          filename: `${plan.id}.nc`,
          mimeType: "text/x-gcode",
          content: emitGcodeForProcessPlan(plan, workpiece),
        });
        break;
      case "plcopen":
        artifacts.push({
          target,
          filename: `${plan.id}.plcopen.xml`,
          mimeType: "application/xml",
          content: emitPlcOpenXmlForProcessPlan(plan),
        });
        break;
      case "ros2":
        artifacts.push({
          target,
          filename: `${plan.id}.ros2.json`,
          mimeType: "application/json",
          content: emitRos2TrajectoryForProcessPlan(plan, workpiece),
        });
        break;
      case "qif":
        artifacts.push({
          target,
          filename: `${plan.id}.qif.xml`,
          mimeType: "application/xml",
          content: emitQifPlanXmlForProcessPlan(plan, workpiece, options?.uqResult),
        });
        break;
      case "aasx":
        artifacts.push({
          target,
          filename: `${plan.id}.aas.json`,
          mimeType: "application/json",
          content: JSON.stringify(emitAasV3JsonForProcessPlan(plan, workpiece), null, 2),
        });
        break;
    }
  }

  return artifacts;
}
