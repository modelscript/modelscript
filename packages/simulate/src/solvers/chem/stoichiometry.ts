// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Chemical Stoichiometry, Conservation & Population Balance Solvers.
 *
 * Implements:
 *   1. Nested Chemical Formula & Ionic Charge Parser
 *   2. Reaction & Reaction-Network Atom/Charge Balance Verification
 *   3. Stoichiometric Matrix Rank, Conserved Moieties (Left Nullspace) & Steady-State Flux Modes (Right Nullspace)
 *   4. Method of Moments (m0..m3) RK4 Integrator for Population Balance Equations (PBE)
 */

export interface ParsedFormula {
  readonly elements: Record<string, number>;
  readonly charge: number;
}

/**
 * Parses a chemical formula (including nested parentheses/brackets, hydrates, and ionic charges)
 * into elemental composition and net integer charge.
 *
 * Examples:
 *   "C6H12O6"    -> { elements: { C: 6, H: 12, O: 6 }, charge: 0 }
 *   "Ca(OH)2"    -> { elements: { Ca: 1, O: 2, H: 2 }, charge: 0 }
 *   "Fe2(SO4)3"  -> { elements: { Fe: 2, S: 3, O: 12 }, charge: 0 }
 *   "SO4^2-"     -> { elements: { S: 1, O: 4 }, charge: -2 }
 *   "H+"         -> { elements: { H: 1 }, charge: 1 }
 */
export function parseChemicalFormula(formula: string): ParsedFormula {
  const trimmed = formula.trim();
  if (!trimmed) throw new Error("Chemical formula must not be empty.");

  // Extract trailing ionic charge notation
  let body = trimmed;
  let charge = 0;

  // Case 1: Explicit caret charge e.g. ^2-, ^2+, ^+, ^-, ^-2, ^+3
  const caretIdx = body.lastIndexOf("^");
  if (caretIdx >= 0) {
    const chargeStr = body.slice(caretIdx + 1).trim();
    body = body.slice(0, caretIdx).trim();
    const m = /^([+-])(\d*)$|^(\d*)([+-])$/.exec(chargeStr);
    if (!m) {
      throw new Error(`Invalid ionic charge notation '^${chargeStr}' in formula '${formula}'.`);
    }
    if (m[1]) {
      const sign = m[1] === "-" ? -1 : 1;
      const mag = m[2] ? Number(m[2]) : 1;
      charge = sign * mag;
    } else {
      const sign = m[4] === "-" ? -1 : 1;
      const mag = m[3] ? Number(m[3]) : 1;
      charge = sign * mag;
    }
  } else {
    // Case 2: Trailing signed digits like Fe+3, SO4-2
    const signedDigits = /([+-])(\d+)$/.exec(body);
    if (signedDigits) {
      const sign = signedDigits[1] === "-" ? -1 : 1;
      charge = sign * Number(signedDigits[2]);
      body = body.slice(0, signedDigits.index).trim();
    } else {
      // Case 3: Trailing repeated + or - signs like H+, SO4--, Fe+++, NH4+
      const trailingSigns = /([+-]+)$/.exec(body);
      if (trailingSigns) {
        const signs = trailingSigns[1]!;
        if (signs.split("").every((c) => c === "+")) {
          charge = signs.length;
        } else if (signs.split("").every((c) => c === "-")) {
          charge = -signs.length;
        } else {
          throw new Error(`Ambiguous trailing charge '${signs}' in formula '${formula}'.`);
        }
        body = body.slice(0, trailingSigns.index).trim();
      }
    }
  }

  const elements: Record<string, number> = {};
  if (!body || body === "e") {
    // Pure electron (e-) or empty charged particle
    return { elements, charge };
  }

  // Split hydrate segments on * or middot (·)
  const segments = body.split(/[*·]/);
  for (const segRaw of segments) {
    let seg = segRaw.trim();
    if (!seg) continue;

    let segMult = 1;
    const leadMatch = /^(\d+(?:\.\d+)?)/.exec(seg);
    if (leadMatch) {
      segMult = Number(leadMatch[1]);
      seg = seg.slice(leadMatch[0].length);
    }

    const stack: Array<Record<string, number>> = [{}];
    let i = 0;
    while (i < seg.length) {
      const ch = seg[i]!;
      if (ch === "(" || ch === "[") {
        stack.push({});
        i++;
      } else if (ch === ")" || ch === "]") {
        if (stack.length <= 1) {
          throw new Error(`Unmatched '${ch}' in formula '${formula}'.`);
        }
        i++;
        let mult = 1;
        const numMatch = /^(\d+(?:\.\d+)?)/.exec(seg.slice(i));
        if (numMatch) {
          mult = Number(numMatch[1]);
          i += numMatch[0].length;
        }
        const group = stack.pop()!;
        const top = stack[stack.length - 1]!;
        for (const [el, cnt] of Object.entries(group)) {
          top[el] = (top[el] ?? 0) + cnt * mult;
        }
      } else if (ch >= "A" && ch <= "Z") {
        let j = i + 1;
        while (j < seg.length && seg[j]! >= "a" && seg[j]! <= "z") j++;
        const elem = seg.slice(i, j);
        i = j;
        let mult = 1;
        const numMatch = /^(\d+(?:\.\d+)?)/.exec(seg.slice(i));
        if (numMatch) {
          mult = Number(numMatch[1]);
          i += numMatch[0].length;
        }
        const top = stack[stack.length - 1]!;
        top[elem] = (top[elem] ?? 0) + mult;
      } else if (ch === " ") {
        i++;
      } else {
        throw new Error(`Unexpected token '${ch}' in formula '${formula}'.`);
      }
    }

    if (stack.length !== 1) {
      throw new Error(`Unclosed group '(' or '[' in formula '${formula}'.`);
    }
    const segCounts = stack[0]!;
    for (const [el, cnt] of Object.entries(segCounts)) {
      elements[el] = (elements[el] ?? 0) + cnt * segMult;
    }
  }

  return { elements, charge };
}

export interface ReactionBalanceResult {
  readonly name?: string | undefined;
  readonly balanced: boolean;
  readonly elementImbalance: Record<string, number>;
  readonly chargeImbalance: number;
  readonly reactantElements: Record<string, number>;
  readonly productElements: Record<string, number>;
  readonly reactantCharge: number;
  readonly productCharge: number;
  readonly diagnostics: string[];
}

function accumulateSide(
  side: Readonly<Record<string, number>>,
  formulas?: Readonly<Record<string, string>>,
): { elements: Record<string, number>; charge: number } {
  const elements: Record<string, number> = {};
  let charge = 0;
  for (const [species, coeff] of Object.entries(side)) {
    if (coeff === 0) continue;
    const formula = formulas?.[species] ?? species;
    const parsed = parseChemicalFormula(formula);
    for (const [el, count] of Object.entries(parsed.elements)) {
      elements[el] = (elements[el] ?? 0) + coeff * count;
    }
    charge += coeff * parsed.charge;
  }
  return { elements, charge };
}

/**
 * Verifies atom-by-atom mass conservation and net charge conservation for a single reaction.
 */
export function verifyReactionBalance(
  reactants: Readonly<Record<string, number>>,
  products: Readonly<Record<string, number>>,
  formulas?: Readonly<Record<string, string>>,
  name?: string,
  tolerance = 1e-9,
): ReactionBalanceResult {
  const rSide = accumulateSide(reactants, formulas);
  const pSide = accumulateSide(products, formulas);

  const allElems = new Set([...Object.keys(rSide.elements), ...Object.keys(pSide.elements)]);
  const elementImbalance: Record<string, number> = {};
  const diagnostics: string[] = [];

  for (const el of Array.from(allElems).sort()) {
    const rCnt = rSide.elements[el] ?? 0;
    const pCnt = pSide.elements[el] ?? 0;
    const diff = pCnt - rCnt;
    if (Math.abs(diff) > tolerance) {
      elementImbalance[el] = diff;
      diagnostics.push(
        `Element '${el}' imbalanced: reactants=${rCnt}, products=${pCnt} (diff=${diff > 0 ? "+" : ""}${diff}).`,
      );
    }
  }

  const chargeImbalance = pSide.charge - rSide.charge;
  if (Math.abs(chargeImbalance) > tolerance) {
    diagnostics.push(
      `Net charge imbalanced: reactants=${rSide.charge}, products=${pSide.charge} (diff=${chargeImbalance > 0 ? "+" : ""}${chargeImbalance}).`,
    );
  }

  return {
    name,
    balanced: Object.keys(elementImbalance).length === 0 && Math.abs(chargeImbalance) <= tolerance,
    elementImbalance,
    chargeImbalance,
    reactantElements: rSide.elements,
    productElements: pSide.elements,
    reactantCharge: rSide.charge,
    productCharge: pSide.charge,
    diagnostics,
  };
}

export interface NetworkReactionSpec {
  readonly name?: string | undefined;
  readonly reactants: Readonly<Record<string, number>>;
  readonly products: Readonly<Record<string, number>>;
}

export interface NetworkBalanceResult {
  readonly balanced: boolean;
  readonly results: ReactionBalanceResult[];
  readonly imbalancedIndices: number[];
  readonly diagnostics: string[];
}

/**
 * Verifies atom and charge conservation across an entire reaction network.
 */
export function verifyNetworkBalances(
  reactions: readonly NetworkReactionSpec[],
  formulas?: Readonly<Record<string, string>>,
  tolerance = 1e-9,
): NetworkBalanceResult {
  const results: ReactionBalanceResult[] = [];
  const imbalancedIndices: number[] = [];
  const diagnostics: string[] = [];

  for (let i = 0; i < reactions.length; i++) {
    const rxn = reactions[i]!;
    const res = verifyReactionBalance(rxn.reactants, rxn.products, formulas, rxn.name, tolerance);
    results.push(res);
    if (!res.balanced) {
      imbalancedIndices.push(i);
      const label = rxn.name ?? `reaction[${i}]`;
      for (const d of res.diagnostics) {
        diagnostics.push(`[${label}] ${d}`);
      }
    }
  }

  return {
    balanced: imbalancedIndices.length === 0,
    results,
    imbalancedIndices,
    diagnostics,
  };
}

export interface StoichiometryAnalysisResult {
  readonly numSpecies: number;
  readonly numReactions: number;
  readonly rank: number;
  /** Basis vectors w for the left nullspace (w^T * N = 0), representing conserved moieties. */
  readonly conservedMoieties: number[][];
  /** Basis vectors v for the right nullspace (N * v = 0), representing steady-state flux modes. */
  readonly steadyStateFluxModes: number[][];
}

function rrefAndRightNullspace(
  matrix: readonly (readonly number[])[],
  tol = 1e-10,
): { rank: number; pivotCols: number[]; nullspace: number[][] } {
  const m = matrix.length;
  const n = m > 0 ? matrix[0]!.length : 0;
  if (m === 0 || n === 0) {
    const nullspace: number[][] = [];
    for (let j = 0; j < n; j++) {
      const v = new Array<number>(n).fill(0);
      v[j] = 1;
      nullspace.push(v);
    }
    return { rank: 0, pivotCols: [], nullspace };
  }

  const R: number[][] = matrix.map((row) => {
    if (row.length !== n) throw new Error("All rows in stoichiometric matrix must have equal length.");
    return [...row];
  });

  const pivotCols: number[] = [];
  let pivotRow = 0;

  for (let col = 0; col < n && pivotRow < m; col++) {
    let bestRow = pivotRow;
    let bestVal = Math.abs(R[pivotRow]![col]!);
    for (let r = pivotRow + 1; r < m; r++) {
      const val = Math.abs(R[r]![col]!);
      if (val > bestVal) {
        bestVal = val;
        bestRow = r;
      }
    }
    if (bestVal <= tol) continue;

    if (bestRow !== pivotRow) {
      const tmp = R[pivotRow]!;
      R[pivotRow] = R[bestRow]!;
      R[bestRow] = tmp;
    }

    const diag = R[pivotRow]![col]!;
    for (let j = col; j < n; j++) {
      R[pivotRow]![j] = R[pivotRow]![j]! / diag;
    }
    R[pivotRow]![col] = 1;

    for (let r = 0; r < m; r++) {
      if (r === pivotRow) continue;
      const factor = R[r]![col]!;
      if (Math.abs(factor) <= tol) continue;
      for (let j = col; j < n; j++) {
        const next = R[r]![j]! - factor * R[pivotRow]![j]!;
        R[r]![j] = Math.abs(next) <= tol ? 0 : next;
      }
      R[r]![col] = 0;
    }

    pivotCols.push(col);
    pivotRow++;
  }

  const pivotSet = new Set(pivotCols);
  const nullspace: number[][] = [];
  for (let freeCol = 0; freeCol < n; freeCol++) {
    if (pivotSet.has(freeCol)) continue;
    const vec = new Array<number>(n).fill(0);
    vec[freeCol] = 1;
    for (let i = 0; i < pivotCols.length; i++) {
      const pCol = pivotCols[i]!;
      const val = -R[i]![freeCol]!;
      vec[pCol] = Math.abs(val) <= tol ? 0 : val;
    }
    nullspace.push(vec);
  }

  return { rank: pivotCols.length, pivotCols, nullspace };
}

/**
 * Analyzes a species-by-reactions stoichiometric matrix N (m x r):
 *   - Matrix rank via Gauss-Jordan RREF
 *   - Conserved moieties (left nullspace: w^T * N = 0)
 *   - Steady-state flux modes (right nullspace: N * v = 0)
 */
export function analyzeStoichiometry(N: readonly (readonly number[])[]): StoichiometryAnalysisResult {
  const numSpecies = N.length;
  const numReactions = numSpecies > 0 ? N[0]!.length : 0;

  const right = rrefAndRightNullspace(N);

  // Transpose N (numReactions x numSpecies) to find left nullspace of N
  const Nt: number[][] = Array.from({ length: numReactions }, (_, j) =>
    Array.from({ length: numSpecies }, (__, i) => N[i]![j]!),
  );
  const left = rrefAndRightNullspace(Nt);

  return {
    numSpecies,
    numReactions,
    rank: right.rank,
    conservedMoieties: left.nullspace,
    steadyStateFluxModes: right.nullspace,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Population Balance Equation (PBE) Method of Moments RK4 Integrator
// ─────────────────────────────────────────────────────────────────────────────

export type PbeMomentsTuple = [number, number, number, number];

export interface PbeMomentParams {
  /** Initial moments [m0, m1, m2, m3] (default: [0, 0, 0, 0]). */
  readonly initialMoments?: readonly [number, number, number, number] | undefined;
  /** Initial solute concentration c0 (for supersaturation-coupled crystallization). */
  readonly c0?: number | undefined;
  /** Saturation concentration cSat. */
  readonly cSat?: number | undefined;
  /** Supersaturation S (constant or function of (t, moments)). Ignored when c0 & cSat are given. */
  readonly S?: number | ((t: number, moments: readonly [number, number, number, number]) => number) | undefined;
  /** Supersaturation formula when c0 & cSat are given (default: "relative" = (c - cSat)/cSat). */
  readonly supersaturationMode?: "relative" | "ratio" | "difference" | undefined;
  /** Nucleation rate B(S) (#/(m^3*s)), or power law kb * max(0, S)^b. */
  readonly nucleationRate?:
    number | ((S: number, moments: readonly [number, number, number, number], t: number) => number) | undefined;
  readonly kb?: number | undefined;
  readonly b?: number | undefined;
  /** Linear growth rate G(S) (m/s), or power law kg * max(0, S)^g. */
  readonly growthRate?:
    number | ((S: number, moments: readonly [number, number, number, number], t: number) => number) | undefined;
  readonly kg?: number | undefined;
  readonly g?: number | undefined;
  /** Nucleation crystal/cell size L0 (default: 0). */
  readonly L0?: number | undefined;
  /** Shape factor kv (default: Math.PI / 6). */
  readonly kv?: number | undefined;
  /** Crystal/solid density rhoC; when provided with c0 & cSat, tracks solute depletion dc/dt = -rhoC*kv*dm3/dt. */
  readonly rhoC?: number | undefined;
  /** Washout / dilution rate D (1/s, default: 0). */
  readonly dilutionRate?: number | undefined;
}

export interface PbeMomentsResult {
  readonly times: number[];
  readonly m0: number[];
  readonly m1: number[];
  readonly m2: number[];
  readonly m3: number[];
  readonly moments: PbeMomentsTuple[];
  /** Number-averaged mean size L10 = m1 / m0. */
  readonly meanSize: number[];
  /** Sauter mean diameter L32 = m3 / m2. */
  readonly sauterMeanSize: number[];
  /** Solute concentration trajectory (if c0 was supplied). */
  readonly concentration?: number[] | undefined;
  readonly finalMoments: PbeMomentsTuple;
}

/**
 * Integrates the Population Balance Equation (PBE) Method of Moments (m0..m3)
 * using 4th-order Runge-Kutta (RK4):
 *   dm0/dt = B(S) - D * m0
 *   dm_k/dt = k * G(S) * m_{k-1} + B(S) * L0^k - D * m_k   (k = 1, 2, 3)
 * optionally coupled with solute mass balance dc/dt = -rhoC * kv * (3 * G(S) * m2 + B(S) * L0^3).
 */
export function solvePbeMoments(params: PbeMomentParams, tEnd: number, dt: number): PbeMomentsResult {
  if (tEnd < 0 || dt <= 0) {
    throw new Error("tEnd must be non-negative and dt must be positive.");
  }

  const initM = params.initialMoments ?? [0, 0, 0, 0];
  const hasSolute = params.c0 !== undefined;
  const cSat = params.cSat ?? 0;
  const L0 = params.L0 ?? 0;
  const kv = params.kv ?? Math.PI / 6;
  const rhoC = params.rhoC ?? 0;
  const D = params.dilutionRate ?? 0;
  const ssMode = params.supersaturationMode ?? "relative";

  const evalS = (t: number, m: PbeMomentsTuple, c: number): number => {
    if (hasSolute) {
      if (ssMode === "ratio") return cSat > 0 ? c / cSat : 0;
      if (ssMode === "difference") return c - cSat;
      return cSat > 0 ? (c - cSat) / cSat : Math.max(0, c);
    }
    if (typeof params.S === "function") return params.S(t, m);
    return params.S ?? 1.0;
  };

  const evalB = (S: number, m: PbeMomentsTuple, t: number): number => {
    if (typeof params.nucleationRate === "function") return Math.max(0, params.nucleationRate(S, m, t));
    if (typeof params.nucleationRate === "number") return Math.max(0, params.nucleationRate);
    const kb = params.kb ?? 0;
    const b = params.b ?? 1;
    return S > 0 ? kb * Math.pow(S, b) : 0;
  };

  const evalG = (S: number, m: PbeMomentsTuple, t: number): number => {
    if (typeof params.growthRate === "function") return params.growthRate(S, m, t);
    if (typeof params.growthRate === "number") return params.growthRate;
    const kg = params.kg ?? 0;
    const g = params.g ?? 1;
    return S > 0 ? kg * Math.pow(S, g) : 0;
  };

  // State y = [m0, m1, m2, m3, c]
  const deriv = (
    t: number,
    y: readonly [number, number, number, number, number],
  ): [number, number, number, number, number] => {
    const m: PbeMomentsTuple = [Math.max(0, y[0]), Math.max(0, y[1]), Math.max(0, y[2]), Math.max(0, y[3])];
    const c = y[4];
    const S = evalS(t, m, c);
    const B = evalB(S, m, t);
    const G = evalG(S, m, t);

    const dm0 = B - D * m[0];
    const dm1 = 1 * G * m[0] + B * L0 - D * m[1];
    const dm2 = 2 * G * m[1] + B * L0 * L0 - D * m[2];
    const dm3 = 3 * G * m[2] + B * L0 * L0 * L0 - D * m[3];
    const dc = hasSolute && rhoC > 0 ? -rhoC * kv * (3 * G * m[2] + B * L0 * L0 * L0) : 0;

    return [dm0, dm1, dm2, dm3, dc];
  };

  let y: [number, number, number, number, number] = [initM[0], initM[1], initM[2], initM[3], params.c0 ?? 0];
  let t = 0;

  const times: number[] = [0];
  const m0Arr: number[] = [y[0]];
  const m1Arr: number[] = [y[1]];
  const m2Arr: number[] = [y[2]];
  const m3Arr: number[] = [y[3]];
  const moments: PbeMomentsTuple[] = [[y[0], y[1], y[2], y[3]]];
  const meanSize: number[] = [y[0] > 1e-30 ? y[1] / y[0] : 0];
  const sauterMeanSize: number[] = [y[2] > 1e-30 ? y[3] / y[2] : 0];
  const concArr: number[] | undefined = hasSolute ? [y[4]] : undefined;

  const numSteps = Math.max(0, Math.ceil((tEnd - 1e-12) / dt));
  for (let step = 0; step < numSteps; step++) {
    const h = Math.min(dt, tEnd - t);
    if (h <= 0) break;

    const k1 = deriv(t, y);
    const y2: [number, number, number, number, number] = [
      y[0] + 0.5 * h * k1[0],
      y[1] + 0.5 * h * k1[1],
      y[2] + 0.5 * h * k1[2],
      y[3] + 0.5 * h * k1[3],
      y[4] + 0.5 * h * k1[4],
    ];
    const k2 = deriv(t + 0.5 * h, y2);
    const y3: [number, number, number, number, number] = [
      y[0] + 0.5 * h * k2[0],
      y[1] + 0.5 * h * k2[1],
      y[2] + 0.5 * h * k2[2],
      y[3] + 0.5 * h * k2[3],
      y[4] + 0.5 * h * k2[4],
    ];
    const k3 = deriv(t + 0.5 * h, y3);
    const y4: [number, number, number, number, number] = [
      y[0] + h * k3[0],
      y[1] + h * k3[1],
      y[2] + h * k3[2],
      y[3] + h * k3[3],
      y[4] + h * k3[4],
    ];
    const k4 = deriv(t + h, y4);

    y = [
      Math.max(0, y[0] + (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0])),
      Math.max(0, y[1] + (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1])),
      Math.max(0, y[2] + (h / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2])),
      Math.max(0, y[3] + (h / 6) * (k1[3] + 2 * k2[3] + 2 * k3[3] + k4[3])),
      Math.max(0, y[4] + (h / 6) * (k1[4] + 2 * k2[4] + 2 * k3[4] + k4[4])),
    ];
    t += h;

    times.push(t);
    m0Arr.push(y[0]);
    m1Arr.push(y[1]);
    m2Arr.push(y[2]);
    m3Arr.push(y[3]);
    moments.push([y[0], y[1], y[2], y[3]]);
    meanSize.push(y[0] > 1e-30 ? y[1] / y[0] : 0);
    sauterMeanSize.push(y[2] > 1e-30 ? y[3] / y[2] : 0);
    if (concArr) concArr.push(y[4]);
  }

  return {
    times,
    m0: m0Arr,
    m1: m1Arr,
    m2: m2Arr,
    m3: m3Arr,
    moments,
    meanSize,
    sauterMeanSize,
    ...(concArr ? { concentration: concArr } : {}),
    finalMoments: [y[0], y[1], y[2], y[3]],
  };
}
