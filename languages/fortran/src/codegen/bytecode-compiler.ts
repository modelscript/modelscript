// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Procedural Fortran Bytecode Compiler targeting `@modelscript/runtime`'s shared
 * linear-memory AssemblyScript VM (`pvm_step` / `pvm_simulate`).
 */

import {
  ProceduralBytecodeBuilder,
  PvmMath1,
  PvmMath2,
  PvmOp,
  type CompiledProceduralBytecode,
  type PvmArrayDescriptor,
} from "@modelscript/runtime";
import type { FortranArraySpec, FortranExpr, FortranModuleAst, FortranStmt, FortranUnitAst } from "../ast.js";
import type { PreprocessedFortran } from "../preprocessor.js";

class UnsupportedFortranBytecodeError extends Error {}

interface FuncCompileInfo {
  unit: FortranUnitAst;
  startPc: number;
  frameSize: number;
  callPatches: number[];
}

export interface CompiledFortranBytecode {
  bytecode: CompiledProceduralBytecode;
  slotByUpper: Map<string, number>;
}

/**
 * Compiles a `FortranModuleAst` + preprocessed metadata into shared procedural VM bytecode.
 * Returns `null` if the routine uses constructs outside the numeric VM subset
 * (e.g. `ALLOCATE`/`DEALLOCATE`, `STORC`, array slices/constructors, or external subroutines).
 */
export function compileFortranToBytecode(
  moduleAst: FortranModuleAst,
  prep: PreprocessedFortran,
): CompiledFortranBytecode | null {
  try {
    const b = new ProceduralBytecodeBuilder();
    b.numStatesReal = Math.max(prep.numRealStates, 8);
    b.numStatesInt = Math.max(prep.numIntStates, 8);

    const entry = moduleAst.entryUnit;
    const sig = entry.signature;

    for (const p of prep.referencedPorts) b.allocInputPort(p);
    for (const p of prep.assignedPorts) b.allocOutputPort(p);

    const slotByUpper = new Map<string, number>();
    const slotNamesByIdx: string[] = [];
    const allocCanonicalSlot = (name: string, initialValue?: number): number => {
      const upper = name.toUpperCase();
      const existing = slotByUpper.get(upper);
      if (existing !== undefined) {
        if (initialValue !== undefined) {
          b.allocSlot(slotNamesByIdx[existing]!, initialValue);
        }
        return existing;
      }
      const idx = b.allocSlot(name, initialValue);
      slotByUpper.set(upper, idx);
      slotNamesByIdx[idx] = name;
      return idx;
    };

    // Seed module & unit constants, inputs, outputs, and locals in deterministic order
    for (const [cName, cVal] of Object.entries(moduleAst.moduleConstants)) {
      allocCanonicalSlot(cName, cVal);
    }
    for (const [cName, cVal] of Object.entries(sig.constants)) {
      allocCanonicalSlot(cName, cVal);
    }
    for (const out of sig.outputs) allocCanonicalSlot(out);
    for (const loc of sig.locals) allocCanonicalSlot(loc);
    for (const inp of sig.inputs) {
      allocCanonicalSlot(inp);
      b.allocInputPort(inp);
    }

    // Allocate fixed-size arrays in the VM heap
    const arraySpecs = new Map<string, { spec: FortranArraySpec; desc: PvmArrayDescriptor }>();
    for (const [aName, spec] of Object.entries(sig.arrays)) {
      if (spec.allocatable || spec.dims.length === 0) {
        continue;
      }
      let total = 1;
      for (const d of spec.dims) {
        total *= Math.max(0, d.upper - d.lower + 1);
      }
      const desc = b.allocArray(aName.toLowerCase(), total);
      arraySpecs.set(aName.toUpperCase(), { spec, desc });
    }

    // Collect inline and module helper FUNCTION and SUBROUTINE units
    const funcMap = new Map<string, FuncCompileInfo>();
    const subMap = new Map<string, FortranUnitAst>();
    for (const [uName, unit] of moduleAst.units.entries()) {
      if (unit !== entry) {
        if (unit.kind === "function") {
          funcMap.set(uName.toUpperCase(), {
            unit,
            startPc: 0,
            frameSize: unit.signature.args.length,
            callPatches: [],
          });
        } else if (unit.kind === "subroutine") {
          subMap.set(uName.toUpperCase(), unit);
        }
      }
    }
    for (const s of entry.stmts) {
      if (s.kind === "function") {
        const retVar = s.returnVar ?? s.name;
        const unit: FortranUnitAst = {
          name: s.name,
          kind: "function",
          returnVar: retVar,
          signature: {
            name: s.name,
            kind: "function",
            returnVar: retVar,
            args: s.params,
            inputs: s.params,
            outputs: [],
            locals: [retVar],
            constants: {},
            arrays: {},
          },
          stmts: s.body,
          calledRoutines: [],
          usedModules: [],
          startLine: s.line ?? 1,
          endLine: s.line ?? 1,
        };
        funcMap.set(s.name.toUpperCase(), {
          unit,
          startPc: 0,
          frameSize: s.params.length,
          callPatches: [],
        });
      } else if (s.kind === "subroutine") {
        if (entry.stmts.length === 1 && s.name.toUpperCase() === entry.name.toUpperCase()) {
          continue;
        }
        const unit: FortranUnitAst = {
          name: s.name,
          kind: "subroutine",
          signature: {
            name: s.name,
            kind: "subroutine",
            args: s.params,
            inputs: [],
            outputs: s.params,
            locals: [],
            constants: {},
            arrays: {},
          },
          stmts: s.body,
          calledRoutines: [],
          usedModules: [],
          startLine: s.line ?? 1,
          endLine: s.line ?? 1,
        };
        subMap.set(s.name.toUpperCase(), unit);
      }
    }

    // Internal state pointer slots matching TS step-compiler defaults
    const nstorfSlot = b.allocSlot("__nstorf", 1);
    const nstoriSlot = b.allocSlot("__nstori", 1);
    b.emitConst(1);
    b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
    b.emitConst(1);
    b.emit1(PvmOp.STORE_SLOT, nstoriSlot);

    const exitStack: number[][] = [];
    const cycleStack: number[][] = [];
    const returnPatches: number[] = [];
    let scratchCounter = 0;

    interface ScopeCtx {
      inFunction: boolean;
      inSubroutine: boolean;
      inlineDepth: number;
      localUpperMap: Map<string, number>;
      frameNextLocal: { next: number };
      returnVarUpper?: string | undefined;
      subReturnPatches?: number[] | undefined;
      loopStackBase: number;
    }

    const allocFnLocal = (scope: ScopeCtx, name: string): number => {
      const upper = name.toUpperCase();
      const existing = scope.localUpperMap.get(upper);
      if (existing !== undefined) return existing;
      const idx = scope.frameNextLocal.next++;
      scope.localUpperMap.set(upper, idx);
      return idx;
    };

    const allocScopeLocal = (scope: ScopeCtx, name: string): number => {
      const upper = name.toUpperCase();
      const existing = scope.localUpperMap.get(upper);
      if (existing !== undefined) return existing;
      const idx = scope.inFunction ? scope.frameNextLocal.next++ : b.allocSlot(`__sub_${scratchCounter++}_${upper}`);
      scope.localUpperMap.set(upper, idx);
      return idx;
    };

    const allocScratch = (scope: ScopeCtx, prefix: string): { idx: number; loadOp: PvmOp; storeOp: PvmOp } => {
      const idx = scope.inFunction ? scope.frameNextLocal.next++ : b.allocSlot(`${prefix}_${scratchCounter++}`);
      return {
        idx,
        loadOp: scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT,
        storeOp: scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT,
      };
    };

    const emitLoadVar = (name: string, scope: ScopeCtx): void => {
      const upper = name.toUpperCase();
      if (upper === "NSTORF") {
        b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
        return;
      }
      if (upper === "NSTORI") {
        b.emit1(PvmOp.LOAD_SLOT, nstoriSlot);
        return;
      }
      if (scope.inFunction || scope.inSubroutine) {
        const lIdx = scope.localUpperMap.get(upper);
        if (lIdx !== undefined) {
          b.emit1(scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT, lIdx);
          return;
        }
      }
      const existingSlot = slotByUpper.get(upper);
      if (existingSlot !== undefined) {
        b.emit1(PvmOp.LOAD_SLOT, existingSlot);
        return;
      }
      // Fallback to input port or allocate a scalar slot
      const sIdx = allocCanonicalSlot(name);
      b.emit1(PvmOp.LOAD_SLOT, sIdx);
    };

    const emitStoreVar = (name: string, scope: ScopeCtx): void => {
      const upper = name.toUpperCase();
      if (upper === "NSTORF") {
        b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
        return;
      }
      if (upper === "NSTORI") {
        b.emit1(PvmOp.STORE_SLOT, nstoriSlot);
        return;
      }
      if (scope.inFunction || scope.inSubroutine) {
        const lIdx = allocScopeLocal(scope, name);
        b.emit1(scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT, lIdx);
        return;
      }
      const sIdx = allocCanonicalSlot(name);
      b.emit1(PvmOp.STORE_SLOT, sIdx);
    };

    const emitColumnMajorOffset = (spec: FortranArraySpec, subscripts: FortranExpr[], scope: ScopeCtx): void => {
      if (subscripts.length === 0 || spec.dims.length === 0) {
        b.emitConst(0);
        return;
      }
      let stride = 1;
      for (let d = 0; d < spec.dims.length; d++) {
        const bound = spec.dims[d]!;
        const subExpr = subscripts[d];
        if (subExpr) {
          emitExpr(subExpr, scope);
          if (bound.lower !== 0) {
            b.emitConst(bound.lower);
            b.emit(PvmOp.SUB);
          }
        } else {
          b.emitConst(0);
        }
        if (stride !== 1) {
          b.emitConst(stride);
          b.emit(PvmOp.MUL);
        }
        if (d > 0) {
          b.emit(PvmOp.ADD);
        }
        stride *= Math.max(1, bound.upper - bound.lower + 1);
      }
    };

    const emitExpr = (expr: FortranExpr, scope: ScopeCtx): void => {
      switch (expr.kind) {
        case "number":
          b.emitConst(expr.value);
          return;
        case "boolean":
          b.emitConst(expr.value ? 1 : 0);
          return;
        case "var":
          if (!scope.inFunction && !scope.inSubroutine && arraySpecs.has(expr.name.toUpperCase())) {
            throw new UnsupportedFortranBytecodeError(`whole-array expr ${expr.name}`);
          }
          emitLoadVar(expr.name, scope);
          return;
        case "port": {
          const pIdx = b.allocInputPort(expr.portName);
          b.emit1(PvmOp.LOAD_INPUT, pIdx);
          return;
        }
        case "special": {
          if (expr.name === "TIME") b.emit(PvmOp.LOAD_TIME);
          else if (expr.name === "DELT") b.emit(PvmOp.LOAD_DT);
          else if (expr.name === "FIRSTSTEP") b.emit(PvmOp.LOAD_FIRST_STEP);
          else if (expr.name === "TIMEZERO") {
            // time == 0 || firstStep
            b.emit(PvmOp.LOAD_TIME);
            b.emitConst(0);
            b.emit(PvmOp.EQ);
            b.emit(PvmOp.LOAD_FIRST_STEP);
            b.emit(PvmOp.OR);
          } else if (expr.name === "LASTSTEP") {
            b.emit(PvmOp.LOAD_LAST_STEP);
          } else {
            b.emitConst(0);
          }
          return;
        }
        case "state": {
          if (expr.array === "storc") throw new UnsupportedFortranBytecodeError("storc");
          emitExpr(expr.indexExpr, scope);
          b.emit(PvmOp.FORTRAN_STATE_IDX);
          if (expr.array === "stori") {
            b.emit(PvmOp.LOAD_STATE_INT);
          } else {
            b.emit(PvmOp.LOAD_STATE_REAL);
          }
          return;
        }
        case "arrayAccess": {
          const arrInfo = arraySpecs.get(expr.name.toUpperCase());
          if (arrInfo) {
            const subExprs: FortranExpr[] = [];
            for (const sub of expr.subscripts) {
              if (sub.kind !== "index") throw new UnsupportedFortranBytecodeError("array slice");
              subExprs.push(sub.expr);
            }
            emitColumnMajorOffset(arrInfo.spec, subExprs, scope);
            b.emit2(PvmOp.LOAD_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);
            return;
          }
          const fnInfo = funcMap.get(expr.name.toUpperCase());
          if (fnInfo) {
            for (const sub of expr.subscripts) {
              if (sub.kind !== "index") throw new UnsupportedFortranBytecodeError("slice in fn call");
              emitExpr(sub.expr, scope);
            }
            for (let i = expr.subscripts.length; i < fnInfo.unit.signature.args.length; i++) {
              b.emitConst(0);
            }
            const callPc = b.emit3(PvmOp.CALL, 0, fnInfo.unit.signature.args.length, fnInfo.unit.signature.args.length);
            fnInfo.callPatches.push(callPc);
            return;
          }
          throw new UnsupportedFortranBytecodeError(`array/call ${expr.name}`);
        }
        case "unary": {
          emitExpr(expr.expr, scope);
          if (expr.op === "-") b.emit(PvmOp.NEG);
          else if (expr.op === "!") b.emit(PvmOp.NOT);
          return;
        }
        case "binary": {
          emitExpr(expr.left, scope);
          emitExpr(expr.right, scope);
          switch (expr.op) {
            case "+":
              b.emit(PvmOp.ADD);
              return;
            case "-":
              b.emit(PvmOp.SUB);
              return;
            case "*":
              b.emit(PvmOp.MUL);
              return;
            case "/":
              b.emit(PvmOp.DIV);
              return;
            case "^":
              b.emit(PvmOp.POW);
              return;
            case "==":
              b.emit(PvmOp.EQ);
              return;
            case "!=":
              b.emit(PvmOp.NE);
              return;
            case "<":
              b.emit(PvmOp.LT);
              return;
            case "<=":
              b.emit(PvmOp.LE);
              return;
            case ">":
              b.emit(PvmOp.GT);
              return;
            case ">=":
              b.emit(PvmOp.GE);
              return;
            case "&&":
              b.emit(PvmOp.AND);
              return;
            case "||":
              b.emit(PvmOp.OR);
              return;
          }
          return;
        }
        case "math": {
          const fn = expr.func.toLowerCase();
          if (fn === "size" && expr.args.length >= 1 && expr.args[0]!.kind === "var") {
            const arrInfo = arraySpecs.get(expr.args[0]!.name.toUpperCase());
            if (arrInfo) {
              b.emitConst(arrInfo.desc.len);
              return;
            }
          }
          if (
            (fn === "sum" || fn === "maxval" || fn === "minval") &&
            expr.args.length >= 1 &&
            expr.args[0]!.kind === "var"
          ) {
            const arrInfo = arraySpecs.get(expr.args[0]!.name.toUpperCase());
            if (arrInfo) {
              if (arrInfo.desc.len <= 0) {
                b.emitConst(0);
                return;
              }
              const loadOp = scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT;
              const storeOp = scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT;
              const accSlot = scope.inFunction
                ? allocFnLocal(scope, `__arr_acc_${scratchCounter++}`)
                : b.allocSlot(`__arr_acc_${scratchCounter++}`);
              const idxSlot = scope.inFunction
                ? allocFnLocal(scope, `__arr_idx_${scratchCounter++}`)
                : b.allocSlot(`__arr_idx_${scratchCounter++}`);

              if (fn === "sum") {
                b.emitConst(0);
                b.emit1(storeOp, accSlot);
                b.emitConst(0);
                b.emit1(storeOp, idxSlot);
              } else {
                b.emitConst(0);
                b.emit2(PvmOp.LOAD_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);
                b.emit1(storeOp, accSlot);
                b.emitConst(1);
                b.emit1(storeOp, idxSlot);
              }

              const loopPc = b.pc;
              b.emit1(loadOp, idxSlot);
              b.emitConst(arrInfo.desc.len);
              b.emit(PvmOp.LT);
              const exitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

              b.emit1(loadOp, accSlot);
              b.emit1(loadOp, idxSlot);
              b.emit2(PvmOp.LOAD_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);
              if (fn === "sum") {
                b.emit(PvmOp.ADD);
              } else {
                b.emit1(PvmOp.MATH_2, fn === "maxval" ? PvmMath2.MAX : PvmMath2.MIN);
              }
              b.emit1(storeOp, accSlot);

              b.emit1(loadOp, idxSlot);
              b.emitConst(1);
              b.emit(PvmOp.ADD);
              b.emit1(storeOp, idxSlot);
              const backJmp = b.emitJump(PvmOp.JMP);
              b.patchJump(backJmp, loopPc);
              b.patchJump(exitJmp);

              b.emit1(loadOp, accSlot);
              return;
            }
          }
          if (
            fn === "dot_product" &&
            expr.args.length >= 2 &&
            expr.args[0]!.kind === "var" &&
            expr.args[1]!.kind === "var"
          ) {
            const aInfo = arraySpecs.get(expr.args[0]!.name.toUpperCase());
            const bInfo = arraySpecs.get(expr.args[1]!.name.toUpperCase());
            if (aInfo && bInfo) {
              const len = Math.min(aInfo.desc.len, bInfo.desc.len);
              if (len <= 0) {
                b.emitConst(0);
                return;
              }
              const loadOp = scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT;
              const storeOp = scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT;
              const accSlot = scope.inFunction
                ? allocFnLocal(scope, `__dot_acc_${scratchCounter++}`)
                : b.allocSlot(`__dot_acc_${scratchCounter++}`);
              const idxSlot = scope.inFunction
                ? allocFnLocal(scope, `__dot_idx_${scratchCounter++}`)
                : b.allocSlot(`__dot_idx_${scratchCounter++}`);

              b.emitConst(0);
              b.emit1(storeOp, accSlot);
              b.emitConst(0);
              b.emit1(storeOp, idxSlot);

              const loopPc = b.pc;
              b.emit1(loadOp, idxSlot);
              b.emitConst(len);
              b.emit(PvmOp.LT);
              const exitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

              b.emit1(loadOp, accSlot);
              b.emit1(loadOp, idxSlot);
              b.emit2(PvmOp.LOAD_ARR, aInfo.desc.baseOffset, aInfo.desc.len);
              b.emit1(loadOp, idxSlot);
              b.emit2(PvmOp.LOAD_ARR, bInfo.desc.baseOffset, bInfo.desc.len);
              b.emit(PvmOp.MUL);
              b.emit(PvmOp.ADD);
              b.emit1(storeOp, accSlot);

              b.emit1(loadOp, idxSlot);
              b.emitConst(1);
              b.emit(PvmOp.ADD);
              b.emit1(storeOp, idxSlot);
              const backJmp = b.emitJump(PvmOp.JMP);
              b.patchJump(backJmp, loopPc);
              b.patchJump(exitJmp);

              b.emit1(loadOp, accSlot);
              return;
            }
          }
          if (
            fn === "sum" ||
            fn === "maxval" ||
            fn === "minval" ||
            fn === "size" ||
            fn === "dot_product" ||
            fn === "matmul"
          ) {
            throw new UnsupportedFortranBytecodeError(`array intrinsic ${fn}`);
          }
          if (fn === "min" || fn === "max") {
            if (expr.args.length === 0) {
              b.emitConst(0);
              return;
            }
            emitExpr(expr.args[0]!, scope);
            for (let i = 1; i < expr.args.length; i++) {
              emitExpr(expr.args[i]!, scope);
              b.emit1(PvmOp.MATH_2, fn === "min" ? PvmMath2.MIN : PvmMath2.MAX);
            }
            return;
          }
          if (expr.args.length === 1) {
            emitExpr(expr.args[0]!, scope);
            if (fn === "int") {
              b.emit(PvmOp.CAST_I32);
              return;
            }
            if (fn === "real" || fn === "dble") {
              return;
            }
            if (fn === "asin" || fn === "acos") {
              b.emitConst(-1);
              b.emitConst(1);
              b.emit(PvmOp.EMT_LIMITER);
              b.emit1(PvmOp.MATH_1, fn === "asin" ? PvmMath1.ASIN : PvmMath1.ACOS);
              return;
            }
            if (fn === "exp") {
              b.emitConst(-100);
              b.emitConst(100);
              b.emit(PvmOp.EMT_LIMITER);
              b.emit1(PvmOp.MATH_1, PvmMath1.EXP);
              return;
            }
            if (fn === "log" || fn === "log10") {
              b.emitConst(1e-12);
              b.emit1(PvmOp.MATH_2, PvmMath2.MAX);
              b.emit1(PvmOp.MATH_1, fn === "log" ? PvmMath1.LOG : PvmMath1.LOG10);
              return;
            }
            const m1: Record<string, PvmMath1> = {
              sin: PvmMath1.SIN,
              cos: PvmMath1.COS,
              tan: PvmMath1.TAN,
              atan: PvmMath1.ATAN,
              sqrt: PvmMath1.SQRT,
              abs: PvmMath1.ABS,
              floor: PvmMath1.FLOOR,
              ceil: PvmMath1.CEIL,
              nint: PvmMath1.ROUND,
              sinh: PvmMath1.SINH,
              cosh: PvmMath1.COSH,
              tanh: PvmMath1.TANH,
            };
            const id = m1[fn];
            if (id !== undefined) {
              b.emit1(PvmOp.MATH_1, id);
              return;
            }
            const fnInfo = funcMap.get(expr.func.toUpperCase());
            if (fnInfo) {
              const callPc = b.emit3(
                PvmOp.CALL,
                0,
                fnInfo.unit.signature.args.length,
                fnInfo.unit.signature.args.length,
              );
              fnInfo.callPatches.push(callPc);
              return;
            }
            throw new UnsupportedFortranBytecodeError(`math1 ${fn}`);
          }
          if (expr.args.length === 2) {
            emitExpr(expr.args[0]!, scope);
            emitExpr(expr.args[1]!, scope);
            const m2: Record<string, PvmMath2> = {
              atan2: PvmMath2.ATAN2,
              mod: PvmMath2.MOD,
              sign: PvmMath2.COPYSIGN,
            };
            const id = m2[fn];
            if (id !== undefined) {
              b.emit1(PvmOp.MATH_2, id);
              return;
            }
            throw new UnsupportedFortranBytecodeError(`math2 ${fn}`);
          }
          throw new UnsupportedFortranBytecodeError(`math args ${fn}`);
        }
        default:
          throw new UnsupportedFortranBytecodeError(`expr ${expr.kind}`);
      }
    };

    const isArrayValuedExpr = (expr: FortranExpr, scope: ScopeCtx): boolean => {
      switch (expr.kind) {
        case "arrayConstructor":
          return true;
        case "var":
          return !scope.inFunction && !scope.inSubroutine && arraySpecs.has(expr.name.toUpperCase());
        case "arrayAccess":
          return expr.subscripts.some((s) => s.kind === "slice");
        case "math":
          return expr.func.toLowerCase() === "matmul";
        case "unary":
          return isArrayValuedExpr(expr.expr, scope);
        case "binary":
          return isArrayValuedExpr(expr.left, scope) || isArrayValuedExpr(expr.right, scope);
        default:
          return false;
      }
    };

    const emitAssignTarget = (
      target: Extract<FortranStmt, { kind: "assign" }>["target"],
      emitRhs: () => void,
      scope: ScopeCtx,
      rhsExpr?: FortranExpr,
    ): void => {
      if (target.type === "port") {
        const pIdx = b.allocOutputPort(target.portName);
        emitRhs();
        b.emit1(PvmOp.STORE_OUTPUT, pIdx);
        return;
      }
      if (target.type === "state") {
        if (target.array === "storc") throw new UnsupportedFortranBytecodeError("storc assign");
        emitExpr(target.indexExpr, scope);
        b.emit(PvmOp.FORTRAN_STATE_IDX);
        emitRhs();
        if (target.array === "stori") {
          b.emit(PvmOp.STORE_STATE_INT);
        } else {
          b.emit(PvmOp.STORE_STATE_REAL);
        }
        return;
      }
      if (target.type === "array") {
        const arrInfo = arraySpecs.get(target.name.toUpperCase());
        if (!arrInfo) throw new UnsupportedFortranBytecodeError(`undeclared array ${target.name}`);
        const subExprs: FortranExpr[] = [];
        for (const sub of target.subscripts) {
          if (sub.kind !== "index") throw new UnsupportedFortranBytecodeError("array slice assign");
          subExprs.push(sub.expr);
        }
        emitColumnMajorOffset(arrInfo.spec, subExprs, scope);
        emitRhs();
        b.emit2(PvmOp.STORE_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);
        return;
      }
      if (target.type === "var") {
        const arrInfo =
          !scope.inFunction && !scope.inSubroutine ? arraySpecs.get(target.name.toUpperCase()) : undefined;
        if (arrInfo) {
          if (!rhsExpr) {
            throw new UnsupportedFortranBytecodeError(`whole-array assign ${target.name}`);
          }
          // Whole-array copy: B = A
          if (rhsExpr.kind === "var") {
            const srcInfo = arraySpecs.get(rhsExpr.name.toUpperCase());
            if (srcInfo) {
              const len = Math.min(arrInfo.desc.len, srcInfo.desc.len);
              if (len <= 0) return;
              const idxVar = allocScratch(scope, "__arr_cp_idx");
              b.emitConst(0);
              b.emit1(idxVar.storeOp, idxVar.idx);
              const loopPc = b.pc;
              b.emit1(idxVar.loadOp, idxVar.idx);
              b.emitConst(len);
              b.emit(PvmOp.LT);
              const exitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

              b.emit1(idxVar.loadOp, idxVar.idx);
              b.emit1(idxVar.loadOp, idxVar.idx);
              b.emit2(PvmOp.LOAD_ARR, srcInfo.desc.baseOffset, srcInfo.desc.len);
              b.emit2(PvmOp.STORE_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);

              b.emit1(idxVar.loadOp, idxVar.idx);
              b.emitConst(1);
              b.emit(PvmOp.ADD);
              b.emit1(idxVar.storeOp, idxVar.idx);
              const backJmp = b.emitJump(PvmOp.JMP);
              b.patchJump(backJmp, loopPc);
              b.patchJump(exitJmp);
              return;
            }
          }
          // 2D fixed-size MATMUL(A, B) into target
          if (rhsExpr.kind === "math" && rhsExpr.func.toLowerCase() === "matmul" && rhsExpr.args.length >= 2) {
            const aArg = rhsExpr.args[0]!;
            const bArg = rhsExpr.args[1]!;
            const aInfo = aArg.kind === "var" ? arraySpecs.get(aArg.name.toUpperCase()) : undefined;
            const bInfo = bArg.kind === "var" ? arraySpecs.get(bArg.name.toUpperCase()) : undefined;
            if (
              aInfo &&
              bInfo &&
              aInfo.spec.dims.length === 2 &&
              bInfo.spec.dims.length === 2 &&
              arrInfo !== aInfo &&
              arrInfo !== bInfo
            ) {
              const rows = Math.max(0, aInfo.spec.dims[0]!.upper - aInfo.spec.dims[0]!.lower + 1);
              const inner = Math.max(0, aInfo.spec.dims[1]!.upper - aInfo.spec.dims[1]!.lower + 1);
              const bRows = Math.max(0, bInfo.spec.dims[0]!.upper - bInfo.spec.dims[0]!.lower + 1);
              const cols = Math.max(0, bInfo.spec.dims[1]!.upper - bInfo.spec.dims[1]!.lower + 1);
              if (inner === bRows && rows > 0 && inner > 0 && cols > 0 && arrInfo.desc.len >= rows * cols) {
                const jVar = allocScratch(scope, "__mm_j");
                const iVar = allocScratch(scope, "__mm_i");
                const kVar = allocScratch(scope, "__mm_k");
                const accVar = allocScratch(scope, "__mm_acc");

                b.emitConst(0);
                b.emit1(jVar.storeOp, jVar.idx);
                const jLoopPc = b.pc;
                b.emit1(jVar.loadOp, jVar.idx);
                b.emitConst(cols);
                b.emit(PvmOp.LT);
                const jExitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

                b.emitConst(0);
                b.emit1(iVar.storeOp, iVar.idx);
                const iLoopPc = b.pc;
                b.emit1(iVar.loadOp, iVar.idx);
                b.emitConst(rows);
                b.emit(PvmOp.LT);
                const iExitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

                b.emitConst(0);
                b.emit1(accVar.storeOp, accVar.idx);

                b.emitConst(0);
                b.emit1(kVar.storeOp, kVar.idx);
                const kLoopPc = b.pc;
                b.emit1(kVar.loadOp, kVar.idx);
                b.emitConst(inner);
                b.emit(PvmOp.LT);
                const kExitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

                b.emit1(accVar.loadOp, accVar.idx);

                b.emit1(iVar.loadOp, iVar.idx);
                b.emit1(kVar.loadOp, kVar.idx);
                if (rows !== 1) {
                  b.emitConst(rows);
                  b.emit(PvmOp.MUL);
                }
                b.emit(PvmOp.ADD);
                b.emit2(PvmOp.LOAD_ARR, aInfo.desc.baseOffset, aInfo.desc.len);

                b.emit1(kVar.loadOp, kVar.idx);
                b.emit1(jVar.loadOp, jVar.idx);
                if (inner !== 1) {
                  b.emitConst(inner);
                  b.emit(PvmOp.MUL);
                }
                b.emit(PvmOp.ADD);
                b.emit2(PvmOp.LOAD_ARR, bInfo.desc.baseOffset, bInfo.desc.len);

                b.emit(PvmOp.MUL);
                b.emit(PvmOp.ADD);
                b.emit1(accVar.storeOp, accVar.idx);

                b.emit1(kVar.loadOp, kVar.idx);
                b.emitConst(1);
                b.emit(PvmOp.ADD);
                b.emit1(kVar.storeOp, kVar.idx);
                const kBackJmp = b.emitJump(PvmOp.JMP);
                b.patchJump(kBackJmp, kLoopPc);
                b.patchJump(kExitJmp);

                b.emit1(iVar.loadOp, iVar.idx);
                b.emit1(jVar.loadOp, jVar.idx);
                if (rows !== 1) {
                  b.emitConst(rows);
                  b.emit(PvmOp.MUL);
                }
                b.emit(PvmOp.ADD);
                b.emit1(accVar.loadOp, accVar.idx);
                b.emit2(PvmOp.STORE_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);

                b.emit1(iVar.loadOp, iVar.idx);
                b.emitConst(1);
                b.emit(PvmOp.ADD);
                b.emit1(iVar.storeOp, iVar.idx);
                const iBackJmp = b.emitJump(PvmOp.JMP);
                b.patchJump(iBackJmp, iLoopPc);
                b.patchJump(iExitJmp);

                b.emit1(jVar.loadOp, jVar.idx);
                b.emitConst(1);
                b.emit(PvmOp.ADD);
                b.emit1(jVar.storeOp, jVar.idx);
                const jBackJmp = b.emitJump(PvmOp.JMP);
                b.patchJump(jBackJmp, jLoopPc);
                b.patchJump(jExitJmp);
                return;
              }
            }
            throw new UnsupportedFortranBytecodeError(`matmul assign ${target.name}`);
          }
          // Reject non-scalar whole-array RHS expressions (slices, constructors, vector ops)
          if (isArrayValuedExpr(rhsExpr, scope)) {
            throw new UnsupportedFortranBytecodeError(`whole-array expr assign ${target.name}`);
          }
          // Scalar broadcast: A = scalarExpr
          if (arrInfo.desc.len <= 0) return;
          const valSlot = allocScratch(scope, "__arr_fill_val");
          const idxSlot = allocScratch(scope, "__arr_fill_idx");
          emitRhs();
          b.emit1(valSlot.storeOp, valSlot.idx);

          b.emitConst(0);
          b.emit1(idxSlot.storeOp, idxSlot.idx);
          const loopPc = b.pc;
          b.emit1(idxSlot.loadOp, idxSlot.idx);
          b.emitConst(arrInfo.desc.len);
          b.emit(PvmOp.LT);
          const exitJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

          b.emit1(idxSlot.loadOp, idxSlot.idx);
          b.emit1(valSlot.loadOp, valSlot.idx);
          b.emit2(PvmOp.STORE_ARR, arrInfo.desc.baseOffset, arrInfo.desc.len);

          b.emit1(idxSlot.loadOp, idxSlot.idx);
          b.emitConst(1);
          b.emit(PvmOp.ADD);
          b.emit1(idxSlot.storeOp, idxSlot.idx);
          const backJmp = b.emitJump(PvmOp.JMP);
          b.patchJump(backJmp, loopPc);
          b.patchJump(exitJmp);
          return;
        }
        emitRhs();
        emitStoreVar(target.name, scope);
        return;
      }
    };

    const exprAsAssignTarget = (expr: FortranExpr): Extract<FortranStmt, { kind: "assign" }>["target"] => {
      if (expr.kind === "var") return { type: "var", name: expr.name };
      if (expr.kind === "port") return { type: "port", portName: expr.portName };
      if (expr.kind === "state") return { type: "state", array: expr.array, indexExpr: expr.indexExpr };
      if (expr.kind === "arrayAccess") {
        return { type: "array", name: expr.name, subscripts: expr.subscripts };
      }
      throw new UnsupportedFortranBytecodeError("call output target");
    };

    const emitStmt = (stmt: FortranStmt, scope: ScopeCtx): void => {
      switch (stmt.kind) {
        case "subroutine":
        case "function":
          return;

        case "assign": {
          emitAssignTarget(stmt.target, () => emitExpr(stmt.expr, scope), scope, stmt.expr);
          return;
        }

        case "if": {
          emitExpr(stmt.condition, scope);
          const elseJmp = b.emitJump(PvmOp.JMP_IF_FALSE);
          for (const s of stmt.thenBody) emitStmt(s, scope);
          if (stmt.elseBody && stmt.elseBody.length > 0) {
            const endJmp = b.emitJump(PvmOp.JMP);
            b.patchJump(elseJmp);
            for (const s of stmt.elseBody) emitStmt(s, scope);
            b.patchJump(endJmp);
          } else {
            b.patchJump(elseJmp);
          }
          return;
        }

        case "selectCase": {
          const selSlot = scope.inFunction
            ? allocFnLocal(scope, `__sel_${scratchCounter++}`)
            : b.allocSlot(`__sel_${scratchCounter++}`);
          const loadSel = () => b.emit1(scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT, selSlot);
          emitExpr(stmt.selector, scope);
          b.emit1(scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT, selSlot);

          const branchPatches: { patchPos: number; body: FortranStmt[] }[] = [];
          for (const branch of stmt.cases) {
            if (branch.isDefault) continue;
            for (const cv of branch.values) {
              if (cv.kind === "value") {
                loadSel();
                emitExpr(cv.expr, scope);
                b.emit(PvmOp.EQ);
                branchPatches.push({ patchPos: b.emitJump(PvmOp.JMP_IF_TRUE), body: branch.body });
              } else if (cv.kind === "range") {
                if (cv.lower !== undefined && cv.upper !== undefined) {
                  loadSel();
                  emitExpr(cv.lower, scope);
                  b.emit(PvmOp.GE);
                  loadSel();
                  emitExpr(cv.upper, scope);
                  b.emit(PvmOp.LE);
                  b.emit(PvmOp.AND);
                } else if (cv.lower !== undefined) {
                  loadSel();
                  emitExpr(cv.lower, scope);
                  b.emit(PvmOp.GE);
                } else if (cv.upper !== undefined) {
                  loadSel();
                  emitExpr(cv.upper, scope);
                  b.emit(PvmOp.LE);
                } else {
                  b.emitConst(1);
                }
                branchPatches.push({ patchPos: b.emitJump(PvmOp.JMP_IF_TRUE), body: branch.body });
              }
            }
          }
          const defaultPatch = b.emitJump(PvmOp.JMP);
          const endPatches: number[] = [];

          // Deduplicate bodies that have multiple case values pointing to them
          const bodyStartMap = new Map<FortranStmt[], number>();
          for (const bp of branchPatches) {
            if (!bodyStartMap.has(bp.body)) {
              bodyStartMap.set(bp.body, b.pc);
              for (const s of bp.body) emitStmt(s, scope);
              endPatches.push(b.emitJump(PvmOp.JMP));
            }
            b.patchJump(bp.patchPos, bodyStartMap.get(bp.body)!);
          }

          const defBranch = stmt.cases.find((c) => c.isDefault);
          const defBody = defBranch?.body ?? stmt.defaultBody;
          b.patchJump(defaultPatch);
          if (defBody) {
            for (const s of defBody) emitStmt(s, scope);
          }
          const endPc = b.pc;
          for (const ep of endPatches) b.patchJump(ep, endPc);
          return;
        }

        case "do": {
          const idxSlot = scope.inFunction
            ? allocFnLocal(scope, `__do_idx_${scratchCounter++}`)
            : b.allocSlot(`__do_idx_${scratchCounter++}`);
          const endSlot = scope.inFunction
            ? allocFnLocal(scope, `__do_end_${scratchCounter++}`)
            : b.allocSlot(`__do_end_${scratchCounter++}`);
          const stepSlot = scope.inFunction
            ? allocFnLocal(scope, `__do_step_${scratchCounter++}`)
            : b.allocSlot(`__do_step_${scratchCounter++}`);
          const iterSlot = scope.inFunction
            ? allocFnLocal(scope, `__do_iter_${scratchCounter++}`)
            : b.allocSlot(`__do_iter_${scratchCounter++}`);

          const loadOp = scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT;
          const storeOp = scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT;

          // startVal -> truncated to integer in scratch idxSlot (so exit value of loopVar matches TS)
          emitExpr(stmt.startExpr, scope);
          b.emit(PvmOp.CAST_I32);
          b.emit1(storeOp, idxSlot);

          // endVal -> truncated
          emitExpr(stmt.endExpr, scope);
          b.emit(PvmOp.CAST_I32);
          b.emit1(storeOp, endSlot);

          // stepVal -> truncated (skip loop if step == 0)
          if (stmt.stepExpr) {
            emitExpr(stmt.stepExpr, scope);
            b.emit(PvmOp.CAST_I32);
          } else {
            b.emitConst(1);
          }
          b.emit1(storeOp, stepSlot);
          b.emit1(loadOp, stepSlot);
          b.emitConst(0);
          b.emit(PvmOp.EQ);
          const skipZeroStep = b.emitJump(PvmOp.JMP_IF_TRUE);

          b.emitConst(0);
          b.emit1(storeOp, iterSlot);

          const condPc = b.pc;
          // Guard max 10000 iterations matching TS step-compiler
          b.emit1(loadOp, iterSlot);
          b.emitConst(10000);
          b.emit(PvmOp.GE);
          const exitMaxIter = b.emitJump(PvmOp.JMP_IF_TRUE);

          // Check idx <= end (when step > 0) or idx >= end (when step < 0)
          b.emit1(loadOp, stepSlot);
          b.emitConst(0);
          b.emit(PvmOp.GT);
          const negStepJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

          b.emit1(loadOp, idxSlot);
          b.emit1(loadOp, endSlot);
          b.emit(PvmOp.LE);
          const afterCondCheck = b.emitJump(PvmOp.JMP);

          b.patchJump(negStepJmp);
          b.emit1(loadOp, idxSlot);
          b.emit1(loadOp, endSlot);
          b.emit(PvmOp.GE);

          b.patchJump(afterCondCheck);
          const exitCondJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

          // Assign loopVar only after condition passes
          b.emit1(loadOp, idxSlot);
          emitStoreVar(stmt.loopVar, scope);

          const loopExits: number[] = [];
          const loopCycles: number[] = [];
          exitStack.push(loopExits);
          cycleStack.push(loopCycles);
          for (const s of stmt.body) emitStmt(s, scope);
          cycleStack.pop();
          exitStack.pop();

          const stepPc = b.pc;
          b.emit1(loadOp, iterSlot);
          b.emitConst(1);
          b.emit(PvmOp.ADD);
          b.emit1(storeOp, iterSlot);

          b.emit1(loadOp, idxSlot);
          b.emit1(loadOp, stepSlot);
          b.emit(PvmOp.ADD);
          b.emit1(storeOp, idxSlot);

          const backJmp = b.emitJump(PvmOp.JMP);
          b.patchJump(backJmp, condPc);

          const endPc = b.pc;
          b.patchJump(skipZeroStep, endPc);
          b.patchJump(exitMaxIter, endPc);
          b.patchJump(exitCondJmp, endPc);
          for (const ex of loopExits) b.patchJump(ex, endPc);
          for (const cy of loopCycles) b.patchJump(cy, stepPc);
          return;
        }

        case "doWhile": {
          const iterSlot = scope.inFunction
            ? allocFnLocal(scope, `__dow_iter_${scratchCounter++}`)
            : b.allocSlot(`__dow_iter_${scratchCounter++}`);
          const loadOp = scope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT;
          const storeOp = scope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT;

          b.emitConst(0);
          b.emit1(storeOp, iterSlot);

          const condPc = b.pc;
          b.emit1(loadOp, iterSlot);
          b.emitConst(10000);
          b.emit(PvmOp.GE);
          const exitMaxIter = b.emitJump(PvmOp.JMP_IF_TRUE);

          emitExpr(stmt.condition, scope);
          const exitCondJmp = b.emitJump(PvmOp.JMP_IF_FALSE);

          b.emit1(loadOp, iterSlot);
          b.emitConst(1);
          b.emit(PvmOp.ADD);
          b.emit1(storeOp, iterSlot);

          const loopExits: number[] = [];
          const loopCycles: number[] = [];
          exitStack.push(loopExits);
          cycleStack.push(loopCycles);
          for (const s of stmt.body) emitStmt(s, scope);
          cycleStack.pop();
          exitStack.pop();

          const backJmp = b.emitJump(PvmOp.JMP);
          b.patchJump(backJmp, condPc);

          const endPc = b.pc;
          b.patchJump(exitMaxIter, endPc);
          b.patchJump(exitCondJmp, endPc);
          for (const ex of loopExits) b.patchJump(ex, endPc);
          for (const cy of loopCycles) b.patchJump(cy, condPc);
          return;
        }

        case "exit": {
          if (exitStack.length > scope.loopStackBase) {
            exitStack[exitStack.length - 1]!.push(b.emitJump(PvmOp.JMP));
          } else if (scope.inSubroutine && scope.subReturnPatches) {
            scope.subReturnPatches.push(b.emitJump(PvmOp.JMP));
          } else if (!scope.inFunction) {
            returnPatches.push(b.emitJump(PvmOp.JMP));
          }
          return;
        }

        case "cycle": {
          const top = cycleStack[cycleStack.length - 1];
          if (!top) throw new UnsupportedFortranBytecodeError("cycle outside loop");
          top.push(b.emitJump(PvmOp.JMP));
          return;
        }

        case "return": {
          if (scope.inSubroutine && scope.subReturnPatches) {
            scope.subReturnPatches.push(b.emitJump(PvmOp.JMP));
          } else if (scope.inFunction) {
            if (scope.returnVarUpper) {
              emitLoadVar(scope.returnVarUpper, scope);
            } else {
              b.emitConst(0);
            }
            b.emit(PvmOp.RET);
          } else {
            returnPatches.push(b.emitJump(PvmOp.JMP));
          }
          return;
        }

        case "call": {
          const subName = stmt.subroutine.toUpperCase();
          const args = stmt.args;
          if (subName === "REALPOLE") {
            const [kExpr, tExpr, inExpr, outExpr] =
              args.length >= 5 ? [args[1]!, args[2]!, args[3]!, args[4]!] : [args[0]!, args[1]!, args[2]!, args[3]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(kExpr, scope);
                emitExpr(tExpr, scope);
                emitExpr(inExpr, scope);
                b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
                b.emit(PvmOp.FORTRAN_STATE_IDX);
                b.emit(PvmOp.EMT_REALPOLE);
              },
              scope,
            );
            b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
            b.emitConst(2);
            b.emit(PvmOp.ADD);
            b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
            return;
          }
          if (subName === "INTGRL") {
            const [kExpr, inExpr, outExpr] =
              args.length >= 4 ? [args[1]!, args[2]!, args[3]!] : [args[0]!, args[1]!, args[2]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(kExpr, scope);
                emitExpr(inExpr, scope);
                b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
                b.emit(PvmOp.FORTRAN_STATE_IDX);
                b.emit(PvmOp.EMT_INTGRL);
              },
              scope,
            );
            b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
            b.emitConst(2);
            b.emit(PvmOp.ADD);
            b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
            return;
          }
          if (subName === "DELAY1") {
            const [inExpr, outExpr] = args.length >= 3 ? [args[1]!, args[2]!] : [args[0]!, args[1]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(inExpr, scope);
                b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
                b.emit(PvmOp.FORTRAN_STATE_IDX);
                b.emit(PvmOp.EMT_DELAY1);
              },
              scope,
            );
            b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
            b.emitConst(1);
            b.emit(PvmOp.ADD);
            b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
            return;
          }
          if (subName === "LEADLAG") {
            const [kExpr, t1Expr, t2Expr, inExpr, outExpr] =
              args.length >= 6
                ? [args[1]!, args[2]!, args[3]!, args[4]!, args[5]!]
                : [args[0]!, args[1]!, args[2]!, args[3]!, args[4]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(kExpr, scope);
                emitExpr(t1Expr, scope);
                emitExpr(t2Expr, scope);
                emitExpr(inExpr, scope);
                b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
                b.emit(PvmOp.FORTRAN_STATE_IDX);
                b.emit(PvmOp.EMT_LEADLAG);
              },
              scope,
            );
            b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
            b.emitConst(2);
            b.emit(PvmOp.ADD);
            b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
            return;
          }
          if (subName === "DIFF") {
            const [kExpr, tExpr, inExpr, outExpr] =
              args.length >= 5 ? [args[1]!, args[2]!, args[3]!, args[4]!] : [args[0]!, args[1]!, args[2]!, args[3]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(kExpr, scope);
                emitExpr(tExpr, scope);
                emitExpr(inExpr, scope);
                b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
                b.emit(PvmOp.FORTRAN_STATE_IDX);
                b.emit(PvmOp.EMT_DIFF);
              },
              scope,
            );
            b.emit1(PvmOp.LOAD_SLOT, nstorfSlot);
            b.emitConst(2);
            b.emit(PvmOp.ADD);
            b.emit1(PvmOp.STORE_SLOT, nstorfSlot);
            return;
          }
          if (subName === "LIMITER" || subName === "LIMIT" || subName === "HARDLIMIT") {
            const [inExpr, minExpr, maxExpr, outExpr] =
              args.length >= 5 ? [args[1]!, args[2]!, args[3]!, args[4]!] : [args[0]!, args[1]!, args[2]!, args[3]!];
            if (!outExpr) return;
            emitAssignTarget(
              exprAsAssignTarget(outExpr),
              () => {
                emitExpr(inExpr, scope);
                emitExpr(minExpr, scope);
                emitExpr(maxExpr, scope);
                b.emit(PvmOp.EMT_LIMITER);
              },
              scope,
            );
            return;
          }
          if (subName === "CMPLX_POLAR") {
            const [reExpr, imExpr, magExpr, phExpr] =
              args.length >= 5 ? [args[1]!, args[2]!, args[3]!, args[4]!] : [args[0]!, args[1]!, args[2]!, args[3]!];
            if (magExpr) {
              emitAssignTarget(
                exprAsAssignTarget(magExpr),
                () => {
                  emitExpr(reExpr, scope);
                  b.emit(PvmOp.DUP);
                  b.emit(PvmOp.MUL);
                  emitExpr(imExpr, scope);
                  b.emit(PvmOp.DUP);
                  b.emit(PvmOp.MUL);
                  b.emit(PvmOp.ADD);
                  b.emit1(PvmOp.MATH_1, PvmMath1.SQRT);
                },
                scope,
              );
            }
            if (phExpr) {
              emitAssignTarget(
                exprAsAssignTarget(phExpr),
                () => {
                  emitExpr(imExpr, scope);
                  emitExpr(reExpr, scope);
                  b.emit1(PvmOp.MATH_2, PvmMath2.ATAN2);
                  b.emitConst(180 / Math.PI);
                  b.emit(PvmOp.MUL);
                },
                scope,
              );
            }
            return;
          }
          if (subName === "SIN_COS") {
            const [thExpr, sOut, cOut] =
              args.length >= 4 ? [args[1]!, args[2]!, args[3]!] : [args[0]!, args[1]!, args[2]!];
            if (sOut) {
              emitAssignTarget(
                exprAsAssignTarget(sOut),
                () => {
                  emitExpr(thExpr, scope);
                  b.emit1(PvmOp.MATH_1, PvmMath1.SIN);
                },
                scope,
              );
            }
            if (cOut) {
              emitAssignTarget(
                exprAsAssignTarget(cOut),
                () => {
                  emitExpr(thExpr, scope);
                  b.emit1(PvmOp.MATH_1, PvmMath1.COS);
                },
                scope,
              );
            }
            return;
          }
          const callee = subMap.get(subName);
          if (callee) {
            if (scope.inlineDepth >= 8) {
              throw new UnsupportedFortranBytecodeError(`subroutine inline depth ${subName}`);
            }
            if (Object.keys(callee.signature.arrays).length > 0) {
              throw new UnsupportedFortranBytecodeError(`subroutine arrays ${subName}`);
            }
            for (const actual of args) {
              if (
                actual.kind === "var" &&
                !scope.inFunction &&
                !scope.inSubroutine &&
                arraySpecs.has(actual.name.toUpperCase())
              ) {
                throw new UnsupportedFortranBytecodeError(`subroutine array arg ${actual.name}`);
              }
            }

            const subReturnPatches: number[] = [];
            const childScope: ScopeCtx = {
              inFunction: scope.inFunction,
              inSubroutine: true,
              inlineDepth: scope.inlineDepth + 1,
              localUpperMap: new Map<string, number>(),
              frameNextLocal: scope.frameNextLocal,
              subReturnPatches,
              loopStackBase: exitStack.length,
            };
            const loadChildOp = childScope.inFunction ? PvmOp.LOAD_LOCAL : PvmOp.LOAD_SLOT;
            const storeChildOp = childScope.inFunction ? PvmOp.STORE_LOCAL : PvmOp.STORE_SLOT;

            for (const [cName, cVal] of Object.entries(callee.signature.constants)) {
              const lIdx = allocScopeLocal(childScope, cName);
              b.emitConst(cVal);
              b.emit1(storeChildOp, lIdx);
            }
            for (const locName of callee.signature.locals) {
              if (!childScope.localUpperMap.has(locName.toUpperCase())) {
                const lIdx = allocScopeLocal(childScope, locName);
                b.emitConst(0);
                b.emit1(storeChildOp, lIdx);
              }
            }

            const formalArgs = callee.signature.args;
            for (let i = 0; i < formalArgs.length; i++) {
              const formal = formalArgs[i]!;
              const actual = args[i];
              const lIdx = allocScopeLocal(childScope, formal);
              if (actual) {
                emitExpr(actual, scope);
              } else {
                b.emitConst(0);
              }
              b.emit1(storeChildOp, lIdx);
            }

            for (const s of callee.stmts) {
              emitStmt(s, childScope);
            }

            const endSubPc = b.pc;
            for (const rp of subReturnPatches) {
              b.patchJump(rp, endSubPc);
            }

            const outSet = new Set(callee.signature.outputs.map((o) => o.toUpperCase()));
            const inOnlySet = new Set(
              callee.signature.inputs.filter((inp) => !outSet.has(inp.toUpperCase())).map((inp) => inp.toUpperCase()),
            );

            for (let i = 0; i < formalArgs.length; i++) {
              const formal = formalArgs[i]!;
              const actual = args[i];
              if (!actual || inOnlySet.has(formal.toUpperCase())) continue;
              if (
                actual.kind !== "var" &&
                actual.kind !== "port" &&
                actual.kind !== "state" &&
                actual.kind !== "arrayAccess"
              ) {
                continue;
              }
              const lIdx = childScope.localUpperMap.get(formal.toUpperCase());
              if (lIdx === undefined) continue;
              emitAssignTarget(
                exprAsAssignTarget(actual),
                () => {
                  b.emit1(loadChildOp, lIdx);
                },
                scope,
              );
            }
            return;
          }
          throw new UnsupportedFortranBytecodeError(`subroutine call ${subName}`);
        }

        case "allocate":
        case "deallocate":
        case "stateAdvance":
          throw new UnsupportedFortranBytecodeError(stmt.kind);
      }
    };

    const executableStmts =
      entry.stmts.length === 1 && (entry.stmts[0]!.kind === "subroutine" || entry.stmts[0]!.kind === "function")
        ? entry.stmts[0]!.body
        : entry.stmts.filter((s) => s.kind !== "subroutine" && s.kind !== "function");

    const topScope: ScopeCtx = {
      inFunction: false,
      inSubroutine: false,
      inlineDepth: 0,
      localUpperMap: new Map<string, number>(),
      frameNextLocal: { next: 0 },
      loopStackBase: 0,
    };
    for (const s of executableStmts) {
      emitStmt(s, topScope);
    }

    const haltPc = b.pc;
    for (const rp of returnPatches) {
      b.patchJump(rp, haltPc);
    }
    b.emit(PvmOp.HALT);

    // Compile helper FUNCTION units referenced by call sites
    for (const fnInfo of funcMap.values()) {
      if (fnInfo.callPatches.length === 0) continue;
      fnInfo.startPc = b.pc;
      const retUpper = (fnInfo.unit.returnVar ?? fnInfo.unit.name).toUpperCase();
      const fnScope: ScopeCtx = {
        inFunction: true,
        inSubroutine: false,
        inlineDepth: 0,
        localUpperMap: new Map<string, number>(),
        frameNextLocal: { next: 0 },
        returnVarUpper: retUpper,
        loopStackBase: exitStack.length,
      };
      for (const arg of fnInfo.unit.signature.args) {
        allocFnLocal(fnScope, arg);
      }
      allocFnLocal(fnScope, retUpper);
      for (const [cName, cVal] of Object.entries(fnInfo.unit.signature.constants)) {
        const lIdx = allocFnLocal(fnScope, cName);
        b.emitConst(cVal);
        b.emit1(PvmOp.STORE_LOCAL, lIdx);
      }
      for (const s of fnInfo.unit.stmts) {
        emitStmt(s, fnScope);
      }
      emitLoadVar(retUpper, fnScope);
      b.emit(PvmOp.RET);
      fnInfo.frameSize = fnScope.frameNextLocal.next;
    }

    const built = b.build();
    for (const fnInfo of funcMap.values()) {
      for (const callPc of fnInfo.callPatches) {
        built.code[callPc + 1] = fnInfo.startPc >>> 0;
        built.code[callPc + 3] = fnInfo.frameSize >>> 0;
      }
    }

    return { bytecode: built, slotByUpper };
  } catch (err) {
    if (err instanceof UnsupportedFortranBytecodeError) {
      return null;
    }
    throw err;
  }
}
