// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Uncertainty-Aware Ontology & Reliability Propagation.
 *
 * Bridges BFO/IOF structural containment (`ro:has_part`) and redundancy (`iof:redundant_with`)
 * with component-level failure probability intervals to compute system-level reliability
 * and IEC 61508 SIL classification.
 */

import { RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface UncertainFailureAssertion {
  readonly entityIri: string;
  readonly failureProbability: number;
  readonly uncertaintyHalfWidth?: number | undefined;
}

export type SilRating = "SIL-4" | "SIL-3" | "SIL-2" | "SIL-1" | "QM";

export interface SystemReliabilityReport {
  readonly rootSystemIri: string;
  readonly failureProbability: number;
  readonly reliability: number;
  readonly reliabilityMin: number;
  readonly reliabilityMax: number;
  readonly silRating: SilRating;
  readonly evaluatedComponents: number;
}

function classifySil(pf: number): SilRating {
  if (pf <= 1e-4) return "SIL-4";
  if (pf <= 1e-3) return "SIL-3";
  if (pf <= 1e-2) return "SIL-2";
  if (pf <= 1e-1) return "SIL-1";
  return "QM";
}

function clampProb(p: number): number {
  return Math.max(0, Math.min(1, p));
}

/**
 * Propagates component failure probabilities across `ro:has_part` (series) and
 * `iof:redundant_with` (parallel) relations up to `rootSystemIri`.
 */
export function propagateSystemReliability(
  rootSystemIri: string,
  axioms: readonly OWL2Axiom[],
  failures: readonly UncertainFailureAssertion[],
): SystemReliabilityReport {
  const failureMap = new Map<string, { p: number; lo: number; hi: number }>();
  for (const f of failures) {
    const half = f.uncertaintyHalfWidth ?? 0;
    failureMap.set(f.entityIri, {
      p: clampProb(f.failureProbability),
      lo: clampProb(f.failureProbability - half),
      hi: clampProb(f.failureProbability + half),
    });
  }

  const childrenByParent = new Map<string, string[]>();
  const redundantPartners = new Map<string, Set<string>>();

  for (const ax of axioms) {
    if (ax.type !== "ObjectPropertyAssertion") continue;
    if (ax.propertyIri === RELATIONS.has_part) {
      const list = childrenByParent.get(ax.subjectIri) ?? [];
      if (!list.includes(ax.objectIri)) list.push(ax.objectIri);
      childrenByParent.set(ax.subjectIri, list);
    } else if (ax.propertyIri === "iof:redundant_with") {
      const s1 = redundantPartners.get(ax.subjectIri) ?? new Set<string>();
      s1.add(ax.objectIri);
      redundantPartners.set(ax.subjectIri, s1);
      const s2 = redundantPartners.get(ax.objectIri) ?? new Set<string>();
      s2.add(ax.subjectIri);
      redundantPartners.set(ax.objectIri, s2);
    }
  }

  // BFS all constituent components under rootSystemIri
  const visited = new Set<string>([rootSystemIri]);
  const queue = [rootSystemIri];
  const leaves: string[] = [];

  while (queue.length > 0) {
    const curr = queue.shift();
    if (!curr) continue;
    const children = childrenByParent.get(curr) ?? [];
    if (children.length === 0 && curr !== rootSystemIri) {
      leaves.push(curr);
    } else {
      for (const ch of children) {
        if (!visited.has(ch)) {
          visited.add(ch);
          queue.push(ch);
        }
      }
    }
  }

  const targetNodes = leaves.length > 0 ? leaves : [rootSystemIri];
  const handled = new Set<string>();
  const blockP: Array<{ p: number; lo: number; hi: number }> = [];

  for (const node of targetNodes) {
    if (handled.has(node)) continue;
    const partners = Array.from(redundantPartners.get(node) ?? []).filter((p) => targetNodes.includes(p));
    const group = [node, ...partners];
    for (const g of group) handled.add(g);

    // Parallel block fails only if ALL redundant units fail: P_par = prod(p_i)
    let pPar = 1;
    let loPar = 1;
    let hiPar = 1;
    for (const unit of group) {
      const f = failureMap.get(unit) ?? { p: 0, lo: 0, hi: 0 };
      pPar *= f.p;
      loPar *= f.lo;
      hiPar *= f.hi;
    }
    blockP.push({ p: pPar, lo: loPar, hi: hiPar });
  }

  // Series system survives only if ALL blocks survive: R_sys = prod(1 - p_block)
  let rPoint = 1;
  let rMin = 1;
  let rMax = 1;
  for (const b of blockP) {
    rPoint *= 1 - b.p;
    rMin *= 1 - b.hi;
    rMax *= 1 - b.lo;
  }

  const pf = clampProb(1 - rPoint);
  return {
    rootSystemIri,
    failureProbability: pf,
    reliability: clampProb(rPoint),
    reliabilityMin: clampProb(rMin),
    reliabilityMax: clampProb(rMax),
    silRating: classifySil(pf),
    evaluatedComponents: targetNodes.length,
  };
}
