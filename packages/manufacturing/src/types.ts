// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SHACLViolation } from "@modelscript/ontology";
import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";

/** Geometry artifact reference carried by a workpiece token across UMP stages. */
export interface WorkpieceGeometryRef {
  format: "step" | "stl" | "three-mf" | "brep-ref";
  uri: string;
  sha256?: string | undefined;
  boundingBoxMm?: [number, number, number] | undefined;
  volumeMm3?: number | undefined;
  massKg?: number | undefined;
}

/** Bulk, surface, and microstructural state of a workpiece. */
export interface WorkpieceMaterialState {
  materialPackage: string;
  alloyOrGrade: string;
  temperatureK: number;
  phaseFractions?: Record<string, number> | undefined;
  residualStressMpa?: number | undefined;
  hardnessHv?: number | undefined;
  surfaceRoughnessRaUm?: number | undefined;
  porosityFraction?: number | undefined;
}

/** Dimensional or GD&T characteristic tracked against QIF inspection tolerances. */
export interface WorkpieceQualityFeature {
  featureId: string;
  qifCharacteristicId?: string | undefined;
  nominalMm: number;
  tolerancePlusMm: number;
  toleranceMinusMm: number;
  predictedValueMm?: number | undefined;
  measuredValueMm?: number | undefined;
  cpk?: number | undefined;
  inSpec?: boolean | undefined;
}

/** Immutable execution lineage entry recorded after each UMP transformation. */
export interface WorkpieceGenealogyEntry {
  stepId: string;
  umpPackage: string;
  umpVersion: string;
  toolPackage?: string | undefined;
  materialPackage?: string | undefined;
  timestampIso: string;
  fidelity: ManufacturingFidelity;
  parameters: Record<string, number | string | boolean>;
}

/** Cumulative sustainability, cost, and wear metrics across a process plan. */
export interface WorkpieceKpiTotals {
  cycleTimeSec: number;
  energyKwh: number;
  co2Kg: number;
  costUsd: number;
  scrapMassKg: number;
  toolWearFraction: number;
}

/** Canonical state-carrying token flowing between composed Unit Manufacturing Processes. */
export interface WorkpieceState {
  id: string;
  partNumber: string;
  revision: string;
  geometry: WorkpieceGeometryRef;
  materialState: WorkpieceMaterialState;
  features: readonly WorkpieceQualityFeature[];
  genealogy: readonly WorkpieceGenealogyEntry[];
  kpis: WorkpieceKpiTotals;
}

/** Concrete binding of a UMP manifest to material and tool/machine manifests. */
export interface UmpBinding {
  ump: ModelScriptManifest;
  materials: Record<string, ModelScriptManifest>;
  tools: Record<string, ModelScriptManifest>;
  processParameters?: Record<string, number | string | boolean> | undefined;
}

/** Diagnostic emitted during static, trait, envelope, or SHACL validation of a UMP binding. */
export interface CompatibilityDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  source: "manifest" | "trait" | "envelope" | "shacl";
  slot?: string | undefined;
  path?: string | undefined;
}

/** Full compatibility & ontological validation result for a UMP binding. */
export interface CompatibilityReport {
  valid: boolean;
  diagnostics: readonly CompatibilityDiagnostic[];
  shaclViolations: readonly SHACLViolation[];
  projectedAxiomCount: number;
}
