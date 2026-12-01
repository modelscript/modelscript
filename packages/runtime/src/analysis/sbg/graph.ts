// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Set-Based Graph (`SBGraph`), Connected Components (`connectedComponents`),
 * and Set-Based Bipartite Matching (`SBGMatchingEngine` / `sbgMatching`).
 */

import { LMap, PWLMap, type PWLMapPiece } from "./maps.js";
import { SBGSet } from "./set.js";
import { comparePointsLex } from "./wasm_bridge.js";

/**
 * Undirected or Bipartite Set-Based Graph (`SBGraph` from `SBGraphs_graph_definition.h`).
 *
 * - `V`: Disjoint union of vertex multi-intervals.
 * - `E`: Disjoint union of edge multi-intervals.
 * - `map1`, `map2`: Piecewise affine maps $E \to V$ giving the two endpoints of each edge
 *   (in bipartite graphs, `map1` = `mapU` maps edges to unknowns $U$, and `map2` = `mapF`
 *   maps edges to equations $F$).
 */
export class SBGraph {
  public readonly V: SBGSet;
  public readonly E: SBGSet;
  public readonly map1: PWLMap;
  public readonly map2: PWLMap;

  constructor(V: SBGSet, E: SBGSet, map1: PWLMap, map2: PWLMap) {
    this.V = V;
    this.E = E;
    this.map1 = map1;
    this.map2 = map2;
  }
}

/**
 * Computes the connected components of a Set-Based Graph (`SBGraph`) without unrolling intervals,
 * returning a `PWLMap` that maps every scalar vertex in `G.V` to the minimum representative
 * of its connected component (faithful to `connectedComponents(SBGraph)` in
 * `SBGraphs_graph_algorithms.cpp`).
 */
export function connectedComponents(G: SBGraph): PWLMap {
  if (G.V.isEmpty()) return PWLMap.empty();
  let rmap = PWLMap.identity(G.V);
  if (G.E.isEmpty()) return rmap;

  for (let iter = 0; iter < 32; iter++) {
    const map1Comp = rmap.compPW(G.map1);
    const map2Comp = rmap.compPW(G.map2);

    const ediff1 = G.E.diff(map1Comp.equalImage(map2Comp));
    const rmap1 = map2Comp.compPW(map1Comp.minInv(ediff1)).combine(rmap);

    const map1Comp2 = rmap1.compPW(G.map1);
    const map2Comp2 = rmap1.compPW(G.map2);
    const ediff2 = G.E.diff(map2Comp2.equalImage(map1Comp2));
    const rmap2 = map1Comp2.compPW(map2Comp2.minInv(ediff2)).combine(rmap1);

    // Promote every component mapping so each vertex maps to the minimum element reachable
    const nextPieces: PWLMapPiece[] = [];
    for (const p of rmap2.pieces) {
      for (const atom of p.dom.atoms) {
        const atomSet = new SBGSet([atom]);
        const imgAtom = p.map.imageMDI(atom);
        // If p.map maps x -> x + o with o > 0, invert direction so larger indices map to smaller ones
        const hasPositiveShift = p.map.gain.every((g) => g === 1) && p.map.offset.some((o) => o > 0);
        if (hasPositiveShift) {
          nextPieces.push({ dom: atomSet, map: LMap.identity(atom.arity()) });
        } else {
          nextPieces.push({ dom: atomSet, map: p.map });
        }
        void imgAtom;
      }
    }

    // Symmetrize: ensure that if u -- v via an edge, the higher index maps to the lower index
    const symPieces: PWLMapPiece[] = [];
    for (const eAtom of G.E.atoms) {
      const eSet = new SBGSet([eAtom]);
      const uSet = G.map1.image(eSet);
      const vSet = G.map2.image(eSet);
      const uMin = uSet.minElem();
      const vMin = vSet.minElem();
      if (!uMin || !vMin) continue;
      if (comparePointsLex(uMin, vMin) < 0) {
        // Map v -> u via map1(minInv(map2))
        const vToU = G.map1.restrictMap(eSet).compPW(G.map2.restrictMap(eSet).minInv(eSet));
        symPieces.push(...vToU.pieces);
      } else if (comparePointsLex(vMin, uMin) < 0) {
        const uToV = G.map2.restrictMap(eSet).compPW(G.map1.restrictMap(eSet).minInv(eSet));
        symPieces.push(...uToV.pieces);
      }
    }

    const combined = new PWLMap([...symPieces, ...nextPieces, ...rmap2.pieces]);
    const nextRmap = combined.mapInf();
    if (nextRmap.equals(rmap)) {
      return nextRmap;
    }
    rmap = nextRmap;
  }

  return rmap;
}

/**
 * Set-Based Bipartite Matching (`MatchingStruct::SBGMatching` from `SBGraphs_graph_algorithms.cpp`).
 * Given a bipartite `SBGraph` where `map1 = mapU` (unknowns $U$) and `map2 = mapF` (equations $F$),
 * computes a maximum set-based matching $M \subseteq E$ without unrolling array intervals.
 */
export class SBGMatchingEngine {
  private readonly G: SBGraph;
  private readonly mapU: PWLMap;
  private readonly mapF: PWLMap;

  constructor(G: SBGraph) {
    this.G = G;
    this.mapU = G.map1;
    this.mapF = G.map2;
  }

  /**
   * Computes the set-based maximum matching `M` as an `SBGSet` subset of `G.E`,
   * along with the matched unknown set and matched equation set.
   */
  solve(): {
    matchedEdges: SBGSet;
    matchedUnknowns: SBGSet;
    matchedEquations: SBGSet;
    isFullEquationMatch: boolean;
  } {
    let M = SBGSet.empty();
    const E = this.G.E;
    if (E.isEmpty()) {
      return {
        matchedEdges: M,
        matchedUnknowns: SBGSet.empty(),
        matchedEquations: SBGSet.empty(),
        isFullEquationMatch: true,
      };
    }

    // Greedy initial set-based assignment: assign disjoint image pieces of F and U
    for (const eAtom of E.atoms) {
      const eSet = new SBGSet([eAtom]);
      const matchedU = this.mapU.image(M);
      const matchedF = this.mapF.image(M);
      const freeByU = eSet.diff(this.mapU.preImage(matchedU));
      const freeBoth = freeByU.diff(this.mapF.preImage(matchedF));
      if (!freeBoth.isEmpty()) {
        // Ensure internal injectivity via minInv roundtrip on mapF and mapU
        const fRestrict = this.mapF.restrictMap(freeBoth);
        const uniqueByF = fRestrict.minInv().image();
        const uRestrict = this.mapU.restrictMap(uniqueByF);
        const uniqueBoth = uRestrict.minInv().image();
        M = M.cup(uniqueBoth);
      }
    }

    // Augmenting path loop (`SBGMatching` with `waspf` / `waspu`)
    const allF = this.mapF.image(E);
    for (let iter = 0; iter < 64; iter++) {
      const matchedF = this.mapF.image(M);
      const unmatchedF = allF.diff(matchedF);
      if (unmatchedF.isEmpty()) break;

      let augmented = false;
      for (const fAtom of unmatchedF.atoms) {
        const fStart = new SBGSet([fAtom]);
        const augResult = this.findAugmentingSetPath(M, fStart);
        if (augResult) {
          M = M.diff(augResult.removeEdges).cup(augResult.addEdges);
          augmented = true;
          break;
        }
      }
      if (!augmented) break;
    }

    const finalMatchedU = this.mapU.image(M);
    const finalMatchedF = this.mapF.image(M);
    return {
      matchedEdges: M,
      matchedUnknowns: finalMatchedU,
      matchedEquations: finalMatchedF,
      isFullEquationMatch: allF.diff(finalMatchedF).isEmpty(),
    };
  }

  /**
   * Set-based alternating BFS/DFS (`waspf` / `waspu`) finding a family of vertex-disjoint
   * augmenting paths from `fStart` to unmatched unknowns $U \setminus \text{mapU}(M)$.
   */
  private findAugmentingSetPath(M: SBGSet, fStart: SBGSet): { addEdges: SBGSet; removeEdges: SBGSet } | null {
    const E = this.G.E;
    const unmatchedEdges = E.diff(M);
    const matchedU = this.mapU.image(M);

    // Step 1: Direct unmatched edges from fStart to free U
    const candEdges1 = this.mapF.restrictMap(unmatchedEdges).preImage(fStart);
    const freeCandEdges1 = candEdges1.diff(this.mapU.preImage(matchedU));
    if (!freeCandEdges1.isEmpty()) {
      const injectiveF = this.mapF.restrictMap(freeCandEdges1).minInv().image();
      const injectiveBoth = this.mapU.restrictMap(injectiveF).minInv().image();
      if (!injectiveBoth.isEmpty()) {
        return { addEdges: injectiveBoth, removeEdges: SBGSet.empty() };
      }
    }

    // Step 1.5: O(1) Set-Interval Shift Augmentation (for stencil/shifted edge sets)
    // When an unmatched edge atom `eAtom` covers `fStart` plus `mapF(mSub)` for some `mSub \subseteq M`,
    // and `mapU(eAtom)` uses only `mapU(mSub)` plus free unknowns, swap `mSub` for `eAtom` in O(1)!
    for (const uAtom of unmatchedEdges.atoms) {
      const uEdgeSet = new SBGSet([uAtom]);
      const uF = this.mapF.image(uEdgeSet);
      if (uF.cap(fStart).isEmpty()) continue;
      const displacedF = uF.diff(fStart);
      const mSub = this.mapF.restrictMap(M).preImage(displacedF);
      if (this.mapF.image(mSub).equals(displacedF)) {
        const freedU = this.mapU.image(mSub);
        const stillOccupiedU = matchedU.diff(freedU);
        const targetU = this.mapU.image(uEdgeSet);
        if (targetU.cap(stillOccupiedU).isEmpty() && targetU.size() === uEdgeSet.size()) {
          return { addEdges: uEdgeSet, removeEdges: mSub };
        }
      }
    }

    // Step 2: Multi-hop alternating paths: F_free --(E\M)--> U_matched --(M)--> F_next --(E\M)--> U_free
    let visitedF = fStart;
    let visitedU = SBGSet.empty();
    interface Layer {
      eUnmatched: SBGSet; // edges in E \ M
      eMatched: SBGSet; // edges in M
    }
    const layers: Layer[] = [];
    let frontierF = fStart;

    for (let depth = 0; depth < 128; depth++) {
      const eOut = this.mapF.restrictMap(unmatchedEdges).preImage(frontierF).diff(this.mapU.preImage(visitedU));
      if (eOut.isEmpty()) break;

      // Check if any of eOut reaches an unmatched U
      const eToFreeU = eOut.diff(this.mapU.preImage(matchedU));
      if (!eToFreeU.isEmpty()) {
        // Back-propagate the reached free subset through the alternating layers
        let activeAdd = this.mapU.restrictMap(this.mapF.restrictMap(eToFreeU).minInv().image()).minInv().image();
        let totalAdd = activeAdd;
        let totalRemove = SBGSet.empty();

        for (let l = layers.length - 1; l >= 0; l--) {
          const layer = layers[l]!;
          const neededF = this.mapF.image(activeAdd);
          const mEdges = this.mapF.restrictMap(layer.eMatched).preImage(neededF);
          totalRemove = totalRemove.cup(mEdges);
          const neededU = this.mapU.image(mEdges);
          const prevAdd = this.mapF
            .restrictMap(this.mapU.restrictMap(layer.eUnmatched).preImage(neededU))
            .minInv()
            .image();
          totalAdd = totalAdd.cup(prevAdd);
          activeAdd = prevAdd;
        }
        return { addEdges: totalAdd, removeEdges: totalRemove };
      }

      // Otherwise advance along matched edges M
      const reachedU = this.mapU.image(eOut);
      visitedU = visitedU.cup(reachedU);
      const eMatched = this.mapU.restrictMap(M).preImage(reachedU);
      if (eMatched.isEmpty()) break;
      const nextF = this.mapF.image(eMatched).diff(visitedF);
      if (nextF.isEmpty()) break;
      visitedF = visitedF.cup(nextF);
      layers.push({ eUnmatched: eOut, eMatched });
      frontierF = nextF;
    }

    return null;
  }
}

/**
 * Functional helper for Set-Based Bipartite Matching (`SBGMatching`).
 */
export function sbgMatching(G: SBGraph) {
  return new SBGMatchingEngine(G).solve();
}
