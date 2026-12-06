// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Chemical Mechanism Reduction & Sparse Kinetics Jacobian.
 *
 * Implements:
 *   1. DRGEP (Directed Relation Graph with Error Propagation) skeletal mechanism reduction
 *   2. Analytical Sparse COO/CSR Jacobian d(dc/dt)/dc for mass-action reaction networks
 */

export interface DrgepReactionSpec {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly reactants: Readonly<Record<string, number>>;
  readonly products: Readonly<Record<string, number>>;
  /** Net (or forward) reaction rate(s) across one or more thermochemical sample states. */
  readonly rate?: number | readonly number[] | undefined;
  /** Optional reverse reaction rate(s) when reversible. */
  readonly reverseRate?: number | readonly number[] | undefined;
  /** Optional forward rate constant (used with `sampleConcentrations` or as fallback weight). */
  readonly rateConstant?: number | undefined;
  /** Optional reverse rate constant (used when `sampleConcentrations` is supplied). */
  readonly reverseRateConstant?: number | undefined;
}

export interface DrgepOptions {
  /** Optional sampled species concentration states used when reaction `rate` is omitted. */
  readonly sampleConcentrations?: readonly (readonly number[] | Readonly<Record<string, number>>)[] | undefined;
}

export interface DrgepReductionResult {
  /** Species retained in the skeletal mechanism (order preserved from `speciesNames`). */
  readonly keptSpecies: string[];
  /** Zero-based indices of retained reactions whose participating species are all kept. */
  readonly keptReactions: number[];
  /** Overall DRGEP interaction coefficient R(S) in [0, 1] per species. */
  readonly interactionCoefficients: Record<string, number>;
  /** Fraction of species eliminated: 1 - keptSpecies.length / speciesNames.length. */
  readonly reductionRatio: number;
}

/**
 * Performs Directed Relation Graph with Error Propagation (DRGEP) mechanism reduction
 * (Pepiot-Desjardins & Pitsch, 2008).
 *
 * Computes direct interaction coefficients r_AB across all sample states, solves the
 * maximum-product path propagation from `targetSpecies`, and prunes species/reactions
 * below `threshold`.
 */
export function reduceMechanismDrgep(
  reactions: readonly DrgepReactionSpec[],
  speciesNames: readonly string[],
  targetSpecies: readonly string[],
  threshold: number,
  opts?: DrgepOptions,
): DrgepReductionResult {
  const nSpec = speciesNames.length;
  if (nSpec === 0) throw new Error("speciesNames must not be empty.");
  if (targetSpecies.length === 0) throw new Error("targetSpecies must not be empty.");
  if (threshold < 0 || threshold > 1) {
    throw new Error(`DRGEP threshold (${threshold}) must lie in [0, 1].`);
  }

  const specIdx = new Map<string, number>();
  for (let i = 0; i < nSpec; i++) specIdx.set(speciesNames[i]!, i);

  for (const t of targetSpecies) {
    if (!specIdx.has(t)) {
      throw new Error(`Target species '${t}' not found in speciesNames.`);
    }
  }

  // Determine number of sample states
  let numStates = opts?.sampleConcentrations?.length ?? 0;
  for (const rxn of reactions) {
    if (Array.isArray(rxn.rate)) numStates = Math.max(numStates, rxn.rate.length);
    if (Array.isArray(rxn.reverseRate)) numStates = Math.max(numStates, rxn.reverseRate.length);
  }
  if (numStates === 0) numStates = 1;

  // Pre-parse reaction stoichiometry and participation
  const parsedRxns = reactions.map((rxn) => {
    const netNu = new Map<number, number>();
    const reactNu = new Map<number, number>();
    const prodNu = new Map<number, number>();
    const participants = new Set<number>();

    for (const [sp, coeff] of Object.entries(rxn.reactants)) {
      if (coeff === 0) continue;
      const idx = specIdx.get(sp);
      if (idx === undefined) continue;
      reactNu.set(idx, (reactNu.get(idx) ?? 0) + coeff);
      netNu.set(idx, (netNu.get(idx) ?? 0) - coeff);
      participants.add(idx);
    }
    for (const [sp, coeff] of Object.entries(rxn.products)) {
      if (coeff === 0) continue;
      const idx = specIdx.get(sp);
      if (idx === undefined) continue;
      prodNu.set(idx, (prodNu.get(idx) ?? 0) + coeff);
      netNu.set(idx, (netNu.get(idx) ?? 0) + coeff);
      participants.add(idx);
    }
    return {
      rxn,
      netNu,
      reactNu,
      prodNu,
      participants: Array.from(participants),
    };
  });

  // Direct interaction matrix r_AB = max_state |sum_i nu_{A,i} * omega_i * delta_{B,i}| / max(P_A, C_A)
  const rDirect: Float64Array[] = Array.from({ length: nSpec }, () => new Float64Array(nSpec));

  const getConc = (sample: readonly number[] | Readonly<Record<string, number>> | undefined, idx: number): number => {
    if (!sample) return 1.0;
    if (Array.isArray(sample)) return Math.max(0, (sample as readonly number[])[idx] ?? 0);
    return Math.max(0, (sample as Readonly<Record<string, number>>)[speciesNames[idx]!] ?? 0);
  };

  for (let s = 0; s < numStates; s++) {
    const sample = opts?.sampleConcentrations?.[s];
    const prodA = new Float64Array(nSpec);
    const consA = new Float64Array(nSpec);
    // num[A * nSpec + B] accumulates signed contribution nu_{A,i} * omega_i for reactions involving B
    const numAB = new Float64Array(nSpec * nSpec);

    for (let r = 0; r < parsedRxns.length; r++) {
      const pr = parsedRxns[r]!;
      const rxn = pr.rxn;
      let omega = 0;

      if (rxn.rate !== undefined) {
        const fwd = Array.isArray(rxn.rate) ? (rxn.rate[s] ?? rxn.rate[0] ?? 0) : (rxn.rate as number);
        const rev =
          rxn.reverseRate !== undefined
            ? Array.isArray(rxn.reverseRate)
              ? (rxn.reverseRate[s] ?? rxn.reverseRate[0] ?? 0)
              : (rxn.reverseRate as number)
            : 0;
        omega = fwd - rev;
      } else if (sample !== undefined) {
        const kf = rxn.rateConstant ?? 1.0;
        let rFwd = kf;
        for (const [idx, order] of pr.reactNu.entries()) {
          const c = getConc(sample, idx);
          rFwd *= order === 1 ? c : Math.pow(c, order);
        }
        let rRev = 0;
        if (rxn.reverseRateConstant !== undefined && rxn.reverseRateConstant > 0) {
          rRev = rxn.reverseRateConstant;
          for (const [idx, order] of pr.prodNu.entries()) {
            const c = getConc(sample, idx);
            rRev *= order === 1 ? c : Math.pow(c, order);
          }
        }
        omega = rFwd - rRev;
      } else {
        omega = rxn.rateConstant ?? 1.0;
      }

      if (Math.abs(omega) <= 1e-30) continue;

      for (const [a, nuA] of pr.netNu.entries()) {
        const term = nuA * omega;
        if (term > 0) prodA[a] = prodA[a]! + term;
        else consA[a] = consA[a]! - term;

        for (const b of pr.participants) {
          numAB[a * nSpec + b] = numAB[a * nSpec + b]! + term;
        }
      }
    }

    for (let a = 0; a < nSpec; a++) {
      const denom = Math.max(prodA[a]!, consA[a]!);
      if (denom <= 1e-30) continue;
      for (let b = 0; b < nSpec; b++) {
        if (a === b) continue;
        const val = Math.min(1.0, Math.abs(numAB[a * nSpec + b]!) / denom);
        if (val > rDirect[a]![b]!) {
          rDirect[a]![b] = val;
        }
      }
    }
  }

  // Dijkstra maximum-product propagation from each target species
  const maxInteraction = new Float64Array(nSpec);
  for (const target of targetSpecies) {
    const tIdx = specIdx.get(target)!;
    const dist = new Float64Array(nSpec);
    const visited = new Uint8Array(nSpec);
    dist[tIdx] = 1.0;

    for (let step = 0; step < nSpec; step++) {
      let u = -1;
      let best = -1;
      for (let i = 0; i < nSpec; i++) {
        if (!visited[i] && dist[i]! > best) {
          best = dist[i]!;
          u = i;
        }
      }
      if (u < 0 || best <= 0) break;
      visited[u] = 1;

      const row = rDirect[u]!;
      for (let v = 0; v < nSpec; v++) {
        if (visited[v]) continue;
        const cand = best * row[v]!;
        if (cand > dist[v]!) {
          dist[v] = cand;
        }
      }
    }

    for (let i = 0; i < nSpec; i++) {
      if (dist[i]! > maxInteraction[i]!) maxInteraction[i] = dist[i]!;
    }
  }

  const keptSpecies: string[] = [];
  const keptSet = new Set<number>();
  const interactionCoefficients: Record<string, number> = {};

  for (let i = 0; i < nSpec; i++) {
    const name = speciesNames[i]!;
    const coeff = maxInteraction[i]!;
    interactionCoefficients[name] = coeff;
    if (coeff >= threshold) {
      keptSpecies.push(name);
      keptSet.add(i);
    }
  }

  const keptReactions: number[] = [];
  for (let r = 0; r < parsedRxns.length; r++) {
    const parts = parsedRxns[r]!.participants;
    if (parts.length > 0 && parts.every((idx) => keptSet.has(idx))) {
      keptReactions.push(r);
    }
  }

  return {
    keptSpecies,
    keptReactions,
    interactionCoefficients,
    reductionRatio: nSpec > 0 ? 1 - keptSpecies.length / nSpec : 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Analytical Sparse COO/CSR Jacobian for Mass-Action Chemical Kinetics
// ─────────────────────────────────────────────────────────────────────────────

export interface KineticsReactionSpec {
  readonly reactants: Readonly<Record<string, number>>;
  readonly products: Readonly<Record<string, number>>;
  /** Optional reverse rate constant for reversible mass-action kinetics. */
  readonly reverseRateConstant?: number | undefined;
}

export interface SparseCooEntry {
  readonly row: number;
  readonly col: number;
  readonly value: number;
}

export interface SparseKineticsJacobianResult {
  readonly numSpecies: number;
  readonly speciesNames: string[];
  /** CSR row pointer array of length numSpecies + 1. */
  readonly rowPtr: Int32Array;
  /** CSR sorted column index array of length nnz. */
  readonly colIdx: Int32Array;
  /** CSR non-zero Jacobian entries of length nnz. */
  readonly values: Float64Array;
  /** Coordinate (COO) entries sorted by (row, col). */
  readonly coo: SparseCooEntry[];
  /** Number of non-zero Jacobian entries. */
  readonly nnz: number;
  /** Reaction rates evaluated at the given concentrations. */
  readonly rates: Float64Array;
  /** Species time derivatives dc/dt = N * rates. */
  readonly dcdt: Float64Array;
}

export interface SparseJacobianOptions {
  /** Explicit ordered species names matching positional `concentrations`. */
  readonly speciesNames?: readonly string[] | undefined;
  /** Threshold below which entries are treated as structurally zero (default: 0). */
  readonly dropTolerance?: number | undefined;
}

function resolveSpeciesOrder(
  reactions: readonly KineticsReactionSpec[],
  concentrations: readonly number[] | Float64Array | Readonly<Record<string, number>>,
  explicitNames?: readonly string[],
): { speciesNames: string[]; cVec: Float64Array } {
  if (explicitNames) {
    const names = [...explicitNames];
    const cVec = new Float64Array(names.length);
    if (Array.isArray(concentrations) || concentrations instanceof Float64Array) {
      if (concentrations.length !== names.length) {
        throw new Error(`concentrations length (${concentrations.length}) must match speciesNames (${names.length}).`);
      }
      for (let i = 0; i < names.length; i++) cVec[i] = Math.max(0, concentrations[i]!);
    } else {
      const rec = concentrations as Readonly<Record<string, number>>;
      for (let i = 0; i < names.length; i++) cVec[i] = Math.max(0, rec[names[i]!] ?? 0);
    }
    return { speciesNames: names, cVec };
  }

  if (!Array.isArray(concentrations) && !(concentrations instanceof Float64Array)) {
    const rec = concentrations as Readonly<Record<string, number>>;
    const names = Object.keys(rec);
    const cVec = new Float64Array(names.length);
    for (let i = 0; i < names.length; i++) cVec[i] = Math.max(0, rec[names[i]!] ?? 0);
    return { speciesNames: names, cVec };
  }

  // Positional concentration vector: collect species in order of first appearance (or numeric indices)
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const rxn of reactions) {
    for (const sp of Object.keys(rxn.reactants)) {
      if (!seen.has(sp)) {
        seen.add(sp);
        ordered.push(sp);
      }
    }
    for (const sp of Object.keys(rxn.products)) {
      if (!seen.has(sp)) {
        seen.add(sp);
        ordered.push(sp);
      }
    }
  }

  const len = concentrations.length;
  const allIntIndices =
    ordered.length > 0 &&
    ordered.every((k) => {
      const n = Number(k);
      return Number.isInteger(n) && n >= 0 && n < len && String(n) === k;
    });

  const names = allIntIndices
    ? Array.from({ length: len }, (_, i) => String(i))
    : ordered.length === len
      ? ordered
      : Array.from({ length: len }, (_, i) => ordered[i] ?? `S${i}`);

  const cVec = new Float64Array(len);
  for (let i = 0; i < len; i++) cVec[i] = Math.max(0, concentrations[i]!);
  return { speciesNames: names, cVec };
}

function evalMassActionPartial(
  k: number,
  stoich: ReadonlyArray<readonly [number, number]>,
  cVec: Float64Array,
  respectIdx: number,
  orderWrtIdx: number,
): number {
  if (orderWrtIdx <= 0) return 0;
  let term = k * orderWrtIdx;
  if (orderWrtIdx !== 1) {
    const cm = cVec[respectIdx]!;
    if (cm === 0 && orderWrtIdx > 1) return 0;
    term *= Math.pow(cm, orderWrtIdx - 1);
  }
  for (let p = 0; p < stoich.length; p++) {
    const [j, ord] = stoich[p]!;
    if (j === respectIdx || ord <= 0) continue;
    const cj = cVec[j]!;
    if (cj === 0) return 0;
    term *= ord === 1 ? cj : Math.pow(cj, ord);
  }
  return term;
}

/**
 * Computes the analytical sparse Jacobian J = d(dc/dt)/dc in both CSR and COO formats
 * for a mass-action chemical kinetics reaction network.
 */
export function computeSparseKineticsJacobian(
  reactions: readonly KineticsReactionSpec[],
  concentrations: readonly number[] | Float64Array | Readonly<Record<string, number>>,
  rateConstants: readonly number[],
  opts?: SparseJacobianOptions,
): SparseKineticsJacobianResult {
  if (reactions.length !== rateConstants.length) {
    throw new Error(
      `reactions length (${reactions.length}) must match rateConstants length (${rateConstants.length}).`,
    );
  }

  const { speciesNames, cVec } = resolveSpeciesOrder(reactions, concentrations, opts?.speciesNames);
  const nSpec = speciesNames.length;
  const specIdx = new Map<string, number>();
  for (let i = 0; i < nSpec; i++) specIdx.set(speciesNames[i]!, i);

  const dropTol = opts?.dropTolerance ?? 0;
  const rates = new Float64Array(reactions.length);
  const dcdt = new Float64Array(nSpec);

  // Sparse row maps: row -> Map<col, val>
  const rowMaps: Array<Map<number, number>> = Array.from({ length: nSpec }, () => new Map());

  const addEntry = (row: number, col: number, delta: number): void => {
    if (delta === 0) return;
    const map = rowMaps[row]!;
    map.set(col, (map.get(col) ?? 0) + delta);
  };

  for (let r = 0; r < reactions.length; r++) {
    const rxn = reactions[r]!;
    const kf = rateConstants[r]!;
    const kr = rxn.reverseRateConstant ?? 0;

    const reactList: Array<[number, number]> = [];
    const prodList: Array<[number, number]> = [];
    const netNu = new Map<number, number>();

    for (const [sp, coeff] of Object.entries(rxn.reactants)) {
      if (coeff <= 0) continue;
      const idx = specIdx.get(sp);
      if (idx === undefined) throw new Error(`Unknown reactant species '${sp}' in reaction ${r}.`);
      reactList.push([idx, coeff]);
      netNu.set(idx, (netNu.get(idx) ?? 0) - coeff);
    }
    for (const [sp, coeff] of Object.entries(rxn.products)) {
      if (coeff <= 0) continue;
      const idx = specIdx.get(sp);
      if (idx === undefined) throw new Error(`Unknown product species '${sp}' in reaction ${r}.`);
      prodList.push([idx, coeff]);
      netNu.set(idx, (netNu.get(idx) ?? 0) + coeff);
    }

    let rFwd = kf;
    for (const [idx, ord] of reactList) {
      const c = cVec[idx]!;
      rFwd *= ord === 1 ? c : Math.pow(c, ord);
    }
    let rRev = 0;
    if (kr !== 0) {
      rRev = kr;
      for (const [idx, ord] of prodList) {
        const c = cVec[idx]!;
        rRev *= ord === 1 ? c : Math.pow(c, ord);
      }
    }

    const netRate = rFwd - rRev;
    rates[r] = netRate;

    for (const [i, nuI] of netNu.entries()) {
      dcdt[i] = dcdt[i]! + nuI * netRate;

      for (const [m, ordM] of reactList) {
        const dFwd = evalMassActionPartial(kf, reactList, cVec, m, ordM);
        addEntry(i, m, nuI * dFwd);
      }
      if (kr !== 0) {
        for (const [m, ordM] of prodList) {
          const dRev = evalMassActionPartial(kr, prodList, cVec, m, ordM);
          addEntry(i, m, -nuI * dRev);
        }
      }
    }
  }

  // Assemble CSR + COO sorted by (row, col)
  const rowPtr = new Int32Array(nSpec + 1);
  const colsTmp: number[] = [];
  const valsTmp: number[] = [];
  const coo: SparseCooEntry[] = [];

  for (let row = 0; row < nSpec; row++) {
    rowPtr[row] = colsTmp.length;
    const entries = Array.from(rowMaps[row]!.entries())
      .filter(([, v]) => Math.abs(v) > dropTol)
      .sort((a, b) => a[0] - b[0]);

    for (const [col, value] of entries) {
      colsTmp.push(col);
      valsTmp.push(value);
      coo.push({ row, col, value });
    }
  }
  rowPtr[nSpec] = colsTmp.length;

  return {
    numSpecies: nSpec,
    speciesNames,
    rowPtr,
    colIdx: Int32Array.from(colsTmp),
    values: Float64Array.from(valsTmp),
    coo,
    nnz: colsTmp.length,
    rates,
    dcdt,
  };
}
