// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Quantitative Humanities DAE Models built directly on the WebAssembly `DAEBuilder` arena:
 *   1. `buildCliodynamicsModel` — Turchin-style demographic-structural ODE (`N`, `S`, `E`)
 *   2. `buildHistoricalEpidemicModel` — Historical SIR plague outbreak ODE (`S`, `I`, `R`)
 *   3. `buildLinguisticCompetitionModel` — Abrams-Strogatz language-shift ODE (`x`, `s`, `a`)
 *   4. `summarizeHumanitiesDaeModel` — Inspects variables, parameters, states, and equations
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  FLAG_VAR_STATE,
  VarType,
  Variability,
} from "../dae/wasm_dae.js";

export interface CliodynamicsParams {
  /** Intrinsic population growth rate `r` (default `0.02`). */
  r?: number | undefined;
  /** Carrying capacity `K` (default `1.0`). */
  K?: number | undefined;
  /** Elite extraction / fiscal strain coefficient `alpha` (default `0.05`). */
  alpha?: number | undefined;
  /** Elite recruitment / surplus conversion rate `beta` (default `0.01`). */
  beta?: number | undefined;
  /** Initial population `N` (default `0.5`). */
  N0?: number | undefined;
  /** Initial state fiscal health `S` (default `1.0`). */
  S0?: number | undefined;
  /** Initial elite population `E` (default `0.1`). */
  E0?: number | undefined;
}

export interface HistoricalEpidemicParams {
  /** Transmission rate `beta` (default `0.3`). */
  beta?: number | undefined;
  /** Recovery/removal rate `gamma` (default `0.1`). */
  gamma?: number | undefined;
  /** Total initial population `N0` (default `1000`). */
  N0?: number | undefined;
  /** Initial susceptible count `S` (default `N0 - I0 - R0`). */
  S0?: number | undefined;
  /** Initial infected count `I` (default `1`). */
  I0?: number | undefined;
  /** Initial recovered/removed count `R` (default `0`). */
  R0?: number | undefined;
}

export interface LinguisticCompetitionParams {
  /** Prestige of language A in `[0, 1]` `s` (default `0.65`). */
  s?: number | undefined;
  /** Volatility / status exponent `a` (default `1.31`). */
  a?: number | undefined;
  /** Initial speaker fraction `x` of language A (default `0.5`). */
  x0?: number | undefined;
}

export interface HumanitiesDaeParameterSummary {
  name: string;
  value: number;
}

export interface HumanitiesDaeStateSummary {
  name: string;
  startValue: number;
}

export interface HumanitiesDaeModelSummary {
  name: string;
  variableCount: number;
  equationCount: number;
  parameters: HumanitiesDaeParameterSummary[];
  states: HumanitiesDaeStateSummary[];
}

function addParameter(dae: DAEBuilder, name: string, value: number): number {
  return dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, value, 0);
}

function addState(dae: DAEBuilder, name: string, startValue: number): number {
  return dae.addVariable(name, VarType.Real, Variability.Continuous, Causality.Local, startValue, FLAG_VAR_STATE);
}

/**
 * Builds a Turchin-style demographic-structural cliodynamics ODE model in a `DAEBuilder` arena:
 *   - `der(N) = r * N * (1 - N / K) - alpha * E * N`
 *   - `der(S) = beta * N - alpha * E * S`
 *   - `der(E) = beta * (N / K) * E - alpha * S * E`
 */
export function buildCliodynamicsModel(params: CliodynamicsParams = {}): DAEBuilder {
  const r = params.r ?? 0.02;
  const K = params.K ?? 1.0;
  const alpha = params.alpha ?? 0.05;
  const beta = params.beta ?? 0.01;
  const n0 = params.N0 ?? 0.5;
  const s0 = params.S0 ?? 1.0;
  const e0 = params.E0 ?? 0.1;

  if (K <= 0) {
    throw new RangeError(`Cliodynamics parameter 'K' must be positive; received ${K}.`);
  }

  const dae = new DAEBuilder(undefined, "CliodynamicsModel", "Turchin demographic-structural ODE");

  addState(dae, "N", n0);
  addState(dae, "S", s0);
  addState(dae, "E", e0);

  addParameter(dae, "r", r);
  addParameter(dae, "K", K);
  addParameter(dae, "alpha", alpha);
  addParameter(dae, "beta", beta);

  const nRef = (): number => dae.addNameExpr("N");
  const sRef = (): number => dae.addNameExpr("S");
  const eRef = (): number => dae.addNameExpr("E");
  const rRef = (): number => dae.addNameExpr("r");
  const kRef = (): number => dae.addNameExpr("K");
  const alphaRef = (): number => dae.addNameExpr("alpha");
  const betaRef = (): number => dae.addNameExpr("beta");

  // der(N) = r * N * (1 - N / K) - alpha * E * N
  const oneMinusNOverK = dae.addBinaryExpr(
    BinOp.Sub,
    dae.addRealLiteral(1.0),
    dae.addBinaryExpr(BinOp.Div, nRef(), kRef()),
  );
  const growthTerm = dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Mul, rRef(), nRef()), oneMinusNOverK);
  const eliteDrag = dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Mul, alphaRef(), eRef()), nRef());
  dae.addEquation(EqKind.Simple, dae.addDerExpr(nRef()), dae.addBinaryExpr(BinOp.Sub, growthTerm, eliteDrag));

  // der(S) = beta * N - alpha * E * S
  const taxRevenue = dae.addBinaryExpr(BinOp.Mul, betaRef(), nRef());
  const stateDrain = dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Mul, alphaRef(), eRef()), sRef());
  dae.addEquation(EqKind.Simple, dae.addDerExpr(sRef()), dae.addBinaryExpr(BinOp.Sub, taxRevenue, stateDrain));

  // der(E) = beta * (N / K) * E - alpha * S * E
  const eliteRecruitment = dae.addBinaryExpr(
    BinOp.Mul,
    dae.addBinaryExpr(BinOp.Mul, betaRef(), dae.addBinaryExpr(BinOp.Div, nRef(), kRef())),
    eRef(),
  );
  const fiscalCheck = dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Mul, alphaRef(), sRef()), eRef());
  dae.addEquation(EqKind.Simple, dae.addDerExpr(eRef()), dae.addBinaryExpr(BinOp.Sub, eliteRecruitment, fiscalCheck));

  return dae;
}

/**
 * Builds a historical SIR plague outbreak ODE model in a `DAEBuilder` arena:
 *   - `der(S) = -(beta * S * I) / N0`
 *   - `der(I) = (beta * S * I) / N0 - gamma * I`
 *   - `der(R) = gamma * I`
 */
export function buildHistoricalEpidemicModel(params: HistoricalEpidemicParams = {}): DAEBuilder {
  const beta = params.beta ?? 0.3;
  const gamma = params.gamma ?? 0.1;
  const n0 = params.N0 ?? 1000;
  const i0 = params.I0 ?? 1;
  const r0 = params.R0 ?? 0;
  const s0 = params.S0 ?? Math.max(0, n0 - i0 - r0);

  if (n0 <= 0) {
    throw new RangeError(`Epidemic parameter 'N0' must be positive; received ${n0}.`);
  }

  const dae = new DAEBuilder(undefined, "HistoricalEpidemicModel", "Historical SIR plague outbreak ODE");

  addState(dae, "S", s0);
  addState(dae, "I", i0);
  addState(dae, "R", r0);

  addParameter(dae, "beta", beta);
  addParameter(dae, "gamma", gamma);
  addParameter(dae, "N0", n0);

  const sRef = (): number => dae.addNameExpr("S");
  const iRef = (): number => dae.addNameExpr("I");
  const rRef = (): number => dae.addNameExpr("R");
  const betaRef = (): number => dae.addNameExpr("beta");
  const gammaRef = (): number => dae.addNameExpr("gamma");
  const n0Ref = (): number => dae.addNameExpr("N0");

  const infectionFlux = (): number =>
    dae.addBinaryExpr(
      BinOp.Div,
      dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Mul, betaRef(), sRef()), iRef()),
      n0Ref(),
    );
  const recoveryFlux = (): number => dae.addBinaryExpr(BinOp.Mul, gammaRef(), iRef());

  // der(S) = -(beta * S * I) / N0
  dae.addEquation(EqKind.Simple, dae.addDerExpr(sRef()), dae.addExpression(ExprKind.Negate, 0, infectionFlux()));

  // der(I) = (beta * S * I) / N0 - gamma * I
  dae.addEquation(EqKind.Simple, dae.addDerExpr(iRef()), dae.addBinaryExpr(BinOp.Sub, infectionFlux(), recoveryFlux()));

  // der(R) = gamma * I
  dae.addEquation(EqKind.Simple, dae.addDerExpr(rRef()), recoveryFlux());

  return dae;
}

/**
 * Builds an Abrams-Strogatz language-shift ODE model in a `DAEBuilder` arena:
 *   - `der(x) = (1 - x) * s * (x ^ a) - x * (1 - s) * ((1 - x) ^ a)`
 */
export function buildLinguisticCompetitionModel(params: LinguisticCompetitionParams = {}): DAEBuilder {
  const s = params.s ?? 0.65;
  const a = params.a ?? 1.31;
  const x0 = params.x0 ?? 0.5;

  if (s < 0 || s > 1) {
    throw new RangeError(`Linguistic prestige parameter 's' must be in [0, 1]; received ${s}.`);
  }
  if (x0 < 0 || x0 > 1) {
    throw new RangeError(`Initial speaker fraction 'x0' must be in [0, 1]; received ${x0}.`);
  }

  const dae = new DAEBuilder(undefined, "LinguisticCompetitionModel", "Abrams-Strogatz language-shift ODE");

  addState(dae, "x", x0);

  addParameter(dae, "s", s);
  addParameter(dae, "a", a);

  const xRef = (): number => dae.addNameExpr("x");
  const sRef = (): number => dae.addNameExpr("s");
  const aRef = (): number => dae.addNameExpr("a");

  const oneMinusX = (): number => dae.addBinaryExpr(BinOp.Sub, dae.addRealLiteral(1.0), xRef());
  const oneMinusS = (): number => dae.addBinaryExpr(BinOp.Sub, dae.addRealLiteral(1.0), sRef());

  // Gain into language A: (1 - x) * s * (x ^ a)
  const gainA = dae.addBinaryExpr(
    BinOp.Mul,
    dae.addBinaryExpr(BinOp.Mul, oneMinusX(), sRef()),
    dae.addBinaryExpr(BinOp.Pow, xRef(), aRef()),
  );

  // Loss from language A: x * (1 - s) * ((1 - x) ^ a)
  const lossA = dae.addBinaryExpr(
    BinOp.Mul,
    dae.addBinaryExpr(BinOp.Mul, xRef(), oneMinusS()),
    dae.addBinaryExpr(BinOp.Pow, oneMinusX(), aRef()),
  );

  dae.addEquation(EqKind.Simple, dae.addDerExpr(xRef()), dae.addBinaryExpr(BinOp.Sub, gainA, lossA));

  return dae;
}

/**
 * Extracts a structured summary (`name`, `variableCount`, `equationCount`, `parameters`, `states`)
 * from a quantitative humanities `DAEBuilder` arena.
 */
export function summarizeHumanitiesDaeModel(dae: DAEBuilder): HumanitiesDaeModelSummary {
  const derTargetNames = new Set<string>();
  const totalEqs = dae.getEqCount();
  let equationCount = 0;

  for (let i = 0; i < totalEqs; i++) {
    if (dae.isEqRemoved(i)) continue;
    equationCount++;
    const lhsId = dae.getEqLhs(i);
    if (lhsId >= 0 && dae.getExprKind(lhsId) === ExprKind.Der) {
      const innerId = dae.getExprData1(lhsId);
      if (innerId >= 0 && dae.getExprKind(innerId) === ExprKind.Name) {
        const nameId = dae.getExprData1(innerId);
        const resolved = dae.interner.resolve(nameId);
        if (resolved) derTargetNames.add(resolved);
      }
    }
  }

  const parameters: HumanitiesDaeParameterSummary[] = [];
  const states: HumanitiesDaeStateSummary[] = [];
  const totalVars = dae.getVarCount();
  let variableCount = 0;

  for (let i = 0; i < totalVars; i++) {
    if (dae.isVarRemoved(i)) continue;
    variableCount++;
    const varName = dae.getVarName(i);
    const variability = dae.getVarVariability(i);
    const startValue = dae.getVarStartValue(i);

    if (variability === Variability.Parameter || variability === Variability.Constant) {
      parameters.push({ name: varName, value: startValue });
    } else if (dae.isVarState(i) || derTargetNames.has(varName)) {
      states.push({ name: varName, startValue });
    }
  }

  return {
    name: dae.name,
    variableCount,
    equationCount,
    parameters,
    states,
  };
}
