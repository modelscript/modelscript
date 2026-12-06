// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for `@modelscript/csound` (Csound / MUSIC-N, 1957–1985, MIT).
 *
 * Lowers Csound orchestra globals (`sr`, `kr`, `ksmps`, `nchnls`, `0dbfs`),
 * instrument count, score parameters, unit-generator signal paths, and continuous
 * oscillator phase differential equations (`der(phase) = 2 * pi * freq`) into
 * `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`).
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
import { parseCsound } from "../parser/index.js";
import type { CsoundExpr, CsoundProgram } from "../types.js";

export interface CsoundDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

const OSCILLATOR_OPCODES = new Set(["oscil", "oscili", "oscil3", "poscil", "poscil3", "foscil", "foscili", "phasor"]);
const ENVELOPE_OPCODES = new Set(["linen", "linenr", "adsr", "madsr", "line", "expon", "linseg", "expseg"]);
const FILTER_OPCODES = new Set([
  "butterlp",
  "butterhp",
  "butterbp",
  "butterbr",
  "tone",
  "atone",
  "reson",
  "moogladder",
]);
const OUTPUT_OPCODES = new Set(["out", "outs", "outq", "outh", "outo", "outx"]);

function evalConstExpr(expr: CsoundExpr, env: Map<string, number>): number {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      return env.get(expr.name.toUpperCase()) ?? 0.0;
    case "unary": {
      const val = evalConstExpr(expr.operand, env);
      return expr.op === "-" ? -val : val;
    }
    case "binary": {
      const l = evalConstExpr(expr.left, env);
      const r = evalConstExpr(expr.right, env);
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : 0.0;
        case "%":
          return r !== 0 ? l % r : 0.0;
        case "^":
          return Math.pow(l, r);
        default:
          return 0.0;
      }
    }
    case "call":
      return expr.args.length > 0 ? evalConstExpr(expr.args[0]!, env) : 0.0;
  }
}

/**
 * Lowers a parsed `CsoundProgram` or raw Csound source text into an `IDaeBuilder` arena.
 */
export function lowerCsoundToDae(programOrText: CsoundProgram | string, dae?: IDaeBuilder): CsoundDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseCsound(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const constEnv = new Map<string, number>([
    ["PI", Math.PI],
    ["TWOPI", 2 * Math.PI],
    ["P3", 1.0],
    ["P4", 10000.0],
    ["P5", 440.0],
  ]);
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    variability: Variability = Variability.Continuous,
    startVal: number = 0.0,
    causality: Causality = Causality.Local,
    varType: VarType = VarType.Real,
  ): number {
    const key = name.toUpperCase();
    const mapped = variableMap.get(key);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(key);
    if (existing !== -1) {
      variableMap.set(key, existing);
      return existing;
    }

    const idx = builder.addVariable(key, varType, variability, causality, startVal);
    variableMap.set(key, idx);
    return idx;
  }

  function addParam(name: string, val: number, varType: VarType = VarType.Real): number {
    const key = name.toUpperCase();
    constEnv.set(key, val);
    const idx = getOrAddVar(key, Variability.Parameter, val, Causality.Local, varType);
    if (!parameterIndices.includes(idx)) {
      parameterIndices.push(idx);
    }
    return idx;
  }

  function lowerExpr(expr: CsoundExpr): number {
    switch (expr.kind) {
      case "number":
        return builder.addRealLiteral(expr.value);

      case "ident": {
        const key = expr.name.toUpperCase();
        if (key === "PI") return builder.addRealLiteral(Math.PI);
        if (key === "TWOPI") return builder.addRealLiteral(2 * Math.PI);
        const startVal = constEnv.get(key) ?? 0.0;
        const isParam = /^P\d+$/.test(key) || key.startsWith("I");
        const varId = getOrAddVar(
          key,
          isParam ? Variability.Parameter : Variability.Continuous,
          startVal,
          /^P\d+$/.test(key) ? Causality.Input : Causality.Local,
        );
        return builder.addName(varId);
      }

      case "unary": {
        const inner = lowerExpr(expr.operand);
        return expr.op === "-" ? builder.addUnaryExpr(UnaryOp.Negate, inner) : inner;
      }

      case "binary": {
        const left = lowerExpr(expr.left);
        const right = lowerExpr(expr.right);
        switch (expr.op) {
          case "+":
            return builder.addBinaryExpr(BinOp.Add, left, right);
          case "-":
            return builder.addBinaryExpr(BinOp.Sub, left, right);
          case "*":
            return builder.addBinaryExpr(BinOp.Mul, left, right);
          case "/":
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "^":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case "%":
            return builder.addBinaryExpr(BinOp.Sub, left, right);
          default:
            return builder.addRealLiteral(0.0);
        }
      }

      case "call": {
        if (expr.args.length === 0) return builder.addRealLiteral(0.0);
        return lowerExpr(expr.args[0]!);
      }
    }
  }

  // 1. Score-informed default p-fields (if score events exist)
  const noteEvents = program.scoreStatements.filter((s) => s.opcode === "i");
  if (noteEvents.length > 0) {
    const firstNote = noteEvents[0]!;
    if (firstNote.pfields.length >= 3) constEnv.set("P3", firstNote.pfields[2]!);
    if (firstNote.pfields.length >= 4) constEnv.set("P4", firstNote.pfields[3]!);
    if (firstNote.pfields.length >= 5) constEnv.set("P5", firstNote.pfields[4]!);
  }

  // 2. Lower Orchestra Global Header Parameters (sr, kr, ksmps, nchnls, 0dbfs, instr_count)
  let srVal = 44100.0;
  let krVal = 4410.0;
  let ksmpsVal = 10.0;

  for (const hdr of program.headers) {
    const lower = hdr.name.toLowerCase();
    if (lower === "sr") srVal = hdr.value;
    else if (lower === "kr") krVal = hdr.value;
    else if (lower === "ksmps") ksmpsVal = hdr.value;
    else addParam(hdr.name, hdr.value, lower === "nchnls" ? VarType.Integer : VarType.Real);
  }

  addParam("SR", srVal, VarType.Real);
  addParam("KR", krVal, VarType.Real);
  addParam("KSMPS", ksmpsVal, VarType.Real);
  addParam("INSTR_COUNT", program.instruments.length, VarType.Integer);

  // 3. Lower Score Parameters (tempo, f-table count, note count)
  const tempoStmt = program.scoreStatements.find((s) => s.opcode === "t" && s.pfields.length >= 2);
  if (tempoStmt) {
    addParam("TEMPO", tempoStmt.pfields[1]!, VarType.Real);
  }
  if (program.scoreStatements.length > 0) {
    const fCount = program.scoreStatements.filter((s) => s.opcode === "f").length;
    addParam("FTABLE_COUNT", fCount, VarType.Integer);
    addParam("NOTE_COUNT", noteEvents.length, VarType.Integer);
  }

  // 4. Lower Instruments & Unit Generators
  let hasOscillatorState = false;

  for (const instr of program.instruments) {
    for (const stmt of instr.statements) {
      if (stmt.kind === "assignment") {
        const val = evalConstExpr(stmt.expr, constEnv);
        const targetKey = stmt.target.toUpperCase();
        constEnv.set(targetKey, val);
        const isInitRate = targetKey.startsWith("I");
        const varId = getOrAddVar(
          targetKey,
          isInitRate ? Variability.Parameter : Variability.Continuous,
          val,
          Causality.Local,
        );
        if (isInitRate && !parameterIndices.includes(varId)) {
          parameterIndices.push(varId);
        }
        const lhs = builder.addName(varId);
        const rhs = lowerExpr(stmt.expr);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
        continue;
      }

      const lowerOp = stmt.opcode.toLowerCase();

      if (OSCILLATOR_OPCODES.has(lowerOp) && stmt.targets.length > 0) {
        hasOscillatorState = true;
        const outName = stmt.targets[0]!.toUpperCase();
        const ampExpr = stmt.args[0];
        const freqExpr = stmt.args[1];

        const phaseName = `${outName}_PHASE`;
        const phaseVarId = getOrAddVar(phaseName, Variability.Continuous, 0.0, Causality.Local, VarType.Real);
        if (!stateVarIndices.includes(phaseVarId)) {
          stateVarIndices.push(phaseVarId);
        }

        // der(PHASE) = 2 * PI * freq
        const derLhs = builder.addDer(phaseVarId);
        const twoPi = builder.addRealLiteral(2.0 * Math.PI);
        const freqNode = freqExpr ? lowerExpr(freqExpr) : builder.addRealLiteral(440.0);
        const omegaRhs = builder.addBinaryExpr(BinOp.Mul, twoPi, freqNode);
        builder.addEquation(EqKind.Simple, derLhs, omegaRhs);
        equationCount++;

        // Output signal equation: outVar = amp (envelope-modulated amplitude)
        const outVarId = getOrAddVar(outName, Variability.Continuous, 0.0, Causality.Local, VarType.Real);
        const sigLhs = builder.addName(outVarId);
        const sigRhs = ampExpr ? lowerExpr(ampExpr) : builder.addRealLiteral(1.0);
        builder.addEquation(EqKind.Simple, sigLhs, sigRhs);
        equationCount++;
        continue;
      }

      if (ENVELOPE_OPCODES.has(lowerOp) && stmt.targets.length > 0) {
        const envName = stmt.targets[0]!.toUpperCase();
        const peakExpr = stmt.args[0];
        const envVarId = getOrAddVar(envName, Variability.Continuous, 0.0, Causality.Local, VarType.Real);
        const lhs = builder.addName(envVarId);
        const rhs = peakExpr ? lowerExpr(peakExpr) : builder.addRealLiteral(1.0);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
        continue;
      }

      if (FILTER_OPCODES.has(lowerOp) && stmt.targets.length > 0) {
        const filtName = stmt.targets[0]!.toUpperCase();
        const inExpr = stmt.args[0];
        const cutoffExpr = stmt.args[1];
        const filtVarId = getOrAddVar(filtName, Variability.Continuous, 0.0, Causality.Local, VarType.Real);
        if (!stateVarIndices.includes(filtVarId)) {
          stateVarIndices.push(filtVarId);
        }
        // 1st-order RC lowpass state equation: der(y) = 2 * PI * fc * (u - y)
        const derLhs = builder.addDer(filtVarId);
        const twoPi = builder.addRealLiteral(2.0 * Math.PI);
        const fcNode = cutoffExpr ? lowerExpr(cutoffExpr) : builder.addRealLiteral(1000.0);
        const omegaNode = builder.addBinaryExpr(BinOp.Mul, twoPi, fcNode);
        const inNode = inExpr ? lowerExpr(inExpr) : builder.addRealLiteral(0.0);
        const diffNode = builder.addBinaryExpr(BinOp.Sub, inNode, builder.addName(filtVarId));
        const rhs = builder.addBinaryExpr(BinOp.Mul, omegaNode, diffNode);
        builder.addEquation(EqKind.Simple, derLhs, rhs);
        equationCount++;
        continue;
      }

      if (OUTPUT_OPCODES.has(lowerOp) && stmt.args.length > 0) {
        const outBusId = getOrAddVar("AUDIO_OUT", Variability.Continuous, 0.0, Causality.Output, VarType.Real);
        const lhs = builder.addName(outBusId);
        const rhs = lowerExpr(stmt.args[0]!);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
      }
    }
  }

  // 5. For score-only files or orchestras without explicit oscil, emit canonical oscillator state equation
  if (!hasOscillatorState && noteEvents.length > 0) {
    const firstNote = noteEvents[0]!;
    const amp = firstNote.pfields[3] ?? 10000.0;
    const freq = firstNote.pfields[4] ?? 440.0;
    const ampVarId = addParam("NOTE_AMP", amp, VarType.Real);
    const freqVarId = addParam("NOTE_FREQ", freq, VarType.Real);

    const phaseVarId = getOrAddVar("OSC_PHASE", Variability.Continuous, 0.0, Causality.Local, VarType.Real);
    stateVarIndices.push(phaseVarId);

    const derLhs = builder.addDer(phaseVarId);
    const omegaRhs = builder.addBinaryExpr(
      BinOp.Mul,
      builder.addRealLiteral(2.0 * Math.PI),
      builder.addName(freqVarId),
    );
    builder.addEquation(EqKind.Simple, derLhs, omegaRhs);
    equationCount++;

    const sigVarId = getOrAddVar("AUDIO_OUT", Variability.Continuous, 0.0, Causality.Output, VarType.Real);
    builder.addEquation(EqKind.Simple, builder.addName(sigVarId), builder.addName(ampVarId));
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
