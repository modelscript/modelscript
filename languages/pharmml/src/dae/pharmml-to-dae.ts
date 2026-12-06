// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — Direct Linear-Memory DAE Arena Lowering for PK/PD Models.
 *
 * Compiles PharmML ParameterModel, StructuralModel ODEs (DerivativeVariable & algebraic Variable),
 * ObservationModel outputs, and TrialDesign dosing parameters into ModelScript's zero-GC DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { PharmmlDocument } from "../types.js";

export interface PharmmlDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

export function lowerPharmmlToDae(doc: PharmmlDocument, options?: PharmmlDaeOptions): DAEBuilder {
  const md = doc.modelDefinition;
  const rawName = options?.modelName ?? (md.name || md.id || "PharmmlPkPdModel");
  const modelName = rawName.replace(/[^a-zA-Z0-9_]/g, "_") || "PharmmlPkPdModel";
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);
  const addPow = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Pow, a, b);
  const addCall = (fn: string, args: number[]): number => dae.addCallExpr(fn, args);

  const varMap = new Map<string, number>();

  const lowerFormulaExpr = (formula: string): number => {
    const tokens = tokenizeFormula(formula);
    let pos = 0;

    const peek = (): string | undefined => tokens[pos];
    const consume = (): string => tokens[pos++] ?? "";

    const parseExpr = (): number => parseAddSub();

    const parseAddSub = (): number => {
      let left = parseMulDiv();
      while (peek() === "+" || peek() === "-") {
        const op = consume();
        const right = parseMulDiv();
        left = op === "+" ? addAdd(left, right) : addSub(left, right);
      }
      return left;
    };

    const parseMulDiv = (): number => {
      let left = parsePower();
      while (peek() === "*" || peek() === "/") {
        const op = consume();
        const right = parsePower();
        left = op === "*" ? addMul(left, right) : addDiv(left, right);
      }
      return left;
    };

    const parsePower = (): number => {
      const base = parseUnary();
      if (peek() === "^") {
        consume();
        const exp = parsePower();
        return addPow(base, exp);
      }
      return base;
    };

    const parseUnary = (): number => {
      if (peek() === "-") {
        consume();
        return dae.addNegateExpr(parseUnary());
      }
      if (peek() === "+") {
        consume();
        return parseUnary();
      }
      return parsePrimary();
    };

    const parsePrimary = (): number => {
      const tok = peek();
      if (!tok) return dae.addRealLiteral(0.0);

      if (tok === "(") {
        consume();
        const inner = parseExpr();
        if (peek() === ")") consume();
        return inner;
      }

      const num = Number(tok);
      if (!Number.isNaN(num)) {
        consume();
        return dae.addRealLiteral(num);
      }

      const ident = consume();
      if (peek() === "(") {
        consume();
        const args: number[] = [];
        if (peek() !== ")") {
          args.push(parseExpr());
          while (peek() === ",") {
            consume();
            args.push(parseExpr());
          }
        }
        if (peek() === ")") consume();
        const a0 = args[0];
        const a1 = args[1];
        if (ident === "pow" && a0 !== undefined && a1 !== undefined) {
          return addPow(a0, a1);
        }
        if (ident === "ln") {
          return addCall("log", args);
        }
        return addCall(ident, args);
      }

      if (ident === "t" || ident === "time") return dae.addNameExpr("time");
      if (ident === "pi") return dae.addRealLiteral(Math.PI);
      if (ident === "e") return dae.addRealLiteral(Math.E);

      const vId = varMap.get(ident);
      if (vId !== undefined) return dae.addName(vId);

      return dae.addRealLiteral(0.0);
    };

    return parseExpr();
  };

  // 1. Pre-register all ParameterModel symbols
  const deferredParamEquations: Array<{ varId: number; formula?: string | undefined; value: number }> = [];
  for (const pm of md.parameterModels) {
    for (const param of pm.parameters.values()) {
      if (varMap.has(param.symbId)) continue;
      const isFormula = param.value === undefined && Boolean(param.formula && param.formula.trim().length > 0);
      const initVal = param.value ?? 0.0;
      const varId = dae.addVariable(
        param.symbId,
        VarType.Real,
        isFormula ? Variability.Continuous : Variability.Parameter,
        Causality.Local,
        initVal,
      );
      varMap.set(param.symbId, varId);
      deferredParamEquations.push({
        varId,
        formula: isFormula ? param.formula : undefined,
        value: initVal,
      });
    }
  }

  // 2. Register StructuralModel state & algebraic variables first (supports cyclic/coupled ODEs)
  for (const sm of md.structuralModels) {
    for (const dv of sm.derivativeVariables.values()) {
      if (varMap.has(dv.symbId)) continue;
      const startVal = dv.initialCondition ?? 0.0;
      const varId = dae.addVariable(dv.symbId, VarType.Real, Variability.Continuous, Causality.Local, startVal);
      varMap.set(dv.symbId, varId);
    }
    for (const v of sm.variables.values()) {
      if (varMap.has(v.symbId)) continue;
      const varId = dae.addVariable(v.symbId, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      varMap.set(v.symbId, varId);
    }
  }

  // 3. Emit parameter equations
  for (const entry of deferredParamEquations) {
    const rhs = entry.formula ? lowerFormulaExpr(entry.formula) : dae.addRealLiteral(entry.value);
    dae.addEquation(EqKind.Simple, dae.addName(entry.varId), rhs);
  }

  // 4. Emit StructuralModel algebraic & differential equations
  for (const sm of md.structuralModels) {
    for (const v of sm.variables.values()) {
      const varId = varMap.get(v.symbId);
      if (varId === undefined) continue;
      const rhs = v.formula && v.formula.trim().length > 0 ? lowerFormulaExpr(v.formula) : dae.addRealLiteral(0.0);
      dae.addEquation(EqKind.Simple, dae.addName(varId), rhs);
    }
    for (const dv of sm.derivativeVariables.values()) {
      const varId = varMap.get(dv.symbId);
      if (varId === undefined) continue;
      const rhs = dv.formula && dv.formula.trim().length > 0 ? lowerFormulaExpr(dv.formula) : dae.addRealLiteral(0.0);
      dae.addEquation(EqKind.Simple, dae.addDer(varId), rhs);
    }
  }

  // 5. Emit ObservationModel output equations
  for (const om of md.observationModels) {
    for (const obs of om.observations.values()) {
      const obsName = `obs_${obs.symbId}`;
      const obsVar = dae.addVariable(obsName, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
      const outId = obs.outputRef ? varMap.get(obs.outputRef) : undefined;
      const rhs = outId !== undefined ? dae.addName(outId) : dae.addRealLiteral(0.0);
      dae.addEquation(EqKind.Simple, dae.addName(obsVar), rhs);
    }
  }

  // 6. Emit TrialDesign dosing parameters
  if (doc.trialDesign) {
    for (const inv of doc.trialDesign.interventions.values()) {
      if (inv.doseAmount !== undefined) {
        const doseVar = dae.addVariable(
          `dose_${inv.oid}`,
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          inv.doseAmount,
        );
        dae.addEquation(EqKind.Simple, dae.addName(doseVar), dae.addRealLiteral(inv.doseAmount));
      }
    }
  }

  return dae;
}

function tokenizeFormula(expr: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i];
    if (!ch) {
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ("+-*/^(),".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = "";
      while (i < n) {
        const curr = expr[i];
        if (!curr || !/[0-9.eE+-]/.test(curr)) break;
        if ((curr === "+" || curr === "-") && !/[eE]/.test(expr[i - 1] ?? "")) {
          break;
        }
        numStr += curr;
        i++;
      }
      tokens.push(numStr);
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let idStr = "";
      while (i < n) {
        const curr = expr[i];
        if (!curr || !/[a-zA-Z0-9_]/.test(curr)) break;
        idStr += curr;
        i++;
      }
      tokens.push(idStr);
      continue;
    }
    i++;
  }
  return tokens;
}
