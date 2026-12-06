// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for IEEE 1497 Standard Delay Format (SDF).
 *
 * Translates cell/path typical delays `(min:typ:max)` and timing checks (`SETUP`, `HOLD`, etc.)
 * into `@modelscript/runtime`'s `DAEBuilder` linear memory arena as continuous-time propagation
 * delay ODEs (`tau * der(y) = u - y`) and algebraic delay/margin equations.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseSdf } from "../parser/index.js";
import type { SdfDelayTriple, SdfProgram } from "../types.js";

export interface SdfDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (cleaned.length === 0) return "sig";
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function extractRepresentativeDelays(triples: SdfDelayTriple[]): {
  min: number;
  typ: number;
  max: number;
} {
  if (triples.length === 0) {
    return { min: 0, typ: 0, max: 0 };
  }

  let minSum = 0;
  let minCount = 0;
  let typSum = 0;
  let typCount = 0;
  let maxSum = 0;
  let maxCount = 0;

  for (const t of triples) {
    const fallback = t.typ ?? t.max ?? t.min ?? 0;
    const minVal = t.min ?? fallback;
    const typVal = t.typ ?? fallback;
    const maxVal = t.max ?? fallback;

    minSum += minVal;
    minCount++;
    typSum += typVal;
    typCount++;
    maxSum += maxVal;
    maxCount++;
  }

  return {
    min: minCount > 0 ? minSum / minCount : 0,
    typ: typCount > 0 ? typSum / typCount : 0,
    max: maxCount > 0 ? maxSum / maxCount : 0,
  };
}

/**
 * Lowers a parsed {@link SdfProgram} or raw SDF source string into `@modelscript/runtime`'s {@link IDaeBuilder}.
 */
export function lowerSdfToDae(programOrText: SdfProgram | string, dae?: IDaeBuilder): SdfDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseSdf(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const getOrAddVar = (
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number = 0.0,
  ): number => {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const lookedUp = builder.lookupVariable(name);
    if (lookedUp !== -1) {
      variableMap.set(name, lookedUp);
      return lookedUp;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  };

  const timescaleSeconds = program.header.timescale?.secondsPerUnit ?? 1e-9;
  getOrAddVar("timescale_s", VarType.Real, Variability.Parameter, Causality.Local, timescaleSeconds);
  getOrAddVar("cell_count", VarType.Integer, Variability.Parameter, Causality.Local, program.cells.length);

  const typDelayParamIds: number[] = [];

  for (let cellIdx = 0; cellIdx < program.cells.length; cellIdx++) {
    const cell = program.cells[cellIdx]!;
    const cellPrefix = sanitizeIdentifier(
      cell.instance && cell.instance !== "*" ? cell.instance : (cell.cellType ?? `cell_${cellIdx}`),
    );
    const cellDelayParamIds: number[] = [];

    for (const delayBlock of cell.delays) {
      for (let specIdx = 0; specIdx < delayBlock.specs.length; specIdx++) {
        const spec = delayBlock.specs[specIdx]!;
        let pathSuffix: string;
        if (spec.kind === "IOPATH") {
          pathSuffix = `iopath_${sanitizeIdentifier(spec.inputPort.name)}_${sanitizeIdentifier(spec.outputPort.name)}`;
        } else if (spec.kind === "INTERCONNECT") {
          pathSuffix = `interconnect_${sanitizeIdentifier(spec.fromPort.name)}_${sanitizeIdentifier(spec.toPort.name)}`;
        } else if (spec.kind === "PORT") {
          pathSuffix = `port_${sanitizeIdentifier(spec.port.name)}`;
        } else {
          pathSuffix = `device_${specIdx}`;
        }

        const baseName = `${cellPrefix}_${pathSuffix}`;
        const reps = extractRepresentativeDelays(spec.delays);
        const minSec = reps.min * timescaleSeconds;
        const typSec = reps.typ * timescaleSeconds;
        const maxSec = reps.max * timescaleSeconds;

        getOrAddVar(`${baseName}_min_s`, VarType.Real, Variability.Parameter, Causality.Local, minSec);
        const typParamId = getOrAddVar(
          `${baseName}_typ_s`,
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          typSec,
        );
        getOrAddVar(`${baseName}_max_s`, VarType.Real, Variability.Parameter, Causality.Local, maxSec);

        typDelayParamIds.push(typParamId);
        cellDelayParamIds.push(typParamId);

        const inVarId = getOrAddVar(`${baseName}_in`, VarType.Real, Variability.Continuous, Causality.Input, 0.0);
        const outVarId = getOrAddVar(`${baseName}_out`, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
        stateVarIndices.push(outVarId);

        // First-order RC timing delay ODE: tau * der(out) = in - out
        const tauExpr = typSec > 0 ? builder.addName(typParamId) : builder.addRealLiteral(1e-15);
        const derOut = builder.addDer(outVarId);
        const lhs = builder.addBinaryExpr(BinOp.Mul, tauExpr, derOut);
        const rhs = builder.addBinaryExpr(BinOp.Sub, builder.addName(inVarId), builder.addName(outVarId));
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
      }
    }

    for (let chkIdx = 0; chkIdx < cell.timingChecks.length; chkIdx++) {
      const chk = cell.timingChecks[chkIdx]!;
      const chkPrefix = `${cellPrefix}_${chk.kind.toLowerCase()}_${sanitizeIdentifier(chk.dataPort.name)}_${chkIdx}`;
      const reps = extractRepresentativeDelays(chk.limits);
      const limitSec = reps.typ * timescaleSeconds;

      const limitParamId = getOrAddVar(
        `${chkPrefix}_limit_s`,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        limitSec,
      );
      const okVarId = getOrAddVar(`${chkPrefix}_ok`, VarType.Boolean, Variability.Discrete, Causality.Output, 1);
      const slackVarId = getOrAddVar(
        `${chkPrefix}_slack_s`,
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        limitSec,
      );

      const refDelayExpr =
        cellDelayParamIds.length > 0 ? builder.addName(cellDelayParamIds[0]!) : builder.addRealLiteral(0.0);
      const slackRhs = builder.addBinaryExpr(BinOp.Sub, refDelayExpr, builder.addName(limitParamId));
      builder.addEquation(EqKind.Simple, builder.addName(slackVarId), slackRhs);
      equationCount++;

      const okRhs = builder.addBinaryExpr(BinOp.Gte, builder.addName(slackVarId), builder.addRealLiteral(0.0));
      builder.addEquation(EqKind.Simple, builder.addName(okVarId), okRhs);
      equationCount++;
    }
  }

  const totalDelayVarId = getOrAddVar("total_typ_delay_s", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  if (typDelayParamIds.length === 0) {
    builder.addEquation(EqKind.Simple, builder.addName(totalDelayVarId), builder.addRealLiteral(0.0));
  } else {
    let sumExpr = builder.addName(typDelayParamIds[0]!);
    for (let i = 1; i < typDelayParamIds.length; i++) {
      sumExpr = builder.addBinaryExpr(BinOp.Add, sumExpr, builder.addName(typDelayParamIds[i]!));
    }
    builder.addEquation(EqKind.Simple, builder.addName(totalDelayVarId), sumExpr);
  }
  equationCount++;

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
