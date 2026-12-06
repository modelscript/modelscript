// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DL-Safe SWRL Rule Engine and `swrlb:*` Built-In Evaluator.
 */

import type { OWL2SwrlRule, SWRLAtom, SWRLBuiltInAtom } from "./owl2-types.js";
import {
  addDataPropertyAssertionInState,
  addIndividualTypeInState,
  addObjectPropertyEdgeInState,
  isDifferentInState,
  unifyIndividualsInState,
  type ReasonerState,
} from "./reasoner-state.js";

/** Returns true if any body atom references a predicate in `touchedPredicates` or if the rule has no class/property atoms. */
export function swrlRuleMatchesPredicates(rule: OWL2SwrlRule, touchedPredicates: ReadonlySet<string>): boolean {
  let hasClassOrPropAtom = false;
  for (const atom of rule.body) {
    if (atom.type === "ClassAtom") {
      hasClassOrPropAtom = true;
      if (touchedPredicates.has(atom.classIri)) return true;
    } else if (atom.type === "IndividualPropertyAtom" || atom.type === "DataPropertyAtom") {
      hasClassOrPropAtom = true;
      if (touchedPredicates.has(atom.propertyIri)) return true;
    }
  }
  return !hasClassOrPropAtom;
}

const OUTPUT_FIRST_BUILTINS = new Set([
  "swrlb:add",
  "swrlb:subtract",
  "swrlb:multiply",
  "swrlb:divide",
  "swrlb:stringConcat",
]);

function getBuiltInIoVars(atom: SWRLBuiltInAtom): { inputs: string[]; output: string | null } {
  const args = atom.arguments;
  if (OUTPUT_FIRST_BUILTINS.has(atom.builtInIri) && args.length >= 2) {
    const first = String(args[0]);
    const output = first.startsWith("?") ? first : null;
    const inputs: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const s = String(args[i]);
      if (s.startsWith("?")) inputs.push(s);
    }
    return { inputs, output };
  }
  const inputs: string[] = [];
  for (const arg of args) {
    const s = String(arg);
    if (s.startsWith("?")) inputs.push(s);
  }
  return { inputs, output: null };
}

function estimateAtomSelectivityCost(
  state: ReasonerState,
  atom: SWRLAtom,
  boundVars: ReadonlySet<string>,
): { ready: boolean; cost: number } {
  switch (atom.type) {
    case "ClassAtom": {
      const isBound = !atom.argument.startsWith("?") || boundVars.has(atom.argument);
      if (isBound) return { ready: true, cost: 0.5 };
      const card = state.classToIndividuals.get(atom.classIri)?.size ?? 0;
      return { ready: true, cost: 1 + card };
    }

    case "IndividualPropertyAtom": {
      const sConst = !atom.argument1.startsWith("?");
      const oConst = !atom.argument2.startsWith("?");
      const sBound = sConst || boundVars.has(atom.argument1);
      const oBound = oConst || boundVars.has(atom.argument2);
      if (sBound && oBound) return { ready: true, cost: 0.5 };

      const totalEdges = state.objectPropertyAssertions.get(atom.propertyIri)?.length ?? 0;
      if (sBound) {
        if (sConst) {
          const deg = state.objectPropBySubj.get(atom.propertyIri)?.get(atom.argument1)?.size ?? 0;
          return { ready: true, cost: 1 + deg };
        }
        const subjCount = state.objectPropBySubj.get(atom.propertyIri)?.size ?? 1;
        return { ready: true, cost: 1 + totalEdges / Math.max(1, subjCount) };
      }
      if (oBound) {
        if (oConst) {
          const deg = state.objectPropByObj.get(atom.propertyIri)?.get(atom.argument2)?.size ?? 0;
          return { ready: true, cost: 1 + deg };
        }
        const objCount = state.objectPropByObj.get(atom.propertyIri)?.size ?? 1;
        return { ready: true, cost: 1 + totalEdges / Math.max(1, objCount) };
      }
      return { ready: true, cost: 1 + totalEdges };
    }

    case "DataPropertyAtom": {
      const sConst = !atom.argument1.startsWith("?");
      const vStr = String(atom.argument2);
      const vBound = !vStr.startsWith("?") || boundVars.has(vStr);
      const sBound = sConst || boundVars.has(atom.argument1);
      if (sBound && vBound) return { ready: true, cost: 0.5 };

      const totalAsserts = state.dataPropertyAssertions.get(atom.propertyIri)?.length ?? 0;
      if (sBound) {
        if (sConst) {
          const deg = state.dataPropBySubj.get(atom.propertyIri)?.get(atom.argument1)?.size ?? 0;
          return { ready: true, cost: 1 + deg };
        }
        const subjCount = state.dataPropBySubj.get(atom.propertyIri)?.size ?? 1;
        return { ready: true, cost: 1 + totalAsserts / Math.max(1, subjCount) };
      }
      return { ready: true, cost: 1 + totalAsserts };
    }

    case "SameIndividualAtom":
    case "DifferentIndividualsAtom": {
      const ready =
        (!atom.argument1.startsWith("?") || boundVars.has(atom.argument1)) &&
        (!atom.argument2.startsWith("?") || boundVars.has(atom.argument2));
      return { ready, cost: ready ? 0.25 : Number.POSITIVE_INFINITY };
    }

    case "BuiltInAtom": {
      const { inputs } = getBuiltInIoVars(atom);
      const ready = inputs.every((v) => boundVars.has(v));
      return { ready, cost: ready ? 0.25 : Number.POSITIVE_INFINITY };
    }
  }
}

function recordBoundVarsFromAtom(atom: SWRLAtom, boundVars: Set<string>): void {
  switch (atom.type) {
    case "ClassAtom":
      if (atom.argument.startsWith("?")) boundVars.add(atom.argument);
      break;
    case "IndividualPropertyAtom":
      if (atom.argument1.startsWith("?")) boundVars.add(atom.argument1);
      if (atom.argument2.startsWith("?")) boundVars.add(atom.argument2);
      break;
    case "DataPropertyAtom": {
      if (atom.argument1.startsWith("?")) boundVars.add(atom.argument1);
      const vStr = String(atom.argument2);
      if (vStr.startsWith("?")) boundVars.add(vStr);
      break;
    }
    case "BuiltInAtom": {
      const { output } = getBuiltInIoVars(atom);
      if (output !== null) boundVars.add(output);
      break;
    }
    case "SameIndividualAtom":
    case "DifferentIndividualsAtom":
      break;
  }
}

function orderSwrlBodyAtoms(
  state: ReasonerState,
  body: readonly SWRLAtom[],
  initialBoundVars?: ReadonlySet<string>,
): SWRLAtom[] {
  const remaining = [...body];
  const ordered: SWRLAtom[] = [];
  const boundVars = new Set<string>(initialBoundVars);

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    let bestReady = false;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      if (!candidate) continue;
      const { ready, cost } = estimateAtomSelectivityCost(state, candidate, boundVars);
      if (ready && (!bestReady || cost < bestCost)) {
        bestIdx = i;
        bestCost = cost;
        bestReady = true;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    if (picked) {
      ordered.push(picked);
      recordBoundVarsFromAtom(picked, boundVars);
    }
  }

  return ordered;
}

/** Evaluates the conjunctive body atoms of a DL-safe SWRL rule starting from an initial binding environment. */
function evaluateSwrlBodyWithInitialEnvs(
  state: ReasonerState,
  orderedBody: readonly SWRLAtom[],
  initialEnvs: Record<string, string>[],
): Record<string, string>[] {
  let currentEnvs: Record<string, string>[] = initialEnvs;

  for (const atom of orderedBody) {
    const nextEnvs: Record<string, string>[] = [];

    for (const env of currentEnvs) {
      switch (atom.type) {
        case "ClassAtom": {
          const arg = atom.argument;
          if (arg.startsWith("?")) {
            const boundInd = env[arg];
            if (boundInd !== undefined) {
              if (state.individualTypes.get(boundInd)?.has(atom.classIri)) {
                nextEnvs.push({ ...env });
              }
            } else {
              const inds = state.classToIndividuals.get(atom.classIri);
              if (inds) {
                for (const ind of inds) {
                  nextEnvs.push({ ...env, [arg]: ind });
                }
              }
            }
          } else {
            if (state.individualTypes.get(arg)?.has(atom.classIri)) {
              nextEnvs.push({ ...env });
            }
          }
          break;
        }

        case "IndividualPropertyAtom": {
          const sArg = atom.argument1;
          const oArg = atom.argument2;
          const sVar = sArg.startsWith("?") ? sArg : null;
          const oVar = oArg.startsWith("?") ? oArg : null;
          const boundSubj = sVar !== null ? env[sVar] : sArg;
          const boundObj = oVar !== null ? env[oVar] : oArg;

          if (boundSubj !== undefined && boundObj !== undefined) {
            if (state.objectPropBySubj.get(atom.propertyIri)?.get(boundSubj)?.has(boundObj)) {
              nextEnvs.push({ ...env });
            }
          } else if (boundSubj !== undefined && oVar !== null) {
            const objs = state.objectPropBySubj.get(atom.propertyIri)?.get(boundSubj);
            if (objs) {
              for (const obj of objs) {
                nextEnvs.push({ ...env, [oVar]: obj });
              }
            }
          } else if (boundObj !== undefined && sVar !== null) {
            const subjs = state.objectPropByObj.get(atom.propertyIri)?.get(boundObj);
            if (subjs) {
              for (const subj of subjs) {
                nextEnvs.push({ ...env, [sVar]: subj });
              }
            }
          } else if (sVar !== null && oVar !== null) {
            const edges = state.objectPropertyAssertions.get(atom.propertyIri);
            if (edges) {
              const sameVar = sVar === oVar;
              for (const edge of edges) {
                if (sameVar && edge.subjectIri !== edge.objectIri) continue;
                nextEnvs.push({ ...env, [sVar]: edge.subjectIri, [oVar]: edge.objectIri });
              }
            }
          }
          break;
        }

        case "DataPropertyAtom": {
          const sArg = atom.argument1;
          const valArg = String(atom.argument2);
          const sVar = sArg.startsWith("?") ? sArg : null;
          const vVar = valArg.startsWith("?") ? valArg : null;
          const boundSubj = sVar !== null ? env[sVar] : sArg;
          const boundVal = vVar !== null ? env[vVar] : valArg;

          if (boundSubj !== undefined && boundVal !== undefined) {
            if (state.dataPropBySubj.get(atom.propertyIri)?.get(boundSubj)?.has(boundVal)) {
              nextEnvs.push({ ...env });
            }
          } else if (boundSubj !== undefined && vVar !== null) {
            const vals = state.dataPropBySubj.get(atom.propertyIri)?.get(boundSubj);
            if (vals) {
              for (const val of vals) {
                nextEnvs.push({ ...env, [vVar]: val });
              }
            }
          } else if (sVar !== null) {
            const asserts = state.dataPropertyAssertions.get(atom.propertyIri);
            if (asserts) {
              const sameVar = vVar !== null && sVar === vVar;
              for (const a of asserts) {
                if (boundVal !== undefined) {
                  if (a.value !== boundVal) continue;
                  nextEnvs.push({ ...env, [sVar]: a.subjectIri });
                } else if (vVar !== null) {
                  if (sameVar && a.subjectIri !== a.value) continue;
                  nextEnvs.push({ ...env, [sVar]: a.subjectIri, [vVar]: a.value });
                }
              }
            }
          }
          break;
        }

        case "SameIndividualAtom": {
          const a1 = atom.argument1.startsWith("?") ? env[atom.argument1] : atom.argument1;
          const a2 = atom.argument2.startsWith("?") ? env[atom.argument2] : atom.argument2;
          if (a1 && a2) {
            const g1 = state.sameIndividualGroups.get(a1);
            const g2 = state.sameIndividualGroups.get(a2);
            const rep1 = g1 ? Array.from(g1).sort()[0] : a1;
            const rep2 = g2 ? Array.from(g2).sort()[0] : a2;
            if (rep1 === rep2) nextEnvs.push({ ...env });
          }
          break;
        }

        case "DifferentIndividualsAtom": {
          const a1 = atom.argument1.startsWith("?") ? env[atom.argument1] : atom.argument1;
          const a2 = atom.argument2.startsWith("?") ? env[atom.argument2] : atom.argument2;
          if (a1 && a2 && isDifferentInState(state.sameIndividualGroups, state.differentIndividualPairs, a1, a2)) {
            nextEnvs.push({ ...env });
          }
          break;
        }

        case "BuiltInAtom": {
          const evaluated = evaluateSwrlBuiltIn(atom, env);
          if (evaluated) nextEnvs.push(evaluated);
          break;
        }
      }
    }

    currentEnvs = nextEnvs;
    if (currentEnvs.length === 0) break;
  }

  return currentEnvs;
}

/** Evaluates the conjunctive body atoms of a DL-safe SWRL rule and returns all satisfying variable bindings. */
export function evaluateSwrlBody(state: ReasonerState, body: readonly SWRLAtom[]): Record<string, string>[] {
  const orderedBody = body.length > 1 ? orderSwrlBodyAtoms(state, body) : body;
  return evaluateSwrlBodyWithInitialEnvs(state, orderedBody, [{}]);
}

/**
 * Evaluates a DL-safe SWRL rule body anchored strictly to `seedIndividuals` (semi-naive delta join).
 * Only bindings where at least one individual variable in `body` matches a member of `seedIndividuals`
 * are produced, avoiding full scans over untouched facts in large knowledge bases.
 */
export function evaluateSwrlBodySeeded(
  state: ReasonerState,
  body: readonly SWRLAtom[],
  seedIndividuals: ReadonlySet<string>,
): Record<string, string>[] {
  if (seedIndividuals.size === 0 || body.length === 0) return [];

  const results: Record<string, string>[] = [];
  const seenEnvs = new Set<string>();

  const collect = (envs: Record<string, string>[]) => {
    for (const env of envs) {
      const keys = Object.keys(env).sort();
      let sig = "";
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i] ?? "";
        sig += `${k}=${env[k] ?? ""}\0`;
      }
      if (!seenEnvs.has(sig)) {
        seenEnvs.add(sig);
        results.push(env);
      }
    }
  };

  for (let i = 0; i < body.length; i++) {
    const atom = body[i];
    if (!atom) continue;

    const rest: SWRLAtom[] = [];
    for (let j = 0; j < body.length; j++) {
      if (j !== i) {
        const other = body[j];
        if (other) rest.push(other);
      }
    }

    if (atom.type === "ClassAtom") {
      if (atom.argument.startsWith("?")) {
        const v = atom.argument;
        const seedEnvs: Record<string, string>[] = [];
        for (const ind of seedIndividuals) {
          if (state.individualTypes.get(ind)?.has(atom.classIri)) {
            seedEnvs.push({ [v]: ind });
          }
        }
        if (seedEnvs.length > 0) {
          const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest, new Set([v])) : rest;
          collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, seedEnvs));
        }
      } else if (seedIndividuals.has(atom.argument) && state.individualTypes.get(atom.argument)?.has(atom.classIri)) {
        const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest) : rest;
        collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, [{}]));
      }
    } else if (atom.type === "IndividualPropertyAtom") {
      const sVar = atom.argument1.startsWith("?") ? atom.argument1 : null;
      const oVar = atom.argument2.startsWith("?") ? atom.argument2 : null;
      const bySubj = state.objectPropBySubj.get(atom.propertyIri);
      const byObj = state.objectPropByObj.get(atom.propertyIri);
      if (!bySubj && !byObj) continue;

      if (sVar === null && oVar === null) {
        if (
          (seedIndividuals.has(atom.argument1) || seedIndividuals.has(atom.argument2)) &&
          bySubj?.get(atom.argument1)?.has(atom.argument2)
        ) {
          const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest) : rest;
          collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, [{}]));
        }
        continue;
      }

      const seedEnvs: Record<string, string>[] = [];
      const boundVars = new Set<string>();
      if (sVar) boundVars.add(sVar);
      if (oVar) boundVars.add(oVar);

      if (sVar && bySubj) {
        for (const ind of seedIndividuals) {
          const objs = bySubj.get(ind);
          if (!objs) continue;
          if (oVar) {
            if (oVar === sVar) {
              if (objs.has(ind)) seedEnvs.push({ [sVar]: ind });
            } else {
              for (const o of objs) {
                seedEnvs.push({ [sVar]: ind, [oVar]: o });
              }
            }
          } else if (objs.has(atom.argument2)) {
            seedEnvs.push({ [sVar]: ind });
          }
        }
      }
      if (oVar && byObj && oVar !== sVar) {
        for (const ind of seedIndividuals) {
          const subjs = byObj.get(ind);
          if (!subjs) continue;
          if (sVar) {
            for (const s of subjs) {
              if (seedIndividuals.has(s)) continue; // already covered above
              seedEnvs.push({ [sVar]: s, [oVar]: ind });
            }
          } else if (subjs.has(atom.argument1)) {
            seedEnvs.push({ [oVar]: ind });
          }
        }
      }
      if (seedEnvs.length > 0) {
        const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest, boundVars) : rest;
        collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, seedEnvs));
      }
    } else if (atom.type === "DataPropertyAtom") {
      const valStr = String(atom.argument2);
      const vVar = valStr.startsWith("?") ? valStr : null;
      const bySubj = state.dataPropBySubj.get(atom.propertyIri);
      if (!bySubj) continue;

      if (atom.argument1.startsWith("?")) {
        const sVar = atom.argument1;
        const seedEnvs: Record<string, string>[] = [];
        const boundVars = new Set<string>([sVar]);
        if (vVar) boundVars.add(vVar);

        for (const ind of seedIndividuals) {
          const vals = bySubj.get(ind);
          if (!vals) continue;
          if (vVar) {
            for (const v of vals) {
              if (vVar === sVar && v !== ind) continue;
              seedEnvs.push({ [sVar]: ind, [vVar]: v });
            }
          } else if (vals.has(valStr)) {
            seedEnvs.push({ [sVar]: ind });
          }
        }
        if (seedEnvs.length > 0) {
          const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest, boundVars) : rest;
          collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, seedEnvs));
        }
      } else if (seedIndividuals.has(atom.argument1)) {
        const vals = bySubj.get(atom.argument1);
        if (!vals) continue;
        if (vVar) {
          const seedEnvs: Record<string, string>[] = [];
          for (const v of vals) seedEnvs.push({ [vVar]: v });
          if (seedEnvs.length > 0) {
            const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest, new Set([vVar])) : rest;
            collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, seedEnvs));
          }
        } else if (vals.has(valStr)) {
          const orderedRest = rest.length > 1 ? orderSwrlBodyAtoms(state, rest) : rest;
          collect(evaluateSwrlBodyWithInitialEnvs(state, orderedRest, [{}]));
        }
      }
    }
  }

  return results;
}

/** Evaluates a SWRL built-in atom (`swrlb:*`) against the current variable binding environment. */
export function evaluateSwrlBuiltIn(atom: SWRLBuiltInAtom, env: Record<string, string>): Record<string, string> | null {
  const resolveVal = (arg: string | number): number => {
    const str = String(arg);
    if (str.startsWith("?")) {
      const bound = env[str];
      return bound !== undefined ? Number(bound) : NaN;
    }
    return Number(arg);
  };

  const resolveStr = (arg: string | number): string => {
    const str = String(arg);
    if (str.startsWith("?")) {
      return env[str] ?? "";
    }
    return String(arg);
  };

  const args = atom.arguments;
  switch (atom.builtInIri) {
    case "swrlb:add": {
      if (args.length !== 3) return null;
      const resArg = String(args[0]);
      const a = resolveVal(args[1]!);
      const b = resolveVal(args[2]!);
      if (isNaN(a) || isNaN(b)) return null;
      const sum = a + b;
      if (resArg.startsWith("?")) {
        if (env[resArg] !== undefined) {
          return Number(env[resArg]) === sum ? { ...env } : null;
        }
        return { ...env, [resArg]: String(sum) };
      }
      return Number(resArg) === sum ? { ...env } : null;
    }

    case "swrlb:subtract": {
      if (args.length !== 3) return null;
      const resArg = String(args[0]);
      const a = resolveVal(args[1]!);
      const b = resolveVal(args[2]!);
      if (isNaN(a) || isNaN(b)) return null;
      const diff = a - b;
      if (resArg.startsWith("?")) {
        if (env[resArg] !== undefined) {
          return Number(env[resArg]) === diff ? { ...env } : null;
        }
        return { ...env, [resArg]: String(diff) };
      }
      return Number(resArg) === diff ? { ...env } : null;
    }

    case "swrlb:multiply": {
      if (args.length !== 3) return null;
      const resArg = String(args[0]);
      const a = resolveVal(args[1]!);
      const b = resolveVal(args[2]!);
      if (isNaN(a) || isNaN(b)) return null;
      const prod = a * b;
      if (resArg.startsWith("?")) {
        if (env[resArg] !== undefined) {
          return Number(env[resArg]) === prod ? { ...env } : null;
        }
        return { ...env, [resArg]: String(prod) };
      }
      return Number(resArg) === prod ? { ...env } : null;
    }

    case "swrlb:divide": {
      if (args.length !== 3) return null;
      const resArg = String(args[0]);
      const a = resolveVal(args[1]!);
      const b = resolveVal(args[2]!);
      if (isNaN(a) || isNaN(b) || b === 0) return null;
      const div = a / b;
      if (resArg.startsWith("?")) {
        if (env[resArg] !== undefined) {
          return Number(env[resArg]) === div ? { ...env } : null;
        }
        return { ...env, [resArg]: String(div) };
      }
      return Number(resArg) === div ? { ...env } : null;
    }

    case "swrlb:equal": {
      if (args.length !== 2) return null;
      const v1 = resolveStr(args[0]!);
      const v2 = resolveStr(args[1]!);
      return v1 === v2 ? { ...env } : null;
    }

    case "swrlb:notEqual": {
      if (args.length !== 2) return null;
      const v1 = resolveStr(args[0]!);
      const v2 = resolveStr(args[1]!);
      return v1 !== v2 ? { ...env } : null;
    }

    case "swrlb:lessThan": {
      if (args.length !== 2) return null;
      const a = resolveVal(args[0]!);
      const b = resolveVal(args[1]!);
      return !isNaN(a) && !isNaN(b) && a < b ? { ...env } : null;
    }

    case "swrlb:lessThanOrEqual": {
      if (args.length !== 2) return null;
      const a = resolveVal(args[0]!);
      const b = resolveVal(args[1]!);
      return !isNaN(a) && !isNaN(b) && a <= b ? { ...env } : null;
    }

    case "swrlb:greaterThan": {
      if (args.length !== 2) return null;
      const a = resolveVal(args[0]!);
      const b = resolveVal(args[1]!);
      return !isNaN(a) && !isNaN(b) && a > b ? { ...env } : null;
    }

    case "swrlb:greaterThanOrEqual": {
      if (args.length !== 2) return null;
      const a = resolveVal(args[0]!);
      const b = resolveVal(args[1]!);
      return !isNaN(a) && !isNaN(b) && a >= b ? { ...env } : null;
    }

    case "swrlb:stringConcat": {
      if (args.length < 2) return null;
      const resArg = String(args[0]);
      const parts = args.slice(1).map(resolveStr);
      const concatenated = parts.join("");
      if (resArg.startsWith("?")) {
        if (env[resArg] !== undefined) {
          return env[resArg] === concatenated ? { ...env } : null;
        }
        return { ...env, [resArg]: concatenated };
      }
      return resArg === concatenated ? { ...env } : null;
    }

    default:
      return { ...env };
  }
}

/** Materializes a SWRL rule head atom using the bound variables in `env`, returning true if a new fact was added. */
export function applySwrlHeadAtom(state: ReasonerState, headAtom: SWRLAtom, env: Record<string, string>): boolean {
  const resolveInd = (arg: string): string => {
    if (arg.startsWith("?")) return env[arg] ?? arg;
    return arg;
  };

  switch (headAtom.type) {
    case "ClassAtom": {
      const ind = resolveInd(headAtom.argument);
      if (addIndividualTypeInState(state, ind, headAtom.classIri)) {
        state.axioms.push({
          type: "ClassAssertion",
          individualIri: ind,
          classIri: headAtom.classIri,
          sourceLang: "swrl",
        });
        return true;
      }
      return false;
    }

    case "IndividualPropertyAtom": {
      const s = resolveInd(headAtom.argument1);
      const o = resolveInd(headAtom.argument2);
      if (addObjectPropertyEdgeInState(state, headAtom.propertyIri, s, o)) {
        state.axioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: headAtom.propertyIri,
          subjectIri: s,
          objectIri: o,
          sourceLang: "swrl",
        });
        return true;
      }
      return false;
    }

    case "DataPropertyAtom": {
      const s = resolveInd(headAtom.argument1);
      const rawVal = headAtom.argument2.toString();
      const val = rawVal.startsWith("?") ? (env[rawVal] ?? rawVal) : rawVal;
      if (addDataPropertyAssertionInState(state, headAtom.propertyIri, s, val)) {
        state.axioms.push({
          type: "DataPropertyAssertion",
          propertyIri: headAtom.propertyIri,
          subjectIri: s,
          value: val,
          sourceLang: "swrl",
        });
        return true;
      }
      return false;
    }

    case "SameIndividualAtom": {
      const a1 = resolveInd(headAtom.argument1);
      const a2 = resolveInd(headAtom.argument2);
      const g = state.sameIndividualGroups.get(a1);
      if (!g || !g.has(a2)) {
        unifyIndividualsInState(state.sameIndividualGroups, state.individualTypes, a1, a2, state.classToIndividuals);
        return true;
      }
      return false;
    }

    default:
      return false;
  }
}
