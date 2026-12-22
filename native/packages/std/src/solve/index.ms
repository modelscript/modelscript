// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified solver dispatch & proof certificates barrel (`@modelscript/std/solve`).

export {
  RigorLevel,
  ClaimKind,
  CertStatus,
  CertClaim,
  isRigorFormal,
  ProofCertificate,
} from "./cert";

export {
  OCT_INF,
  Octagon,
  octNew,
  octAddConstraint,
  octAddUpper,
  octAddLower,
  octAddDiff,
  octClose,
  octGet,
  octUpperBound,
  SatResult,
  TriState,
  SatSolver,
  satNew,
  satAddClause,
  satSolve,
  satModelVal,
} from "./verify-helpers";

export {
  ProblemKind,
  SolverAlgo,
  SolveReturnCode,
  defaultAlgoForProblem,
  newtonStepDense,
  newtonSolve2x2,
  qpSolveBoxF64,
  BdfStepper,
  bdfNew,
  bdfStep,
  SolveRequest,
  SolveOutcome,
  solveOdeRk45Step,
  solveDispatch,
} from "./dispatch";
