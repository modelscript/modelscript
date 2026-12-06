// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Direct Linear-Memory DAE Arena Lowering for Kappa Site-Graph Models.
 *
 * Expands `%init:` seed mixtures across Kappa reaction rules into concrete site-graph species
 * and lowers `%var:` parameters, rule rate constants, species concentrations, mass-action
 * reaction fluxes, and `%obs:` observable algebraic equations into ModelScript's `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { KappaAgentDecl, KappaAgentPattern, KappaDocument, KappaMixturePattern } from "../types.js";

export interface KappaDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  maxIterations?: number | undefined;
  maxSpecies?: number | undefined;
}

interface ConcreteSite {
  internalState?: string | undefined;
  bondKey?: string | undefined;
}

interface ConcreteAgent {
  name: string;
  sites: Map<string, ConcreteSite>;
}

interface ConcreteSpecies {
  id: string;
  canonicalKey: string;
  agents: ConcreteAgent[];
  initialCount: number;
}

interface ConcreteReaction {
  id: string;
  reactants: string[];
  products: string[];
  rateValue: number;
  rateLabel: string;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

function cloneAgents(agents: ConcreteAgent[]): ConcreteAgent[] {
  return agents.map((a) => {
    const sites = new Map<string, ConcreteSite>();
    for (const [k, v] of a.sites) {
      sites.set(k, { ...v });
    }
    return { name: a.name, sites };
  });
}

function canonicalizeComplex(agents: ConcreteAgent[]): string {
  // Build preliminary structural signature without bond IDs for deterministic ordering
  const agentKeys = agents.map((a, idx) => {
    const siteParts = [...a.sites.entries()]
      .sort(([k1], [k2]) => k1.localeCompare(k2))
      .map(([k, v]) => {
        const st = v.internalState ? `{${v.internalState}}` : "";
        const bd = v.bondKey ? "[*]" : "[.]";
        return `${k}${st}${bd}`;
      });
    return { idx, sig: `${a.name}(${siteParts.join(",")})` };
  });

  agentKeys.sort((a, b) => a.sig.localeCompare(b.sig));
  const bondRename = new Map<string, number>();
  let nextBond = 1;

  const formatted = agentKeys.map(({ idx }) => {
    const a = agents[idx]!;
    const siteParts = [...a.sites.entries()]
      .sort(([k1], [k2]) => k1.localeCompare(k2))
      .map(([k, v]) => {
        const st = v.internalState ? `{${v.internalState}}` : "";
        let bd = "[.]";
        if (v.bondKey) {
          let num = bondRename.get(v.bondKey);
          if (num === undefined) {
            num = nextBond++;
            bondRename.set(v.bondKey, num);
          }
          bd = `[${num}]`;
        }
        return `${k}${st}${bd}`;
      });
    return `${a.name}(${siteParts.join(",")})`;
  });

  return formatted.join(".");
}

function splitAgentsIntoConnectedComponents(agents: ConcreteAgent[]): ConcreteAgent[][] {
  if (agents.length === 0) return [];

  const adj = new Map<number, number[]>();
  const bondOwners = new Map<string, number[]>();

  for (let i = 0; i < agents.length; i++) {
    adj.set(i, []);
    for (const site of agents[i]!.sites.values()) {
      if (site.bondKey) {
        const list = bondOwners.get(site.bondKey) ?? [];
        list.push(i);
        bondOwners.set(site.bondKey, list);
      }
    }
  }

  for (const owners of bondOwners.values()) {
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        const u = owners[i]!;
        const v = owners[j]!;
        adj.get(u)!.push(v);
        adj.get(v)!.push(u);
      }
    }
  }

  const visited = new Set<number>();
  const components: ConcreteAgent[][] = [];

  for (let i = 0; i < agents.length; i++) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const compIndices: number[] = [];

    while (queue.length > 0) {
      const curr = queue.shift()!;
      compIndices.push(curr);
      for (const nxt of adj.get(curr) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }

    const compAgents = cloneAgents(compIndices.map((idx) => agents[idx]!));
    components.push(compAgents);
  }

  return components;
}

function buildConcreteAgentFromPattern(
  pattern: KappaAgentPattern,
  agentDecls: Map<string, KappaAgentDecl>,
  bondPrefix: string,
): ConcreteAgent {
  const sites = new Map<string, ConcreteSite>();
  const decl = agentDecls.get(pattern.name);
  if (decl) {
    for (const s of decl.sites) {
      sites.set(s.name, {
        internalState: s.states[0],
        bondKey: undefined,
      });
    }
  }
  for (const pSite of pattern.sites) {
    const existing = sites.get(pSite.name) ?? {};
    sites.set(pSite.name, {
      internalState: pSite.internalState ?? existing.internalState,
      bondKey:
        pSite.bondState === "bond_id" && pSite.bondId !== undefined ? `${bondPrefix}_${pSite.bondId}` : undefined,
    });
  }
  return { name: pattern.name, sites };
}

function splitPatternComponents(mixture: KappaMixturePattern): KappaAgentPattern[][] {
  const n = mixture.agents.length;
  if (n === 0) return [];

  const bondOwners = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    for (const s of mixture.agents[i]!.sites) {
      if (s.bondState === "bond_id" && s.bondId !== undefined) {
        const list = bondOwners.get(s.bondId) ?? [];
        list.push(i);
        bondOwners.set(s.bondId, list);
      }
    }
  }

  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const owners of bondOwners.values()) {
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        adj[owners[i]!]!.push(owners[j]!);
        adj[owners[j]!]!.push(owners[i]!);
      }
    }
  }

  const visited = new Set<number>();
  const components: KappaAgentPattern[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    const comp: KappaAgentPattern[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      comp.push(mixture.agents[curr]!);
      for (const nxt of adj[curr] ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    components.push(comp);
  }
  return components;
}

function findPatternEmbeddings(patternAgents: KappaAgentPattern[], speciesAgents: ConcreteAgent[]): number[][] {
  if (patternAgents.length === 0) return [];

  const results: number[][] = [];
  const used = new Set<number>();
  const mapping: number[] = new Array<number>(patternAgents.length).fill(-1);

  const checkPartialBonds = (pIdx: number, sIdx: number): boolean => {
    const pAgent = patternAgents[pIdx]!;
    const sAgent = speciesAgents[sIdx]!;

    for (const pSite of pAgent.sites) {
      if (pSite.bondState !== "bond_id" || pSite.bondId === undefined) continue;
      const sSite = sAgent.sites.get(pSite.name);
      if (!sSite || !sSite.bondKey) return false;

      // Check already-mapped pattern agents that share this bondId
      for (let prevP = 0; prevP < pIdx; prevP++) {
        const prevAgent = patternAgents[prevP]!;
        for (const prevSite of prevAgent.sites) {
          if (prevSite.bondState === "bond_id" && prevSite.bondId === pSite.bondId) {
            const prevS = speciesAgents[mapping[prevP]!]!;
            const prevSSite = prevS.sites.get(prevSite.name);
            if (!prevSSite || prevSSite.bondKey !== sSite.bondKey) {
              return false;
            }
          }
        }
      }
    }
    return true;
  };

  const backtrack = (pIdx: number): void => {
    if (pIdx === patternAgents.length) {
      results.push([...mapping]);
      return;
    }

    const pAgent = patternAgents[pIdx]!;
    for (let sIdx = 0; sIdx < speciesAgents.length; sIdx++) {
      if (used.has(sIdx)) continue;
      const sAgent = speciesAgents[sIdx]!;
      if (sAgent.name !== pAgent.name) continue;

      let ok = true;
      for (const pSite of pAgent.sites) {
        const sSite = sAgent.sites.get(pSite.name);
        if (!sSite) {
          ok = false;
          break;
        }
        if (pSite.internalState !== undefined && sSite.internalState !== pSite.internalState) {
          ok = false;
          break;
        }
        if (pSite.bondState === "unbound" && sSite.bondKey !== undefined) {
          ok = false;
          break;
        }
        if ((pSite.bondState === "bound_any" || pSite.bondState === "bound_some") && sSite.bondKey === undefined) {
          ok = false;
          break;
        }
        if (pSite.bondState === "bond_id" && sSite.bondKey === undefined) {
          ok = false;
          break;
        }
      }

      if (!ok || !checkPartialBonds(pIdx, sIdx)) continue;

      used.add(sIdx);
      mapping[pIdx] = sIdx;
      backtrack(pIdx + 1);
      used.delete(sIdx);
      mapping[pIdx] = -1;
    }
  };

  backtrack(0);
  return results;
}

function applyRuleToReactants(
  lhsPatternAgents: KappaAgentPattern[],
  rhsPatternAgents: KappaAgentPattern[],
  reactantSpecies: ConcreteSpecies[],
  embeddings: number[][],
  agentDecls: Map<string, KappaAgentDecl>,
  stepSeed: number,
): ConcreteAgent[][] {
  // Flatten reactant species agents and build global index mapping from LHS pattern index -> flat agent index
  const flatAgents: ConcreteAgent[] = [];
  const speciesOffsets: number[] = [];
  for (const sp of reactantSpecies) {
    speciesOffsets.push(flatAgents.length);
    for (const ag of cloneAgents(sp.agents)) {
      flatAgents.push(ag);
    }
  }

  const lhsToFlat: number[] = [];
  let pCursor = 0;
  for (let cIdx = 0; cIdx < embeddings.length; cIdx++) {
    const emb = embeddings[cIdx]!;
    const offset = speciesOffsets[cIdx]!;
    for (const localIdx of emb) {
      lhsToFlat[pCursor++] = offset + localIdx;
    }
  }

  // Pair LHS agents with RHS agents by position/name
  const matchedRhsIndices = new Set<number>();
  const lhsPairedRhs = new Map<number, number>();
  const usedLhs = new Set<number>();

  for (let l = 0; l < lhsPatternAgents.length; l++) {
    const lName = lhsPatternAgents[l]!.name;
    if (l < rhsPatternAgents.length && rhsPatternAgents[l]!.name === lName && !matchedRhsIndices.has(l)) {
      lhsPairedRhs.set(l, l);
      matchedRhsIndices.add(l);
      usedLhs.add(l);
    }
  }
  for (let l = 0; l < lhsPatternAgents.length; l++) {
    if (usedLhs.has(l)) continue;
    const lName = lhsPatternAgents[l]!.name;
    const rMatch = rhsPatternAgents.findIndex((r, idx) => r.name === lName && !matchedRhsIndices.has(idx));
    if (rMatch >= 0) {
      lhsPairedRhs.set(l, rMatch);
      matchedRhsIndices.add(rMatch);
      usedLhs.add(l);
    }
  }

  const deletedFlatIndices = new Set<number>();
  const brokenBondKeys = new Set<string>();

  for (let l = 0; l < lhsPatternAgents.length; l++) {
    const flatIdx = lhsToFlat[l]!;
    const rIdx = lhsPairedRhs.get(l);
    if (rIdx === undefined) {
      deletedFlatIndices.add(flatIdx);
      for (const s of flatAgents[flatIdx]!.sites.values()) {
        if (s.bondKey) brokenBondKeys.add(s.bondKey);
      }
      continue;
    }

    const lhsAgent = lhsPatternAgents[l]!;
    const rhsAgent = rhsPatternAgents[rIdx]!;
    const target = flatAgents[flatIdx]!;

    for (const rSite of rhsAgent.sites) {
      const existing = target.sites.get(rSite.name) ?? {};
      if (rSite.internalState !== undefined) {
        existing.internalState = rSite.internalState;
      }
      const lSite = lhsAgent.sites.find((ls) => ls.name === rSite.name);
      if (rSite.bondState === "unbound") {
        if (existing.bondKey) brokenBondKeys.add(existing.bondKey);
        existing.bondKey = undefined;
      } else if (rSite.bondState === "bond_id" && rSite.bondId !== undefined) {
        if (lSite?.bondState === "bond_id" && lSite.bondId === rSite.bondId && existing.bondKey) {
          // Existing preserved bond
        } else {
          if (existing.bondKey) brokenBondKeys.add(existing.bondKey);
          existing.bondKey = `rxn_${stepSeed}_${rSite.bondId}`;
        }
      }
      target.sites.set(rSite.name, existing);
    }
  }

  // Clear broken bonds on partner sites
  for (const ag of flatAgents) {
    for (const s of ag.sites.values()) {
      if (s.bondKey && brokenBondKeys.has(s.bondKey)) {
        s.bondKey = undefined;
      }
    }
  }

  // Add newly synthesized RHS agents
  const survivingAgents: ConcreteAgent[] = flatAgents.filter((_, idx) => !deletedFlatIndices.has(idx));
  for (let r = 0; r < rhsPatternAgents.length; r++) {
    if (!matchedRhsIndices.has(r)) {
      survivingAgents.push(buildConcreteAgentFromPattern(rhsPatternAgents[r]!, agentDecls, `rxn_${stepSeed}`));
    }
  }

  return splitAgentsIntoConnectedComponents(survivingAgents);
}

export function lowerKappaToDae(doc: KappaDocument, options?: KappaDaeOptions): DAEBuilder {
  const modelName = sanitizeId(options?.modelName ?? "KappaSiteGraphModel");
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const maxIterations = options?.maxIterations ?? 25;
  const maxSpecies = options?.maxSpecies ?? 100;

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);

  const usedNames = new Set<string>();
  const uniqueName = (base: string): string => {
    let candidate = base;
    let idx = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${idx++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  // 1. Declare %var: parameters
  for (const v of doc.vars.values()) {
    const val = v.numericValue ?? 0.0;
    const pVar = dae.addVariable(
      uniqueName(`var_${sanitizeId(v.name)}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      val,
    );
    dae.addEquation(EqKind.Simple, dae.addName(pVar), dae.addRealLiteral(val));
  }

  // 2. Seed species from %init:
  const speciesByKey = new Map<string, ConcreteSpecies>();
  const speciesList: ConcreteSpecies[] = [];

  const registerSpecies = (agents: ConcreteAgent[], initialDelta: number): ConcreteSpecies => {
    const key = canonicalizeComplex(agents);
    const existing = speciesByKey.get(key);
    if (existing) {
      existing.initialCount += initialDelta;
      return existing;
    }
    const label = sanitizeId(agents.map((a) => a.name).join("_"));
    const sp: ConcreteSpecies = {
      id: uniqueName(`sp_${label}`),
      canonicalKey: key,
      agents: cloneAgents(agents),
      initialCount: initialDelta,
    };
    speciesByKey.set(key, sp);
    speciesList.push(sp);
    return sp;
  };

  for (let i = 0; i < doc.inits.length; i++) {
    const init = doc.inits[i]!;
    const countVal = Math.max(0, init.count ?? 0);
    const concreteAgents = init.mixture.agents.map((ag) => buildConcreteAgentFromPattern(ag, doc.agents, `init_${i}`));
    const comps = splitAgentsIntoConnectedComponents(concreteAgents);
    for (const comp of comps) {
      registerSpecies(comp, countVal);
    }
  }

  // 3. Expand site-graph rules into concrete mass-action reactions
  interface RuleDirection {
    label: string;
    lhs: KappaMixturePattern;
    rhs: KappaMixturePattern;
    rate: number;
  }

  const directions: RuleDirection[] = [];
  for (let rIdx = 0; rIdx < doc.rules.length; rIdx++) {
    const rule = doc.rules[rIdx]!;
    const baseLabel = sanitizeId(rule.name ?? `rule_${rIdx + 1}`);
    directions.push({
      label: baseLabel,
      lhs: rule.lhs,
      rhs: rule.rhs,
      rate: Math.max(0, rule.forwardRate ?? 1.0),
    });
    if (rule.reversible) {
      directions.push({
        label: `${baseLabel}_rev`,
        lhs: rule.rhs,
        rhs: rule.lhs,
        rate: Math.max(0, rule.reverseRate ?? 1.0),
      });
    }
  }

  const reactions: ConcreteReaction[] = [];
  const reactionSignatures = new Set<string>();
  let stepSeed = 1;

  for (let iter = 0; iter < maxIterations && speciesList.length < maxSpecies; iter++) {
    const beforeCount = speciesList.length;
    const snapshot = [...speciesList];

    for (const dir of directions) {
      const lhsComps = splitPatternComponents(dir.lhs);
      const lhsFlatPatterns = lhsComps.flat();

      if (lhsComps.length === 0) {
        // Zero-order synthesis: . -> products
        const prodComps = applyRuleToReactants([], dir.rhs.agents, [], [], doc.agents, stepSeed++);
        const prodIds = prodComps.map((c) => registerSpecies(c, 0).id);
        const sig = `${dir.label}:->${prodIds.slice().sort().join("+")}`;
        if (!reactionSignatures.has(sig)) {
          reactionSignatures.add(sig);
          reactions.push({
            id: uniqueName(`rxn_${dir.label}`),
            reactants: [],
            products: prodIds,
            rateValue: dir.rate,
            rateLabel: dir.label,
          });
        }
      } else if (lhsComps.length === 1) {
        const compPat = lhsComps[0]!;
        for (const sp of snapshot) {
          const embeddings = findPatternEmbeddings(compPat, sp.agents);
          for (const emb of embeddings) {
            const prodComps = applyRuleToReactants(
              lhsFlatPatterns,
              dir.rhs.agents,
              [sp],
              [emb],
              doc.agents,
              stepSeed++,
            );
            const prodIds = prodComps.map((c) => registerSpecies(c, 0).id);
            const sig = `${dir.label}:${sp.id}->${prodIds.slice().sort().join("+")}`;
            if (!reactionSignatures.has(sig)) {
              reactionSignatures.add(sig);
              reactions.push({
                id: uniqueName(`rxn_${dir.label}`),
                reactants: [sp.id],
                products: prodIds,
                rateValue: dir.rate,
                rateLabel: dir.label,
              });
            }
          }
        }
      } else if (lhsComps.length === 2) {
        const patA = lhsComps[0]!;
        const patB = lhsComps[1]!;
        for (const spA of snapshot) {
          const embsA = findPatternEmbeddings(patA, spA.agents);
          if (embsA.length === 0) continue;
          for (const spB of snapshot) {
            const embsB = findPatternEmbeddings(patB, spB.agents);
            if (embsB.length === 0) continue;
            const prodComps = applyRuleToReactants(
              lhsFlatPatterns,
              dir.rhs.agents,
              [spA, spB],
              [embsA[0]!, embsB[0]!],
              doc.agents,
              stepSeed++,
            );
            const prodIds = prodComps.map((c) => registerSpecies(c, 0).id);
            const rSorted = [spA.id, spB.id].sort();
            const sig = `${dir.label}:${rSorted.join("+")}->${prodIds.slice().sort().join("+")}`;
            if (!reactionSignatures.has(sig)) {
              reactionSignatures.add(sig);
              reactions.push({
                id: uniqueName(`rxn_${dir.label}`),
                reactants: [spA.id, spB.id],
                products: prodIds,
                rateValue: dir.rate,
                rateLabel: dir.label,
              });
            }
          }
        }
      }
    }

    if (speciesList.length === beforeCount && iter > 0) {
      break;
    }
  }

  // 4. Emit Species Variables
  const speciesVarMap = new Map<string, number>();
  for (const sp of speciesList) {
    const sVar = dae.addVariable(sp.id, VarType.Real, Variability.Continuous, Causality.Local, sp.initialCount);
    speciesVarMap.set(sp.id, sVar);
  }

  // 5. Emit Reaction Rate Parameters & Mass-Action Flux Variables/Equations
  const rxnFluxVars = new Map<string, number>();
  for (const rxn of reactions) {
    const kVar = dae.addVariable(
      uniqueName(`k_${rxn.id}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      rxn.rateValue,
    );
    dae.addEquation(EqKind.Simple, dae.addName(kVar), dae.addRealLiteral(rxn.rateValue));

    const fluxVar = dae.addVariable(
      uniqueName(`v_${rxn.id}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0.0,
    );
    rxnFluxVars.set(rxn.id, fluxVar);

    let rateExpr = dae.addName(kVar);
    for (const rId of rxn.reactants) {
      const rVar = speciesVarMap.get(rId);
      if (rVar !== undefined) {
        rateExpr = addMul(rateExpr, dae.addName(rVar));
      }
    }
    dae.addEquation(EqKind.Simple, dae.addName(fluxVar), rateExpr);
  }

  // 6. Emit Species Mass-Action Differential Equations: der(sp) = sum(stoich * v_rxn)
  for (const sp of speciesList) {
    const sVar = speciesVarMap.get(sp.id)!;
    let netExpr: number | null = null;

    for (const rxn of reactions) {
      const fluxVar = rxnFluxVars.get(rxn.id);
      if (fluxVar === undefined) continue;

      let delta = 0;
      for (const rId of rxn.reactants) if (rId === sp.id) delta -= 1;
      for (const pId of rxn.products) if (pId === sp.id) delta += 1;
      if (delta === 0) continue;

      const absDelta = Math.abs(delta);
      const term = absDelta === 1 ? dae.addName(fluxVar) : addMul(dae.addRealLiteral(absDelta), dae.addName(fluxVar));

      if (delta < 0) {
        netExpr = netExpr === null ? addSub(dae.addRealLiteral(0.0), term) : addSub(netExpr, term);
      } else {
        netExpr = netExpr === null ? term : addAdd(netExpr, term);
      }
    }

    dae.addEquation(EqKind.Simple, dae.addDer(sVar), netExpr ?? dae.addRealLiteral(0.0));
  }

  // 7. Emit %obs: Site-Graph Observable Algebraic Equations
  for (const obs of doc.observables) {
    let initObsVal = 0.0;
    let obsSumExpr: number | null = null;

    if (obs.mixture && obs.mixture.agents.length > 0) {
      const obsComps = splitPatternComponents(obs.mixture);
      if (obsComps.length === 1) {
        const pat = obsComps[0]!;
        for (const sp of speciesList) {
          const weight = findPatternEmbeddings(pat, sp.agents).length;
          if (weight > 0) {
            initObsVal += weight * sp.initialCount;
            const sVar = speciesVarMap.get(sp.id)!;
            const term = weight === 1 ? dae.addName(sVar) : addMul(dae.addRealLiteral(weight), dae.addName(sVar));
            obsSumExpr = obsSumExpr === null ? term : addAdd(obsSumExpr, term);
          }
        }
      }
    }

    const obsVar = dae.addVariable(
      uniqueName(`obs_${sanitizeId(obs.name)}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Output,
      initObsVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(obsVar), obsSumExpr ?? dae.addRealLiteral(0.0));
  }

  return dae;
}
