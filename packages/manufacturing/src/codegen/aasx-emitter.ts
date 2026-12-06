// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProcessPlanDefinition } from "../composer/process-graph.js";
import type { WorkpieceState } from "../types.js";

/**
 * Emits an IEC 63278-1 Asset Administration Shell (AAS v3.0) JSON structure
 * bundling the process plan, bound material/tool provenance, and workpiece KPIs.
 */
export function emitAasV3JsonForProcessPlan(
  plan: ProcessPlanDefinition,
  workpiece: WorkpieceState,
): Record<string, unknown> {
  const stepElements = plan.nodes.map((node) => ({
    idShort: node.id,
    modelType: "SubmodelElementCollection",
    value: [
      { idShort: "kind", modelType: "Property", valueType: "xs:string", value: node.kind },
      ...(node.binding
        ? [
            { idShort: "umpPackage", modelType: "Property", valueType: "xs:string", value: node.binding.ump.name },
            { idShort: "umpVersion", modelType: "Property", valueType: "xs:string", value: node.binding.ump.version },
          ]
        : []),
    ],
  }));

  const genealogyElements = workpiece.genealogy.map((g, idx) => ({
    idShort: `step_${idx + 1}_${g.stepId}`,
    modelType: "SubmodelElementCollection",
    value: [
      { idShort: "umpPackage", modelType: "Property", valueType: "xs:string", value: g.umpPackage },
      { idShort: "fidelity", modelType: "Property", valueType: "xs:string", value: g.fidelity },
      ...(g.toolPackage
        ? [{ idShort: "toolPackage", modelType: "Property", valueType: "xs:string", value: g.toolPackage }]
        : []),
      ...(g.materialPackage
        ? [{ idShort: "materialPackage", modelType: "Property", valueType: "xs:string", value: g.materialPackage }]
        : []),
    ],
  }));

  return {
    assetAdministrationShells: [
      {
        id: `urn:modelscript:aas:${plan.id}`,
        idShort: plan.id,
        modelType: "AssetAdministrationShell",
        assetInformation: {
          assetKind: "Instance",
          globalAssetId: `urn:modelscript:part:${workpiece.partNumber}:${workpiece.revision}`,
        },
        submodels: [
          { type: "ModelReference", keys: [{ type: "Submodel", value: `urn:modelscript:sm:plan:${plan.id}` }] },
          {
            type: "ModelReference",
            keys: [{ type: "Submodel", value: `urn:modelscript:sm:provenance:${workpiece.id}` }],
          },
          { type: "ModelReference", keys: [{ type: "Submodel", value: `urn:modelscript:sm:kpis:${workpiece.id}` }] },
        ],
      },
    ],
    submodels: [
      {
        id: `urn:modelscript:sm:plan:${plan.id}`,
        idShort: "ProcessPlan",
        modelType: "Submodel",
        submodelElements: stepElements,
      },
      {
        id: `urn:modelscript:sm:provenance:${workpiece.id}`,
        idShort: "MaterialAndToolProvenance",
        modelType: "Submodel",
        submodelElements: genealogyElements,
      },
      {
        id: `urn:modelscript:sm:kpis:${workpiece.id}`,
        idShort: "WorkpieceStateAndKPIs",
        modelType: "Submodel",
        submodelElements: [
          {
            idShort: "cycleTimeSec",
            modelType: "Property",
            valueType: "xs:double",
            value: String(workpiece.kpis.cycleTimeSec),
          },
          {
            idShort: "energyKwh",
            modelType: "Property",
            valueType: "xs:double",
            value: String(workpiece.kpis.energyKwh),
          },
          { idShort: "co2Kg", modelType: "Property", valueType: "xs:double", value: String(workpiece.kpis.co2Kg) },
          { idShort: "costUsd", modelType: "Property", valueType: "xs:double", value: String(workpiece.kpis.costUsd) },
        ],
      },
    ],
  };
}
