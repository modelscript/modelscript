// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Counting-Based Delete-and-Rederive (DRed) Support & Derivation Table
 * for O(Δ) Incremental ABox Retractions.
 */

interface DerivationEdgeDetails {
  readonly derivedKey: string;
  readonly supportKeys: readonly string[];
}

/**
 * Maintains per-fact assertion counts, derivation counts, and bidirectional hyperedge
 * dependencies so retracted ABox facts cascade cleanly without full re-classification.
 */
export class DerivationCountTable {
  private assertedCounts: Map<string, number> = new Map<string, number>();
  private derivedCounts: Map<string, number> = new Map<string, number>();
  private dependents: Map<string, Set<string>> = new Map<string, Set<string>>();
  private supports: Map<string, Set<string>> = new Map<string, Set<string>>();
  private recordedEdges: Set<string> = new Set<string>();
  private edgesBySupport: Map<string, Set<string>> = new Map<string, Set<string>>();
  private edgeDetails: Map<string, DerivationEdgeDetails> = new Map<string, DerivationEdgeDetails>();

  /** Encodes a triple `(s, p, o)` into a canonical NUL-delimited fact key. */
  static factKey(s: string, p: string, o: string): string {
    return `${s}\0${p}\0${o}`;
  }

  /** Decodes a canonical NUL-delimited fact key back into `{ s, p, o }`, or `null` if malformed. */
  static parseFactKey(key: string): { s: string; p: string; o: string } | null {
    const firstSep = key.indexOf("\0");
    if (firstSep === -1) return null;
    const secondSep = key.indexOf("\0", firstSep + 1);
    if (secondSep === -1) return null;
    if (key.indexOf("\0", secondSep + 1) !== -1) return null;
    return {
      s: key.slice(0, firstSep),
      p: key.slice(firstSep + 1, secondSep),
      o: key.slice(secondSep + 1),
    };
  }

  /** Increments the assertion count for `key`, returning `true` if total support transitioned `0 -> 1`. */
  recordAssertion(key: string): boolean {
    const prevTotal = this.getCount(key);
    const prevAsserted = this.assertedCounts.get(key) ?? 0;
    this.assertedCounts.set(key, prevAsserted + 1);
    return prevTotal === 0;
  }

  /**
   * Records a unique derivation hyperedge `supportKeys => derivedKey`.
   * Deduplicates identical `(sortedSupportKeys => derivedKey)` edges across repeated rule passes.
   * Returns `true` if `derivedKey` transitioned from unsupported (`0`) to supported (`1`).
   */
  recordDerivation(derivedKey: string, supportKeys: readonly string[]): boolean {
    const uniqueSupports = Array.from(new Set(supportKeys)).sort();
    if (uniqueSupports.length === 0 || uniqueSupports.includes(derivedKey)) {
      return false;
    }

    const edgeKey = `${uniqueSupports.join("\x01")}=>${derivedKey}`;
    if (this.recordedEdges.has(edgeKey)) {
      return false;
    }

    this.recordedEdges.add(edgeKey);
    this.edgeDetails.set(edgeKey, { derivedKey, supportKeys: uniqueSupports });

    for (const sup of uniqueSupports) {
      let edgeSet = this.edgesBySupport.get(sup);
      if (!edgeSet) {
        edgeSet = new Set<string>();
        this.edgesBySupport.set(sup, edgeSet);
      }
      edgeSet.add(edgeKey);

      let depSet = this.dependents.get(sup);
      if (!depSet) {
        depSet = new Set<string>();
        this.dependents.set(sup, depSet);
      }
      depSet.add(derivedKey);

      let supSet = this.supports.get(derivedKey);
      if (!supSet) {
        supSet = new Set<string>();
        this.supports.set(derivedKey, supSet);
      }
      supSet.add(sup);
    }

    const prevTotal = this.getCount(derivedKey);
    const prevDerived = this.derivedCounts.get(derivedKey) ?? 0;
    this.derivedCounts.set(derivedKey, prevDerived + 1);
    return prevTotal === 0;
  }

  /**
   * Decrements the assertion count for `key`. If total support drops to `0`,
   * cascades deletion across dependent derivations via BFS and returns all facts
   * whose total support dropped to `0`.
   */
  retractAssertion(key: string): string[] {
    return this._retractCore(key, null);
  }

  /**
   * Retracts an assertion for `key` and additionally prunes any self-supporting derivation
   * cycles left ungrounded by the retraction.
   */
  retractAndPruneCycles(key: string): string[] {
    const candidates = new Set<string>();
    const dead = this._retractCore(key, candidates);
    if (candidates.size === 0) return dead;

    const deadSet = new Set<string>(dead);
    const cycleDead = this._pruneUngroundedCandidates(candidates);
    for (const k of cycleDead) {
      if (!deadSet.has(k)) {
        deadSet.add(k);
        dead.push(k);
      }
    }
    return dead;
  }

  /** Removes all recorded `rdf:type` derivation edges targeting `individualIri` (used on `SubClassOf` retraction). */
  removeTypeDerivationsForIndividual(individualIri: string): void {
    const prefix = `${individualIri}\0rdf:type\0`;
    const toRemove: string[] = [];
    for (const [edgeKey, details] of this.edgeDetails) {
      if (details.derivedKey.startsWith(prefix)) {
        toRemove.push(edgeKey);
      }
    }
    for (const edgeKey of toRemove) {
      this._removeEdge(edgeKey);
    }
  }

  /** Returns `true` if `key` currently has at least one assertion or active derivation. */
  isSupported(key: string): boolean {
    return this.getCount(key) > 0;
  }

  /** Returns the total number of active assertions + distinct derivation paths supporting `key`. */
  getCount(key: string): number {
    return (this.assertedCounts.get(key) ?? 0) + (this.derivedCounts.get(key) ?? 0);
  }

  /** Clears all assertion counts, derivation counts, and dependency links. */
  clear(): void {
    this.assertedCounts.clear();
    this.derivedCounts.clear();
    this.dependents.clear();
    this.supports.clear();
    this.recordedEdges.clear();
    this.edgesBySupport.clear();
    this.edgeDetails.clear();
  }

  /** Number of distinct facts currently supported in the table. */
  get size(): number {
    let count = this.assertedCounts.size;
    for (const k of this.derivedCounts.keys()) {
      if (!this.assertedCounts.has(k)) {
        count++;
      }
    }
    return count;
  }

  private _retractCore(key: string, candidateSurvivors: Set<string> | null): string[] {
    const prevAsserted = this.assertedCounts.get(key) ?? 0;
    if (prevAsserted <= 0) {
      return [];
    }

    if (prevAsserted === 1) {
      this.assertedCounts.delete(key);
    } else {
      this.assertedCounts.set(key, prevAsserted - 1);
    }

    if (this.getCount(key) > 0) {
      if (candidateSurvivors !== null && prevAsserted === 1) {
        candidateSurvivors.add(key);
      }
      return [];
    }

    const zeroSupportFacts: string[] = [key];
    const visitedZero = new Set<string>([key]);
    const queue: string[] = [key];
    let head = 0;

    while (head < queue.length) {
      const deadKey = queue[head++];
      if (deadKey === undefined) continue;

      const edgeKeys = this.edgesBySupport.get(deadKey);
      if (!edgeKeys) continue;

      for (const edgeKey of Array.from(edgeKeys)) {
        const derivedKey = this._removeEdge(edgeKey);
        if (derivedKey === null) continue;

        if (this.getCount(derivedKey) === 0 && !visitedZero.has(derivedKey)) {
          visitedZero.add(derivedKey);
          zeroSupportFacts.push(derivedKey);
          queue.push(derivedKey);
          candidateSurvivors?.delete(derivedKey);
        } else if (
          candidateSurvivors !== null &&
          !visitedZero.has(derivedKey) &&
          (this.assertedCounts.get(derivedKey) ?? 0) === 0 &&
          (this.derivedCounts.get(derivedKey) ?? 0) > 0
        ) {
          candidateSurvivors.add(derivedKey);
        }
      }
    }

    return zeroSupportFacts;
  }

  private _removeEdge(edgeKey: string): string | null {
    const details = this.edgeDetails.get(edgeKey);
    if (!details) return null;

    this.edgeDetails.delete(edgeKey);
    this.recordedEdges.delete(edgeKey);

    for (const sup of details.supportKeys) {
      const supEdges = this.edgesBySupport.get(sup);
      if (supEdges) {
        supEdges.delete(edgeKey);
        if (supEdges.size === 0) {
          this.edgesBySupport.delete(sup);
        }
      }

      let stillSupportsTarget = false;
      if (supEdges && supEdges.size > 0) {
        for (const remEdgeKey of supEdges) {
          const remDet = this.edgeDetails.get(remEdgeKey);
          if (remDet && remDet.derivedKey === details.derivedKey) {
            stillSupportsTarget = true;
            break;
          }
        }
      }

      if (!stillSupportsTarget) {
        const depSet = this.dependents.get(sup);
        if (depSet) {
          depSet.delete(details.derivedKey);
          if (depSet.size === 0) {
            this.dependents.delete(sup);
          }
        }

        const targetSups = this.supports.get(details.derivedKey);
        if (targetSups) {
          targetSups.delete(sup);
          if (targetSups.size === 0) {
            this.supports.delete(details.derivedKey);
          }
        }
      }
    }

    const prevDerived = this.derivedCounts.get(details.derivedKey) ?? 0;
    if (prevDerived <= 1) {
      this.derivedCounts.delete(details.derivedKey);
    } else {
      this.derivedCounts.set(details.derivedKey, prevDerived - 1);
    }

    return details.derivedKey;
  }

  private _pruneUngroundedCandidates(initialCandidates: ReadonlySet<string>): string[] {
    const worklist = Array.from(initialCandidates);
    const pruned: string[] = [];
    const checkedGrounded = new Set<string>();
    const totalDead = new Set<string>();

    let wHead = 0;
    while (wHead < worklist.length) {
      const cand = worklist[wHead++];
      if (cand === undefined) continue;
      if (totalDead.has(cand) || checkedGrounded.has(cand)) continue;
      if (this.getCount(cand) === 0 || (this.assertedCounts.get(cand) ?? 0) > 0) continue;

      const backwardNodes = new Set<string>([cand]);
      const bQueue: string[] = [cand];
      let bHead = 0;
      while (bHead < bQueue.length) {
        const cur = bQueue[bHead++];
        if (cur === undefined) continue;
        if ((this.assertedCounts.get(cur) ?? 0) > 0) continue;
        const sups = this.supports.get(cur);
        if (!sups) continue;
        for (const s of sups) {
          if (!backwardNodes.has(s)) {
            backwardNodes.add(s);
            bQueue.push(s);
          }
        }
      }

      const grounded = new Set<string>();
      const gQueue: string[] = [];
      for (const n of backwardNodes) {
        if ((this.assertedCounts.get(n) ?? 0) > 0) {
          grounded.add(n);
          gQueue.push(n);
        }
      }

      const relevantEdges = new Set<string>();
      for (const n of backwardNodes) {
        const eSet = this.edgesBySupport.get(n);
        if (!eSet) continue;
        for (const eKey of eSet) {
          const det = this.edgeDetails.get(eKey);
          if (det && backwardNodes.has(det.derivedKey)) {
            relevantEdges.add(eKey);
          }
        }
      }

      const remainingSup = new Map<string, number>();
      const edgesWaitingOn = new Map<string, string[]>();
      for (const eKey of relevantEdges) {
        const det = this.edgeDetails.get(eKey);
        if (!det) continue;
        let missing = 0;
        for (const s of det.supportKeys) {
          if (!grounded.has(s)) {
            missing++;
            let waiters = edgesWaitingOn.get(s);
            if (!waiters) {
              waiters = [];
              edgesWaitingOn.set(s, waiters);
            }
            waiters.push(eKey);
          }
        }
        if (missing === 0) {
          if (!grounded.has(det.derivedKey)) {
            grounded.add(det.derivedKey);
            gQueue.push(det.derivedKey);
          }
        } else {
          remainingSup.set(eKey, missing);
        }
      }

      let gHead = 0;
      while (gHead < gQueue.length) {
        const gNode = gQueue[gHead++];
        if (gNode === undefined) continue;
        const waiters = edgesWaitingOn.get(gNode);
        if (!waiters) continue;
        for (const eKey of waiters) {
          const prevRem = remainingSup.get(eKey);
          if (prevRem === undefined || prevRem <= 0) continue;
          const nextRem = prevRem - 1;
          remainingSup.set(eKey, nextRem);
          if (nextRem === 0) {
            const det = this.edgeDetails.get(eKey);
            if (det && !grounded.has(det.derivedKey)) {
              grounded.add(det.derivedKey);
              gQueue.push(det.derivedKey);
            }
          }
        }
      }

      if (grounded.has(cand)) {
        for (const g of grounded) {
          checkedGrounded.add(g);
        }
        continue;
      }

      const deadQueue: string[] = [];
      for (const u of backwardNodes) {
        if (!grounded.has(u) && !totalDead.has(u)) {
          totalDead.add(u);
          pruned.push(u);
          deadQueue.push(u);
        }
      }

      let dHead = 0;
      while (dHead < deadQueue.length) {
        const deadKey = deadQueue[dHead++];
        if (deadKey === undefined) continue;
        const edgeKeys = this.edgesBySupport.get(deadKey);
        if (!edgeKeys) continue;

        for (const edgeKey of Array.from(edgeKeys)) {
          const derivedKey = this._removeEdge(edgeKey);
          if (derivedKey === null) continue;
          if (this.getCount(derivedKey) === 0 && !totalDead.has(derivedKey)) {
            totalDead.add(derivedKey);
            pruned.push(derivedKey);
            deadQueue.push(derivedKey);
          } else if (
            !totalDead.has(derivedKey) &&
            !checkedGrounded.has(derivedKey) &&
            (this.assertedCounts.get(derivedKey) ?? 0) === 0 &&
            (this.derivedCounts.get(derivedKey) ?? 0) > 0
          ) {
            worklist.push(derivedKey);
          }
        }
      }
    }

    return pruned;
  }
}
