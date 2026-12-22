// SPDX-License-Identifier: AGPL-3.0-or-later
// Barrel re-exporting BFO/SHACL, SWRL engine, Policy/Attestation, and Temporal/WarmStartSnapshot.
export {
  BfoTermId,
  SwrlTermId,
  PolicyId,
  SnapshotId,
  DossierAxiomId,
  extStrLen,
  extBytesEq,
  extStartsWith,
  extHash1,
  extHash2,
  extHash3,
  extNextPow2,
  internLit,
  bufWriteF64,
} from "./ontology-ext-core";
export {
  BfoCategory,
  IofClass,
  BfoRelation,
  bfoCategoryParent,
  bfoIsSubCategory,
  bfoAreDisjointCategories,
  BfoVocabulary,
  MfgShaclSuite,
} from "./bfo-shacl";
export {
  SwrlIntAtomKind,
  SwrlIntBuiltIn,
  SwrlIntAtom,
  SwrlIntRule,
  swrlIntVar,
  swrlIntEvalBuiltInOp,
  SwrlIntEngine,
} from "./swrl-engine";
export {
  PolicyKind,
  PolicyRole,
  PolicyEffect,
  PolicyStore,
  sha256Compute,
  sha256ToHex,
  SemanticAttestation,
  DossierAxiomKind,
  FederatedImportResult,
  FederatedDossier,
} from "./policy-attestation";
export {
  VerdictStatus,
  MarginRegressionBlame,
  SemanticHistory,
  AllenRelation,
  TimeInterval,
  allenSatisfies,
  TemporalBridge,
  WarmStartAxiomTag,
  fnv1a32Bytes,
  verifyWarmStartSnapshotBytes,
  PackedSoAAxiomStore,
  WarmStartSnapshot,
} from "./temporal-snapshot";
