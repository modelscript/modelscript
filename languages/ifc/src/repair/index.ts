// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  repairIfcModel,
  type IfcAppliedPatch,
  type IfcAutoRepairResult,
  type IfcRepairDiagnosticsSnapshot,
  type RepairIfcOptions,
} from "./auto-repair.js";

export {
  optimizeIfcEnvelopePareto,
  type IfcParetoCandidate,
  type IfcParetoObjectives,
  type IfcParetoResult,
  type ParetoOptimizerOptions,
} from "./pareto-optimizer.js";
