// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — SOTA KerML/SysML v2 Static & Live Formal Verification Lints.
 *
 * Barrel module re-exporting domain-organized lint modules under `./sota-lints/`.
 */

import type { LintResult } from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import {
  checkInvocationAndTriggers,
  checkMultiplicityNaturalBounds,
  checkParallelStateAndSingletonMembers,
  checkVariationAndModifierRules,
} from "./sota-lints/behavioral-modifiers.js";
import {
  checkCalcAndFeatureAbstractInterpretation,
  checkContractRefinement,
  checkRequirementDecompositionAndVacuity,
  checkStateMachineZenoAndParallelRaces,
  checkStructuralBalanceAndRollup,
} from "./sota-lints/formal-verification.js";
import {
  checkIndividualAndPortionRules,
  checkInvalidCastOrTypeTest,
  checkMetadataAnnotationValidity,
  checkOpaqueInterfaceCompatibility,
  checkUnusedImportAndPrivateMember,
} from "./sota-lints/hygiene-metadata.js";
import {
  checkActionControlNodes,
  checkActionPayloadAndAssignment,
  checkFeatureChainingValidity,
  checkFeatureModifierLegality,
  checkFlowDirectionAndMultiplicity,
  checkIncoseGtwrExtended,
  checkIsqDimensionlessLiteral,
  checkMetadataTargetMetaclass,
  checkVerificationVerdictAndActors,
  kermlNormativeExtendedLints,
  runKermlNormativeExtendedChecks,
  runKermlNormativeExtendedOnSource,
} from "./sota-lints/kerml-normative-extended.js";
import {
  checkBodyContextLegality,
  checkConstructorArguments,
  checkElementFilterEvaluability,
  checkEvaluatedMultiplicityBounds,
  checkFeatureValueOverriding,
  checkFlowItemTypeConformance,
  checkRedefinitionMultiplicityNarrowing,
  runNormativeValidationChecks,
} from "./sota-lints/normative-validation.js";
import {
  checkCyberPhysicalNyquist,
  checkSequenceIndexBounds,
  checkSpatialEnvelopes,
  extractSpatialBoundingBox,
} from "./sota-lints/physical-spatial.js";
import { narrowDiagnosticRange, type SysML2LintFn } from "./sota-lints/shared.js";
import {
  checkDisjointClassifierSpecialization,
  checkInheritedMemberShadowing,
  checkSpecializationResolutionAndConformance,
  checkUsageDefinitionKindMatch,
  checkVisibilityAndImports,
  NON_SHADOWING_USAGE_RULES,
} from "./sota-lints/type-hierarchy.js";

export {
  checkActionControlNodes,
  checkActionPayloadAndAssignment,
  checkBodyContextLegality,
  checkCalcAndFeatureAbstractInterpretation,
  checkConstructorArguments,
  checkContractRefinement,
  checkCyberPhysicalNyquist,
  checkDisjointClassifierSpecialization,
  checkElementFilterEvaluability,
  checkEvaluatedMultiplicityBounds,
  checkFeatureChainingValidity,
  checkFeatureModifierLegality,
  checkFeatureValueOverriding,
  checkFlowDirectionAndMultiplicity,
  checkFlowItemTypeConformance,
  checkIncoseGtwrExtended,
  checkIndividualAndPortionRules,
  checkInheritedMemberShadowing,
  checkInvalidCastOrTypeTest,
  checkInvocationAndTriggers,
  checkIsqDimensionlessLiteral,
  checkMetadataAnnotationValidity,
  checkMetadataTargetMetaclass,
  checkMultiplicityNaturalBounds,
  checkOpaqueInterfaceCompatibility,
  checkParallelStateAndSingletonMembers,
  checkRedefinitionMultiplicityNarrowing,
  checkRequirementDecompositionAndVacuity,
  checkSequenceIndexBounds,
  checkSpatialEnvelopes,
  checkSpecializationResolutionAndConformance,
  checkStateMachineZenoAndParallelRaces,
  checkStructuralBalanceAndRollup,
  checkUnusedImportAndPrivateMember,
  checkUsageDefinitionKindMatch,
  checkVariationAndModifierRules,
  checkVerificationVerdictAndActors,
  checkVisibilityAndImports,
  extractSpatialBoundingBox,
  kermlNormativeExtendedLints,
  narrowDiagnosticRange,
  runKermlNormativeExtendedChecks,
  runKermlNormativeExtendedOnSource,
  runNormativeValidationChecks,
  type SysML2LintFn,
};

// ---------------------------------------------------------------------------
// Rule-Kind Gating Helpers
// ---------------------------------------------------------------------------

function whenRule(allowedRules: ReadonlySet<string>, fn: SysML2LintFn): SysML2LintFn {
  return (db, self) => (allowedRules.has(self.ruleName) ? fn(db, self) : null);
}

function unlessRule(excludedRules: ReadonlySet<string>, fn: SysML2LintFn): SysML2LintFn {
  return (db, self) => (excludedRules.has(self.ruleName) ? null : fn(db, self));
}

const METADATA_USAGE_RULES = new Set<string>(["MetadataUsage", "PrefixMetadataUsage"]);

const NON_PRIVATE_UNUSED_MEMBER_RULES = new Set<string>([
  ...NON_SHADOWING_USAGE_RULES,
  "MetadataUsage",
  "PrefixMetadataUsage",
]);

const PARALLEL_STATE_OR_SINGLETON_RULES = new Set<string>([
  "StateDefinition",
  "StateUsage",
  "ExhibitStateUsage",
  "RequirementDefinition",
  "RequirementUsage",
  "CaseDefinition",
  "CaseUsage",
  "AnalysisCaseDefinition",
  "AnalysisCaseUsage",
  "VerificationCaseDefinition",
  "VerificationCaseUsage",
  "UseCaseDefinition",
  "UseCaseUsage",
  "CalculationDefinition",
  "CalculationUsage",
  "SendActionNode",
  "InterfaceDefinition",
  "InterfaceUsage",
  "BindingConnectorAsUsage",
]);

const CONTRACT_REFINEMENT_RULES = new Set<string>(["RequirementDefinition", "RequirementUsage", "PartDefinition"]);

const REQUIREMENT_RULES = new Set<string>(["RequirementDefinition", "RequirementUsage"]);

const STATE_RULES = new Set<string>(["StateDefinition", "StateUsage", "ExhibitStateUsage"]);

const CALC_ABSTRACT_INTERP_RULES = new Set<string>([
  "CalculationDefinition",
  "CalculationUsage",
  "ConstraintDefinition",
  "ConstraintUsage",
  "AssertConstraintUsage",
  "RequirementConstraintUsage",
  "AttributeUsage",
  "ReferenceUsage",
  "DefaultReferenceUsage",
  "ItemUsage",
]);

const PART_RULES = new Set<string>(["PartDefinition", "PartUsage"]);

const CONNECTION_USAGE_RULES = new Set<string>(["ConnectionUsage"]);

const CYBER_PHYSICAL_NYQUIST_RULES = new Set<string>([
  "PartDefinition",
  "PartUsage",
  "ActionDefinition",
  "StateDefinition",
  "Package",
  "LibraryPackage",
]);

const SPATIAL_ENVELOPE_RULES = new Set<string>(["PartDefinition", "PartUsage", "ConnectionUsage"]);

const checkUnusedPrivateMemberGated: SysML2LintFn = (db, self) =>
  self.parentId !== null && !NON_PRIVATE_UNUSED_MEMBER_RULES.has(self.ruleName)
    ? checkUnusedImportAndPrivateMember(db, self)
    : null;

const checkSpecializationGated = unlessRule(METADATA_USAGE_RULES, checkSpecializationResolutionAndConformance);
const checkMultiplicityNaturalBoundsGated = unlessRule(METADATA_USAGE_RULES, checkMultiplicityNaturalBounds);
const checkParallelStateAndSingletonMembersGated = whenRule(
  PARALLEL_STATE_OR_SINGLETON_RULES,
  checkParallelStateAndSingletonMembers,
);
const checkContractRefinementGated = whenRule(CONTRACT_REFINEMENT_RULES, checkContractRefinement);
const checkRequirementDecompositionAndVacuityGated = whenRule(
  REQUIREMENT_RULES,
  checkRequirementDecompositionAndVacuity,
);
const checkOpaqueInterfaceCompatibilityGated = whenRule(CONNECTION_USAGE_RULES, checkOpaqueInterfaceCompatibility);
const checkStateMachineZenoAndParallelRacesGated = whenRule(STATE_RULES, checkStateMachineZenoAndParallelRaces);
const checkCalcAndFeatureAbstractInterpretationGated = whenRule(
  CALC_ABSTRACT_INTERP_RULES,
  checkCalcAndFeatureAbstractInterpretation,
);
const checkStructuralBalanceAndRollupGated = whenRule(PART_RULES, checkStructuralBalanceAndRollup);
const checkCyberPhysicalNyquistGated = whenRule(CYBER_PHYSICAL_NYQUIST_RULES, checkCyberPhysicalNyquist);
const checkSpatialEnvelopesGated = whenRule(SPATIAL_ENVELOPE_RULES, checkSpatialEnvelopes);

// ---------------------------------------------------------------------------
// Composable Rule Bundles for Salsa Query Integration
// ---------------------------------------------------------------------------

export const sotaDefinitionLints = {
  specializationResolutionAndConformance: checkSpecializationGated,
  visibilityAndImports: checkVisibilityAndImports,
  unusedImportAndPrivateMember: checkUnusedPrivateMemberGated,
  inheritedMemberShadowing: checkInheritedMemberShadowing,
  disjointClassifierSpecialization: checkDisjointClassifierSpecialization,
  invocationAndTriggers: checkInvocationAndTriggers,
  invalidCastOrTypeTest: checkInvalidCastOrTypeTest,
  variationAndModifierRules: checkVariationAndModifierRules,
  individualAndPortionRules: checkIndividualAndPortionRules,
  metadataAnnotationValidity: checkMetadataAnnotationValidity,
  parallelStateAndSingletonMembers: checkParallelStateAndSingletonMembersGated,
  contractRefinement: checkContractRefinementGated,
  requirementDecompositionAndVacuity: checkRequirementDecompositionAndVacuityGated,
  stateMachineZenoAndParallelRaces: checkStateMachineZenoAndParallelRacesGated,
  calcAndFeatureAbstractInterpretation: checkCalcAndFeatureAbstractInterpretationGated,
  sequenceIndexBounds: checkSequenceIndexBounds,
  structuralBalanceAndRollup: checkStructuralBalanceAndRollupGated,
  cyberPhysicalNyquist: checkCyberPhysicalNyquistGated,
  spatialEnvelopes: checkSpatialEnvelopesGated,
  ...kermlNormativeExtendedLints,
};

export const sotaUsageLints = {
  specializationResolutionAndConformance: checkSpecializationGated,
  visibilityAndImports: checkVisibilityAndImports,
  unusedImportAndPrivateMember: checkUnusedPrivateMemberGated,
  usageDefinitionKindMatch: checkUsageDefinitionKindMatch,
  invocationAndTriggers: checkInvocationAndTriggers,
  invalidCastOrTypeTest: checkInvalidCastOrTypeTest,
  multiplicityNaturalBounds: checkMultiplicityNaturalBoundsGated,
  variationAndModifierRules: checkVariationAndModifierRules,
  individualAndPortionRules: checkIndividualAndPortionRules,
  metadataAnnotationValidity: checkMetadataAnnotationValidity,
  parallelStateAndSingletonMembers: checkParallelStateAndSingletonMembersGated,
  contractRefinement: checkContractRefinementGated,
  requirementDecompositionAndVacuity: checkRequirementDecompositionAndVacuityGated,
  opaqueInterfaceCompatibility: checkOpaqueInterfaceCompatibilityGated,
  stateMachineZenoAndParallelRaces: checkStateMachineZenoAndParallelRacesGated,
  calcAndFeatureAbstractInterpretation: checkCalcAndFeatureAbstractInterpretationGated,
  sequenceIndexBounds: checkSequenceIndexBounds,
  structuralBalanceAndRollup: checkStructuralBalanceAndRollupGated,
  cyberPhysicalNyquist: checkCyberPhysicalNyquistGated,
  spatialEnvelopes: checkSpatialEnvelopesGated,
  ...kermlNormativeExtendedLints,
};

export const sotaImportLints = {
  visibilityAndImports: checkVisibilityAndImports,
  unusedImportAndPrivateMember: checkUnusedImportAndPrivateMember,
};

export const sotaAliasLints = {
  specializationResolutionAndConformance: checkSpecializationResolutionAndConformance,
  visibilityAndImports: checkVisibilityAndImports,
};

export const sotaPackageLints = {
  invocationAndTriggers: checkInvocationAndTriggers,
  invalidCastOrTypeTest: checkInvalidCastOrTypeTest,
  metadataAnnotationValidity: checkMetadataAnnotationValidity,
  sequenceIndexBounds: checkSequenceIndexBounds,
  cyberPhysicalNyquist: checkCyberPhysicalNyquistGated,
};

export const normativeValidationLints = {
  featureValueOverriding: checkFeatureValueOverriding,
  evaluatedMultiplicityBounds: checkEvaluatedMultiplicityBounds,
  redefinitionMultiplicityNarrowing: checkRedefinitionMultiplicityNarrowing,
  flowItemTypeConformance: checkFlowItemTypeConformance,
  constructorArguments: checkConstructorArguments,
  elementFilterEvaluability: checkElementFilterEvaluability,
  bodyContextLegality: checkBodyContextLegality,
};

// ---------------------------------------------------------------------------
// Lint Tiers & Filter Helpers
// ---------------------------------------------------------------------------

export type Sysml2LintTier = "semantic" | "hygiene" | "formal";

/**
 * Partition of all registered SysML v2 `lint__*` hook names into three execution tiers:
 * - `semantic`: core OMG resolution, typing, multiplicity, dimensional, and normative checks
 * - `hygiene`: naming conventions, unused imports/private members, empty blocks, and requirement traceability
 * - `formal`: abstract interpretation, SMT/contracts, activity CFA, state machine verification, and physical/spatial checks
 */
export const SYSML2_LINT_TIERS: Readonly<Record<Sysml2LintTier, readonly string[]>> = {
  semantic: [
    "symbolNotFound",
    "duplicateFeatureName",
    "duplicateEnumValue",
    "circularSpecialization",
    "cyclicSatisfaction",
    "multiplicityBounds",
    "dimensionalAssignment",
    "dimensionalConstraint",
    "typeMismatchAssignment",
    "unresolvedImport",
    "allocationTargetUnresolved",
    "allocationSourceUnresolved",
    "portInterfaceMismatch",
    "connectionDimensionalConsistency",
    "connectionTypeCompatibility",
    "portConjugationMismatch",
    "circularPortDelegation",
    "bindingConnectorTypeMismatch",
    "incompatibleFlowDimensions",
    "exposeTargetInvalid",
    "invalidTarget",
    "verifyTargetNotRequirement",
    "unresolvedTransitionState",
    "calcReturnMissing",
    "evolutionCheck",
    "standardComplianceCheck",
    "specializationResolutionAndConformance",
    "visibilityAndImports",
    "inheritedMemberShadowing",
    "usageDefinitionKindMatch",
    "disjointClassifierSpecialization",
    "invocationAndTriggers",
    "invalidCastOrTypeTest",
    "multiplicityNaturalBounds",
    "variationAndModifierRules",
    "individualAndPortionRules",
    "metadataAnnotationValidity",
    "opaqueInterfaceCompatibility",
    "featureValueOverriding",
    "evaluatedMultiplicityBounds",
    "redefinitionMultiplicityNarrowing",
    "flowItemTypeConformance",
    "constructorArguments",
    "elementFilterEvaluability",
    "bodyContextLegality",
    "featureChainingValidity",
    "featureModifierLegality",
    "actionControlNodes",
    "actionPayloadAndAssignment",
    "flowDirectionAndMultiplicity",
    "verificationVerdictAndActors",
    "metadataTargetMetaclass",
    "isqDimensionlessLiteral",
  ],
  hygiene: [
    "definitionNaming",
    "usageNaming",
    "packageNaming",
    "emptyDefinition",
    "emptyPackage",
    "unusedImportAndPrivateMember",
    "missingSubject",
    "requirementWithoutConstraint",
    "emptyVerificationCase",
    "missingObjective",
    "unverifiedRequirement",
    "unsatisfiedCriticalRequirement",
    "requirementDecompositionAndVacuity",
    "incoseGtwrExtended",
  ],
  formal: [
    "contractRefinement",
    "stateMachineZenoAndParallelRaces",
    "calcAndFeatureAbstractInterpretation",
    "sequenceIndexBounds",
    "structuralBalanceAndRollup",
    "cyberPhysicalNyquist",
    "spatialEnvelopes",
    "parallelStateAndSingletonMembers",
    "activitySoundness",
    "interproceduralContracts",
    "loopTermination",
    "decisionTableExhaustiveness",
    "activitySafetyVerification",
    "constraintViolated",
    "requirementConstraintViolated",
    "satisfyingViolatedRequirement",
    "interfaceContract",
    "ontologicalInconsistency",
    "conflictingRequirements",
    "stateMachineDeterminism",
    "nonDeterministicTransitions",
    "deadStateTransition",
    "stateTransitionUnreachable",
    "verificationResult",
  ],
};

export type Sysml2LintFilterFn = ((lintName: string) => boolean) & {
  readonly cacheKey: string;
};

const sysml2LintFilterCache = new Map<string, Sysml2LintFilterFn>();

/**
 * Returns a memoized lint-name predicate matching all lint hooks in the specified `tiers`.
 * Suitable for passing to `WasmQueryEngine.runAllLints(_, { lintFilter })` or
 * `WasmQueryEngine.runAllLintsAsync(_, _, _, { lintFilter })`.
 */
export function createSysml2LintFilter(tiers: readonly Sysml2LintTier[]): Sysml2LintFilterFn {
  const uniqueSorted = [...new Set(tiers)].sort();
  const key = `sysml2:${uniqueSorted.join(",")}`;
  const existing = sysml2LintFilterCache.get(key);
  if (existing) return existing;

  const allowed = new Set<string>();
  for (const tier of uniqueSorted) {
    const names = SYSML2_LINT_TIERS[tier];
    if (names) {
      for (const name of names) allowed.add(name);
    }
  }
  const fn = ((lintName: string) => allowed.has(lintName)) as Sysml2LintFilterFn;
  Object.defineProperty(fn, "cacheKey", { value: key, enumerable: false });
  sysml2LintFilterCache.set(key, fn);
  return fn;
}

/**
 * Evaluates all applicable SOTA static and live-formal lint rules on `self` in a single pass.
 */
export function runAllSotaLintsForSymbol(db: QueryDB, self: SymbolEntry): LintResult[] {
  const fns: SysML2LintFn[] = [
    checkSpecializationGated,
    checkVisibilityAndImports,
    checkUnusedImportAndPrivateMember,
    checkInheritedMemberShadowing,
    checkUsageDefinitionKindMatch,
    checkDisjointClassifierSpecialization,
    checkInvocationAndTriggers,
    checkInvalidCastOrTypeTest,
    checkMultiplicityNaturalBoundsGated,
    checkVariationAndModifierRules,
    checkIndividualAndPortionRules,
    checkMetadataAnnotationValidity,
    checkParallelStateAndSingletonMembersGated,
    checkContractRefinementGated,
    checkRequirementDecompositionAndVacuityGated,
    checkOpaqueInterfaceCompatibilityGated,
    checkStateMachineZenoAndParallelRacesGated,
    checkCalcAndFeatureAbstractInterpretationGated,
    checkSequenceIndexBounds,
    checkStructuralBalanceAndRollupGated,
    checkCyberPhysicalNyquistGated,
    checkSpatialEnvelopesGated,
    ...Object.values(kermlNormativeExtendedLints),
  ];
  const results: LintResult[] = [];
  for (const fn of fns) {
    const res = fn(db, self);
    if (!res) continue;
    if (Array.isArray(res)) {
      results.push(...res);
    } else {
      results.push(res);
    }
  }
  return results;
}
