// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  VarType,
  Variability,
} from "../../runtime/dist/dae/wasm_dae.js";

const TK_PLUS = 50;
const TK_MINUS = 51;
const TK_STAR = 52;
const TK_SLASH = 53;

/**
 * Loads a compiled .ms WASM module and executes the self-hosted `.ms` lowerer
 * (`dae_lowerer.wasm`) to lower @symbolic equation blocks into a DAEBuilder arena.
 */
export async function lowerWasmToDae(
  wasmPath,
  targetEntity,
  initialParams = {},
  lowererWasmPath = path.resolve(path.dirname(wasmPath), "dae_lowerer.wasm"),
) {
  const modelBytes = fs.readFileSync(wasmPath);
  const { instance: modelInst } = await WebAssembly.instantiate(modelBytes, {});
  const modelMem = new Uint8Array(modelInst.exports.memory.buffer);

  const dae = new DAEBuilder();
  dae.nameId = dae.interner.intern(targetEntity);

  const declaredVars = new Set();
  for (const [name, val] of Object.entries(initialParams)) {
    declaredVars.add(name);
    dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);
  }

  let lowererMem = null;
  const readStr = (ptr, len) => Buffer.from(new Uint8Array(lowererMem.buffer, ptr >>> 0, len >>> 0)).toString("utf8");

  const opMap = {
    [TK_PLUS]: BinOp.Add,
    [TK_MINUS]: BinOp.Sub,
    [TK_STAR]: BinOp.Mul,
    [TK_SLASH]: BinOp.Div,
  };

  const lowererBytes = fs.readFileSync(lowererWasmPath);
  const { instance: lowererInst } = await WebAssembly.instantiate(lowererBytes, {
    env: {
      host_print() {},
      host_eprint() {},
      host_read_file() {
        return -1;
      },
      host_write_file() {
        return 0;
      },
      host_list_dir() {
        return -1;
      },
      host_exec() {
        return -1;
      },
      host_arg_count() {
        return 0;
      },
      host_arg_get() {
        return 0;
      },
      host_exit() {},
      host_thread_id() {
        return 0;
      },
      host_thread_spawn() {
        return -1;
      },
      host_http_post() {
        return -1;
      },
      dae_add_var(namePtr, nameLen, startVal, isParam) {
        const name = readStr(namePtr, nameLen);
        if (!declaredVars.has(name)) {
          declaredVars.add(name);
          dae.addVariable(
            name,
            VarType.Real,
            isParam ? Variability.Parameter : Variability.Continuous,
            Causality.Local,
            startVal,
          );
        }
        return 0;
      },
      dae_real(val) {
        return dae.addRealLiteral(val);
      },
      dae_var_expr(namePtr, nameLen) {
        const name = readStr(namePtr, nameLen);
        return dae.addExpression(ExprKind.Name, dae.interner.intern(name));
      },
      dae_neg(inner) {
        return dae.addExpression(ExprKind.Negate, 0, inner);
      },
      dae_bin(op, left, right) {
        const binOp = opMap[op];
        if (binOp === undefined) throw new Error(`Unsupported binary op ${op}`);
        return dae.addBinaryExpr(binOp, left, right);
      },
      dae_der(inner) {
        return dae.addDerExpr(inner);
      },
      dae_eq(lhs, rhs) {
        dae.addEquation(EqKind.Simple, lhs, rhs);
      },
    },
  });

  lowererMem = lowererInst.exports.memory;
  const targetBuf = Buffer.from(targetEntity, "utf8");
  const copyEnd = modelMem.length;
  const targetPtr = copyEnd;
  const needed = targetPtr + targetBuf.length + 1024;
  if (lowererMem.buffer.byteLength < needed) {
    lowererMem.grow(Math.ceil((needed - lowererMem.buffer.byteLength) / 65536));
  }
  new Uint8Array(lowererMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
  new Uint8Array(lowererMem.buffer, targetPtr, targetBuf.length).set(targetBuf);

  const symPtr = modelInst.exports.__ms_sym_ptr();
  const symCount = modelInst.exports.__ms_sym_count();
  if (
    typeof modelInst.exports.__ms_prop_ptr === "function" &&
    typeof modelInst.exports.__ms_ann_ptr === "function" &&
    typeof lowererInst.exports.lowerHierarchicalToDaeEx === "function"
  ) {
    const propPtr = modelInst.exports.__ms_prop_ptr();
    const propCount = modelInst.exports.__ms_prop_count();
    const annPtr = modelInst.exports.__ms_ann_ptr();
    const annCount = modelInst.exports.__ms_ann_count();
    lowererInst.exports.lowerHierarchicalToDaeEx(
      propPtr,
      propCount,
      symPtr,
      symCount,
      annPtr,
      annCount,
      targetPtr,
      targetBuf.length,
    );
  } else if (
    typeof modelInst.exports.__ms_prop_ptr === "function" &&
    typeof lowererInst.exports.lowerHierarchicalToDae === "function"
  ) {
    const propPtr = modelInst.exports.__ms_prop_ptr();
    const propCount = modelInst.exports.__ms_prop_count();
    lowererInst.exports.lowerHierarchicalToDae(propPtr, propCount, symPtr, symCount, targetPtr, targetBuf.length);
  } else {
    lowererInst.exports.lowerToDae(symPtr, symCount, targetPtr, targetBuf.length);
  }

  return dae;
}
