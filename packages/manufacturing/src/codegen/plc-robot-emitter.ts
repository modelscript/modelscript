// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import type { WorkpieceState } from "../types.js";

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Emits an IEC 61131-3 PLCopen TC6 XML program orchestrating all process plan nodes,
 * including conditional inspection rework branching.
 */
export function emitPlcOpenXmlForProcessPlan(plan: ProcessPlanDefinition): string {
  const stLines: string[] = [`(* Auto-generated from ${plan.name}@${plan.version} *)`, `CASE CellState OF`];

  plan.nodes.forEach((node, idx) => {
    const stateNum = (idx + 1) * 10;
    const nextIdx = node.next ? plan.nodes.findIndex((n) => n.id === node.next) : -1;
    const nextState = nextIdx >= 0 ? (nextIdx + 1) * 10 : 999;

    stLines.push(`  ${stateNum}: (* ${node.id} [${node.kind}] *)`);
    if (node.kind === "inspect" && node.onFailNext) {
      const failIdx = plan.nodes.findIndex((n) => n.id === node.onFailNext);
      const failState = failIdx >= 0 ? (failIdx + 1) * 10 : 999;
      const limit = node.maxReworkLoops ?? 2;
      stLines.push(
        `    IF InspectionPass THEN`,
        `      CellState := ${nextState};`,
        `    ELSIF ReworkCount < ${limit} THEN`,
        `      ReworkCount := ReworkCount + 1;`,
        `      CellState := ${failState};`,
        `    ELSE`,
        `      FaultAlarm := TRUE;`,
        `      CellState := 999;`,
        `    END_IF;`,
      );
    } else {
      stLines.push(`    IF StepDone_${idx + 1} THEN`, `      CellState := ${nextState};`, `    END_IF;`);
    }
  });

  stLines.push(`  999: (* COMPLETE / HALT *)`, `    CycleActive := FALSE;`, `END_CASE;`);

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<project xmlns="http://www.plcopen.org/xml/tc6_0201">`,
    `  <fileHeader companyName="ModelScript" productName="ModelScript Manufacturing" productVersion="${escapeXml(plan.version)}" />`,
    `  <contentHeader name="${escapeXml(plan.name)}" />`,
    `  <types>`,
    `    <pous>`,
    `      <pou name="UMP_CellOrchestrator" pouType="program">`,
    `        <body>`,
    `          <ST>`,
    `            <xhtml xmlns="http://www.w3.org/1999/xhtml">${escapeXml(stLines.join("\n"))}</xhtml>`,
    `          </ST>`,
    `        </body>`,
    `      </pou>`,
    `    </pous>`,
    `  </types>`,
    `</project>`,
  ].join("\n");
}

function stationForNode(nodeId: string, kind: string): { station: string; joints: number[] } {
  const lower = nodeId.toLowerCase();
  if (lower.includes("lpbf") || lower.includes("add")) {
    return { station: "lpbf_bay", joints: [0.0, -1.1, 1.4, 0.0, 1.2, 0.0] };
  }
  if (lower.includes("heat") || lower.includes("ht") || lower.includes("furnace")) {
    return { station: "vacuum_furnace", joints: [0.85, -0.9, 1.3, 0.0, 1.1, 0.4] };
  }
  if (lower.includes("cnc") || lower.includes("mill")) {
    return { station: "cnc_fixture", joints: [1.57, -1.05, 1.45, 0.0, 1.15, 0.0] };
  }
  if (kind === "inspect" || lower.includes("qif") || lower.includes("cmm")) {
    return { station: "cmm_table", joints: [2.35, -0.95, 1.35, 0.0, 1.2, -0.5] };
  }
  return { station: "transfer_buffer", joints: [0.0, -0.8, 1.1, 0.0, 1.0, 0.0] };
}

/**
 * Emits a ROS 2 `trajectory_msgs/JointTrajectory` transfer schedule JSON
 * moving the workpiece across the manufacturing cell stations.
 */
export function emitRos2TrajectoryForProcessPlan(plan: ProcessPlanDefinition, workpiece: WorkpieceState): string {
  const points = plan.nodes.map((node, idx) => {
    const target = stationForNode(node.id, node.kind);
    return {
      station: target.station,
      nodeId: node.id,
      positions: target.joints,
      velocities: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      time_from_start: { sec: (idx + 1) * 12, nanosec: 0 },
    };
  });

  const payload = {
    schema: "modelscript.ros2.cell_trajectory.v1",
    planId: plan.id,
    partNumber: workpiece.partNumber,
    payloadMassKg: workpiece.geometry.massKg ?? 0.2,
    trajectory: {
      joint_names: ["joint_1", "joint_2", "joint_3", "joint_4", "joint_5", "joint_6"],
      points,
    },
  };

  return JSON.stringify(payload, null, 2);
}
