// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for NORAD Two-Line Element Sets (`@modelscript/tle`).
 *
 * Translates parsed Keplerian orbital parameters (`inclination`, `raan`, `eccentricity`,
 * `argPerigee`, `meanAnomaly`, `meanMotion`, `bstar`, `epochYear`, `epochDay`) and
 * two-body polar radial/angular state equations (`r`, `vr`, `theta`, `omega`, `h`)
 * directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  type IDaeBuilder,
  UnaryOp,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { MU_EARTH_KM3_S2, parseTle } from "../parser/index.js";
import type { TleProgram } from "../types.js";

export interface TleDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Lowers a parsed `TleProgram` or raw TLE catalog text into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerTleToDae(programOrText: TleProgram | string, dae?: IDaeBuilder): TleDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseTle(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function addParam(
    name: string,
    startVal: number,
    varType: VarType = VarType.Real,
    causality: Causality = Causality.Input,
  ): number {
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, varType, Variability.Parameter, causality, startVal);
    variableMap.set(name, idx);
    parameterIndices.push(idx);
    return idx;
  }

  function addState(
    name: string,
    startVal: number,
    isDifferentialState: boolean,
    causality: Causality = Causality.Output,
  ): number {
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, VarType.Real, Variability.Continuous, causality, startVal);
    variableMap.set(name, idx);
    if (isDifferentialState) {
      stateVarIndices.push(idx);
    }
    return idx;
  }

  for (let idx = 0; idx < program.records.length; idx++) {
    const record = program.records[idx]!;
    const prefix = idx === 0 ? "" : `sat${idx + 1}_`;
    const { line1, line2, derived } = record;

    // 1. Physical & Keplerian orbital parameters
    const muId = addParam(`${prefix}mu`, MU_EARTH_KM3_S2, VarType.Real, Causality.Local);
    addParam(`${prefix}catalogNumber`, line1.catalogNumber, VarType.Integer, Causality.Local);
    addParam(`${prefix}revolutionNumber`, line2.revolutionNumber, VarType.Integer, Causality.Local);
    addParam(`${prefix}epochYear`, line1.epochFullYear, VarType.Real, Causality.Input);
    addParam(`${prefix}epochDay`, line1.epochDay, VarType.Real, Causality.Input);
    addParam(`${prefix}ndot`, line1.ndot, VarType.Real, Causality.Input);
    addParam(`${prefix}nddot`, line1.nddot, VarType.Real, Causality.Input);
    addParam(`${prefix}bstar`, line1.bstar, VarType.Real, Causality.Input);

    addParam(`${prefix}inclination`, line2.inclination, VarType.Real, Causality.Input);
    addParam(`${prefix}raan`, line2.raan, VarType.Real, Causality.Input);
    addParam(`${prefix}eccentricity`, line2.eccentricity, VarType.Real, Causality.Input);
    addParam(`${prefix}argPerigee`, line2.argPerigee, VarType.Real, Causality.Input);
    addParam(`${prefix}meanAnomaly`, line2.meanAnomaly, VarType.Real, Causality.Input);
    addParam(`${prefix}meanMotion`, line2.meanMotion, VarType.Real, Causality.Input);

    addParam(`${prefix}semiMajorAxis`, derived.semiMajorAxisKm, VarType.Real, Causality.Local);
    addParam(`${prefix}orbitalPeriod`, derived.orbitalPeriodSec, VarType.Real, Causality.Local);
    addParam(`${prefix}angularMomentum`, derived.angularMomentumKm2PerSec, VarType.Real, Causality.Local);

    // 2. Two-body polar orbital state variables
    const rId = addState(`${prefix}r`, derived.initialRadiusKm, true, Causality.Output);
    const vrId = addState(`${prefix}vr`, derived.initialRadialVelocityKmPerSec, true, Causality.Output);
    const thetaId = addState(`${prefix}theta`, derived.trueAnomalyRad, true, Causality.Output);
    const omegaId = addState(`${prefix}omega`, derived.initialAngularRateRadPerSec, true, Causality.Output);
    const hId = addState(`${prefix}h`, derived.angularMomentumKm2PerSec, false, Causality.Output);

    // 3. Equations in polar two-body coordinates:
    //    (a) der(r) = vr
    builder.addEquation(EqKind.Simple, builder.addDer(rId), builder.addName(vrId));
    equationCount++;

    //    (b) der(theta) = omega
    builder.addEquation(EqKind.Simple, builder.addDer(thetaId), builder.addName(omegaId));
    equationCount++;

    //    (c) der(vr) = r * (omega * omega) - mu / (r * r)
    const rRef1 = builder.addName(rId);
    const omegaSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(omegaId), builder.addName(omegaId));
    const centrifugal = builder.addBinaryExpr(BinOp.Mul, rRef1, omegaSq);
    const rSq1 = builder.addBinaryExpr(BinOp.Mul, builder.addName(rId), builder.addName(rId));
    const gravity = builder.addBinaryExpr(BinOp.Div, builder.addName(muId), rSq1);
    const vrRhs = builder.addBinaryExpr(BinOp.Sub, centrifugal, gravity);
    builder.addEquation(EqKind.Simple, builder.addDer(vrId), vrRhs);
    equationCount++;

    //    (d) der(omega) = (-2.0 * vr * omega) / r
    const negTwo = builder.addUnaryExpr(UnaryOp.Negate, builder.addRealLiteral(2.0));
    const num1 = builder.addBinaryExpr(BinOp.Mul, negTwo, builder.addName(vrId));
    const num2 = builder.addBinaryExpr(BinOp.Mul, num1, builder.addName(omegaId));
    const omegaRhs = builder.addBinaryExpr(BinOp.Div, num2, builder.addName(rId));
    builder.addEquation(EqKind.Simple, builder.addDer(omegaId), omegaRhs);
    equationCount++;

    //    (e) h = (r * r) * omega
    const rSq2 = builder.addBinaryExpr(BinOp.Mul, builder.addName(rId), builder.addName(rId));
    const hRhs = builder.addBinaryExpr(BinOp.Mul, rSq2, builder.addName(omegaId));
    builder.addEquation(EqKind.Simple, builder.addName(hId), hRhs);
    equationCount++;
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
