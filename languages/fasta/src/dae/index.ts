// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for FASTA / FASTQ Sequence Files.
 *
 * Lowers document-level sequence statistics (`sequence_count`, `total_residue_length`,
 * `gc_content_percent`, `molecular_weight_da`, `is_fastq`), per-record metrics, and
 * GC-dependent hybridization/denaturation ODEs directly into `@modelscript/runtime`'s
 * `DAEBuilder` linear memory arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseFasta } from "../parser/index.js";
import type { FastaProgram } from "../types.js";

export interface FastaDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeIdentifier(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    const code = ch.charCodeAt(0);
    const isAlphaNum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === "_";
    out += isAlphaNum ? ch : "_";
  }
  if (out.length === 0) return "seq";
  const firstCode = out.charCodeAt(0);
  if (firstCode >= 48 && firstCode <= 57) {
    return `s_${out}`;
  }
  return out;
}

/**
 * Lowers a parsed `FastaProgram` or raw FASTA/FASTQ source string into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerFastaToDae(programOrText: FastaProgram | string, dae?: IDaeBuilder): FastaDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseFasta(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const variableMap = new Map<string, number>();

  function addParam(name: string, varType: VarType, causality: Causality, val: number): number {
    const idx = builder.addVariable(name, varType, Variability.Parameter, causality, val);
    variableMap.set(name, idx);
    parameterIndices.push(idx);
    const rhs =
      varType === VarType.Integer
        ? builder.addIntLiteral(Math.trunc(val))
        : varType === VarType.Boolean
          ? builder.addBoolLiteral(val !== 0)
          : builder.addRealLiteral(val);
    builder.addEquation(EqKind.Simple, builder.addName(idx), rhs);
    return idx;
  }

  const { stats } = program;

  addParam("sequence_count", VarType.Integer, Causality.Output, stats.sequenceCount);
  addParam("total_residue_length", VarType.Integer, Causality.Output, stats.totalResidueLength);
  addParam("gc_content_percent", VarType.Real, Causality.Output, stats.gcContentPercent);
  addParam("molecular_weight_da", VarType.Real, Causality.Output, stats.molecularWeightDa);
  addParam("is_fastq", VarType.Boolean, Causality.Local, stats.fastqCount > 0 ? 1 : 0);

  const usedPrefixes = new Set<string>();
  for (let i = 0; i < program.records.length; i++) {
    const rec = program.records[i]!;
    const base = sanitizeIdentifier(rec.id || `record_${i + 1}`);
    let unique = base;
    let suffix = 2;
    while (usedPrefixes.has(unique)) {
      unique = `${base}_${suffix}`;
      suffix++;
    }
    usedPrefixes.add(unique);

    addParam(`seq_len_${unique}`, VarType.Integer, Causality.Local, rec.sequence.length);
    addParam(`gc_pct_${unique}`, VarType.Real, Causality.Local, rec.gcContentPercent);
    addParam(`mw_da_${unique}`, VarType.Real, Causality.Local, rec.molecularWeightDa);
    if (rec.meanPhredQuality !== undefined) {
      addParam(`mean_phred_${unique}`, VarType.Real, Causality.Local, rec.meanPhredQuality);
    }
  }

  const kDenatVal = Number((0.02 + 0.0005 * (100.0 - stats.gcContentPercent)).toFixed(6));
  const kHybVal = Number((0.05 + 0.0005 * stats.gcContentPercent).toFixed(6));

  const kDenatIdx = addParam("k_denat", VarType.Real, Causality.Input, kDenatVal);
  const kHybIdx = addParam("k_hyb", VarType.Real, Causality.Input, kHybVal);

  const dsFractionIdx = builder.addVariable("ds_fraction", VarType.Real, Variability.Continuous, Causality.Output, 1.0);
  variableMap.set("ds_fraction", dsFractionIdx);
  stateVarIndices.push(dsFractionIdx);

  // der(ds_fraction) = k_hyb * (1.0 - ds_fraction) - k_denat * ds_fraction
  const oneMinusDs = builder.addBinaryExpr(BinOp.Sub, builder.addRealLiteral(1.0), builder.addName(dsFractionIdx));
  const hybRate = builder.addBinaryExpr(BinOp.Mul, builder.addName(kHybIdx), oneMinusDs);
  const denatRate = builder.addBinaryExpr(BinOp.Mul, builder.addName(kDenatIdx), builder.addName(dsFractionIdx));
  builder.addEquation(
    EqKind.Simple,
    builder.addDer(dsFractionIdx),
    builder.addBinaryExpr(BinOp.Sub, hybRate, denatRate),
  );

  const initialMassUgMl = Number(Math.max(1e-6, stats.molecularWeightDa * 1e-6).toFixed(6));
  const massConcIdx = builder.addVariable(
    "mass_concentration_ug_ml",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    initialMassUgMl,
  );
  variableMap.set("mass_concentration_ug_ml", massConcIdx);
  stateVarIndices.push(massConcIdx);

  // der(mass_concentration_ug_ml) = 0.0 - k_denat * mass_concentration_ug_ml
  const decayProd = builder.addBinaryExpr(BinOp.Mul, builder.addName(kDenatIdx), builder.addName(massConcIdx));
  builder.addEquation(
    EqKind.Simple,
    builder.addDer(massConcIdx),
    builder.addBinaryExpr(BinOp.Sub, builder.addRealLiteral(0.0), decayProd),
  );

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount: builder.getEqCount(),
    variableMap,
  };
}
