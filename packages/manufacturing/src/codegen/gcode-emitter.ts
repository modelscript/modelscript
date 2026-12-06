// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import { classifyUmpFamily, numParam } from "../engine/l0-dae-adapter.js";
import type { WorkpieceState } from "../types.js";

/**
 * Emits an ISO 6983 / RS-274D G-code program from the subtractive/additive
 * UMP nodes in a `ProcessPlanDefinition`.
 */
export function emitGcodeForProcessPlan(plan: ProcessPlanDefinition, workpiece: WorkpieceState): string {
  const lines: string[] = [
    `%`,
    `O1001 (${plan.id.toUpperCase()} - ${workpiece.partNumber} REV ${workpiece.revision})`,
    `(PLAN: ${plan.name}@${plan.version})`,
    `(MATERIAL: ${workpiece.materialState.materialPackage} [${workpiece.materialState.alloyOrGrade}])`,
    `G90 G21 G17 G40 G49 G80`,
  ];

  const subtractiveNodes = plan.nodes.filter(
    (n) => n.kind === "ump" && n.binding && classifyUmpFamily(n.binding.ump) === "subtractive",
  );

  let toolIndex = 1;
  for (const node of subtractiveNodes) {
    const params = { ...(node.binding?.processParameters ?? {}), ...(node.parameters ?? {}) };
    const spindleRpm = Math.round(numParam(params, "spindleRpm", 4500));
    const feedMmMin = Math.round(numParam(params, "feedMmMin", 600));
    const axialDepthMm = numParam(params, "axialDepthMm", 1.5);
    const toolPkg = Object.values(node.binding?.tools ?? {})[0]?.name ?? "default-tool";

    lines.push(
      `(OPERATION: ${node.id} | TOOL: ${toolPkg})`,
      `T${String(toolIndex).padStart(2, "0")} M06`,
      `G54`,
      `M03 S${spindleRpm}`,
      `M08`,
      `G00 X0.000 Y0.000 Z25.000`,
      `G00 Z2.000`,
      `G01 Z-${axialDepthMm.toFixed(3)} F${Math.max(50, Math.round(feedMmMin * 0.4))}`,
      `G01 X40.000 Y0.000 F${feedMmMin}`,
      `G01 X40.000 Y30.000 F${feedMmMin}`,
      `G01 X0.000 Y30.000 F${feedMmMin}`,
      `G01 X0.000 Y0.000 F${feedMmMin}`,
      `G00 Z25.000`,
      `M09`,
      `M05`,
    );
    toolIndex += 1;
  }

  if (subtractiveNodes.length === 0) {
    lines.push(`(NO SUBTRACTIVE NODES IN PLAN - SAFE HOME ONLY)`, `G00 X0.000 Y0.000 Z25.000`);
  }

  lines.push(`M30`, `%`);
  return lines.join("\n");
}
