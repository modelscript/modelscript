// SPDX-License-Identifier: AGPL-3.0-or-later

export { IfcErrorCode, formatIfcErrorCode, type IfcErrorCodeKey } from "../errors.js";
export { clashesToDiagnostics, detectIfcClashes, type IfcClashDetectionOptions } from "./clash-clearance.js";
export { allIfcCstLints } from "./cst-lints.js";
export {
  generateIdsAuditReport,
  measureUnitScale,
  parseIdsXml,
  validateIfcAgainstIds,
  type IdsAttributeFacet,
  type IdsAuditReport,
  type IdsCardinality,
  type IdsClassificationFacet,
  type IdsEntityFacet,
  type IdsFacet,
  type IdsMaterialFacet,
  type IdsPartOfFacet,
  type IdsPropertyFacet,
  type IdsSpecification,
  type IdsSpecificationAudit,
  type IdsValueConstraint,
} from "./ids-validator.js";
export { lintIfcContent, lintIfcIndex } from "./ifc-linter.js";
