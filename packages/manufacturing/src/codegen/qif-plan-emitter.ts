// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanUqResult } from "../analysis/uq.js";
import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import type { WorkpieceState } from "../types.js";

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Emits a QIF 3.0 XML metrology inspection plan targeting the features of `workpiece`,
 * automatically elevating inspection mode to `100_PERCENT` for features with `Cpk < 1.33`
 * when `uqResult` is provided.
 */
export function emitQifPlanXmlForProcessPlan(
  plan: ProcessPlanDefinition,
  workpiece: WorkpieceState,
  uqResult?: ProcessPlanUqResult,
): string {
  const cpkByFeature = new Map<string, number>();
  for (const stat of uqResult?.featureStats ?? []) {
    cpkByFeature.set(stat.featureId, stat.cpk);
  }

  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<QIFDocument xmlns="http://qifstandards.org/xsd/qif3" versionQIF="3.0.0">`,
    `  <Header>`,
    `    <Application>`,
    `      <Name>ModelScript Manufacturing QIF Emitter</Name>`,
    `      <AddonName>${escapeXml(plan.name)}@${escapeXml(plan.version)}</AddonName>`,
    `    </Application>`,
    `  </Header>`,
    `  <Part>`,
    `    <Name>${escapeXml(workpiece.partNumber)}</Name>`,
    `    <Version>${escapeXml(workpiece.revision)}</Version>`,
    `    <Material>${escapeXml(workpiece.materialState.alloyOrGrade)}</Material>`,
    `  </Part>`,
    `  <Characteristics>`,
  ];

  workpiece.features.forEach((feat, idx) => {
    const cpk = cpkByFeature.get(feat.featureId) ?? feat.cpk;
    const mode = cpk !== undefined && cpk < 1.33 ? "100_PERCENT" : "STATISTICAL_AQL";
    const id = idx + 1;
    lines.push(
      `    <CharacteristicDefinition id="${id}" name="${escapeXml(feat.featureId)}" qifId="${escapeXml(feat.qifCharacteristicId ?? `QIF-${id}`)}">`,
      `      <NominalValue>${feat.nominalMm}</NominalValue>`,
      `      <PlusTolerance>${feat.tolerancePlusMm}</PlusTolerance>`,
      `      <MinusTolerance>${feat.toleranceMinusMm}</MinusTolerance>`,
      `      <InspectionMode>${mode}</InspectionMode>`,
      ...(cpk !== undefined ? [`      <PredictedCpk>${cpk}</PredictedCpk>`] : []),
      `    </CharacteristicDefinition>`,
    );
  });

  lines.push(`  </Characteristics>`, `</QIFDocument>`);
  return lines.join("\n");
}
