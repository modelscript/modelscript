// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct linear-memory DAE arena lowering for `@modelscript/zemax`.
 *
 * Lowers optical lens prescription parameters (`ENPD`, wavelength, surface curvatures,
 * thicknesses, refractive indices), surface optical powers, paraxial marginal ray trace
 * equations, effective focal length estimate, F-number, and Airy disk radius into
 * `@modelscript/runtime`'s `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { lookupGlassRefractiveIndex, parseZemax } from "../parser/index.js";
import type { ZemaxProgram } from "../types.js";

export interface ZemaxDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Lowers a Zemax/CODE V source string or parsed {@link ZemaxProgram} into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerZemaxToDae(programOrText: ZemaxProgram | string, dae?: IDaeBuilder): ZemaxDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseZemax(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const seenParams = new Set<number>();
  const seenStates = new Set<number>();
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
  ): number {
    const mapped = variableMap.get(name);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter && !seenParams.has(idx)) {
      seenParams.add(idx);
      parameterIndices.push(idx);
    }
    return idx;
  }

  function markState(varId: number): void {
    if (!seenStates.has(varId)) {
      seenStates.add(varId);
      stateVarIndices.push(varId);
    }
  }

  function addEq(lhsId: number, rhsId: number): void {
    builder.addEquation(EqKind.Simple, lhsId, rhsId);
    equationCount++;
  }

  // System-level optical aperture and primary wavelength parameters
  const enpdVal = program.enpd !== undefined && program.enpd > 0 ? program.enpd : 25.0;
  const wlVal =
    program.wavelengths[0] !== undefined && program.wavelengths[0].wavelengthUm > 0
      ? program.wavelengths[0].wavelengthUm
      : 0.58756;
  const hasStop = program.surfaces.some((s) => s.isStop);

  const enpdId = getOrAddVar("ENPD", VarType.Real, Variability.Parameter, Causality.Input, enpdVal);
  const wlId = getOrAddVar("wavelength_um", VarType.Real, Variability.Parameter, Causality.Input, wlVal);
  getOrAddVar("surface_count", VarType.Integer, Variability.Discrete, Causality.Local, program.surfaces.length);
  getOrAddVar("has_stop", VarType.Boolean, Variability.Discrete, Causality.Local, hasStop ? 1 : 0);

  for (const wl of program.wavelengths) {
    getOrAddVar(`wavelength_${wl.index}_um`, VarType.Real, Variability.Parameter, Causality.Input, wl.wavelengthUm);
  }

  // Initial collimated marginal ray height y_0 = ENPD / 2, slope u_0 = 0
  let rayYVal = 0.5 * enpdVal;
  let rayUVal = 0.0;
  const rayY0Id = getOrAddVar("ray_y0", VarType.Real, Variability.Continuous, Causality.Local, rayYVal);
  addEq(
    builder.addName(rayY0Id),
    builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(0.5), builder.addName(enpdId)),
  );

  let prevYExprId = builder.addName(rayY0Id);
  let prevUExprId = builder.addRealLiteral(0.0);

  // Track paraxial ABCD matrix [[A, B], [C, D]] for exact thick-lens EFL start value
  let matA = 1.0;
  let matB = 0.0;
  let matC = 0.0;
  let matD = 1.0;

  let nPrev = 1.0;
  let nPrevExprId = builder.addRealLiteral(1.0);
  let sumPowerVal = 0.0;
  const powerExprIds: number[] = [];

  for (const surf of program.surfaces) {
    const prefix = `S${surf.index}`;
    const curvId = getOrAddVar(`${prefix}_curv`, VarType.Real, Variability.Parameter, Causality.Input, surf.curvature);

    if (!surf.isInfiniteThickness) {
      getOrAddVar(`${prefix}_thick`, VarType.Real, Variability.Parameter, Causality.Input, surf.thickness);
    }
    if (surf.semiDiameter !== undefined) {
      getOrAddVar(`${prefix}_diam`, VarType.Real, Variability.Parameter, Causality.Local, surf.semiDiameter);
    }
    if (surf.conic !== undefined) {
      getOrAddVar(`${prefix}_conic`, VarType.Real, Variability.Parameter, Causality.Local, surf.conic);
    }

    const glassInfo = lookupGlassRefractiveIndex(surf.glass);
    const nNext = glassInfo.n;
    const nId = getOrAddVar(`${prefix}_n`, VarType.Real, Variability.Parameter, Causality.Local, nNext);

    // Skip object plane at infinity with zero curvature from optical power chain
    if (surf.index === 0 && surf.isInfiniteThickness && surf.curvature === 0) {
      nPrev = nNext;
      nPrevExprId = builder.addName(nId);
      continue;
    }

    const phiVal = glassInfo.isMirror ? -2.0 * nPrev * surf.curvature : (nNext - nPrev) * surf.curvature;
    sumPowerVal += phiVal;

    // Refraction matrix M = [[1, 0], [-phi, 1]]
    const nextMatC = -phiVal * matA + matC;
    const nextMatD = -phiVal * matB + matD;
    matC = nextMatC;
    matD = nextMatD;

    const powerId = getOrAddVar(`${prefix}_power`, VarType.Real, Variability.Continuous, Causality.Local, phiVal);
    powerExprIds.push(builder.addName(powerId));

    if (glassInfo.isMirror) {
      const minusTwoN = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(-2.0), nPrevExprId);
      addEq(builder.addName(powerId), builder.addBinaryExpr(BinOp.Mul, minusTwoN, builder.addName(curvId)));
    } else {
      const deltaN = builder.addBinaryExpr(BinOp.Sub, builder.addName(nId), nPrevExprId);
      addEq(builder.addName(powerId), builder.addBinaryExpr(BinOp.Mul, deltaN, builder.addName(curvId)));
    }

    // Paraxial marginal ray refraction: u_after = u_before - power * y
    const uAfterVal = rayUVal - phiVal * rayYVal;
    const uAfterId = getOrAddVar(`${prefix}_ray_u`, VarType.Real, Variability.Continuous, Causality.Local, uAfterVal);
    const powerTimesY = builder.addBinaryExpr(BinOp.Mul, builder.addName(powerId), prevYExprId);
    addEq(builder.addName(uAfterId), builder.addBinaryExpr(BinOp.Sub, prevUExprId, powerTimesY));
    prevUExprId = builder.addName(uAfterId);
    rayUVal = uAfterVal;

    // Paraxial transfer across finite thickness: y_next = y + (thick / n) * u_after
    if (!surf.isInfiniteThickness && surf.thickness !== 0) {
      const safeN = Math.max(1e-6, nNext);
      const reducedThick = surf.thickness / safeN;
      matA = matA + reducedThick * matC;
      matB = matB + reducedThick * matD;

      const yNextVal = rayYVal + reducedThick * rayUVal;
      const yNextId = getOrAddVar(
        `${prefix}_ray_y_next`,
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        yNextVal,
      );
      const thickId = getOrAddVar(
        `${prefix}_thick`,
        VarType.Real,
        Variability.Parameter,
        Causality.Input,
        surf.thickness,
      );
      const redThickExpr = builder.addBinaryExpr(BinOp.Div, builder.addName(thickId), builder.addName(nId));
      const stepExpr = builder.addBinaryExpr(BinOp.Mul, redThickExpr, builder.addName(uAfterId));
      addEq(builder.addName(yNextId), builder.addBinaryExpr(BinOp.Add, prevYExprId, stepExpr));
      prevYExprId = builder.addName(yNextId);
      rayYVal = yNextVal;
    }

    nPrev = nNext;
    nPrevExprId = builder.addName(nId);
  }

  // System-level total optical power, focal length estimate, F-number, and Airy radius
  const eflEstimate = Math.abs(matC) > 1e-12 ? -1.0 / matC : Math.abs(sumPowerVal) > 1e-12 ? 1.0 / sumPowerVal : 0.0;
  const fNumStart = enpdVal > 0 ? eflEstimate / enpdVal : 0.0;
  const airyStart = 1.22 * wlVal * fNumStart;

  const totalPowerId = getOrAddVar("total_power", VarType.Real, Variability.Continuous, Causality.Output, sumPowerVal);
  const focalLengthId = getOrAddVar(
    "focal_length",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    eflEstimate,
  );
  const fNumberId = getOrAddVar("f_number", VarType.Real, Variability.Continuous, Causality.Output, fNumStart);
  const airyRadiusId = getOrAddVar("airy_radius", VarType.Real, Variability.Continuous, Causality.Output, airyStart);

  markState(totalPowerId);
  markState(focalLengthId);
  markState(fNumberId);
  markState(airyRadiusId);

  let powerSumExpr: number;
  if (powerExprIds.length === 0) {
    powerSumExpr = builder.addRealLiteral(0.0);
  } else {
    powerSumExpr = powerExprIds[0]!;
    for (let i = 1; i < powerExprIds.length; i++) {
      powerSumExpr = builder.addBinaryExpr(BinOp.Add, powerSumExpr, powerExprIds[i]!);
    }
  }
  addEq(builder.addName(totalPowerId), powerSumExpr);

  // focal_length = 1.0 / total_power (when non-zero power, otherwise 0.0)
  const focalRhs =
    Math.abs(sumPowerVal) > 1e-12
      ? builder.addBinaryExpr(BinOp.Div, builder.addRealLiteral(1.0), builder.addName(totalPowerId))
      : builder.addRealLiteral(0.0);
  addEq(builder.addName(focalLengthId), focalRhs);

  // f_number = focal_length / ENPD
  addEq(
    builder.addName(fNumberId),
    builder.addBinaryExpr(BinOp.Div, builder.addName(focalLengthId), builder.addName(enpdId)),
  );

  // airy_radius = 1.22 * wavelength_um * f_number
  const airyPre = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(1.22), builder.addName(wlId));
  addEq(builder.addName(airyRadiusId), builder.addBinaryExpr(BinOp.Mul, airyPre, builder.addName(fNumberId)));

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
