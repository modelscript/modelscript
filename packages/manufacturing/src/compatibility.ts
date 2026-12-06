// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildManufacturingOntologyAxioms,
  buildManufacturingShaclShapes,
  getBfoIofCoreAxioms,
  IOF_MFG,
  MFG_RELATIONS,
  TableauReasoner,
  type OWL2Axiom,
  type SHACLViolation,
} from "@modelscript/ontology";
import type { ManufacturingEnvelope, ModelScriptManifest, NumericRangeConstraint } from "@modelscript/runtime";
import type { CompatibilityDiagnostic, CompatibilityReport, UmpBinding } from "./types.js";

function sanitizeIriPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function inferUmpClassIri(ump: ModelScriptManifest): string {
  const taxonomy = (ump.manufacturing?.taxonomy ?? []).join(" ").toLowerCase();
  const name = ump.name.toLowerCase();
  const hint = `${taxonomy} ${name}`;
  if (hint.includes("subtractive") || hint.includes("milling") || hint.includes("din8580:3")) {
    return IOF_MFG.SubtractiveProcess;
  }
  if (hint.includes("additive") || hint.includes("lpbf") || hint.includes("din8580:1")) {
    return IOF_MFG.AdditiveProcess;
  }
  if (hint.includes("heat") || hint.includes("furnace") || hint.includes("din8580:6")) {
    return IOF_MFG.HeatTreatmentProcess;
  }
  if (hint.includes("forming") || hint.includes("din8580:2")) {
    return IOF_MFG.FormingProcess;
  }
  if (hint.includes("joining") || hint.includes("din8580:4")) {
    return IOF_MFG.JoiningProcess;
  }
  if (hint.includes("inspect") || hint.includes("qif")) {
    return IOF_MFG.InspectionProcess;
  }
  return IOF_MFG.UnitManufacturingProcess;
}

function emitEnvelopeAxioms(
  ownerIri: string,
  envIri: string,
  envelope: ManufacturingEnvelope,
  axioms: OWL2Axiom[],
): void {
  axioms.push(
    { type: "IndividualDeclaration", iri: envIri, sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.CapabilityEnvelope, individualIri: envIri, sourceLang: "iof-mfg" },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.has_envelope,
      subjectIri: ownerIri,
      objectIri: envIri,
      sourceLang: "iof-mfg",
    },
  );

  const envelopeDataProps: ReadonlyArray<readonly [keyof ManufacturingEnvelope, string]> = [
    ["toleranceMinMm", MFG_RELATIONS.tolerance_min_mm],
    ["roughnessMinUm", MFG_RELATIONS.roughness_min_um],
    ["maxPowerKw", MFG_RELATIONS.max_power_kw],
    ["maxTempK", MFG_RELATIONS.max_temp_k],
    ["maxSpindleRpm", MFG_RELATIONS.max_spindle_rpm],
  ];

  for (const [field, propertyIri] of envelopeDataProps) {
    const val = envelope[field];
    if (typeof val === "number") {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri,
        subjectIri: envIri,
        value: String(val),
        sourceLang: "iof-mfg",
      });
    }
  }
}

/** Projects a `UmpBinding` (process, materials, tools, envelopes, traits) into OWL 2 axioms. */
export function projectBindingToOntology(binding: UmpBinding): OWL2Axiom[] {
  const axioms: OWL2Axiom[] = [];
  const umpIri = `mfg:ump:${sanitizeIriPart(binding.ump.name)}`;
  const wpInIri = `mfg:wp:${sanitizeIriPart(binding.ump.name)}:in`;
  const wpOutIri = `mfg:wp:${sanitizeIriPart(binding.ump.name)}:out`;

  axioms.push(
    { type: "IndividualDeclaration", iri: umpIri, sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: inferUmpClassIri(binding.ump), individualIri: umpIri, sourceLang: "iof-mfg" },
    { type: "IndividualDeclaration", iri: wpInIri, sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.Workpiece, individualIri: wpInIri, sourceLang: "iof-mfg" },
    { type: "IndividualDeclaration", iri: wpOutIri, sourceLang: "iof-mfg" },
    { type: "ClassAssertion", classIri: IOF_MFG.Workpiece, individualIri: wpOutIri, sourceLang: "iof-mfg" },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.transforms_input,
      subjectIri: umpIri,
      objectIri: wpInIri,
      sourceLang: "iof-mfg",
    },
    {
      type: "ObjectPropertyAssertion",
      propertyIri: MFG_RELATIONS.produces_output,
      subjectIri: umpIri,
      objectIri: wpOutIri,
      sourceLang: "iof-mfg",
    },
  );

  for (const trait of binding.ump.manufacturing?.provides ?? []) {
    axioms.push({
      type: "DataPropertyAssertion",
      propertyIri: MFG_RELATIONS.provides_trait,
      subjectIri: umpIri,
      value: trait,
      sourceLang: "iof-mfg",
    });
  }

  if (binding.ump.manufacturing?.envelope) {
    emitEnvelopeAxioms(umpIri, `${umpIri}:env`, binding.ump.manufacturing.envelope, axioms);
  }

  for (const [slot, mat] of Object.entries(binding.materials)) {
    const matIri = `mfg:mat:${sanitizeIriPart(slot)}:${sanitizeIriPart(mat.name)}`;
    axioms.push(
      { type: "IndividualDeclaration", iri: matIri, sourceLang: "iof-mfg" },
      { type: "ClassAssertion", classIri: IOF_MFG.RawMaterial, individualIri: matIri, sourceLang: "iof-mfg" },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: MFG_RELATIONS.uses_material,
        subjectIri: umpIri,
        objectIri: matIri,
        sourceLang: "iof-mfg",
      },
    );
    for (const trait of mat.manufacturing?.provides ?? []) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: MFG_RELATIONS.provides_trait,
        subjectIri: matIri,
        value: trait,
        sourceLang: "iof-mfg",
      });
    }
    if (mat.manufacturing?.envelope) {
      emitEnvelopeAxioms(matIri, `${matIri}:env`, mat.manufacturing.envelope, axioms);
    }
  }

  for (const [slot, tool] of Object.entries(binding.tools)) {
    const toolIri = `mfg:tool:${sanitizeIriPart(slot)}:${sanitizeIriPart(tool.name)}`;
    axioms.push(
      { type: "IndividualDeclaration", iri: toolIri, sourceLang: "iof-mfg" },
      {
        type: "ClassAssertion",
        classIri: IOF_MFG.ManufacturingResource,
        individualIri: toolIri,
        sourceLang: "iof-mfg",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: MFG_RELATIONS.uses_resource,
        subjectIri: umpIri,
        objectIri: toolIri,
        sourceLang: "iof-mfg",
      },
    );
    for (const trait of tool.manufacturing?.provides ?? []) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: MFG_RELATIONS.provides_trait,
        subjectIri: toolIri,
        value: trait,
        sourceLang: "iof-mfg",
      });
    }
    if (tool.manufacturing?.envelope) {
      emitEnvelopeAxioms(toolIri, `${toolIri}:env`, tool.manufacturing.envelope, axioms);
    }
  }

  return axioms;
}

function resolveEnvelopeMetric(envelope: ManufacturingEnvelope | undefined, key: string): number | undefined {
  if (!envelope) return undefined;
  switch (key) {
    case "toleranceMinMm":
      return envelope.toleranceMinMm;
    case "roughnessMinUm":
      return envelope.roughnessMinUm;
    case "maxPowerKw":
      return envelope.maxPowerKw;
    case "maxTempK":
      return envelope.maxTempK;
    case "maxSpindleRpm":
      return envelope.maxSpindleRpm;
    default:
      return envelope.metrics?.[key];
  }
}

function checkConstraint(
  slot: string,
  pkgName: string,
  metricKey: string,
  range: NumericRangeConstraint,
  envelope: ManufacturingEnvelope | undefined,
  diagnostics: CompatibilityDiagnostic[],
): void {
  const actual = resolveEnvelopeMetric(envelope, metricKey);
  if (actual === undefined) {
    diagnostics.push({
      severity: "error",
      code: "MFG_MISSING_METRIC",
      message: `Bound package '${pkgName}' in slot '${slot}' does not declare envelope metric '${metricKey}'.`,
      source: "envelope",
      slot,
      path: `manufacturing.envelope.${metricKey}`,
    });
    return;
  }

  if (range.min !== undefined && actual < range.min) {
    const unitSuffix = range.unit ? ` ${range.unit}` : "";
    diagnostics.push({
      severity: "error",
      code: "MFG_ENVELOPE_VIOLATION",
      message: `Metric '${metricKey}' on '${pkgName}' (${actual}${unitSuffix}) is below required minimum ${range.min}${unitSuffix}.`,
      source: "envelope",
      slot,
      path: `manufacturing.envelope.${metricKey}`,
    });
  }

  if (range.max !== undefined && actual > range.max) {
    const unitSuffix = range.unit ? ` ${range.unit}` : "";
    diagnostics.push({
      severity: "error",
      code: "MFG_ENVELOPE_VIOLATION",
      message: `Metric '${metricKey}' on '${pkgName}' (${actual}${unitSuffix}) exceeds allowed maximum ${range.max}${unitSuffix}.`,
      source: "envelope",
      slot,
      path: `manufacturing.envelope.${metricKey}`,
    });
  }
}

/**
 * Validates compatibility of a `(ump, material, tool)` binding across manifest kinds,
 * required physical traits, capability envelopes, qualified material lists, and OWL 2 / SHACL shapes.
 */
export function validateUmpBinding(binding: UmpBinding): CompatibilityReport {
  const diagnostics: CompatibilityDiagnostic[] = [];
  const umpMfg = binding.ump.manufacturing;

  if (!umpMfg || umpMfg.kind !== "ump") {
    diagnostics.push({
      severity: "error",
      code: "MFG_INVALID_UMP_MANIFEST",
      message: `Manifest '${binding.ump.name}' must declare manufacturing.kind = 'ump'.`,
      source: "manifest",
      path: "manufacturing.kind",
    });
  } else if (umpMfg.requires) {
    for (const [slot, req] of Object.entries(umpMfg.requires)) {
      const bound =
        req.kind === "material"
          ? binding.materials[slot]
          : req.kind === "tool"
            ? binding.tools[slot]
            : (binding.materials[slot] ?? binding.tools[slot]);

      if (!bound) {
        diagnostics.push({
          severity: "error",
          code: "MFG_MISSING_SLOT",
          message: `Required ${req.kind} slot '${slot}' is not bound for UMP '${binding.ump.name}'.`,
          source: "manifest",
          slot,
          path: `manufacturing.requires.${slot}`,
        });
        continue;
      }

      if (bound.manufacturing?.kind !== req.kind) {
        diagnostics.push({
          severity: "error",
          code: "MFG_KIND_MISMATCH",
          message: `Slot '${slot}' requires kind '${req.kind}', but '${bound.name}' has kind '${bound.manufacturing?.kind ?? "none"}'.`,
          source: "manifest",
          slot,
          path: `manufacturing.requires.${slot}.kind`,
        });
        continue;
      }

      const providedTraits = new Set(bound.manufacturing.provides ?? []);
      for (const trait of req.traits ?? []) {
        if (!providedTraits.has(trait)) {
          diagnostics.push({
            severity: "error",
            code: "MFG_MISSING_TRAIT",
            message: `Bound package '${bound.name}' in slot '${slot}' is missing required trait '${trait}'.`,
            source: "trait",
            slot,
            path: `manufacturing.provides`,
          });
        }
      }

      for (const [metricKey, range] of Object.entries(req.constraints ?? {})) {
        checkConstraint(slot, bound.name, metricKey, range, bound.manufacturing.envelope, diagnostics);
      }
    }
  }

  const boundMaterialNames = Object.values(binding.materials).map((m) => m.name);
  if (boundMaterialNames.length > 0) {
    for (const [slot, tool] of Object.entries(binding.tools)) {
      const qualified = tool.manufacturing?.envelope?.qualifiedMaterials;
      if (qualified && qualified.length > 0) {
        const qualifiedSet = new Set(qualified);
        const matches = boundMaterialNames.filter((name) => qualifiedSet.has(name));
        if (matches.length === 0) {
          diagnostics.push({
            severity: "error",
            code: "MFG_UNQUALIFIED_MATERIAL",
            message: `Tool '${tool.name}' in slot '${slot}' is not qualified for bound materials [${boundMaterialNames.join(", ")}] (qualified: [${qualified.join(", ")}]).`,
            source: "envelope",
            slot,
            path: "manufacturing.envelope.qualifiedMaterials",
          });
        }
      }
    }
  }

  const projected = projectBindingToOntology(binding);
  const reasoner = new TableauReasoner();
  reasoner.loadOntology([...getBfoIofCoreAxioms(), ...buildManufacturingOntologyAxioms(), ...projected]);
  reasoner.classify();

  const shaclViolations: readonly SHACLViolation[] = reasoner.validateShacl(buildManufacturingShaclShapes());
  for (const v of shaclViolations) {
    diagnostics.push({
      severity: v.severity === "Warning" ? "warning" : "error",
      code: "MFG_SHACL_VIOLATION",
      message: v.message,
      source: "shacl",
      path: v.resultPath,
    });
  }

  return {
    valid: diagnostics.every((d) => d.severity !== "error"),
    diagnostics,
    shaclViolations,
    projectedAxiomCount: projected.length,
  };
}
