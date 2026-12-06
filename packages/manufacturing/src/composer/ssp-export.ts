// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanDefinition } from "./process-graph.js";

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Exports a composed `ProcessPlanDefinition` to a standard SSP 1.0
 * `<ssd:SystemStructureDescription>` XML document.
 */
export function exportProcessPlanToSsdXml(plan: ProcessPlanDefinition): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" version="1.0" name="${escapeXml(plan.name)}">`,
    `  <ssd:System name="${escapeXml(plan.id)}">`,
    `    <ssd:Elements>`,
  ];

  for (const node of plan.nodes) {
    const sourceRef = node.binding?.ump.name ?? `urn:modelscript:mfg:${node.kind}`;
    lines.push(
      `      <ssd:Component name="${escapeXml(node.id)}" type="application/x-modelscript-ump" source="${escapeXml(sourceRef)}">`,
      `        <ssd:Connectors>`,
      `          <ssd:Connector name="workpiece_in" kind="input" />`,
      `          <ssd:Connector name="workpiece_out" kind="output" />`,
      `          <ssd:Connector name="energy_kwh" kind="output" />`,
      `          <ssd:Connector name="co2_kg" kind="output" />`,
      `        </ssd:Connectors>`,
      `      </ssd:Component>`,
    );
  }

  lines.push(`    </ssd:Elements>`, `    <ssd:Connections>`);

  for (const node of plan.nodes) {
    if (node.next) {
      lines.push(
        `      <ssd:Connection startElement="${escapeXml(node.id)}" startConnector="workpiece_out" endElement="${escapeXml(node.next)}" endConnector="workpiece_in" />`,
      );
    }
    if (node.onFailNext) {
      lines.push(
        `      <ssd:Connection startElement="${escapeXml(node.id)}" startConnector="workpiece_out" endElement="${escapeXml(node.onFailNext)}" endConnector="workpiece_in" />`,
      );
    }
  }

  lines.push(`    </ssd:Connections>`, `  </ssd:System>`, `</ssd:SystemStructureDescription>`);

  return lines.join("\n");
}
