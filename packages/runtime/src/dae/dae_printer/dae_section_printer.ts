// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type ArenaStateMachine,
  Causality,
  type DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  Variability,
} from "../wasm_dae.js";
import { printEq, printStateMachine, printStmt } from "./eq_stmt_printer.js";
import { normalizeOmcFunctionName } from "./expr_helpers.js";
import { indent, type InlineEqBody, type PrinterState } from "./types.js";
import { printVar } from "./var_printer.js";

/**
 * Checks whether an equation at index `idx` simply duplicates the inline declaration
 * binding expression of its left-hand variable.
 */
export function isDeclarationBinding(a: DAEBuilder, idx: number): boolean {
  const kind = a.getEqKind(idx);
  if (kind === EqKind.Simple || kind === EqKind.Array) {
    const lhsId = a.getEqLhs(idx);
    if (a.getExprKind(lhsId) === ExprKind.Name) {
      const varNameId = a.getExprData1(lhsId);
      const varName = a.interner.resolve(varNameId);
      if (varName) {
        const varIdx = a.getVarIdxByName(varName);
        if (varIdx >= 0) {
          const emittedBindingEqVars = a.extensionMetadata?.["emittedBindingEqVars"] as Set<number> | undefined;
          if (emittedBindingEqVars?.has(varIdx)) {
            return false;
          }
          const varExpr = a.getExplicitVarExpression(varIdx);
          if (varExpr === a.getEqRhs(idx)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Formats and prints a Modelica function or record constructor definition from its
 * own `DAEBuilder` arena.
 */
export function printFunction(state: PrinterState, fn: DAEBuilder): void {
  if (state.visitedFunctions.has(fn)) return;
  if (fn.externalDecl && fn.externalDecl.includes('"builtin"')) return;
  state.visitedFunctions.add(fn);

  const oldArena = state.arena;
  state.arena = fn;

  const isExplicitImpure = Boolean(
    fn.isExplicitImpure || (fn.cstNode?.text && /\bimpure\s+function\b/.test(fn.cstNode.text)),
  );
  if (isExplicitImpure || (fn.isImpure && !state.isOldFrontend)) {
    state.out.write("impure ");
  }
  const fnDisplayName = normalizeOmcFunctionName(state, fn.name);
  state.out.write(fn.classKind + " " + fnDisplayName);
  if (fn.description) state.out.write(' "' + fn.description + '"');
  state.out.write("\n");

  if (state.omcCompatibility) {
    const isRecordCtor = Boolean(fn.description && fn.description.includes("record constructor"));
    const publicVars: number[] = [];
    const outputVars: number[] = [];
    const protNoBinding: number[] = [];
    const protScalarNoBinding: number[] = [];
    const protArrayNoBinding: number[] = [];
    const protWithBinding: number[] = [];

    const isVarArray = (v: number): boolean => {
      const s = fn.getVarShape(v);
      const se = fn.getVarShapeExprs(v);
      return Boolean((s && s.length > 0) || (se && se.length > 0));
    };

    for (let i = 0; i < fn.varCount; i++) {
      if (fn.isVarRemoved(i)) continue;
      const isProtected = fn.isVarProtected(i);
      if (isProtected) {
        const varExpr = fn.getVarExpression(i);
        const hasBinding = varExpr !== undefined && varExpr >= 0;
        if (hasBinding) {
          protWithBinding.push(i);
        } else {
          protNoBinding.push(i);
          if (isVarArray(i)) {
            protArrayNoBinding.push(i);
          } else {
            protScalarNoBinding.push(i);
          }
        }
      } else {
        if (fn.getVarVariability(i) !== Variability.Constant) {
          const isTrailingSpecializedOut =
            state.isOldFrontend &&
            fn.name.includes("$") &&
            (fn.name.endsWith(".PDF") || fn.name.endsWith(".RNG")) &&
            fn.getVarCausality(i) === Causality.Output &&
            (fn.getVarShapeExprs(i)?.length ?? 0) > 0;
          if ((isRecordCtor && fn.getVarCausality(i) === Causality.Output) || isTrailingSpecializedOut) {
            outputVars.push(i);
          } else {
            publicVars.push(i);
          }
        }
      }
    }

    protNoBinding.sort((a, b) => {
      const aIsArray = isVarArray(a);
      const bIsArray = isVarArray(b);
      if (!aIsArray && bIsArray) return -1;
      if (aIsArray && !bIsArray) return 1;
      return 0;
    });

    const allProtected: number[] = [];
    for (let i = 0; i < fn.varCount; i++) {
      if (!fn.isVarRemoved(i) && fn.isVarProtected(i)) {
        allProtected.push(i);
      }
    }
    const hasProtParam = allProtected.some((v) => fn.getVarVariability(v) === Variability.Parameter);
    const orderedProtected = fn.externalDecl
      ? [...protScalarNoBinding, ...protWithBinding, ...protArrayNoBinding]
      : fn.extensionMetadata?.hasOldInstOption && hasProtParam
        ? allProtected
        : [...protNoBinding, ...protWithBinding];
    for (const i of [...publicVars, ...orderedProtected, ...outputVars]) {
      printVar(state, i);
    }
  } else {
    for (let i = 0; i < fn.varCount; i++) {
      if (fn.isVarRemoved(i)) continue;
      printVar(state, i);
    }
  }

  let hasEq = false;
  for (let i = 0; i < fn.eqCount; i++) {
    if (fn.getEqKind(i) === EqKind.Connect) continue;
    if (isDeclarationBinding(fn, i)) continue;
    if (!hasEq) {
      state.out.write("equation\n");
      hasEq = true;
    }
    printEq(state, i);
  }

  let hasPrintedAlg = false;
  for (const sec of fn.algorithmSections) {
    if (sec.count > 0) {
      if (!state.isOldFrontend && state.omcCompatibility) {
        const prev = state.out;
        let buf = "";
        state.out = { write: (s: string) => (buf += s) };
        let idx = sec.start;
        const end = sec.start + sec.count;
        try {
          while (idx < end) idx = printStmt(state, idx);
        } finally {
          state.out = prev;
        }
        if (buf.length > 0) {
          state.out.write("algorithm\n");
          state.out.write(buf);
          hasPrintedAlg = true;
        }
      } else {
        state.out.write("algorithm\n");
        hasPrintedAlg = true;
        let idx = sec.start;
        const end = sec.start + sec.count;
        while (idx < end) idx = printStmt(state, idx);
      }
    }
  }
  if (!hasPrintedAlg && fn.algorithmSections.length === 0 && fn.hasAlgorithmSection) {
    state.out.write("algorithm\n");
    hasPrintedAlg = true;
  }

  if (fn.equationAnnotations.length > 0) {
    if (!hasEq) {
      state.out.write("equation\n");
    }
    state.out.write(indent(state) + "annotation(" + fn.equationAnnotations.join(", ") + ");\n");
  }

  if (fn.algorithmAnnotations.length > 0) {
    if (!hasPrintedAlg) {
      state.out.write("algorithm\n");
    }
    state.out.write(indent(state) + "annotation(" + fn.algorithmAnnotations.join(", ") + ");\n");
  }

  if (fn.externalDecl) {
    let decl = fn.externalDecl.replace(/\s+/g, " ").trim();
    decl = decl.replace(/ ?= ?/, " = ");
    decl = decl.replace(/,([^\s])/g, ", $1");
    if (!decl.endsWith(";")) decl += ";";
    state.out.write("\n  " + decl + "\n");
  }
  const fnDisplayNameEnd = normalizeOmcFunctionName(state, fn.name);
  state.out.write("end " + fnDisplayNameEnd + ";");

  if (!state.omcCompatibility) {
    const uniqueNested = Array.from(new Set(fn.functions.values())).filter(
      (nested) => nested !== fn && !state.visitedFunctions.has(nested),
    );
    for (const nested of uniqueNested) {
      state.out.write("\n\n");
      printFunction(state, nested);
    }
  }

  state.arena = oldArena;
}

/**
 * Formats and prints a complete flattened DAE arena.
 */
export function printDAE(
  state: PrinterState,
  dae: DAEBuilder,
  printFnCb: (fn: DAEBuilder) => void = (fn) => printFunction(state, fn),
): void {
  state.visitedFunctions.clear();
  const calledFnNames = new Set<string>();
  const collectCalls = (builder: DAEBuilder) => {
    if (!builder) return;
    for (let i = 0; i < builder.exprCount; i++) {
      if (builder.getExprKind(i) === ExprKind.Call) {
        const fnName = builder.interner.resolve(builder.getExprData1(i));
        if (fnName) calledFnNames.add(fnName);
      }
    }
  };
  collectCalls(dae);
  for (const fn of dae.functions.values()) {
    collectCalls(fn);
  }

  const activeCalledFnNames = new Set<string>();
  const visitedExprsByBuilder = new Map<DAEBuilder, Set<number>>();
  const walkExprCalls = (builder: DAEBuilder, id: number) => {
    if (id < 0) return;
    let visited = visitedExprsByBuilder.get(builder);
    if (!visited) {
      visited = new Set<number>();
      visitedExprsByBuilder.set(builder, visited);
    }
    if (visited.has(id)) return;
    visited.add(id);
    const k = builder.getExprKind(id);
    switch (k) {
      case ExprKind.Call: {
        const fnName = builder.interner.resolve(builder.getExprData1(id));
        if (fnName) {
          activeCalledFnNames.add(fnName);
          calledFnNames.add(fnName);
        }
        const argCount = builder.getExprRight(id);
        if (argCount > 0) walkExprCalls(builder, builder.getExprLeft(id));
        for (let i = 1; i < argCount; i++) {
          walkExprCalls(builder, builder.getExprLeft(id + i));
        }
        break;
      }
      case ExprKind.Binary: {
        walkExprCalls(builder, builder.getExprLeft(id));
        walkExprCalls(builder, builder.getExprRight(id));
        break;
      }
      case ExprKind.Unary:
      case ExprKind.Negate: {
        walkExprCalls(builder, builder.getExprLeft(id));
        break;
      }
      case ExprKind.Der:
      case ExprKind.Pre: {
        walkExprCalls(builder, builder.getExprData1(id));
        break;
      }
      case ExprKind.IfElse: {
        walkExprCalls(builder, builder.getExprData1(id));
        walkExprCalls(builder, builder.getExprLeft(id));
        walkExprCalls(builder, builder.getExprRight(id));
        break;
      }
      case ExprKind.Range: {
        walkExprCalls(builder, builder.getExprData1(id));
        const step = builder.getExprLeft(id);
        if (step >= 0) walkExprCalls(builder, step);
        walkExprCalls(builder, builder.getExprRight(id));
        break;
      }
      case ExprKind.ArrayCtor: {
        const count = builder.getExprData1(id);
        const redirect = builder.getExprRight(id);
        const baseId = redirect >= 0 ? redirect : id;
        if (count > 0) walkExprCalls(builder, builder.getExprLeft(id));
        for (let i = 1; i < count; i++) {
          walkExprCalls(builder, builder.getExprLeft(baseId + i));
        }
        break;
      }
      case ExprKind.Subscript: {
        walkExprCalls(builder, builder.getExprData1(id));
        const scount = builder.getExprRight(id);
        if (scount > 0) walkExprCalls(builder, builder.getExprLeft(id));
        for (let i = 1; i < scount; i++) {
          walkExprCalls(builder, builder.getExprLeft(id + i));
        }
        break;
      }
      case ExprKind.Tuple: {
        const tcount = builder.getExprData1(id);
        if (tcount > 0) walkExprCalls(builder, builder.getExprLeft(id));
        for (let i = 1; i < tcount; i++) {
          walkExprCalls(builder, builder.getExprLeft(id + i));
        }
        break;
      }
      case ExprKind.Comprehension: {
        walkExprCalls(builder, builder.getExprLeft(id));
        break;
      }
      case ExprKind.Name: {
        const str = builder.interner.resolve(builder.getExprData1(id));
        if (str && str.includes("(")) {
          for (const fn of dae.functions.values()) {
            const baseName = fn.name.split(".").pop()!;
            const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (
              new RegExp(`\\b${esc(fn.name)}\\s*\\(`).test(str) ||
              new RegExp(`\\b${esc(baseName)}\\s*\\(`).test(str)
            ) {
              activeCalledFnNames.add(fn.name);
              activeCalledFnNames.add(baseName);
              calledFnNames.add(fn.name);
            }
          }
        }
        break;
      }
      default:
        break;
    }
  };

  const walkInlineEqCalls = (builder: DAEBuilder, body: InlineEqBody): void => {
    walkExprCalls(builder, body.lhsExprId);
    walkExprCalls(builder, body.rhsExprId);
    for (const sub of body.thenEquations ?? []) {
      walkInlineEqCalls(builder, sub);
    }
    for (const clause of body.elseIfClauses ?? []) {
      walkExprCalls(builder, clause.conditionExprId);
      for (const sub of clause.bodyEquations) {
        walkInlineEqCalls(builder, sub);
      }
    }
    for (const sub of body.elseEquations ?? []) {
      walkInlineEqCalls(builder, sub);
    }
    for (const sub of body.bodyEquations ?? []) {
      walkInlineEqCalls(builder, sub);
    }
  };

  const walkEquations = (builder: DAEBuilder) => {
    for (let i = 0; i < builder.eqCount; i++) {
      if (builder.isEqRemoved(i)) continue;
      walkExprCalls(builder, builder.getEqLhs(i));
      walkExprCalls(builder, builder.getEqRhs(i));
      const ifMeta = builder.getIfEquationMeta(i);
      if (ifMeta) {
        walkExprCalls(builder, ifMeta.conditionExprId);
        for (const body of ifMeta.thenEquations) {
          walkInlineEqCalls(builder, body);
        }
        for (const clause of ifMeta.elseIfClauses) {
          walkExprCalls(builder, clause.conditionExprId);
          for (const body of clause.bodyEquations) {
            walkInlineEqCalls(builder, body);
          }
        }
        for (const body of ifMeta.elseEquations ?? []) {
          walkInlineEqCalls(builder, body);
        }
      }
      const whenMeta = builder.getWhenEquationMeta(i);
      if (whenMeta) {
        walkExprCalls(builder, whenMeta.conditionExprId);
        for (const body of whenMeta.bodyEquations) {
          walkInlineEqCalls(builder, body);
        }
        for (const clause of whenMeta.elseWhenClauses) {
          walkExprCalls(builder, clause.conditionExprId);
          for (const body of clause.bodyEquations) {
            walkInlineEqCalls(builder, body);
          }
        }
        for (const body of whenMeta.elseEquations ?? []) {
          walkInlineEqCalls(builder, body);
        }
      }
      const forMeta = builder.getForEquationMeta(i);
      if (forMeta) {
        walkExprCalls(builder, forMeta.rangeExprId);
        for (const body of forMeta.bodyEquations) {
          walkInlineEqCalls(builder, body);
        }
      }
    }
  };

  const walkStmtCalls = (builder: DAEBuilder, idx: number): number => {
    const k = builder.getStmtKind(idx);
    switch (k) {
      case StmtKind.Assignment: {
        const lhsId = builder.getStmtData1(idx);
        const rhsId = builder.getStmtLeft(idx);
        walkExprCalls(builder, lhsId);
        walkExprCalls(builder, rhsId);
        return idx + 1;
      }
      case StmtKind.ProcedureCall: {
        const callId = builder.getStmtData1(idx);
        walkExprCalls(builder, callId);
        return idx + 1;
      }
      case StmtKind.ComplexAssignment: {
        const srcId = builder.getStmtLeft(idx);
        walkExprCalls(builder, srcId);
        const tcount = builder.getStmtData1(idx);
        return idx + 1 + tcount;
      }
      case StmtKind.If: {
        const condId = builder.getStmtData1(idx);
        walkExprCalls(builder, condId);
        const thenCount = builder.getStmtLeft(idx);
        const branchCount = builder.getStmtRight(idx);
        let next = idx + 1;
        for (let i = 0; i < thenCount; i++) next = walkStmtCalls(builder, next);
        for (let b = 0; b < branchCount; b++) {
          if (builder.getStmtKind(next) === StmtKind.Block) {
            const bCond = builder.getStmtData1(next);
            if (bCond >= 0) walkExprCalls(builder, bCond);
            const bStmtCount = builder.getStmtLeft(next);
            next++;
            for (let j = 0; j < bStmtCount; j++) next = walkStmtCalls(builder, next);
          } else {
            next = walkStmtCalls(builder, next);
          }
        }
        return next;
      }
      case StmtKind.For: {
        const rangeId = builder.getStmtLeft(idx);
        walkExprCalls(builder, rangeId);
        const bodyCount = builder.getStmtRight(idx);
        let next = idx + 1;
        for (let i = 0; i < bodyCount; i++) next = walkStmtCalls(builder, next);
        return next;
      }
      case StmtKind.While: {
        const condId = builder.getStmtData1(idx);
        walkExprCalls(builder, condId);
        const bodyCount = builder.getStmtLeft(idx);
        let next = idx + 1;
        for (let i = 0; i < bodyCount; i++) next = walkStmtCalls(builder, next);
        return next;
      }
      case StmtKind.When: {
        const condId = builder.getStmtData1(idx);
        walkExprCalls(builder, condId);
        const bodyCount = builder.getStmtLeft(idx);
        const elseWhenCount = builder.getStmtRight(idx);
        let next = idx + 1;
        for (let i = 0; i < bodyCount; i++) next = walkStmtCalls(builder, next);
        for (let b = 0; b < elseWhenCount; b++) {
          if (builder.getStmtKind(next) === StmtKind.Block) {
            const bCond = builder.getStmtData1(next);
            if (bCond >= 0) walkExprCalls(builder, bCond);
            const bStmtCount = builder.getStmtLeft(next);
            next++;
            for (let j = 0; j < bStmtCount; j++) next = walkStmtCalls(builder, next);
          } else {
            next = walkStmtCalls(builder, next);
          }
        }
        return next;
      }
      default:
        return idx + 1;
    }
  };

  walkEquations(dae);
  for (let i = 0; i < dae.varCount; i++) {
    const expr = dae.getVarExpression(i);
    if (expr !== undefined && expr >= 0) walkExprCalls(dae, expr);
  }
  for (const sec of dae.algorithmSections) {
    let idx = sec.start;
    const end = sec.start + sec.count;
    while (idx < end) idx = walkStmtCalls(dae, idx);
  }
  for (const sec of dae.initialAlgorithmSections ?? []) {
    let idx = sec.start;
    const end = sec.start + sec.count;
    while (idx < end) idx = walkStmtCalls(dae, idx);
  }

  let activeChanged = true;
  while (activeChanged) {
    activeChanged = false;
    const prevSize = activeCalledFnNames.size;
    for (const fn of dae.functions.values()) {
      const baseName = fn.name.split(".").pop()!;
      const isFnActive =
        activeCalledFnNames.has(fn.name) ||
        activeCalledFnNames.has(baseName) ||
        Array.from(activeCalledFnNames).some((c) => c.endsWith(`.${fn.name}`) || c.endsWith(`.${baseName}`));
      if (isFnActive) {
        walkEquations(fn);
        for (let i = 0; i < fn.varCount; i++) {
          const expr = fn.getVarExpression(i);
          if (expr !== undefined && expr >= 0) walkExprCalls(fn, expr);
        }
        for (const sec of fn.algorithmSections) {
          let idx = sec.start;
          const end = sec.start + sec.count;
          while (idx < end) idx = walkStmtCalls(fn, idx);
        }
      }
    }
    if (activeCalledFnNames.size > prevSize) activeChanged = true;
  }

  state.isOldFrontend = Boolean(dae.extensionMetadata?.["isOldFrontend"]);
  const isOldFrontend = state.isOldFrontend;

  const usedTypeNames = new Set<string>();
  for (let i = 0; i < dae.varCount; i++) {
    const ct = dae.getVarCustomType(i);
    if (ct) {
      usedTypeNames.add(ct);
      const base = ct.split(".").pop();
      if (base) usedTypeNames.add(base);
    }
  }
  let typesChanged = true;
  while (typesChanged) {
    typesChanged = false;
    const prevCount = usedTypeNames.size;
    for (const fn of dae.functions.values()) {
      const baseName = fn.name.split(".").pop()!;
      if (state.omcCompatibility && !isOldFrontend && dae.classKind !== "function") {
        const isFnActive =
          activeCalledFnNames.has(fn.name) ||
          activeCalledFnNames.has(baseName) ||
          Array.from(activeCalledFnNames).some((c) => c.endsWith(`.${fn.name}`) || c.endsWith(`.${baseName}`));
        const isTypeActive = usedTypeNames.has(fn.name) || usedTypeNames.has(baseName);
        if (!isFnActive && !isTypeActive) continue;
      }
      const isRecordCtor = fn.description?.startsWith("Automatically generated record constructor");
      if (
        !isRecordCtor ||
        isOldFrontend ||
        calledFnNames.has(fn.name) ||
        calledFnNames.has(baseName) ||
        usedTypeNames.has(fn.name) ||
        usedTypeNames.has(baseName)
      ) {
        for (let i = 0; i < fn.varCount; i++) {
          const ct = fn.getVarCustomType(i);
          if (ct) {
            usedTypeNames.add(ct);
            const base = ct.split(".").pop();
            if (base) usedTypeNames.add(base);
          }
        }
      }
    }
    if (usedTypeNames.size > prevCount) typesChanged = true;
  }

  const uniqueFns = Array.from(new Set(dae.functions.values())).filter((fn) => {
    if (
      fn.wasInlined ||
      fn.isEarlyInline ||
      (fn.externalDecl && fn.externalDecl.includes('"builtin"')) ||
      fn.name === "String" ||
      fn.name === "Real" ||
      fn.name === "Integer" ||
      fn.name === "Boolean"
    ) {
      return false;
    }
    if (
      fn.isNestedMember &&
      !fn.wasCalled &&
      !calledFnNames.has(fn.name) &&
      !calledFnNames.has(fn.name.split(".").pop()!)
    ) {
      return false;
    }
    if (fn.wasInlined) {
      return false;
    }
    if (state.omcCompatibility && !isOldFrontend) {
      if (fn.name.includes("$")) {
        return false;
      }
      if (dae.classKind !== "function") {
        const baseName = fn.name.split(".").pop()!;
        const ctorIdx = fn.name.indexOf(".'constructor'.");
        const parentTypeName =
          ctorIdx > 0
            ? fn.name.slice(0, ctorIdx)
            : (baseName === "constructor" || baseName === "destructor" || baseName === "equalityConstraint") &&
                fn.name.includes(".")
              ? fn.name.slice(0, fn.name.lastIndexOf("."))
              : "";
        const isCalled =
          activeCalledFnNames.has(fn.name) ||
          activeCalledFnNames.has(baseName) ||
          Array.from(activeCalledFnNames).some((c) => c.endsWith(`.${fn.name}`) || c.endsWith(`.${baseName}`));
        const isTypeUsed =
          usedTypeNames.has(fn.name) ||
          usedTypeNames.has(baseName) ||
          (parentTypeName !== "" &&
            (usedTypeNames.has(parentTypeName) || usedTypeNames.has(parentTypeName.split(".").pop()!))) ||
          Boolean(fn.isDerivativeFunction);
        const hasActiveOp =
          Boolean(fn.isOperatorRecord || fn.extensionMetadata?.isOperatorRecord) &&
          Array.from(activeCalledFnNames).some((c) => c.startsWith(`${fn.name}.'`) || c.startsWith(`${baseName}.'`));
        if (!isCalled && !isTypeUsed && !hasActiveOp) {
          return false;
        }
      }
    }
    return true;
  });
  if (process.env["DEBUG_FNS"]) {
    console.log(
      "DEBUG_PRINT_DAE:",
      Array.from(dae.functions.keys()),
      "uniqueFns=",
      uniqueFns.map((f) => f.name),
    );
  }
  const extObjClasses = new Map<string, number>();
  for (const fn of uniqueFns) {
    if (fn.name.endsWith(".constructor") || fn.name.endsWith(".destructor")) {
      const clsName = fn.name.slice(0, fn.name.lastIndexOf("."));
      if (!extObjClasses.has(clsName)) {
        extObjClasses.set(clsName, extObjClasses.size + 1);
      }
    }
  }
  const fnUsesExtObj = (fn: DAEBuilder): boolean => {
    for (let i = 0; i < fn.varCount; i++) {
      const ct = fn.getVarCustomType(i);
      if (ct && (ct.includes("ExternalObject") || extObjClasses.has(ct))) return true;
    }
    return false;
  };
  const getOmcFnRank = (fn: DAEBuilder): [number, number, string] => {
    const name = fn.name;
    const lastDot = name.lastIndexOf(".");
    const parentCls = lastDot > 0 ? name.slice(0, lastDot) : "";
    const extClsRank = extObjClasses.get(parentCls);
    if (extClsRank !== undefined) {
      const methodRank = name.endsWith(".constructor") ? 0 : name.endsWith(".destructor") ? 1 : 2;
      return [extClsRank, methodRank, name];
    }
    if (extObjClasses.size > 0 && fnUsesExtObj(fn)) {
      return [0, 0, name];
    }
    const baseRank = extObjClasses.size + 1;
    return [baseRank, 0, name];
  };
  const sortedFns = state.omcCompatibility
    ? uniqueFns.sort((a, b) => {
        const rA = getOmcFnRank(a);
        const rB = getOmcFnRank(b);
        if (rA[0] !== rB[0]) return rA[0] - rB[0];
        if (rA[1] !== rB[1]) return rA[1] - rB[1];
        return rA[2] < rB[2] ? -1 : rA[2] > rB[2] ? 1 : 0;
      })
    : uniqueFns.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seenFnNames = new Set<string>();
  for (const fn of sortedFns) {
    if (fn.aliasTo) continue;
    const normFnName = normalizeOmcFunctionName(state, fn.name);
    if (state.visitedFunctions.has(fn) || seenFnNames.has(normFnName)) continue;
    seenFnNames.add(normFnName);
    printFnCb(fn);
    state.out.write("\n\n");
  }

  if (state.omcCompatibility) {
    state.out.write("class " + dae.name);
  } else {
    state.out.write(dae.classKind + " " + dae.name);
  }
  if (dae.description) state.out.write(' "' + dae.description + '"');
  state.out.write("\n");

  const stateVarIndices = new Set<number>();
  const stateEqIndices = new Set<number>();
  if (dae.ignoredEqIndices) {
    for (const eqIdx of dae.ignoredEqIndices) {
      stateEqIndices.add(eqIdx);
    }
  }
  const collectStateElements = (sm: ArenaStateMachine) => {
    if (sm.initialStateEqIdx !== undefined && sm.initialStateEqIdx >= 0) {
      stateEqIndices.add(sm.initialStateEqIdx);
    }
    if (sm.transitionEqIndices) {
      for (const eqIdx of sm.transitionEqIndices) stateEqIndices.add(eqIdx);
    }
    for (const st of sm.states) {
      if (st.varIndices) {
        for (const vIdx of st.varIndices) stateVarIndices.add(vIdx);
      }
      if (st.eqIndices) {
        for (const eqIdx of st.eqIndices) stateEqIndices.add(eqIdx);
      }
      if (st.stateMachines) {
        for (const childSm of st.stateMachines) collectStateElements(childSm);
      }
    }
  };
  if (dae.stateMachines) {
    for (const sm of dae.stateMachines) {
      collectStateElements(sm);
    }
  }

  const varIndices: number[] = [];
  for (let i = 0; i < dae.varCount; i++) {
    if (!dae.isVarRemoved(i) && !stateVarIndices.has(i)) varIndices.push(i);
  }
  if (state.omcCompatibility) {
    const virtualVars: number[] = [];
    const normalVars: number[] = [];
    for (const idx of varIndices) {
      if (dae.isVarVirtual(idx) || dae.getVarDescription(idx) === "virtual variable in expandable connector") {
        virtualVars.push(idx);
      } else {
        normalVars.push(idx);
      }
    }
    virtualVars.sort((idxA, idxB) => {
      const nameA = dae.getVarName(idxA);
      const nameB = dae.getVarName(idxB);
      const dotA = nameA.lastIndexOf(".");
      const dotB = nameB.lastIndexOf(".");
      const prefixA = dotA !== -1 ? nameA.slice(0, dotA) : "";
      const prefixB = dotB !== -1 ? nameB.slice(0, dotB) : "";
      if (prefixA === prefixB && prefixA !== "") {
        const flowA = dae.isVarFlow(idxA) ? 1 : 0;
        const flowB = dae.isVarFlow(idxB) ? 1 : 0;
        if (flowA !== flowB) return flowB - flowA;
      }
      const mA = nameA.match(/^([^[]+)\[(\d+)\](.*)$/);
      const mB = nameB.match(/^([^[]+)\[(\d+)\](.*)$/);
      if (mA && mB && mA[1] === mB[1] && mA[3] === mB[3]) {
        return parseInt(mB[2]!, 10) - parseInt(mA[2]!, 10);
      }
      return 0;
    });
    varIndices.length = 0;
    varIndices.push(...virtualVars, ...normalVars);
  }
  for (const idx of varIndices) {
    printVar(state, idx);
  }

  let hasInitEq = false;
  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i)) continue;
    const ek = dae.getEqKind(i);
    if (ek === EqKind.InitialSimple || ek === EqKind.InitialFor || ek === EqKind.InitialFunctionCall) {
      if (!hasInitEq) {
        state.out.write("initial equation\n");
        hasInitEq = true;
      }
      printEq(state, i);
    }
  }

  for (const sec of dae.initialAlgorithmSections) {
    if (sec.count > 0) {
      if (!isOldFrontend && state.omcCompatibility) {
        const prev = state.out;
        let buf = "";
        state.out = { write: (s: string) => (buf += s) };
        let idx = sec.start;
        const end = sec.start + sec.count;
        while (idx < end) idx = printStmt(state, idx);
        state.out = prev;
        if (buf.length > 0) {
          state.out.write("initial algorithm\n");
          state.out.write(buf);
        }
      } else {
        state.out.write("initial algorithm\n");
        let idx = sec.start;
        const end = sec.start + sec.count;
        while (idx < end) idx = printStmt(state, idx);
      }
    }
  }

  if (dae.stateMachines && dae.stateMachines.length > 0) {
    for (const sm of dae.stateMachines) {
      printStateMachine(state, sm, 0);
    }
  }

  let hasEq = false;
  const eqIndices: number[] = [];
  for (let i = 0; i < dae.eqCount; i++) eqIndices.push(i);

  if (state.omcCompatibility) {
    eqIndices.sort((a, b) => {
      const orderA = dae.getEqOrder(a) ?? a;
      const orderB = dae.getEqOrder(b) ?? b;
      if (orderA !== orderB) return orderA - orderB;
      return a - b;
    });
  }

  for (const i of eqIndices) {
    if (dae.isEqRemoved(i)) continue;
    if (stateEqIndices.has(i)) continue;
    const ek = dae.getEqKind(i);
    if (
      ek === EqKind.InitialSimple ||
      ek === EqKind.InitialFor ||
      ek === EqKind.InitialFunctionCall ||
      ek === EqKind.Connect
    ) {
      continue;
    }
    if (isDeclarationBinding(dae, i)) continue;
    if (!hasEq) {
      state.out.write("equation\n");
      hasEq = true;
    }
    printEq(state, i);
  }

  if (dae.equationAnnotations.length > 0) {
    if (!hasEq && !state.omcCompatibility) {
      state.out.write("equation\n");
    }
    state.out.write(indent(state) + "annotation(" + dae.equationAnnotations.join(", ") + ");\n");
  }

  let hasPrintedAlgSec = false;
  for (const sec of dae.algorithmSections) {
    if (!isOldFrontend && state.omcCompatibility) {
      const prev = state.out;
      let buf = "";
      state.out = { write: (s: string) => (buf += s) };
      let idx = sec.start;
      const end = sec.start + sec.count;
      while (idx < end) idx = printStmt(state, idx);
      state.out = prev;
      if (buf.length > 0) {
        state.out.write("algorithm\n");
        state.out.write(buf);
        hasPrintedAlgSec = true;
      }
    } else {
      state.out.write("algorithm\n");
      let idx = sec.start;
      const end = sec.start + sec.count;
      while (idx < end) idx = printStmt(state, idx);
      hasPrintedAlgSec = true;
    }
  }
  if (!hasPrintedAlgSec && dae.algorithmSections.length === 0 && dae.hasAlgorithmSection) {
    state.out.write("algorithm\n");
  }

  if (dae.algorithmAnnotations.length > 0) {
    if (!hasPrintedAlgSec) {
      state.out.write("algorithm\n");
    }
    state.out.write(indent(state) + "annotation(" + dae.algorithmAnnotations.join(", ") + ");\n");
  }

  state.out.write("end " + dae.name + ";\n");
}
