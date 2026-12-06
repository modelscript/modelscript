// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import { classifyUmpFamily } from "../engine/l0-dae-adapter.js";

export interface ManufacturingUnsHierarchy {
  enterprise: string;
  site: string;
  area: string;
  line: string;
  cell: string;
}

export interface ManufacturingUnsTagBinding {
  nodeId: string;
  umpPackage: string;
  metric: string;
  topic: string;
  unit: string;
}

function sanitizeSegment(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Generates canonical ISA-95 Unified Namespace (UNS) tag mappings
 * (`enterprise/site/area/line/cell/<nodeId>/<metric>`) for every UMP node in `plan`.
 */
export function generateUnsTagBindings(
  plan: ProcessPlanDefinition,
  hierarchy: ManufacturingUnsHierarchy,
): readonly ManufacturingUnsTagBinding[] {
  const prefix = [
    sanitizeSegment(hierarchy.enterprise),
    sanitizeSegment(hierarchy.site),
    sanitizeSegment(hierarchy.area),
    sanitizeSegment(hierarchy.line),
    sanitizeSegment(hierarchy.cell),
  ].join("/");

  const bindings: ManufacturingUnsTagBinding[] = [];

  for (const node of plan.nodes) {
    if (node.kind !== "ump" || !node.binding) continue;
    const umpPkg = node.binding.ump.name;
    const nodeSeg = sanitizeSegment(node.id);
    const family = classifyUmpFamily(node.binding.ump);

    const metrics: Array<{ metric: string; unit: string }> = [
      { metric: "power_kw", unit: "kW" },
      { metric: "temperature_k", unit: "K" },
    ];
    if (family === "subtractive") {
      metrics.push(
        { metric: "spindle_rpm", unit: "rpm" },
        { metric: "cutting_force_n", unit: "N" },
        { metric: "tool_wear", unit: "1" },
      );
    } else if (family === "additive") {
      metrics.push({ metric: "melt_pool_depth_um", unit: "um" });
    }

    for (const m of metrics) {
      bindings.push({
        nodeId: node.id,
        umpPackage: umpPkg,
        metric: m.metric,
        topic: `${prefix}/${nodeSeg}/${m.metric}`,
        unit: m.unit,
      });
    }
  }

  return bindings;
}
