// SPDX-License-Identifier: AGPL-3.0-or-later
// Barrel export for the native SysML v2 subset parser, traceability graph, and PROV-O emitter.
export {
  SysmlEdge,
  SysmlEdgeKind,
  SysmlElemKind,
  SysmlModel,
  SysmlNode,
  SysmlStringPool,
  SysmlTraceReport,
} from "./ast";
export { sysmlParse } from "./parser";
export {
  sysmlBuildTraceability,
  sysmlEmitDigitalThread,
  sysmlIsRequirementSatisfiedBy,
  sysmlIsRequirementVerifiedBy,
} from "./trace";
