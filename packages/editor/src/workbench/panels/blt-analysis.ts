// SPDX-License-Identifier: AGPL-3.0-or-later

import { scanModelicaStructure } from "@modelscript/modelica/structure-scanner";
import type {
  BltBlock,
  BltBlockTearing,
  BltDiagnostics,
  BltEquation,
  BltModelAnalysis,
  BltVariable,
  DependencyKind,
} from "./blt-types.js";

const NONLINEAR_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "pow",
  "abs",
  "sign",
  "semiLinear",
  "smooth",
]);

const EXPR_KEYWORDS = new Set([
  "if",
  "then",
  "elseif",
  "else",
  "and",
  "or",
  "not",
  "true",
  "false",
  "time",
  "for",
  "in",
  "der",
  "pre",
  "edge",
  "change",
  "initial",
  "terminal",
  "noEvent",
  "sample",
  "reinit",
  "div",
  "mod",
  "rem",
  "ceil",
  "floor",
  "integer",
  "min",
  "max",
  "sum",
  "product",
  "size",
  "ndims",
  "zeros",
  "ones",
  "fill",
  "identity",
  "diagonal",
  "transpose",
  "symmetric",
  "cross",
  "skew",
  "outerProduct",
  "scalar",
  "vector",
  "matrix",
  "homotopy",
]);

interface TokenizedOccurrence {
  name: string;
  isDerivative: boolean;
  baseStateName?: string | undefined;
  inNonlinearContext: boolean;
  termGroupId: number;
}

interface TokenizedEquation {
  occurrences: TokenizedOccurrence[];
  lhsPrimaryTarget: string | null;
}

export interface AnalyzeBltOptions {
  sourceKind?: "flattened" | "source" | undefined;
  localLineMap?: Map<string, number> | undefined;
}

function resolveEditorLineFromMap(
  lineLookup: Map<string, number> | undefined,
  symbolName: string,
  fallbackLine: number,
): number {
  if (!lineLookup || lineLookup.size === 0) return fallbackLine;
  const exact = lineLookup.get(symbolName);
  if (exact !== undefined) return exact;
  const root = symbolName.split(/[.[]/)[0]!;
  return lineLookup.get(root) ?? fallbackLine;
}

function collectEquationDependencies(
  tokEq: TokenizedEquation,
  varNameToIndex: Map<string, number>,
  variables: BltVariable[],
): Map<number, DependencyKind> {
  // Count unknown variables per multiplicative term group to detect `u * v` bilinear nonlinearity
  const unknownsByTermGroup = new Map<number, Set<number>>();
  for (const occ of tokEq.occurrences) {
    const vId = varNameToIndex.get(occ.name);
    if (vId !== undefined) {
      let gSet = unknownsByTermGroup.get(occ.termGroupId);
      if (!gSet) {
        gSet = new Set<number>();
        unknownsByTermGroup.set(occ.termGroupId, gSet);
      }
      gSet.add(vId);
    }
  }

  const depMap = new Map<number, DependencyKind>();
  for (const occ of tokEq.occurrences) {
    const vId = varNameToIndex.get(occ.name);
    if (vId === undefined) continue;

    const multipliedWithOtherUnknown = (unknownsByTermGroup.get(occ.termGroupId)?.size ?? 0) > 1;
    let kind: DependencyKind = "linear";
    if (occ.isDerivative || variables[vId]!.isDerivative) {
      kind = "derivative";
    } else if (occ.inNonlinearContext || multipliedWithOtherUnknown) {
      kind = "nonlinear";
    }

    const prev = depMap.get(vId);
    if (!prev || (prev === "linear" && kind !== "linear")) {
      depMap.set(vId, kind);
    }
  }
  return depMap;
}

function computeBlockDag(
  blocks: BltBlock[],
  eqDeps: number[][],
  varToBlock: number[],
  variables: BltVariable[],
): { dagEdges: BltModelAnalysis["dagEdges"]; dagLevels: number[][] } {
  const dagEdges: BltModelAnalysis["dagEdges"] = [];
  const edgeSet = new Set<string>();
  const blockPreds: number[][] = Array.from({ length: blocks.length }, () => []);

  for (let b = 0; b < blocks.length; b++) {
    const targetBlock = blocks[b]!;
    for (const eq of targetBlock.equations) {
      for (const vId of eqDeps[eq.id]!) {
        const srcBlock = varToBlock[vId]!;
        if (srcBlock !== -1 && srcBlock !== b) {
          const vName = variables[vId]!.name;
          const edgeKey = `${srcBlock}->${b}:${vName}`;
          if (!edgeSet.has(edgeKey)) {
            edgeSet.add(edgeKey);
            dagEdges.push({
              fromBlock: srcBlock,
              toBlock: b,
              sharedVar: vName,
            });
            blockPreds[b]!.push(srcBlock);
          }
        }
      }
    }
  }

  // Since `blocks` is already in topological order (`srcBlock < b` for all DAG edges),
  // compute parallel depth wave-fronts in a single linear pass!
  const blockDepth = new Int32Array(blocks.length);
  let maxDepth = -1;
  for (let b = 0; b < blocks.length; b++) {
    let d = 0;
    for (const pred of blockPreds[b]!) {
      if (pred < b && blockDepth[pred]! + 1 > d) {
        d = blockDepth[pred]! + 1;
      }
    }
    blockDepth[b] = d;
    if (d > maxDepth) maxDepth = d;
  }

  const dagLevels: number[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (let b = 0; b < blocks.length; b++) {
    dagLevels[blockDepth[b]!]!.push(b);
  }

  return { dagEdges, dagLevels };
}

function computeBltDiagnostics(params: {
  equationCount: number;
  unknownCount: number;
  stateCount: number;
  parameterCount: number;
  loopCount: number;
  maxLoopSize: number;
  odeCount: number;
  analyticCount: number;
  unmatchedEqs: number[];
  unmatchedVars: number[];
  indexReduction?: BltDiagnostics["indexReduction"];
}): BltDiagnostics {
  const {
    equationCount,
    unknownCount,
    stateCount,
    parameterCount,
    loopCount,
    maxLoopSize,
    odeCount,
    analyticCount,
    unmatchedEqs,
    unmatchedVars,
    indexReduction,
  } = params;
  const dof = unknownCount - equationCount;
  const isBalanced =
    equationCount > 0 && equationCount === unknownCount && unmatchedEqs.length === 0 && unmatchedVars.length === 0;

  let status: BltDiagnostics["status"] = "balanced";
  if (equationCount === 0 && unknownCount === 0) {
    status = "empty";
  } else if (dof > 0) {
    status = "under-determined";
  } else if (dof < 0) {
    status = "over-determined";
  } else if (unmatchedEqs.length > 0 || unmatchedVars.length > 0) {
    status = "singular";
  }

  return {
    equationCount,
    unknownCount,
    stateCount,
    parameterCount,
    degreesOfFreedom: dof,
    isBalanced,
    status,
    loopCount,
    maxLoopSize,
    odeCount,
    analyticCount,
    unmatchedEqs,
    unmatchedVars,
    ...(indexReduction ? { indexReduction } : {}),
  };
}

/**
 * Parses Modelica / acausal DAE source code (or compiler-flattened DAE) into a clean
 * equation-variable incidence graph in O(N) token time, then executes Hopcroft-Karp
 * O(E * sqrt(V)) maximum bipartite matching, Tarjan's Strongly Connected Components (SCC),
 * and greedy feedback-vertex cycle tearing to decompose the system into canonical BLT form.
 */
export function analyzeModelBlt(
  code: string,
  _lines: string[],
  className?: string,
  options?: AnalyzeBltOptions,
): BltModelAnalysis {
  const structure = scanModelicaStructure(code, className);
  const modelName = className || structure.className || "Model";
  const lineLookup = options?.localLineMap;

  const resolveEditorLine = (symbolName: string, fallbackLine: number): number =>
    resolveEditorLineFromMap(lineLookup, symbolName, fallbackLine);

  // 1. Pre-scan scalar/differential equations (excluding unexpanded `connect(...)` macros)
  // and expand array-literal equations (e.g. `baseFlange.R.T = {{1,0,0},{0,1,0},{0,0,1}}`)
  // into scalarized equations matching flattened scalar array element declarations.
  const declaredNames = new Set(structure.declarations.map((d) => d.name));
  const rawScannedEqs = expandArrayLiteralEquations(
    structure.equations.filter((eq) => eq.kind !== "connect"),
    declaredNames,
  );
  const tokenizedEqs: TokenizedEquation[] = [];
  const stateDerivativeNames = new Set<string>();
  const referencedIdentifiers = new Set<string>();

  for (const eq of rawScannedEqs) {
    const iterSet = new Set(eq.loopIterators);
    const tok = tokenizeEquationExpression(eq.text, eq.lhs, iterSet);
    tokenizedEqs.push(tok);
    for (const occ of tok.occurrences) {
      if (occ.isDerivative && occ.baseStateName) {
        stateDerivativeNames.add(occ.baseStateName);
      } else {
        referencedIdentifiers.add(occ.name);
      }
    }
  }

  // 2. Collect parameters, integrated state variables, and unknown variables (deduplicated)
  let parameterCount = 0;
  const seenDeclNames = new Set<string>();
  const stateVariables: BltVariable[] = [];
  const variables: BltVariable[] = [];
  const varNameToIndex = new Map<string, number>();

  let varId = 0;
  let stateId = 0;

  const registerUnknownVariable = (
    name: string,
    variability: BltVariable["variability"],
    typeName: string,
    line: number,
    isDerivative: boolean,
    baseStateName?: string,
  ) => {
    if (varNameToIndex.has(name)) return;
    varNameToIndex.set(name, varId);
    variables.push({
      id: varId++,
      name,
      variability,
      typeName,
      line: resolveEditorLine(baseStateName ?? name, line),
      isDerivative,
      ...(baseStateName !== undefined ? { baseStateName } : {}),
    });
  };

  for (const decl of structure.declarations) {
    if (seenDeclNames.has(decl.name)) continue;
    seenDeclNames.add(decl.name);

    if (decl.variability === "parameter" || decl.variability === "constant") {
      parameterCount++;
      continue;
    }

    // Top-level external `input` signals without binding equations are known exogenous inputs
    if (decl.variability === "input" && !decl.bindingExpr) {
      continue;
    }

    // Expand small 1D constant-size arrays `Real x[N]` when scalar elements `x[1]`...`x[N]` are referenced in equations
    if (decl.isScalarType && decl.arrayDims.length === 1 && decl.arrayDims[0]! >= 1 && decl.arrayDims[0]! <= 64) {
      const dim = decl.arrayDims[0]!;
      let hasIndexedRef = false;
      for (let k = 1; k <= dim; k++) {
        const elemName = `${decl.name}[${k}]`;
        if (referencedIdentifiers.has(elemName) || stateDerivativeNames.has(elemName)) {
          hasIndexedRef = true;
          break;
        }
      }
      if (hasIndexedRef) {
        for (let k = 1; k <= dim; k++) {
          const elemName = `${decl.name}[${k}]`;
          if (stateDerivativeNames.has(elemName)) {
            stateVariables.push({
              id: stateId++,
              name: elemName,
              variability: decl.variability,
              typeName: decl.typeName,
              line: resolveEditorLine(decl.name, decl.line),
              isDerivative: false,
            });
            registerUnknownVariable(`der(${elemName})`, "continuous", "Real", decl.line, true, elemName);
          } else {
            registerUnknownVariable(elemName, decl.variability, decl.typeName, decl.line, false);
          }
        }
        continue;
      }
    }

    // Only include scalar declarations OR custom-typed variables directly referenced in scalar equations
    // (prevents composite subcomponent blocks like `Sine sin1(f=5)` from polluting unknown variables)
    const isReferencedDirectly = referencedIdentifiers.has(decl.name) || stateDerivativeNames.has(decl.name);
    if (!decl.isScalarType && !isReferencedDirectly) {
      continue;
    }

    if (stateDerivativeNames.has(decl.name)) {
      // Differentiated continuous state x(t): integrated by ODE solver; der(x) is the BLT unknown!
      stateVariables.push({
        id: stateId++,
        name: decl.name,
        variability: decl.variability,
        typeName: decl.typeName,
        line: resolveEditorLine(decl.name, decl.line),
        isDerivative: false,
      });
      registerUnknownVariable(`der(${decl.name})`, "continuous", "Real", decl.line, true, decl.name);
    } else {
      registerUnknownVariable(decl.name, decl.variability, decl.typeName, decl.line, false);
    }
  }

  // Ensure any `der(x)` from inherited base classes without local declaration is also registered
  for (const stateName of stateDerivativeNames) {
    const derName = `der(${stateName})`;
    if (!varNameToIndex.has(derName)) {
      stateVariables.push({
        id: stateId++,
        name: stateName,
        variability: "continuous",
        typeName: "Real",
        line: resolveEditorLine(stateName, 1),
        isDerivative: false,
      });
      registerUnknownVariable(derName, "continuous", "Real", 1, true, stateName);
    }
  }

  // 3. Build Equations & O(tokens) Sparse Incidence Matrix
  const equations: BltEquation[] = [];
  const incidence: Record<string, DependencyKind> = {};
  const eqDeps: number[][] = [];
  const eqLhsPreferredVar: number[] = [];
  const activeStateMap = new Map<string, BltVariable>();
  for (const sv of stateVariables) {
    activeStateMap.set(sv.name, sv);
  }
  const eqStateRefs: Map<string, DependencyKind>[] = [];

  for (let eIdx = 0; eIdx < rawScannedEqs.length; eIdx++) {
    const rawEq = rawScannedEqs[eIdx]!;
    const tokEq = tokenizedEqs[eIdx]!;
    const depMap = collectEquationDependencies(tokEq, varNameToIndex, variables);

    const deps = Array.from(depMap.keys());
    const referencedVars = deps.map((vId) => variables[vId]!.name);

    // Track undifferentiated references to currently integrated ODE states (needed for Pantelides index reduction)
    const stateRefMap = new Map<string, DependencyKind>();
    for (const occ of tokEq.occurrences) {
      if (!occ.isDerivative && activeStateMap.has(occ.name)) {
        const kind: DependencyKind = occ.inNonlinearContext ? "nonlinear" : "linear";
        const prev = stateRefMap.get(occ.name);
        if (!prev || (prev === "linear" && kind !== "linear")) {
          stateRefMap.set(occ.name, kind);
        }
      }
    }
    eqStateRefs.push(stateRefMap);

    // Resolve editor line: if flattened equation has no local line match, map via LHS/first referenced var
    let resolvedEqLine = rawEq.line;
    if (lineLookup && lineLookup.size > 0) {
      const probe = tokEq.lhsPrimaryTarget ?? referencedVars[0];
      if (probe) {
        resolvedEqLine = resolveEditorLine(probe.replace(/^der\((.*)\)$/, "$1"), rawEq.line);
      }
    }

    const eqId = equations.length;
    for (const [vId, kind] of depMap.entries()) {
      incidence[`${eqId}:${vId}`] = kind;
    }

    equations.push({
      id: eqId,
      text: rawEq.text,
      lhs: rawEq.lhs,
      rhs: rawEq.rhs,
      line: resolvedEqLine,
      kind: rawEq.kind,
      referencedVars,
    });
    eqDeps.push(deps);

    const prefV = tokEq.lhsPrimaryTarget ? (varNameToIndex.get(tokEq.lhsPrimaryTarget) ?? -1) : -1;
    eqLhsPreferredVar.push(prefV);
  }

  // 4. Hopcroft-Karp O(E * sqrt(V)) Maximum Bipartite Matching
  let matching = hopcroftKarpMatching(equations.length, variables.length, eqDeps, eqLhsPreferredVar);

  // 4b. Pantelides Structural Index Reduction + Dummy Derivative State Selection (Mattsson & Söderlind)
  // High-index Modelica DAEs (e.g., RotationalEMF + Inertia, SpringDamper + two Inertias, Cartesian pendulum)
  // have algebraic constraints coupling differentiated state variables. When the square system has unmatched
  // equations whose Minimal Structurally Singular (MSS) subset constrains active ODE states, demote one
  // constrained state to an algebraic variable (keeping its derivative as a dummy derivative) and differentiate
  // the MSS equations until Index 1 is reached or no reducible state constraints remain.
  const demotedStates: string[] = [];
  const differentiatedEqs = new Set<number>();
  let differentiatedEqCount = 0;
  let pantelidesIterations = 0;
  const MAX_PANTELIDES_ITERATIONS = 32;

  if (equations.length > 0 && equations.length === variables.length && activeStateMap.size > 0) {
    while (pantelidesIterations < MAX_PANTELIDES_ITERATIONS) {
      const currentUnmatchedEqs: number[] = [];
      for (let e = 0; e < equations.length; e++) {
        if (matching.matchEqToVar[e] === -1) currentUnmatchedEqs.push(e);
      }
      if (currentUnmatchedEqs.length === 0) break;

      let reducedThisRound = false;
      for (const eStart of currentUnmatchedEqs) {
        if (differentiatedEqs.has(eStart)) continue;

        // Compute Minimal Structurally Singular (MSS) subset via alternating paths over highest-order unknowns
        // (Pantelides 1988: skip already-differentiated equations and variables that already have a derivative)
        const mssEqs = new Set<number>([eStart]);
        const mssVars = new Set<number>();
        const queue: number[] = [eStart];
        while (queue.length > 0) {
          const e = queue.shift()!;
          for (const v of eqDeps[e]!) {
            if (varNameToIndex.has(`der(${variables[v]!.name})`)) continue;
            if (!mssVars.has(v)) {
              mssVars.add(v);
              const pairedE = matching.matchVarToEq[v]!;
              if (pairedE !== -1 && !differentiatedEqs.has(pairedE) && !mssEqs.has(pairedE)) {
                mssEqs.add(pairedE);
                queue.push(pairedE);
              }
            }
          }
        }

        if (mssEqs.size !== mssVars.size + 1) continue;

        // Collect all currently active ODE states appearing undifferentiated in the MSS
        const constrainedStates = new Set<string>();
        for (const e of mssEqs) {
          for (const sName of eqStateRefs[e]!.keys()) {
            if (activeStateMap.has(sName)) {
              constrainedStates.add(sName);
            }
          }
        }
        if (constrainedStates.size === 0) {
          // Genuine algebraic structural singularity (no constrained ODE states)
          continue;
        }

        // Select the lowest-priority state to demote to an algebraic variable:
        // 1. Prefer states without a higher-order state (e.g., motorEmf.phi over rotorInertia.phi, vy over x)
        // 2. Prefer relative/derived kinematic states (*_rel) over absolute inertia states
        // 3. Deterministic alphabetical tie-breaker
        const hasHigherOrderState = (stateName: string): boolean => {
          const derId = varNameToIndex.get(`der(${stateName})`);
          if (derId === undefined) return false;
          for (let eqIdx = 0; eqIdx < eqDeps.length; eqIdx++) {
            if (!eqDeps[eqIdx]!.includes(derId)) continue;
            for (const otherState of eqStateRefs[eqIdx]!.keys()) {
              if (otherState !== stateName && activeStateMap.has(otherState)) {
                return true;
              }
            }
          }
          return false;
        };

        const rankedCandidates = Array.from(constrainedStates).sort((a, b) => {
          const aHigher = hasHigherOrderState(a) ? 1 : 0;
          const bHigher = hasHigherOrderState(b) ? 1 : 0;
          if (aHigher !== bHigher) return aHigher - bHigher;
          const aRel = /(?:^|[._])(?:phi_rel|w_rel|s_rel|v_rel)$/.test(a) ? 0 : 1;
          const bRel = /(?:^|[._])(?:phi_rel|w_rel|s_rel|v_rel)$/.test(b) ? 0 : 1;
          if (aRel !== bRel) return aRel - bRel;
          return a.localeCompare(b);
        });

        const demotedName = rankedCandidates[0]!;
        const demotedObj = activeStateMap.get(demotedName)!;
        activeStateMap.delete(demotedName);
        demotedStates.push(demotedName);

        // Step A: Register demoted state as an algebraic unknown and update existing equations that reference it
        registerUnknownVariable(demotedObj.name, demotedObj.variability, demotedObj.typeName, demotedObj.line, false);
        const demotedVarId = varNameToIndex.get(demotedObj.name)!;
        for (let eqIdx = 0; eqIdx < equations.length; eqIdx++) {
          const sKind = eqStateRefs[eqIdx]!.get(demotedName);
          if (sKind !== undefined) {
            eqStateRefs[eqIdx]!.delete(demotedName);
            if (!eqDeps[eqIdx]!.includes(demotedVarId)) {
              eqDeps[eqIdx]!.push(demotedVarId);
              equations[eqIdx]!.referencedVars.push(demotedName);
              incidence[`${eqIdx}:${demotedVarId}`] = sKind;
            }
          }
        }

        // Step B: Create dummy derivative unknowns for all algebraic unknowns in the MSS
        for (const uId of mssVars) {
          const uVar = variables[uId]!;
          const derName = `der(${uVar.name})`;
          registerUnknownVariable(derName, "continuous", "Real", uVar.line, true, uVar.baseStateName ?? uVar.name);
        }

        // Step C: Differentiate every equation in the MSS
        const sortedMssEqs = Array.from(mssEqs).sort((a, b) => a - b);
        for (const srcEqId of sortedMssEqs) {
          differentiatedEqs.add(srcEqId);
          const srcEq = equations[srcEqId]!;
          const newEqId = equations.length;
          const newDepMap = new Map<number, DependencyKind>();
          const newStateRefMap = new Map<string, DependencyKind>();

          // Each unknown u in srcEq contributes der(u); if nonlinear in u, u also remains via chain rule
          for (const uId of eqDeps[srcEqId]!) {
            const uVar = variables[uId]!;
            const derVarId = varNameToIndex.get(`der(${uVar.name})`);
            if (derVarId !== undefined) {
              newDepMap.set(derVarId, "derivative");
            }
            if (incidence[`${srcEqId}:${uId}`] === "nonlinear") {
              newDepMap.set(uId, "nonlinear");
            }
          }

          // Each remaining active state s in srcEq contributes der(s); if nonlinear in s, s remains in stateRefs
          for (const [sName, sKind] of eqStateRefs[srcEqId]!.entries()) {
            const derVarId = varNameToIndex.get(`der(${sName})`);
            if (derVarId !== undefined) {
              newDepMap.set(derVarId, "derivative");
            }
            if (sKind === "nonlinear") {
              newStateRefMap.set(sName, "nonlinear");
            }
          }

          const newDeps = Array.from(newDepMap.keys());
          for (const [vId, kind] of newDepMap.entries()) {
            incidence[`${newEqId}:${vId}`] = kind;
          }

          equations.push({
            id: newEqId,
            text: `d/dt(${srcEq.text})`,
            lhs: `der(${srcEq.lhs})`,
            rhs: `der(${srcEq.rhs})`,
            line: srcEq.line,
            kind: "ODE",
            referencedVars: newDeps.map((vId) => variables[vId]!.name),
          });
          eqDeps.push(newDeps);
          eqStateRefs.push(newStateRefMap);
          eqLhsPreferredVar.push(-1);
          differentiatedEqCount++;
        }

        pantelidesIterations++;
        matching = hopcroftKarpMatching(equations.length, variables.length, eqDeps, eqLhsPreferredVar);
        reducedThisRound = true;
        break;
      }

      if (!reducedThisRound) break;
    }

    // Update stateVariables to reflect only the remaining true ODE states after dummy-derivative demotion
    if (demotedStates.length > 0) {
      const remainingStates = stateVariables.filter((sv) => activeStateMap.has(sv.name));
      stateVariables.length = 0;
      for (let i = 0; i < remainingStates.length; i++) {
        stateVariables.push({ ...remainingStates[i]!, id: i });
      }
    }
  }

  const numEqs = equations.length;
  const numVars = variables.length;
  const { matchEqToVar, matchVarToEq } = matching;

  // Preserve base dependency kinds before marking matched pivots (for accurate nonlinear loop classification)
  const rawIncidence: Record<string, DependencyKind> = { ...incidence };
  for (let e = 0; e < numEqs; e++) {
    const matchedV = matchEqToVar[e]!;
    if (matchedV !== -1) {
      incidence[`${e}:${matchedV}`] = "matched";
    }
  }

  // 5. Tarjan's Strongly Connected Components (SCC) on Matched Variable Dependency Graph
  // For each matched variable v (solved by equation e = matchVarToEq[v]),
  // every other matched variable u in eqDeps[e] must be evaluated before v (directed edge u -> v).
  const varAdj: number[][] = Array.from({ length: numVars }, () => []);
  const isVarMatched = new Uint8Array(numVars);

  for (let v = 0; v < numVars; v++) {
    const eq = matchVarToEq[v]!;
    if (eq !== -1) {
      isVarMatched[v] = 1;
      for (const u of eqDeps[eq]!) {
        if (u !== v && matchVarToEq[u] !== -1) {
          varAdj[u]!.push(v);
        }
      }
    }
  }

  let tarjanIndex = 0;
  const indices = new Int32Array(numVars).fill(-1);
  const lowlink = new Int32Array(numVars).fill(-1);
  const onStack = new Uint8Array(numVars);
  const stack: number[] = [];
  const sccs: number[][] = [];

  // Iterative Tarjan SCC to prevent call-stack overflow on deep 5,000+ equation DAE chains
  const callNode: number[] = [];
  const callEdgeIdx: number[] = [];

  for (let startV = 0; startV < numVars; startV++) {
    if (!isVarMatched[startV] || indices[startV] !== -1) continue;

    callNode.push(startV);
    callEdgeIdx.push(0);
    indices[startV] = tarjanIndex;
    lowlink[startV] = tarjanIndex;
    tarjanIndex++;
    stack.push(startV);
    onStack[startV] = 1;

    while (callNode.length > 0) {
      const top = callNode.length - 1;
      const u = callNode[top]!;
      const adj = varAdj[u]!;
      const ei = callEdgeIdx[top]!;

      if (ei < adj.length) {
        callEdgeIdx[top] = ei + 1;
        const w = adj[ei]!;
        if (indices[w] === -1) {
          indices[w] = tarjanIndex;
          lowlink[w] = tarjanIndex;
          tarjanIndex++;
          stack.push(w);
          onStack[w] = 1;
          callNode.push(w);
          callEdgeIdx.push(0);
        } else if (onStack[w]) {
          if (indices[w]! < lowlink[u]!) lowlink[u] = indices[w]!;
        }
      } else {
        callNode.pop();
        callEdgeIdx.pop();
        if (callNode.length > 0) {
          const parent = callNode[callNode.length - 1]!;
          if (lowlink[u]! < lowlink[parent]!) lowlink[parent] = lowlink[u]!;
        }
        if (lowlink[u] === indices[u]) {
          const scc: number[] = [];
          let w = -1;
          while (w !== u) {
            w = stack.pop()!;
            onStack[w] = 0;
            scc.push(w);
          }
          sccs.push(scc);
        }
      }
    }
  }

  // Reverse Tarjan postorder yields canonical forward causal BLT evaluation order
  sccs.reverse();

  // 6. Assemble BLT Blocks & Compute Cycle-Breaking Tearing on Algebraic Loops
  const blocks: BltBlock[] = [];
  const permutedEqOrder: number[] = [];
  const permutedVarOrder: number[] = [];
  const eqToBlock = new Array<number>(numEqs).fill(-1);
  const varToBlock = new Array<number>(numVars).fill(-1);

  let loopCount = 0;
  let maxLoopSize = 0;
  let odeCount = 0;
  let analyticCount = 0;

  for (let b = 0; b < sccs.length; b++) {
    const sccVars = sccs[b]!;
    const sccEqs = sccVars.map((v) => matchVarToEq[v]!);
    const size = sccVars.length;
    const isLoop = size > 1;

    if (isLoop) {
      loopCount++;
      if (size > maxLoopSize) maxLoopSize = size;
    }

    let tearing: BltBlockTearing | undefined;
    let orderedVars = sccVars;
    let orderedEqs = sccEqs;

    if (isLoop) {
      const tornResult = computeLoopTearing(sccVars, sccEqs, equations, variables, eqDeps, rawIncidence);
      tearing = tornResult.tearing;
      orderedVars = tornResult.orderedVars;
      orderedEqs = tornResult.orderedEqs;
    }

    const blockEquations = orderedEqs.map((eIdx) => equations[eIdx]!);
    const blockVariables = orderedVars.map((vIdx) => variables[vIdx]!);

    let blockType: BltBlock["blockType"];
    if (isLoop) {
      const hasNonlinear = orderedEqs.some((eIdx) =>
        orderedVars.some((vIdx) => rawIncidence[`${eIdx}:${vIdx}`] === "nonlinear"),
      );
      blockType = hasNonlinear ? "nonlinear" : "linear";
    } else {
      if (blockVariables[0]?.isDerivative || blockEquations[0]?.kind === "ODE") {
        blockType = "ode";
        odeCount++;
      } else {
        blockType = "analytic";
        analyticCount++;
      }
    }

    blocks.push({
      index: b,
      size,
      isLoop,
      blockType,
      equations: blockEquations,
      variables: blockVariables,
      tearing,
    });

    for (const e of orderedEqs) {
      eqToBlock[e] = b;
      permutedEqOrder.push(e);
    }
    for (const v of orderedVars) {
      varToBlock[v] = b;
      permutedVarOrder.push(v);
    }
  }

  // Append any unmatched equations/variables at the end of permuted order
  const unmatchedEqs: number[] = [];
  for (let e = 0; e < numEqs; e++) {
    if (matchEqToVar[e] === -1) {
      unmatchedEqs.push(e);
      permutedEqOrder.push(e);
    }
  }

  const unmatchedVars: number[] = [];
  for (let v = 0; v < numVars; v++) {
    if (matchVarToEq[v] === -1) {
      unmatchedVars.push(v);
      permutedVarOrder.push(v);
    }
  }

  // 7. Compute Block Dependency DAG Edges & Topological Parallel Execution Wave-Fronts
  const { dagEdges, dagLevels } = computeBlockDag(blocks, eqDeps, varToBlock, variables);

  // 8. Compute Diagnostics & Solvability Balance
  const diagnostics = computeBltDiagnostics({
    equationCount: numEqs,
    unknownCount: numVars,
    stateCount: stateVariables.length,
    parameterCount,
    loopCount,
    maxLoopSize,
    odeCount,
    analyticCount,
    unmatchedEqs,
    unmatchedVars,
    ...(demotedStates.length > 0
      ? {
          indexReduction: {
            iterations: pantelidesIterations,
            differentiatedEquations: differentiatedEqCount,
            demotedStates,
          },
        }
      : {}),
  });

  return {
    className: modelName,
    sourceKind: options?.sourceKind ?? "source",
    equations,
    variables,
    stateVariables,
    blocks,
    incidence,
    matchedEqToVar: matchEqToVar,
    matchedVarToEq: matchVarToEq,
    eqToBlock,
    varToBlock,
    permutedEqOrder,
    permutedVarOrder,
    diagnostics,
    dagEdges,
    dagLevels,
  };
}

/**
 * Constructs a complete `BltModelAnalysis` directly from compiler-provided LSP BLT blocks,
 * equations, variables, and states without re-parsing synthesized Modelica source text.
 */
export function buildBltAnalysisFromLsp(
  lspResult:
    | {
        className?: string | undefined;
        variables?: unknown[] | undefined;
        equations?: unknown[] | undefined;
        blocks?: Array<{ index: number; isLoop: boolean; variables: string[]; equations: string[] }> | undefined;
        states?: string[] | undefined;
      }
    | null
    | undefined,
  localLineMapOrOptions?: Map<string, number> | AnalyzeBltOptions,
): BltModelAnalysis | null {
  if (!lspResult || !Array.isArray(lspResult.blocks) || lspResult.blocks.length === 0) {
    return null;
  }

  const localLineMap =
    localLineMapOrOptions instanceof Map ? localLineMapOrOptions : localLineMapOrOptions?.localLineMap;
  const modelName =
    typeof lspResult.className === "string" && lspResult.className.trim() ? lspResult.className.trim() : "Model";
  const resolveEditorLine = (symbolName: string, fallbackLine: number): number =>
    resolveEditorLineFromMap(localLineMap, symbolName, fallbackLine);

  const rawBlocks = lspResult.blocks;
  const emptyIterSet = new Set<string>();

  // 1. Collect integrated state variables from `lspResult.states` (or infer from `der(x)`)
  const stateNameSet = new Set<string>();
  if (Array.isArray(lspResult.states)) {
    for (const s of lspResult.states) {
      if (typeof s === "string" && s.trim()) {
        stateNameSet.add(s.trim());
      }
    }
  }
  if (stateNameSet.size === 0) {
    for (const blk of rawBlocks) {
      for (const rawVar of blk.variables ?? []) {
        const trimmed = typeof rawVar === "string" ? rawVar.trim() : "";
        const m = /^der\s*\(\s*([^)]+?)\s*\)$/.exec(trimmed);
        if (m) {
          const base = m[1]!.replace(/\s+/g, "");
          if (base) stateNameSet.add(base);
        }
      }
      for (const rawEq of blk.equations ?? []) {
        if (typeof rawEq !== "string") continue;
        const eqText = rawEq.trim();
        const eqIdx = eqText.indexOf("=");
        const lhs = eqIdx !== -1 ? eqText.slice(0, eqIdx) : eqText;
        const tok = tokenizeEquationExpression(eqText, lhs, emptyIterSet);
        for (const occ of tok.occurrences) {
          if (occ.isDerivative && occ.baseStateName) {
            stateNameSet.add(occ.baseStateName);
          }
        }
      }
    }
  }

  const stateVariables: BltVariable[] = [];
  let stateId = 0;
  for (const stateName of stateNameSet) {
    stateVariables.push({
      id: stateId++,
      name: stateName,
      variability: "continuous",
      typeName: "Real",
      line: resolveEditorLine(stateName, 1),
      isDerivative: false,
    });
  }

  // 2. Register unknown variables from `lspResult.variables` plus any `block.variables` not yet registered
  const blockVarNames = new Set<string>();
  for (const blk of rawBlocks) {
    for (const rawVar of blk.variables ?? []) {
      if (typeof rawVar === "string" && rawVar.trim()) {
        blockVarNames.add(rawVar.trim());
      }
    }
  }

  const variables: BltVariable[] = [];
  const varNameToIndex = new Map<string, number>();

  const registerVariable = (
    rawName: string,
    variability: BltVariable["variability"] = "continuous",
    typeName = "Real",
    fallbackLine = 1,
  ): number => {
    const name = rawName.trim();
    const existing = varNameToIndex.get(name);
    if (existing !== undefined) return existing;

    const isDerivative = name.startsWith("der(") && name.endsWith(")");
    const baseStateName = isDerivative ? name.slice(4, -1).replace(/\s+/g, "") : undefined;
    const id = variables.length;
    varNameToIndex.set(name, id);
    variables.push({
      id,
      name,
      variability,
      typeName,
      line: resolveEditorLine(baseStateName ?? name, fallbackLine),
      isDerivative,
      ...(baseStateName !== undefined ? { baseStateName } : {}),
    });
    return id;
  };

  if (Array.isArray(lspResult.variables)) {
    for (const v of lspResult.variables) {
      let name = "";
      let variability: BltVariable["variability"] = "continuous";
      let typeName = "Real";
      let line = 1;
      if (typeof v === "string") {
        name = v.trim();
      } else if (v && typeof v === "object") {
        const rec = v as Record<string, unknown>;
        if (typeof rec.name === "string") name = rec.name.trim();
        if (
          rec.variability === "parameter" ||
          rec.variability === "constant" ||
          rec.variability === "discrete" ||
          rec.variability === "continuous" ||
          rec.variability === "component" ||
          rec.variability === "input" ||
          rec.variability === "output"
        ) {
          variability = rec.variability;
        }
        if (typeof rec.typeName === "string" && rec.typeName.trim()) {
          typeName = rec.typeName.trim();
        }
        if (typeof rec.line === "number" && Number.isFinite(rec.line)) {
          line = rec.line;
        }
      }
      if (!name) continue;
      // Integrated states live in `stateVariables`; their `der(x)` counterparts are the BLT unknowns.
      if (stateNameSet.has(name) && !blockVarNames.has(name)) continue;
      registerVariable(name, variability, typeName, line);
    }
  }

  for (const blk of rawBlocks) {
    for (const rawVar of blk.variables ?? []) {
      if (typeof rawVar === "string" && rawVar.trim()) {
        registerVariable(rawVar, "continuous", "Real", 1);
      }
    }
  }

  // 3. Build equations & incidence across compiler-ordered blocks
  const equations: BltEquation[] = [];
  const incidence: Record<string, DependencyKind> = {};
  const rawIncidence: Record<string, DependencyKind> = {};
  const eqDeps: number[][] = [];
  const eqLhsPreferredVar: number[] = [];
  const blockSpecs: Array<{
    rawBlock: { index: number; isLoop: boolean; variables: string[]; equations: string[] };
    eqIds: number[];
    varIds: number[];
  }> = [];

  for (const rawBlock of rawBlocks) {
    const bEqIds: number[] = [];
    for (const rawEq of rawBlock.equations ?? []) {
      const eqText = typeof rawEq === "string" ? rawEq.trim().replace(/;\s*$/, "") : "";
      if (!eqText) continue;

      const eqSign = eqText.indexOf("=");
      const lhs = eqSign !== -1 ? eqText.slice(0, eqSign).trim() : eqText;
      const rhs = eqSign !== -1 ? eqText.slice(eqSign + 1).trim() : "0";

      const tokEq = tokenizeEquationExpression(eqText, lhs, emptyIterSet);
      const depMap = collectEquationDependencies(tokEq, varNameToIndex, variables);
      const deps = Array.from(depMap.keys());
      const referencedVars = deps.map((vId) => variables[vId]!.name);

      let resolvedEqLine = 1;
      if (localLineMap && localLineMap.size > 0) {
        const probe = tokEq.lhsPrimaryTarget ?? referencedVars[0];
        if (probe) {
          resolvedEqLine = resolveEditorLine(probe.replace(/^der\((.*)\)$/, "$1"), 1);
        }
      }

      const eqId = equations.length;
      for (const [vId, depKind] of depMap.entries()) {
        incidence[`${eqId}:${vId}`] = depKind;
        rawIncidence[`${eqId}:${vId}`] = depKind;
      }

      equations.push({
        id: eqId,
        text: eqText,
        lhs,
        rhs,
        line: resolvedEqLine,
        kind: /\bder\s*\(/.test(eqText) ? "ODE" : "Simple",
        referencedVars,
      });
      eqDeps.push(deps);
      eqLhsPreferredVar.push(tokEq.lhsPrimaryTarget ? (varNameToIndex.get(tokEq.lhsPrimaryTarget) ?? -1) : -1);
      bEqIds.push(eqId);
    }

    const seenBlockVars = new Set<number>();
    const bVarIds: number[] = [];
    for (const rawVar of rawBlock.variables ?? []) {
      if (typeof rawVar !== "string" || !rawVar.trim()) continue;
      const vId = varNameToIndex.get(rawVar.trim());
      if (vId !== undefined && !seenBlockVars.has(vId)) {
        seenBlockVars.add(vId);
        bVarIds.push(vId);
      }
    }

    blockSpecs.push({ rawBlock, eqIds: bEqIds, varIds: bVarIds });
  }

  // 4. Populate matching, block assignments, and canonical BLT ordering
  const numEqs = equations.length;
  const numVars = variables.length;
  const matchedEqToVar = new Array<number>(numEqs).fill(-1);
  const matchedVarToEq = new Array<number>(numVars).fill(-1);
  const eqToBlock = new Array<number>(numEqs).fill(-1);
  const varToBlock = new Array<number>(numVars).fill(-1);
  const permutedEqOrder: number[] = [];
  const permutedVarOrder: number[] = [];
  const blocks: BltBlock[] = [];

  let loopCount = 0;
  let maxLoopSize = 0;
  let odeCount = 0;
  let analyticCount = 0;

  for (let b = 0; b < blockSpecs.length; b++) {
    const { rawBlock, eqIds: bEqIds, varIds: bVarIds } = blockSpecs[b]!;
    const isLoop = Boolean(rawBlock.isLoop) || bEqIds.length > 1;
    const size = rawBlock.variables?.length ?? bVarIds.length;

    let orderedEqIds = bEqIds;
    let orderedVarIds = bVarIds;
    let tearing: BltBlockTearing | undefined;

    if (bEqIds.length === 1 && bVarIds.length === 1) {
      const eId = bEqIds[0]!;
      const vId = bVarIds[0]!;
      matchedEqToVar[eId] = vId;
      matchedVarToEq[vId] = eId;
      incidence[`${eId}:${vId}`] = "matched";
      if (!eqDeps[eId]!.includes(vId)) {
        eqDeps[eId]!.push(vId);
        equations[eId]!.referencedVars.push(variables[vId]!.name);
      }
    } else if (bEqIds.length > 0 && bVarIds.length > 0) {
      const m = bEqIds.length;
      const k = bVarIds.length;
      const localVarIdx = new Map<number, number>();
      for (let vi = 0; vi < k; vi++) {
        localVarIdx.set(bVarIds[vi]!, vi);
      }
      const subEqDeps: number[][] = bEqIds.map((eId) => {
        const localDeps: number[] = [];
        for (const vId of eqDeps[eId]!) {
          const lv = localVarIdx.get(vId);
          if (lv !== undefined) localDeps.push(lv);
        }
        return localDeps;
      });
      const subEqPref: number[] = bEqIds.map((eId) => {
        const globalPref = eqLhsPreferredVar[eId]!;
        return globalPref === -1 ? -1 : (localVarIdx.get(globalPref) ?? -1);
      });

      const { matchEqToVar: subMatchE2V, matchVarToEq: subMatchV2E } = hopcroftKarpMatching(m, k, subEqDeps, subEqPref);

      // Pair any remaining unmatched sub-block entries in block order
      const unmatchedLocalEqs: number[] = [];
      const unmatchedLocalVars: number[] = [];
      for (let ei = 0; ei < m; ei++) {
        if (subMatchE2V[ei] === -1) unmatchedLocalEqs.push(ei);
      }
      for (let vi = 0; vi < k; vi++) {
        if (subMatchV2E[vi] === -1) unmatchedLocalVars.push(vi);
      }
      const pairFallbackCount = Math.min(unmatchedLocalEqs.length, unmatchedLocalVars.length);
      for (let p = 0; p < pairFallbackCount; p++) {
        const ei = unmatchedLocalEqs[p]!;
        const vi = unmatchedLocalVars[p]!;
        subMatchE2V[ei] = vi;
        subMatchV2E[vi] = ei;
      }

      const pairedEqs: number[] = [];
      const pairedVars: number[] = [];
      for (let ei = 0; ei < m; ei++) {
        const vi = subMatchE2V[ei]!;
        if (vi !== -1) {
          const eId = bEqIds[ei]!;
          const vId = bVarIds[vi]!;
          matchedEqToVar[eId] = vId;
          matchedVarToEq[vId] = eId;
          incidence[`${eId}:${vId}`] = "matched";
          if (!eqDeps[eId]!.includes(vId)) {
            eqDeps[eId]!.push(vId);
            equations[eId]!.referencedVars.push(variables[vId]!.name);
          }
          pairedEqs.push(eId);
          pairedVars.push(vId);
        }
      }

      if (isLoop && m > 1 && m === k && pairedEqs.length === m) {
        const tornResult = computeLoopTearing(pairedVars, pairedEqs, equations, variables, eqDeps, rawIncidence);
        tearing = tornResult.tearing;
        orderedVarIds = tornResult.orderedVars;
        orderedEqIds = tornResult.orderedEqs;
      }
    }

    if (isLoop) {
      loopCount++;
      if (size > maxLoopSize) maxLoopSize = size;
    }

    let blockType: BltBlock["blockType"];
    if (isLoop) {
      const hasNonlinear = orderedEqIds.some((eIdx) =>
        orderedVarIds.some((vIdx) => rawIncidence[`${eIdx}:${vIdx}`] === "nonlinear"),
      );
      blockType = hasNonlinear ? "nonlinear" : "linear";
    } else {
      const firstEq = orderedEqIds.length > 0 ? equations[orderedEqIds[0]!] : undefined;
      const firstVar = orderedVarIds.length > 0 ? variables[orderedVarIds[0]!] : undefined;
      if (firstVar?.isDerivative || firstEq?.kind === "ODE" || (firstEq && /\bder\s*\(/.test(firstEq.text))) {
        blockType = "ode";
        odeCount++;
      } else {
        blockType = "analytic";
        analyticCount++;
      }
    }

    blocks.push({
      index: typeof rawBlock.index === "number" ? rawBlock.index : b,
      size,
      isLoop,
      blockType,
      equations: orderedEqIds.map((eIdx) => equations[eIdx]!),
      variables: orderedVarIds.map((vIdx) => variables[vIdx]!),
      ...(tearing ? { tearing } : {}),
    });

    for (const e of orderedEqIds) {
      if (eqToBlock[e] === -1) {
        eqToBlock[e] = b;
        permutedEqOrder.push(e);
      }
    }
    for (const v of orderedVarIds) {
      if (varToBlock[v] === -1) {
        varToBlock[v] = b;
        permutedVarOrder.push(v);
      }
    }
  }

  // 5. Append any unmatched equations/variables at the end of permuted order
  const unmatchedEqs: number[] = [];
  for (let e = 0; e < numEqs; e++) {
    if (matchedEqToVar[e] === -1) {
      unmatchedEqs.push(e);
      if (eqToBlock[e] === -1) permutedEqOrder.push(e);
    }
  }

  const unmatchedVars: number[] = [];
  for (let v = 0; v < numVars; v++) {
    if (matchedVarToEq[v] === -1) {
      unmatchedVars.push(v);
      if (varToBlock[v] === -1) permutedVarOrder.push(v);
    }
  }

  // 6. Compute Block Dependency DAG Edges & Topological Parallel Execution Wave-Fronts
  const { dagEdges, dagLevels } = computeBlockDag(blocks, eqDeps, varToBlock, variables);

  // 7. Compute Diagnostics & Solvability Balance
  const diagnostics = computeBltDiagnostics({
    equationCount: numEqs,
    unknownCount: numVars,
    stateCount: stateVariables.length,
    parameterCount: 0,
    loopCount,
    maxLoopSize,
    odeCount,
    analyticCount,
    unmatchedEqs,
    unmatchedVars,
  });

  return {
    className: modelName,
    sourceKind: "flattened",
    equations,
    variables,
    stateVariables,
    blocks,
    incidence,
    matchedEqToVar,
    matchedVarToEq,
    eqToBlock,
    varToBlock,
    permutedEqOrder,
    permutedVarOrder,
    diagnostics,
    dagEdges,
    dagLevels,
  };
}

/**
 * Hopcroft-Karp O(E * sqrt(V)) maximum cardinality bipartite matching with
 * greedy LHS causal pivot seeding.
 */
function hopcroftKarpMatching(
  numEqs: number,
  numVars: number,
  eqDeps: number[][],
  eqLhsPreferredVar: number[],
): { matchEqToVar: number[]; matchVarToEq: number[] } {
  const matchEqToVar = new Array<number>(numEqs).fill(-1);
  const matchVarToEq = new Array<number>(numVars).fill(-1);

  if (numEqs === 0 || numVars === 0) {
    return { matchEqToVar, matchVarToEq };
  }

  // Pass 1: Seed natural LHS causal pivots (`der(x) = ...` -> `der(x)`, `y = ...` -> `y`)
  for (let e = 0; e < numEqs; e++) {
    const pref = eqLhsPreferredVar[e]!;
    if (pref !== -1 && matchVarToEq[pref] === -1 && eqDeps[e]!.includes(pref)) {
      matchEqToVar[e] = pref;
      matchVarToEq[pref] = e;
    }
  }

  // Pass 2: Seed remaining single-degree / greedy matches
  for (let e = 0; e < numEqs; e++) {
    if (matchEqToVar[e] !== -1) continue;
    for (const v of eqDeps[e]!) {
      if (matchVarToEq[v] === -1) {
        matchEqToVar[e] = v;
        matchVarToEq[v] = e;
        break;
      }
    }
  }

  // Pass 3: Hopcroft-Karp BFS shortest augmenting path layers + DFS augmentation
  const dist = new Int32Array(numEqs);
  const queue = new Int32Array(numEqs);
  const nextEdgeIdx = new Int32Array(numEqs);
  const INF = 0x3fffffff;

  const bfs = (): boolean => {
    let qHead = 0;
    let qTail = 0;
    let shortestAugLen = INF;

    for (let e = 0; e < numEqs; e++) {
      if (matchEqToVar[e] === -1) {
        dist[e] = 0;
        queue[qTail++] = e;
      } else {
        dist[e] = INF;
      }
    }

    while (qHead < qTail) {
      const u = queue[qHead++]!;
      const du = dist[u]!;
      if (du >= shortestAugLen) continue;

      for (const v of eqDeps[u]!) {
        const nextEq = matchVarToEq[v]!;
        if (nextEq === -1) {
          if (du + 1 < shortestAugLen) shortestAugLen = du + 1;
        } else if (dist[nextEq] === INF) {
          dist[nextEq] = du + 1;
          queue[qTail++] = nextEq;
        }
      }
    }

    return shortestAugLen !== INF;
  };

  const dfs = (u: number): boolean => {
    const deps = eqDeps[u]!;
    while (nextEdgeIdx[u]! < deps.length) {
      const v = deps[nextEdgeIdx[u]!]!;
      nextEdgeIdx[u]!++;
      const nextEq = matchVarToEq[v]!;
      if (nextEq === -1 || (dist[nextEq] === dist[u]! + 1 && dfs(nextEq))) {
        matchEqToVar[u] = v;
        matchVarToEq[v] = u;
        return true;
      }
    }
    dist[u] = INF;
    return false;
  };

  while (bfs()) {
    nextEdgeIdx.fill(0);
    for (let e = 0; e < numEqs; e++) {
      if (matchEqToVar[e] === -1) {
        dfs(e);
      }
    }
  }

  return { matchEqToVar, matchVarToEq };
}

/**
 * Greedy Feedback Vertex Set tearing for coupled algebraic loop SCCs (Cellier & Elmqvist).
 * Selects a minimal set of tearing (iteration) variables whose assumption renders the
 * remaining `(size - k)` inner equations strictly acyclic (DAG) in topological order.
 */
function computeLoopTearing(
  sccVars: number[],
  sccEqs: number[],
  equations: BltEquation[],
  variables: BltVariable[],
  eqDeps: number[][],
  rawIncidence: Record<string, DependencyKind>,
): {
  tearing: BltBlockTearing;
  orderedVars: number[];
  orderedEqs: number[];
} {
  const n = sccVars.length;
  const localIndexByVar = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    localIndexByVar.set(sccVars[i]!, i);
  }

  // Local dependency graph: edge `i -> j` means var `i` is needed to evaluate var `j` (via eq `sccEqs[j]`)
  const outNeighbors: number[][] = Array.from({ length: n }, () => []);
  const inNeighbors: number[][] = Array.from({ length: n }, () => []);
  const nonlinearScore = new Int32Array(n);

  for (let j = 0; j < n; j++) {
    const eqId = sccEqs[j]!;
    const pivotVar = sccVars[j]!;
    // If pivot occurs nonlinearly in its own matched equation, strongly prefer tearing it
    if (rawIncidence[`${eqId}:${pivotVar}`] === "nonlinear") {
      nonlinearScore[j]! += 3;
    }
    for (const depVar of eqDeps[eqId]!) {
      const i = localIndexByVar.get(depVar);
      if (i !== undefined && i !== j) {
        outNeighbors[i]!.push(j);
        inNeighbors[j]!.push(i);
        if (rawIncidence[`${eqId}:${depVar}`] === "nonlinear") {
          nonlinearScore[i]! += 2;
        }
      }
    }
  }

  const isTorn = new Uint8Array(n);
  const tornLocalIndices: number[] = [];

  // Check if active (non-torn) subgraph is a DAG via Kahn's topological sort
  const tryTopoSortActive = (): number[] | null => {
    const inDeg = new Int32Array(n);
    let activeCount = 0;
    for (let i = 0; i < n; i++) {
      if (isTorn[i]) continue;
      activeCount++;
      for (const pred of inNeighbors[i]!) {
        if (!isTorn[pred]) inDeg[i]!++;
      }
    }
    const q: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!isTorn[i] && inDeg[i] === 0) q.push(i);
    }
    const order: number[] = [];
    let head = 0;
    while (head < q.length) {
      const u = q[head++]!;
      order.push(u);
      for (const v of outNeighbors[u]!) {
        if (isTorn[v]) continue;
        inDeg[v]!--;
        if (inDeg[v] === 0) q.push(v);
      }
    }
    return order.length === activeCount ? order : null;
  };

  let innerTopoOrder = tryTopoSortActive();
  while (innerTopoOrder === null && tornLocalIndices.length < n - 1) {
    // Pick active node participating in cycles with highest `inDeg * outDeg + nonlinearScore`
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < n; i++) {
      if (isTorn[i]) continue;
      let activeIn = 0;
      let activeOut = 0;
      for (const p of inNeighbors[i]!) if (!isTorn[p]) activeIn++;
      for (const c of outNeighbors[i]!) if (!isTorn[c]) activeOut++;
      if (activeIn === 0 || activeOut === 0) continue; // Cannot be on a cycle
      const score = activeIn * activeOut * 4 + activeIn + activeOut + nonlinearScore[i]!;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) {
      // Fallback: pick first remaining active node
      bestIdx = isTorn.findIndex((t) => t === 0);
      if (bestIdx === -1) break;
    }
    isTorn[bestIdx] = 1;
    tornLocalIndices.push(bestIdx);
    innerTopoOrder = tryTopoSortActive();
  }

  const finalInner = innerTopoOrder ?? [];
  const tearingVars = tornLocalIndices.map((idx) => variables[sccVars[idx]!]!.name);
  const residualEqs = tornLocalIndices.map((idx) => equations[sccEqs[idx]!]!.text);
  const causalChain = finalInner.map((idx) => ({
    eqText: equations[sccEqs[idx]!]!.text,
    solvedVar: variables[sccVars[idx]!]!.name,
  }));

  const reductionPercent = Math.max(0, Math.round(((n - tearingVars.length) / n) * 100));

  // Order inner causal chain first, followed by torn residual closures along diagonal
  const combinedLocalOrder = [...finalInner, ...tornLocalIndices];
  return {
    tearing: {
      tearingVars,
      residualEqs,
      causalChain,
      reductionPercent,
    },
    orderedVars: combinedLocalOrder.map((idx) => sccVars[idx]!),
    orderedEqs: combinedLocalOrder.map((idx) => sccEqs[idx]!),
  };
}

/**
 * Single-pass linear-time expression tokenizer for Modelica equations.
 * Recognizes `der(path)`, dotted/quoted/subscripted identifiers, nonlinear function scopes,
 * exponentiation (`^`), division denominators (`/`), and multiplicative term groups (`*`).
 */
function tokenizeEquationExpression(fullText: string, lhsText: string, loopIterators: Set<string>): TokenizedEquation {
  const occurrences: TokenizedOccurrence[] = [];

  // Determine primary LHS pivot candidate (`der(x)` if LHS is `der(x)`, or `v` if LHS is a single identifier)
  let lhsPrimaryTarget: string | null = null;
  const trimmedLhs = lhsText.trim();
  const lhsDer = /^der\s*\(\s*([^)]+?)\s*\)$/.exec(trimmedLhs);
  if (lhsDer) {
    lhsPrimaryTarget = `der(${lhsDer[1]!.replace(/\s+/g, "")})`;
  } else if (
    /^(?:'[^']+'|[A-Za-z_][A-Za-z0-9_]*)(?:(?:\[\d+\])*\.(?:'[^']+'|[A-Za-z_][A-Za-z0-9_]*))*(?:\[\d+\])*$/.test(
      trimmedLhs,
    )
  ) {
    lhsPrimaryTarget = trimmedLhs;
  }

  const n = fullText.length;
  let i = 0;
  let termGroupId = 0;
  let prevSignificantOp = "";

  // Stack for parentheses: tracks whether entering `(` was a nonlinear function call or denominator `/(...)`
  const parenNonlinearStack: boolean[] = [];

  while (i < n) {
    const ch = fullText.charCodeAt(i);

    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }

    // Numeric literal — skip (including scientific notation `1.5e-3`)
    if (ch >= 48 && ch <= 57) {
      i++;
      while (
        i < n &&
        ((fullText.charCodeAt(i) >= 48 && fullText.charCodeAt(i) <= 57) || fullText.charCodeAt(i) === 46)
      ) {
        i++;
      }
      if (i < n && (fullText.charCodeAt(i) === 101 || fullText.charCodeAt(i) === 69)) {
        i++;
        if (i < n && (fullText.charCodeAt(i) === 43 || fullText.charCodeAt(i) === 45)) i++;
        while (i < n && fullText.charCodeAt(i) >= 48 && fullText.charCodeAt(i) <= 57) i++;
      }
      prevSignificantOp = "num";
      continue;
    }

    // Additive/relational separators split multiplicative term groups
    if (ch === 43 || ch === 45 || ch === 61 || ch === 44 || ch === 59 || ch === 60 || ch === 62 || ch === 58) {
      termGroupId++;
      prevSignificantOp = fullText[i]!;
      i++;
      continue;
    }

    if (ch === 42) {
      // `*` keeps the SAME `termGroupId` so `x * y` shares `termGroupId`!
      prevSignificantOp = "*";
      i++;
      continue;
    }

    if (ch === 47) {
      prevSignificantOp = "/";
      i++;
      continue;
    }

    if (ch === 94) {
      // `^` marks previous occurrence nonlinear if it was immediately preceding
      if (occurrences.length > 0 && prevSignificantOp === "ident") {
        occurrences[occurrences.length - 1]!.inNonlinearContext = true;
      }
      prevSignificantOp = "^";
      i++;
      continue;
    }

    if (ch === 40) {
      const parentNl = parenNonlinearStack.length > 0 ? parenNonlinearStack[parenNonlinearStack.length - 1]! : false;
      const denomOrPow = prevSignificantOp === "/" || prevSignificantOp === "^";
      parenNonlinearStack.push(parentNl || denomOrPow);
      termGroupId++;
      prevSignificantOp = "(";
      i++;
      continue;
    }

    if (ch === 41) {
      parenNonlinearStack.pop();
      termGroupId++;
      prevSignificantOp = ")";
      i++;
      continue;
    }

    // Identifier or single-quoted identifier `'...'`
    if (ch === 39 || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const pathTok = readComponentReferenceToken(fullText, i, loopIterators);
      if (!pathTok) {
        i++;
        continue;
      }
      i = pathTok.nextPos;

      // Peek next non-space char to detect function calls `fn(...)` or `der(...)`
      let k = i;
      while (k < n && (fullText.charCodeAt(k) === 32 || fullText.charCodeAt(k) === 9)) k++;
      const isCall = k < n && fullText.charCodeAt(k) === 40;

      if (pathTok.path === "der" && isCall) {
        const closeIdx = findSimpleCloseParen(fullText, k);
        if (closeIdx > k + 1) {
          const innerArg = fullText.slice(k + 1, closeIdx).replace(/\s+/g, "");
          occurrences.push({
            name: `der(${innerArg})`,
            isDerivative: true,
            baseStateName: innerArg,
            inNonlinearContext: false,
            termGroupId,
          });
          i = closeIdx + 1;
          prevSignificantOp = "ident";
          continue;
        }
      }

      if (isCall) {
        const fnShort = pathTok.path.includes(".")
          ? pathTok.path.slice(pathTok.path.lastIndexOf(".") + 1)
          : pathTok.path;
        const parentNl = parenNonlinearStack.length > 0 ? parenNonlinearStack[parenNonlinearStack.length - 1]! : false;
        const isNlFn = NONLINEAR_FUNCTIONS.has(fnShort) || prevSignificantOp === "/" || prevSignificantOp === "^";
        parenNonlinearStack.push(parentNl || isNlFn);
        termGroupId++;
        prevSignificantOp = "(";
        i = k + 1;
        continue;
      }

      if (EXPR_KEYWORDS.has(pathTok.path) || loopIterators.has(pathTok.path)) {
        if (pathTok.path === "then" || pathTok.path === "else" || pathTok.path === "elseif") {
          termGroupId++;
        }
        prevSignificantOp = "kw";
        continue;
      }

      const inParenNl = parenNonlinearStack.length > 0 ? parenNonlinearStack[parenNonlinearStack.length - 1]! : false;
      const inDirectNl = prevSignificantOp === "/" || prevSignificantOp === "^";

      occurrences.push({
        name: pathTok.path,
        isDerivative: false,
        inNonlinearContext: inParenNl || inDirectNl,
        termGroupId,
      });
      prevSignificantOp = "ident";
      continue;
    }

    i++;
  }

  return { occurrences, lhsPrimaryTarget };
}

function readComponentReferenceToken(
  text: string,
  start: number,
  loopIterators: Set<string>,
): { path: string; nextPos: number } | null {
  const n = text.length;
  let i = start;
  let result = "";

  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 39) {
      const segStart = i;
      i++;
      while (i < n && text.charCodeAt(i) !== 39) {
        if (text.charCodeAt(i) === 92) i++;
        i++;
      }
      if (i < n) i++;
      result += text.slice(segStart, i);
    } else if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const segStart = i;
      i++;
      while (
        i < n &&
        ((text.charCodeAt(i) >= 65 && text.charCodeAt(i) <= 90) ||
          (text.charCodeAt(i) >= 97 && text.charCodeAt(i) <= 122) ||
          (text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) ||
          text.charCodeAt(i) === 95)
      ) {
        i++;
      }
      result += text.slice(segStart, i);
    } else {
      break;
    }

    // Optional integer array subscripts `[1]` or `[1,2]` (only bind constant numeric subscripts into
    // variable name; symbolic index expressions like `x[i]` keep base `x` while scanning inside `[...]`)
    while (i < n && text.charCodeAt(i) === 91) {
      const closeB = text.indexOf("]", i + 1);
      if (closeB === -1) break;
      const inside = text.slice(i + 1, closeB).trim();
      if (/^\d+(?:\s*,\s*\d+)*$/.test(inside)) {
        result += `[${inside.replace(/\s+/g, "")}]`;
        i = closeB + 1;
      } else {
        // Symbolic subscript (e.g. loop iterator `x[i]`): stop path at `x`
        void loopIterators;
        break;
      }
    }

    // Dotted continuation `.member`
    if (i < n && text.charCodeAt(i) === 46 && i + 1 < n) {
      const nextCh = text.charCodeAt(i + 1);
      if (nextCh === 39 || (nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122) || nextCh === 95) {
        result += ".";
        i++;
        continue;
      }
    }
    break;
  }

  return result ? { path: result, nextPos: i } : null;
}

function findSimpleCloseParen(text: string, openPos: number): number {
  let depth = 0;
  for (let i = openPos; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 39) {
      i++;
      while (i < text.length && text.charCodeAt(i) !== 39) {
        if (text.charCodeAt(i) === 92) i++;
        i++;
      }
      continue;
    }
    if (ch === 40) depth++;
    else if (ch === 41) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const MAX_ARRAY_LITERAL_EXPANSION = 256;

function splitTopLevelBracedElements(expr: string): string[] | null {
  const s = expr.trim();
  if (s.length < 2 || !s.startsWith("{") || !s.endsWith("}")) return null;

  const elements: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let elemStart = 1;

  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (inDoubleQuote) {
      if (ch === 92) i++;
      else if (ch === 34) inDoubleQuote = false;
      continue;
    }
    if (inSingleQuote) {
      if (ch === 92) i++;
      else if (ch === 39) inSingleQuote = false;
      continue;
    }
    if (ch === 34) {
      inDoubleQuote = true;
      continue;
    }
    if (ch === 39) {
      inSingleQuote = true;
      continue;
    }

    if (ch === 123) {
      braceDepth++;
    } else if (ch === 125) {
      braceDepth--;
      if (braceDepth < 0) return null;
      if (braceDepth === 0) {
        if (i !== s.length - 1) return null;
        const last = s.slice(elemStart, i).trim();
        if (!last) return null;
        elements.push(last);
      }
    } else if (ch === 40) {
      parenDepth++;
    } else if (ch === 41) {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === 91) {
      bracketDepth++;
    } else if (ch === 93) {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === 44 && braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
      const part = s.slice(elemStart, i).trim();
      if (!part) return null;
      elements.push(part);
      elemStart = i + 1;
    }
  }

  if (braceDepth !== 0 || elements.length === 0) return null;
  return elements;
}

function collectArrayLiteralScalars(
  rhs: string,
  prefixIndices: number[],
  out: Array<{ indices: number[]; rhs: string }>,
): boolean {
  const elems = splitTopLevelBracedElements(rhs);
  if (!elems) {
    if (prefixIndices.length === 0 || out.length >= MAX_ARRAY_LITERAL_EXPANSION) {
      return false;
    }
    out.push({ indices: prefixIndices, rhs });
    return true;
  }
  for (let k = 0; k < elems.length; k++) {
    if (!collectArrayLiteralScalars(elems[k]!, [...prefixIndices, k + 1], out)) {
      return false;
    }
  }
  return true;
}

function expandArrayLiteralEquations<
  T extends {
    text: string;
    lhs: string;
    rhs: string;
    kind: "ODE" | "Relation" | "connect" | "Simple";
    loopIterators: string[];
    line: number;
  },
>(rawEqs: T[], declaredNames: Set<string>): T[] {
  const out: T[] = [];
  for (const eq of rawEqs) {
    const lhsTrim = eq.lhs.trim();
    const rhsTrim = eq.rhs.trim();
    if (!rhsTrim.startsWith("{") || !/^(?:[A-Za-z_]|')[\w.'[\],]*$/.test(lhsTrim)) {
      out.push(eq);
      continue;
    }
    const scalars: Array<{ indices: number[]; rhs: string }> = [];
    if (!collectArrayLiteralScalars(rhsTrim, [], scalars) || scalars.length === 0) {
      out.push(eq);
      continue;
    }
    const firstScalarLhs = `${lhsTrim}[${scalars[0]!.indices.join(",")}]`;
    if (!declaredNames.has(firstScalarLhs) && declaredNames.has(lhsTrim)) {
      out.push(eq);
      continue;
    }
    for (const item of scalars) {
      const scalarLhs = `${lhsTrim}[${item.indices.join(",")}]`;
      out.push({
        ...eq,
        text: `${scalarLhs} = ${item.rhs}`,
        lhs: scalarLhs,
        rhs: item.rhs,
      });
    }
  }
  return out;
}
