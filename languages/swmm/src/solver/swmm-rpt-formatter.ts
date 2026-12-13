// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SwmmDeck } from "../types.js";
import type { SwmmDynamicWaveResult } from "./hydraulic-solver.js";

/**
 * Formats an EPA SWMM 5.2-style .rpt summary report from a parsed deck and dynamic wave result.
 */
export function formatSwmmRpt(deck: SwmmDeck, res: SwmmDynamicWaveResult): string {
  const lines: string[] = [];
  lines.push("  *********************************************************");
  lines.push("  *   ModelScript EPA SWMM 5.2 Hydraulic Summary Report   *");
  lines.push("  *********************************************************");
  lines.push("");
  lines.push(`  Title                  .. ${deck.title ?? "Untitled SWMM Model"}`);
  lines.push(`  Flow Units             .. ${deck.flowUnits}`);
  lines.push(`  Routing Model          .. ${deck.routingModel}`);
  lines.push(`  Junctions / Storage    .. ${deck.junctions.size} / ${deck.storage.size}`);
  lines.push(`  Outfalls / Conduits    .. ${deck.outfalls.size} / ${deck.conduits.size}`);
  lines.push(`  Subcatchments          .. ${deck.subcatchments.size}`);
  lines.push("");
  lines.push("  **************************");
  lines.push("  Flow Routing Continuity");
  lines.push("  **************************");
  lines.push(`  Total Inflow Rate      .. ${res.totalInflow.toFixed(4)} ${deck.flowUnits}`);
  lines.push(`  Outfall Outflow Rate   .. ${res.totalOutflow.toFixed(4)} ${deck.flowUnits}`);
  lines.push(`  Continuity Error (%)   .. ${(res.continuityErrorPct ?? 0).toFixed(3)} %`);
  lines.push(`  Flooding Detected      .. ${res.isFlooding ? "YES" : "NO"}`);
  lines.push(
    `  Surcharged Conduits    .. ${res.surchargedConduits.length > 0 ? res.surchargedConduits.join(", ") : "None"}`,
  );
  lines.push("");
  lines.push("  ******************");
  lines.push("  Node Depth Summary");
  lines.push("  ******************");
  lines.push("  Node              Head        Depth       Inflow      Overflow");
  lines.push("  -----------------------------------------------------------------");
  for (const [id, n] of res.nodes) {
    lines.push(
      `  ${id.padEnd(16)}  ${n.head.toFixed(3).padStart(9)}  ${n.depth.toFixed(3).padStart(9)}  ${n.inflow.toFixed(4).padStart(9)}  ${n.overflow.toFixed(4).padStart(9)}`,
    );
  }
  lines.push("");
  lines.push("  ********************");
  lines.push("  Conduit Flow Summary");
  lines.push("  ********************");
  lines.push("  Conduit           Flow        Velocity    Capacity    Status");
  lines.push("  -----------------------------------------------------------------");
  for (const [id, c] of res.conduits) {
    lines.push(
      `  ${id.padEnd(16)}  ${c.flowRate.toFixed(4).padStart(9)}  ${c.velocity.toFixed(3).padStart(9)}  ${(c.capacityFraction * 100).toFixed(1).padStart(8)}%  ${c.status}`,
    );
  }
  return lines.join("\n");
}
