// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  VerilogExpr,
  VerilogFunctionDeclItem,
  VerilogModule,
  VerilogModuleItem,
  VerilogStmt,
  VerilogTypedefItem,
} from "@modelscript/verilog";
import { buildPlaHardMacro, buildRegFileHardMacro, buildSramHardMacro } from "../../pnr/stdcells.js";
import { AIG_FALSE, AIG_TRUE, AigGraph, type AigLit } from "../aig.js";
import { detectBehavioralPlas, type InferredPlaSpec } from "../pla-infer.js";
import { detectBehavioralSrams } from "../sram-infer.js";
import type { ExtraRootBinding } from "../techmap.js";
import {
  MAX_STATIC_LOOP_ITERS,
  bitName,
  evalConstNumber,
  expandGenerateNodes,
  hasTristateZLiteral,
  parseConstantBitsValue,
  parseVerilogNumberBits,
  parseVerilogPatternMask,
  rangeWidth,
  resizeBits,
  substStmtConst,
} from "./const-eval.js";
import type { CustomMacroSpec, MappedGateCell, SynthesisDiagnostic } from "./types.js";

export interface ElaborateContext {
  aig: AigGraph;
  moduleRegistry: ReadonlyMap<string, VerilogModule>;
  prefix: string;
  boundInputs?: ReadonlyMap<string, AigLit[]> | undefined;
  paramOverrideValues?: ReadonlyMap<string, number> | undefined;
  visited: ReadonlySet<string>;
  diagnostics: SynthesisDiagnostic[];
  emittedDiagKeys: Set<string>;
  inferSram?: boolean | undefined;
  inferSramThresholdBits?: number | undefined;
  inferPla?: boolean | undefined;
  preEmittedCells?: MappedGateCell[] | undefined;
  extraRootBindings?: ExtraRootBinding[] | undefined;
  customMacros?: Record<string, CustomMacroSpec> | undefined;
}

export function elaborateModule(
  mod: VerilogModule,
  context?: ElaborateContext,
): {
  aig: AigGraph;
  clockNet?: string | undefined;
  resetNet?: string | undefined;
  outputOrder: string[];
  outputPortBits: Map<string, AigLit[]>;
  preEmittedCells: MappedGateCell[];
  extraRootBindings: ExtraRootBinding[];
  customMacros?: Record<string, CustomMacroSpec> | undefined;
} {
  const aig = context?.aig ?? new AigGraph();
  const moduleRegistry = context?.moduleRegistry ?? new Map<string, VerilogModule>([[mod.name, mod]]);
  const prefix = context?.prefix ?? "";
  const isTop = prefix.length === 0;
  const visited = context?.visited ?? new Set<string>([mod.name]);
  const diagnostics = context?.diagnostics ?? [];
  const emittedDiagKeys = context?.emittedDiagKeys ?? new Set<string>();

  const emitDiag = (
    code: string,
    severity: "warning" | "error",
    message: string,
    span?: { line: number; column: number },
  ): void => {
    const key = `${mod.name}:${code}:${span?.line ?? 0}:${span?.column ?? 0}:${message}`;
    if (emittedDiagKeys.has(key)) return;
    emittedDiagKeys.add(key);
    diagnostics.push({
      code,
      severity,
      message,
      moduleName: mod.name,
      line: span?.line,
      column: span?.column,
    });
  };

  const params = new Map<string, number>();
  const structLayouts = new Map<
    string,
    Map<string, { lo: number; hi: number; width: number; signed?: boolean | undefined; typeName?: string | undefined }>
  >();
  const registerTypedefItem = (td: VerilogTypedefItem): void => {
    if (td.typedefKind === "enum") {
      let nextVal = 0;
      for (const m of td.enumMembers ?? []) {
        const val = m.value ? evalConstNumber(m.value, params) : nextVal;
        params.set(m.name, val);
        nextVal = val + 1;
      }
      return;
    }
    if (td.typedefKind === "struct") {
      const layout = new Map<
        string,
        { lo: number; hi: number; width: number; signed?: boolean | undefined; typeName?: string | undefined }
      >();
      const fields = td.structFields ?? [];
      let bitPos = 0;
      for (let i = fields.length - 1; i >= 0; i--) {
        const f = fields[i]!;
        let w = f.range ? rangeWidth(f.range) : 1;
        if (!f.range && f.typeName && structLayouts.has(f.typeName)) {
          let nestedMax = 0;
          for (const nf of structLayouts.get(f.typeName)!.values()) {
            nestedMax = Math.max(nestedMax, nf.hi + 1);
          }
          if (nestedMax > 0) w = nestedMax;
        }
        layout.set(f.name, {
          lo: bitPos,
          hi: bitPos + w - 1,
          width: w,
          signed: f.signed,
          typeName: f.typeName,
        });
        bitPos += w;
      }
      structLayouts.set(td.name, layout);
    }
  };

  for (const item of mod.items) {
    if (item.kind === "typedef") registerTypedefItem(item);
  }
  for (const [k, p] of mod.parameters) {
    params.set(k, context?.paramOverrideValues?.get(k) ?? evalConstNumber(p.value, params));
  }
  if (context?.paramOverrideValues) {
    for (const [k, v] of context.paramOverrideValues) {
      params.set(k, v);
    }
  }

  const effectiveItems: VerilogModuleItem[] = [];
  for (const item of mod.items) {
    if (item.kind === "generate") {
      expandGenerateNodes(item.body, params, new Map<string, number>(), "", emitDiag, effectiveItems);
    } else {
      effectiveItems.push(item);
    }
  }

  const functions = new Map<string, VerilogFunctionDeclItem>();
  for (const item of effectiveItems) {
    if (item.kind === "typedef") registerTypedefItem(item);
    else if (item.kind === "function") functions.set(item.name, item);
  }

  const structTotalWidth = (tdName: string | undefined): number | undefined => {
    if (!tdName) return undefined;
    const layout = structLayouts.get(tdName);
    if (!layout || layout.size === 0) return undefined;
    let total = 0;
    for (const f of layout.values()) total = Math.max(total, f.hi + 1);
    return total > 0 ? total : undefined;
  };

  const preEmittedCells = context?.preEmittedCells ?? [];
  const extraRootBindings = context?.extraRootBindings ?? [];
  const customMacros = context?.customMacros ?? {};

  const inferredSrams =
    isTop && context?.inferSram !== false
      ? detectBehavioralSrams({ ...mod, items: effectiveItems }, params, context?.inferSramThresholdBits ?? 256)
      : new Map();
  const sramArrays = new Set<string>();
  const sramSourceItems = new Set<VerilogModuleItem>();
  for (const sram of inferredSrams.values()) {
    sramArrays.add(sram.arrayName);
    for (const srcItem of sram.sourceItems) sramSourceItems.add(srcItem);
  }

  const signalWidth = new Map<string, number>();
  const signalBits = new Map<string, AigLit[]>();
  const signalTypedef = new Map<string, string>();
  const signedSignals = new Set<string>();
  const outputOrder: string[] = [];

  for (const pName of mod.portOrder) {
    const p = mod.ports.get(pName);
    if (!p) continue;
    if (p.typedefName) signalTypedef.set(p.name, p.typedefName);
    const w = p.range ? rangeWidth(p.range) : (structTotalWidth(p.typedefName) ?? 1);
    signalWidth.set(p.name, w);
    if (p.signed) signedSignals.add(p.name);
    const bits: AigLit[] = [];
    if (p.direction === "input") {
      if (isTop) {
        for (let i = 0; i < w; i++) {
          bits.push(aig.addPrimaryInput(bitName(p.name, i, w), false));
        }
      } else {
        const bound = context?.boundInputs?.get(p.name) ?? [];
        for (let i = 0; i < w; i++) {
          bits.push(bound[i] ?? AIG_FALSE);
        }
      }
    } else {
      for (let i = 0; i < w; i++) {
        bits.push(AIG_FALSE);
        if (isTop) {
          outputOrder.push(bitName(p.name, i, w));
        }
      }
    }
    signalBits.set(p.name, bits);
  }

  const arrayDecls = new Map<string, { lo: number; hi: number; elemWidth: number }>();
  const arrElemName = (arrName: string, idx: number): string => `${arrName}__arr_${idx}`;

  for (const [name, net] of mod.nets) {
    if (sramArrays.has(name)) continue;
    if (net.typedefName) signalTypedef.set(name, net.typedefName);
    if (net.signed || net.kind === "integer") signedSignals.add(name);
    if (net.arraySize) {
      const lo = Math.min(net.arraySize.msb, net.arraySize.lsb);
      const hi = Math.max(net.arraySize.msb, net.arraySize.lsb);
      const count = hi - lo + 1;
      if (count > 0 && count <= 64) {
        const elemW = net.range ? rangeWidth(net.range) : (structTotalWidth(net.typedefName) ?? 1);
        arrayDecls.set(name, { lo, hi, elemWidth: elemW });
        for (let idx = lo; idx <= hi; idx++) {
          const elemKey = arrElemName(name, idx);
          if (!signalWidth.has(elemKey)) {
            signalWidth.set(elemKey, elemW);
            if (net.signed || net.kind === "integer") signedSignals.add(elemKey);
            signalBits.set(elemKey, new Array<AigLit>(elemW).fill(AIG_FALSE));
          }
        }
        continue;
      }
    }
    if (signalWidth.has(name)) continue;
    const w = net.range ? rangeWidth(net.range) : (structTotalWidth(net.typedefName) ?? 1);
    signalWidth.set(name, w);
    const bits: AigLit[] = [];
    for (let i = 0; i < w; i++) {
      bits.push(AIG_FALSE);
    }
    signalBits.set(name, bits);
  }

  const resolveMemberAccess = (
    expr: Extract<VerilogExpr, { kind: "member" }>,
  ): { rootSig: string; lo: number; hi: number; width: number; signed: boolean } | null => {
    const chain: string[] = [expr.field];
    let cur: VerilogExpr = expr.target;
    while (cur.kind === "member") {
      chain.unshift(cur.field);
      cur = cur.target;
    }
    if (cur.kind !== "identifier") return null;
    let tdName = signalTypedef.get(cur.name);
    let lo = 0;
    let width = signalWidth.get(cur.name) ?? 1;
    let signed = signedSignals.has(cur.name);
    for (const fieldName of chain) {
      if (!tdName) return null;
      const layout = structLayouts.get(tdName);
      const f = layout?.get(fieldName);
      if (!f) return null;
      lo += f.lo;
      width = f.width;
      signed = Boolean(f.signed);
      tdName = f.typeName;
    }
    return { rootSig: cur.name, lo, hi: lo + width - 1, width, signed };
  };

  const unrollForStmt = (
    stmt: Extract<VerilogStmt, { kind: "for" }>,
    onIteration: (substitutedBody: VerilogStmt) => void,
  ): void => {
    let loopVar: string | undefined;
    let initVal = 0;
    if (stmt.init.kind === "blocking_assign" || stmt.init.kind === "nonblocking_assign") {
      if (stmt.init.lhs.kind === "identifier") loopVar = stmt.init.lhs.name;
      initVal = evalConstNumber(stmt.init.rhs, params);
    }
    if (!loopVar) {
      emitDiag("SYNTH_UNSUPPORTED_OP", "warning", "Unsupported 'for' loop initializer; loop skipped.", stmt.span);
      return;
    }
    const prevParam = params.get(loopVar);
    try {
      let curVal = initVal;
      params.set(loopVar, curVal);
      let iters = 0;
      while (evalConstNumber(stmt.condition, params) !== 0) {
        if (iters >= MAX_STATIC_LOOP_ITERS) {
          emitDiag(
            "SYNTH_UNSUPPORTED_OP",
            "warning",
            `Procedural 'for' loop for '${loopVar}' exceeded ${MAX_STATIC_LOOP_ITERS} iterations and was truncated.`,
            stmt.span,
          );
          break;
        }
        const subst = new Map<string, number>([[loopVar, curVal]]);
        onIteration(substStmtConst(stmt.body, subst));
        if (stmt.update.kind === "blocking_assign" || stmt.update.kind === "nonblocking_assign") {
          curVal = evalConstNumber(stmt.update.rhs, params);
        } else {
          curVal += 1;
        }
        params.set(loopVar, curVal);
        iters++;
      }
    } finally {
      if (prevParam !== undefined) params.set(loopVar, prevParam);
      else params.delete(loopVar);
    }
  };

  const inferredPlas: InferredPlaSpec[] =
    isTop && context?.inferPla !== false
      ? detectBehavioralPlas({ ...mod, items: effectiveItems }, params, signalWidth, sramSourceItems)
      : [];
  const plaSourceItems = new Set<VerilogModuleItem>();
  for (const pla of inferredPlas) {
    for (const srcItem of pla.sourceItems) plaSourceItems.add(srcItem);
  }

  // Register clocked flip-flop Q outputs as AIG pseudo-primary inputs first
  let detectedClockNet: string | undefined;
  let detectedResetNet: string | undefined;
  const distinctClockNets = new Set<string>();
  const latchedSignals = new Map<string, { clockNet: string; resetNet?: string | undefined }>();
  const alwaysWrites = new Map<object, Set<string>>();

  for (const item of effectiveItems) {
    if (sramSourceItems.has(item) || plaSourceItems.has(item)) continue;
    if (item.kind !== "always") continue;
    const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edge || (edge.kind !== "posedge" && edge.kind !== "negedge")) continue;
    if (distinctClockNets.size > 0 && !distinctClockNets.has(edge.signal)) {
      emitDiag(
        "SYNTH_MULTI_CLOCK",
        "warning",
        `Module '${mod.name}' has multiple clock domains ('${detectedClockNet}' and '${edge.signal}').`,
        edge.span,
      );
    }
    distinctClockNets.add(edge.signal);
    detectedClockNet = detectedClockNet ?? edge.signal;
    const rstEdge = item.sensitivity.find(
      (s) => (s.kind === "posedge" || s.kind === "negedge") && s.signal !== edge.signal,
    );
    const rst = rstEdge && (rstEdge.kind === "posedge" || rstEdge.kind === "negedge") ? rstEdge.signal : undefined;
    const written = new Set<string>();
    alwaysWrites.set(item, written);

    const recordTarget = (lhs: VerilogExpr): void => {
      if (lhs.kind === "identifier") {
        if (signalWidth.has(lhs.name)) {
          written.add(lhs.name);
          latchedSignals.set(lhs.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
        const arrMeta = arrayDecls.get(lhs.target.name);
        if (arrMeta) {
          if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
            const idx = evalConstNumber(lhs.index, params);
            if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
              const eName = arrElemName(lhs.target.name, idx);
              written.add(eName);
              latchedSignals.set(eName, { clockNet: edge.signal, resetNet: rst });
            }
          } else {
            for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
              const eName = arrElemName(lhs.target.name, idx);
              written.add(eName);
              latchedSignals.set(eName, { clockNet: edge.signal, resetNet: rst });
            }
          }
        } else if (signalWidth.has(lhs.target.name)) {
          written.add(lhs.target.name);
          latchedSignals.set(lhs.target.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
        if (signalWidth.has(lhs.target.name)) {
          written.add(lhs.target.name);
          latchedSignals.set(lhs.target.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "member") {
        const mem = resolveMemberAccess(lhs);
        if (mem && signalWidth.has(mem.rootSig)) {
          written.add(mem.rootSig);
          latchedSignals.set(mem.rootSig, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "concat") {
        for (const el of lhs.elements) recordTarget(el);
      }
    };

    const collectWrites = (st: VerilogStmt): void => {
      if (st.kind === "block") st.statements.forEach(collectWrites);
      else if (st.kind === "if") {
        collectWrites(st.consequent);
        if (st.alternate) collectWrites(st.alternate);
      } else if (st.kind === "case") {
        st.items.forEach((it) => collectWrites(it.statement));
      } else if (st.kind === "for") {
        unrollForStmt(st, collectWrites);
      } else if (st.kind === "nonblocking_assign" || st.kind === "blocking_assign") {
        recordTarget(st.lhs);
      }
    };
    collectWrites(item.body);
  }

  for (const [sigName] of latchedSignals) {
    const w = signalWidth.get(sigName) ?? 1;
    const qBits: AigLit[] = [];
    for (let i = 0; i < w; i++) {
      qBits.push(aig.addPrimaryInput(`${prefix}${bitName(sigName, i, w)}`, true));
    }
    signalBits.set(sigName, qBits);
  }

  // Register inferred SRAM_1RW hard macros & expose RDATA[*] as AIG latch-Q boundaries
  const sramDeferredEval: Array<{
    instanceId: string;
    sram: typeof inferredSrams extends Map<string, infer V> ? V : never;
  }> = [];
  for (const sram of inferredSrams.values()) {
    detectedClockNet = detectedClockNet ?? sram.clockNet;
    const isRegFile = Boolean(sram.isRegFile);
    const macroName = isRegFile
      ? `REGFILE_${sram.depth}x${sram.dataWidth}`
      : `SRAM_1RW_${sram.depth}x${sram.dataWidth}`;
    const macro = isRegFile
      ? buildRegFileHardMacro(macroName, sram.addrBits, sram.dataWidth)
      : buildSramHardMacro(macroName, sram.addrBits, sram.dataWidth);
    customMacros[macroName] = {
      widthDb: macro.widthDb,
      heightDb: macro.heightDb,
      areaUm2: macro.areaUm2,
      pins: macro.pins,
      addrBits: sram.addrBits,
      dataWidth: sram.dataWidth,
    };

    const readSigW = signalWidth.get(sram.readTargetSig) ?? sram.dataWidth;
    const rdataBits: AigLit[] = [];
    const outputs: Record<string, string> = {};
    for (let i = 0; i < sram.dataWidth; i++) {
      const rName = `${prefix}${bitName(sram.readTargetSig, i, readSigW)}`;
      rdataBits.push(aig.addPrimaryInput(rName, true));
      const rPin = sram.dataWidth === 1 ? "RDATA" : `RDATA[${i}]`;
      outputs[rPin] = rName;
    }
    signalBits.set(sram.readTargetSig, resizeBits(rdataBits, readSigW));
    preEmittedCells.push({
      id: sram.instanceId,
      cellType: "SRAM_1RW",
      macroName,
      regionGroup: isRegFile ? "datapath" : "sram",
      inputs: { CLK: sram.clockNet },
      outputs,
    });
    sramDeferredEval.push({ instanceId: sram.instanceId, sram });
  }

  // Register inferred PLA_ROM decode hard macros & expose decoded outputs as AIG latch-Q boundaries
  const plaDeferredEval: Array<{ instanceId: string; pla: InferredPlaSpec }> = [];
  for (const pla of inferredPlas) {
    detectedClockNet = detectedClockNet ?? pla.clockNet;
    const macro = buildPlaHardMacro(
      pla.macroName,
      pla.inputWidth,
      pla.totalOutputBits,
      pla.table.terms.length,
      pla.table,
    );
    customMacros[pla.macroName] = {
      widthDb: macro.widthDb,
      heightDb: macro.heightDb,
      areaUm2: macro.areaUm2,
      pins: macro.pins,
      plaInputs: pla.inputWidth,
      plaOutputs: pla.totalOutputBits,
      plaTerms: pla.table.terms.length,
      plaTable: pla.table,
    };

    const outputs: Record<string, string> = {};
    let outIdx = 0;
    for (const sig of pla.outputSignals) {
      const qBits: AigLit[] = [];
      for (let b = 0; b < sig.width; b++) {
        const outNet = `${prefix}${bitName(sig.name, b, sig.width)}`;
        qBits.push(aig.addPrimaryInput(outNet, true));
        const pinName = pla.totalOutputBits === 1 ? "OUT" : `OUT[${outIdx}]`;
        outputs[pinName] = outNet;
        outIdx++;
      }
      signalBits.set(sig.name, qBits);
    }

    preEmittedCells.push({
      id: pla.instanceId,
      cellType: "PLA_ROM",
      macroName: pla.macroName,
      regionGroup: "pla",
      inputs: { CLK: pla.clockNet },
      outputs,
    });
    plaDeferredEval.push({ instanceId: pla.instanceId, pla });
  }

  const isExprSigned = (expr: VerilogExpr): boolean => {
    switch (expr.kind) {
      case "identifier":
        return signedSignals.has(expr.name);
      case "number":
        return Boolean(expr.signed);
      case "member": {
        const mem = resolveMemberAccess(expr);
        return mem ? mem.signed : false;
      }
      case "call": {
        const fn = functions.get(expr.name);
        return Boolean(fn?.signed);
      }
      case "unary":
        return expr.op === "+" || expr.op === "-" || expr.op === "~" ? isExprSigned(expr.operand) : false;
      case "binary":
        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          return isExprSigned(expr.left);
        }
        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          return false;
        }
        return isExprSigned(expr.left) && isExprSigned(expr.right);
      case "ternary":
        return isExprSigned(expr.consequent) && isExprSigned(expr.alternate);
      default:
        return false;
    }
  };

  const inferExprWidth = (expr: VerilogExpr): number | undefined => {
    switch (expr.kind) {
      case "identifier":
        return signalWidth.get(expr.name);
      case "number": {
        const m = /^(\d+)'/.exec(expr.raw.trim());
        return m ? Math.max(1, Number.parseInt(m[1]!, 10)) : expr.width;
      }
      case "index":
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          return arrMeta ? arrMeta.elemWidth : 1;
        }
        return 1;
      case "slice":
        if (expr.target.kind === "identifier") {
          const msb = evalConstNumber(expr.msb, params);
          const lsb = evalConstNumber(expr.lsb, params);
          return Math.max(1, Math.abs(msb - lsb) + 1);
        }
        return 1;
      case "concat": {
        let total = 0;
        for (const el of expr.elements) total += inferExprWidth(el) ?? 1;
        return Math.max(1, total);
      }
      case "replicate": {
        const cnt = Math.max(1, evalConstNumber(expr.count, params));
        let total = 0;
        for (const el of expr.elements) total += inferExprWidth(el) ?? 1;
        return Math.max(1, cnt * total);
      }
      case "unary":
        if (
          expr.op === "!" ||
          expr.op === "&" ||
          expr.op === "~&" ||
          expr.op === "|" ||
          expr.op === "~|" ||
          expr.op === "^" ||
          expr.op === "~^" ||
          expr.op === "^~"
        ) {
          return 1;
        }
        return inferExprWidth(expr.operand);
      case "binary": {
        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          return 1;
        }
        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          return inferExprWidth(expr.left);
        }
        const lw = inferExprWidth(expr.left);
        const rw = inferExprWidth(expr.right);
        return lw !== undefined || rw !== undefined ? Math.max(lw ?? 0, rw ?? 0) : undefined;
      }
      case "ternary": {
        const tw = inferExprWidth(expr.consequent);
        const aw = inferExprWidth(expr.alternate);
        return tw !== undefined || aw !== undefined ? Math.max(tw ?? 0, aw ?? 0) : undefined;
      }
      case "call": {
        if (expr.name === "$clog2" || expr.name === "clog2") return 32;
        const fn = functions.get(expr.name);
        return fn ? (fn.returnRange ? rangeWidth(fn.returnRange) : 32) : 32;
      }
      case "member": {
        const mem = resolveMemberAccess(expr);
        return mem ? mem.width : 1;
      }
    }
  };

  const activeFunctions = new Set<string>();

  const evalExpr = (expr: VerilogExpr, env: ReadonlyMap<string, AigLit[]>, hintW?: number): AigLit[] => {
    switch (expr.kind) {
      case "number":
        if (hasTristateZLiteral(expr.raw)) {
          emitDiag(
            "SYNTH_TRISTATE",
            "warning",
            `Tri-state literal '${expr.raw}' in RHS expression lowered to 0 in 2-state synthesis.`,
            expr.span,
          );
        }
        return parseVerilogNumberBits(expr.raw, hintW);
      case "identifier": {
        if (params.has(expr.name)) {
          return parseVerilogNumberBits(String(params.get(expr.name)!), hintW ?? 4);
        }
        return env.get(expr.name) ?? [AIG_FALSE];
      }
      case "index": {
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          if (arrMeta) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
                return (
                  env.get(arrElemName(expr.target.name, idx)) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE)
                );
              }
              return new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
            }
            const idxBits = evalExpr(expr.index, env);
            let out =
              env.get(arrElemName(expr.target.name, arrMeta.lo)) ??
              new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
            for (let idx = arrMeta.lo + 1; idx <= arrMeta.hi; idx++) {
              const elemBits =
                env.get(arrElemName(expr.target.name, idx)) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
              const idxConst = parseVerilogNumberBits(String(idx), idxBits.length);
              const hit = aig.eq(idxBits, idxConst);
              out = out.map((b, k) => aig.mux(hit, elemBits[k] ?? AIG_FALSE, b));
            }
            return out;
          }
          const arr = env.get(expr.target.name) ?? [AIG_FALSE];
          if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
            const idx = evalConstNumber(expr.index, params);
            return [arr[idx] ?? AIG_FALSE];
          }
          const idxBits = evalExpr(expr.index, env);
          let bitOut = arr[0] ?? AIG_FALSE;
          for (let i = 1; i < arr.length; i++) {
            const idxConst = parseVerilogNumberBits(String(i), idxBits.length);
            bitOut = aig.mux(aig.eq(idxBits, idxConst), arr[i] ?? AIG_FALSE, bitOut);
          }
          return [bitOut];
        }
        return [AIG_FALSE];
      }
      case "slice": {
        if (expr.target.kind === "identifier") {
          const arr = env.get(expr.target.name) ?? [AIG_FALSE];
          const msb = evalConstNumber(expr.msb, params);
          const lsb = evalConstNumber(expr.lsb, params);
          const lo = Math.min(msb, lsb);
          const hi = Math.max(msb, lsb);
          const out: AigLit[] = [];
          for (let i = lo; i <= hi; i++) out.push(arr[i] ?? AIG_FALSE);
          return out.length > 0 ? out : [AIG_FALSE];
        }
        return [AIG_FALSE];
      }
      case "unary": {
        const unaryOp: string = expr.op;
        const unarySpan = expr.span;
        const isReductionOrLogical =
          expr.op === "!" ||
          expr.op === "&" ||
          expr.op === "~&" ||
          expr.op === "|" ||
          expr.op === "~|" ||
          expr.op === "^" ||
          expr.op === "~^" ||
          expr.op === "^~";
        const opHint = isReductionOrLogical ? inferExprWidth(expr.operand) : hintW;
        const opBits = evalExpr(expr.operand, env, opHint);
        switch (expr.op) {
          case "+":
            return opBits;
          case "-":
            return aig.neg(opBits);
          case "~":
            return opBits.map((b) => aig.not(b));
          case "!": {
            let anyOne = AIG_FALSE;
            for (const b of opBits) anyOne = aig.or(anyOne, b);
            return [aig.not(anyOne)];
          }
          case "&": {
            let acc = AIG_TRUE;
            for (const b of opBits) acc = aig.and(acc, b);
            return [acc];
          }
          case "~&": {
            let acc = AIG_TRUE;
            for (const b of opBits) acc = aig.and(acc, b);
            return [aig.not(acc)];
          }
          case "|": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.or(acc, b);
            return [acc];
          }
          case "~|": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.or(acc, b);
            return [aig.not(acc)];
          }
          case "^": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.xor(acc, b);
            return [acc];
          }
          case "~^":
          case "^~": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.xor(acc, b);
            return [aig.not(acc)];
          }
          default: {
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Unsupported unary operator '${unaryOp}'; tied to constant 0.`,
              unarySpan,
            );
            return new Array<AigLit>(opBits.length).fill(AIG_FALSE);
          }
        }
      }
      case "binary": {
        const lKnown = inferExprWidth(expr.left);
        const rKnown = inferExprWidth(expr.right);

        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          const lRaw = evalExpr(expr.left, env, lKnown ?? rKnown);
          const rRaw = evalExpr(expr.right, env, rKnown ?? lRaw.length);
          const cmpW = Math.max(lRaw.length, rRaw.length);
          const bothSigned = isExprSigned(expr.left) && isExprSigned(expr.right);
          const lCmp = resizeBits(lRaw, cmpW, bothSigned);
          const rCmp = resizeBits(rRaw, cmpW, bothSigned);

          switch (expr.op) {
            case "&&": {
              const la = lRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              const ra = rRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              return [aig.and(la, ra)];
            }
            case "||": {
              const la = lRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              const ra = rRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              return [aig.or(la, ra)];
            }
            case "==":
            case "===":
              return [aig.eq(lCmp, rCmp)];
            case "!=":
            case "!==":
              return [aig.not(aig.eq(lCmp, rCmp))];
            case "<":
              return [aig.lt(lCmp, rCmp, bothSigned)];
            case ">":
              return [aig.lt(rCmp, lCmp, bothSigned)];
            case "<=":
              return [aig.not(aig.lt(rCmp, lCmp, bothSigned))];
            case ">=":
              return [aig.not(aig.lt(lCmp, rCmp, bothSigned))];
          }
        }

        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          const lRaw = evalExpr(expr.left, env, hintW ?? lKnown);
          const rRaw = evalExpr(expr.right, env, rKnown);
          const w = hintW ?? lRaw.length;
          const lhsSigned = isExprSigned(expr.left);
          if (expr.op === "<<" || expr.op === "<<<") {
            const lShifted = resizeBits(lRaw, w, lhsSigned);
            return aig.shl(lShifted, rRaw);
          }
          const arith = expr.op === ">>>" && lhsSigned;
          const shiftW = Math.max(lRaw.length, w);
          const lShifted = resizeBits(lRaw, shiftW, arith);
          const res = aig.shr(lShifted, rRaw, arith);
          return resizeBits(res, w, arith);
        }

        const lRaw = evalExpr(expr.left, env, hintW ?? rKnown);
        const rRaw = evalExpr(expr.right, env, hintW ?? lKnown);
        const w = hintW ?? Math.max(lRaw.length, rRaw.length);
        const bothSigned = isExprSigned(expr.left) && isExprSigned(expr.right);
        const l = resizeBits(lRaw, w, bothSigned);
        const r = resizeBits(rRaw, w, bothSigned);

        switch (expr.op) {
          case "&":
            return l.map((b, i) => aig.and(b, r[i]!));
          case "|":
            return l.map((b, i) => aig.or(b, r[i]!));
          case "^":
            return l.map((b, i) => aig.xor(b, r[i]!));
          case "~^":
          case "^~":
            return l.map((b, i) => aig.xnor(b, r[i]!));
          case "+":
            return aig.add(l, r);
          case "-":
            return aig.sub(l, r);
          case "*": {
            if (w > 32) {
              emitDiag(
                "SYNTH_UNSUPPORTED_OP",
                "warning",
                `Multiplication width ${w} exceeds 32-bit AIG synthesis limit; clamping multiplier to 32 bits.`,
                expr.span,
              );
              const clamped = aig.mul(l.slice(0, 32), r.slice(0, 32));
              return resizeBits(clamped, w, false);
            }
            return aig.mul(l, r);
          }
          case "/":
          case "%": {
            const rConst = parseConstantBitsValue(rRaw);
            const rNeg = bothSigned && rRaw.length > 0 && rRaw[rRaw.length - 1] === AIG_TRUE;
            if (rConst !== null && !rNeg) {
              if (rConst === 0n) {
                return new Array<AigLit>(w).fill(AIG_FALSE);
              }
              if ((rConst & (rConst - 1n)) === 0n) {
                let shiftK = 0;
                let tmp = rConst;
                while (tmp > 1n) {
                  tmp >>= 1n;
                  shiftK++;
                }
                if (shiftK === 0) {
                  return expr.op === "/" ? l : new Array<AigLit>(w).fill(AIG_FALSE);
                }
                if (!bothSigned) {
                  if (expr.op === "/") {
                    return aig.shr(l, parseVerilogNumberBits(String(shiftK), 16), false);
                  }
                  const remOut = new Array<AigLit>(w).fill(AIG_FALSE);
                  const limit = Math.min(shiftK, w);
                  for (let i = 0; i < limit; i++) remOut[i] = l[i]!;
                  return remOut;
                }
                if (shiftK < w) {
                  const sign = l[w - 1]!;
                  const bias = (1n << BigInt(shiftK)) - 1n;
                  const biasBits: AigLit[] = new Array(w);
                  for (let i = 0; i < w; i++) {
                    biasBits[i] = ((bias >> BigInt(i)) & 1n) === 1n ? AIG_TRUE : AIG_FALSE;
                  }
                  const biased = aig.add(l, biasBits);
                  const numer = l.map((b, i) => aig.mux(sign, biased[i]!, b));
                  const shiftAmtBits = parseVerilogNumberBits(String(shiftK), 16);
                  const quot = aig.shr(numer, shiftAmtBits, true);
                  if (expr.op === "/") return quot;
                  return aig.sub(l, aig.shl(quot, shiftAmtBits));
                }
              }
            }
            if (w <= 16) {
              const { quot, rem } = aig.divMod(l, r, bothSigned);
              return expr.op === "/" ? quot : rem;
            }
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Operator '${expr.op}' at width ${w} exceeds 16-bit restoring divider limit; tied to constant 0.`,
              expr.span,
            );
            return new Array<AigLit>(w).fill(AIG_FALSE);
          }
          default: {
            const badOp: string = expr.op;
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Unsupported binary operator '${badOp}'; tied to constant 0.`,
              expr.span,
            );
            return new Array<AigLit>(w).fill(AIG_FALSE);
          }
        }
      }
      case "ternary": {
        const condBits = evalExpr(expr.condition, env);
        const sel = condBits.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
        const tBits = evalExpr(expr.consequent, env, hintW);
        const fBits = evalExpr(expr.alternate, env, hintW);
        const w = hintW ?? Math.max(tBits.length, fBits.length);
        const out: AigLit[] = new Array(w);
        for (let i = 0; i < w; i++) {
          out[i] = aig.mux(sel, tBits[i] ?? AIG_FALSE, fBits[i] ?? AIG_FALSE);
        }
        return out;
      }
      case "concat": {
        // Verilog {msb, ..., lsb} -> reverse to LSB-first
        const out: AigLit[] = [];
        for (let i = expr.elements.length - 1; i >= 0; i--) {
          out.push(...evalExpr(expr.elements[i]!, env));
        }
        return out.length > 0 ? out : [AIG_FALSE];
      }
      case "replicate": {
        const cnt = Math.max(1, evalConstNumber(expr.count, params));
        const inner: AigLit[] = [];
        for (let i = expr.elements.length - 1; i >= 0; i--) {
          inner.push(...evalExpr(expr.elements[i]!, env));
        }
        const out: AigLit[] = [];
        for (let c = 0; c < cnt; c++) out.push(...inner);
        return out.length > 0 ? out : [AIG_FALSE];
      }
      case "member": {
        const mem = resolveMemberAccess(expr);
        if (!mem) return [AIG_FALSE];
        const bits = env.get(mem.rootSig) ?? [AIG_FALSE];
        const out: AigLit[] = new Array(mem.width);
        for (let i = 0; i < mem.width; i++) {
          out[i] = bits[mem.lo + i] ?? AIG_FALSE;
        }
        return out;
      }
      case "call": {
        if (expr.name === "$clog2" || expr.name === "clog2") {
          const argVal = expr.args[0] ? evalConstNumber(expr.args[0], params) : 0;
          const v = argVal <= 1 ? 0 : Math.ceil(Math.log2(argVal));
          return parseVerilogNumberBits(String(v), hintW ?? 32);
        }
        const fn = functions.get(expr.name);
        if (!fn || activeFunctions.has(expr.name)) {
          emitDiag(
            "SYNTH_UNSUPPORTED_OP",
            "warning",
            activeFunctions.has(expr.name)
              ? `Recursive function call '${expr.name}' is not synthesizable; tied to constant 0.`
              : `Unsupported function call '${expr.name}'; tied to constant 0.`,
            expr.span,
          );
          return new Array<AigLit>(hintW ?? 1).fill(AIG_FALSE);
        }
        const retW = fn.returnRange ? rangeWidth(fn.returnRange) : (hintW ?? 32);
        const fnEnv = new Map(env);
        const savedWidths = new Map<string, number | undefined>();
        const savedTypedefs = new Map<string, string | undefined>();
        const saveScopeVar = (name: string, width: number, typedefName?: string): void => {
          if (!savedWidths.has(name)) savedWidths.set(name, signalWidth.get(name));
          if (!savedTypedefs.has(name)) savedTypedefs.set(name, signalTypedef.get(name));
          signalWidth.set(name, width);
          if (typedefName) signalTypedef.set(name, typedefName);
        };

        activeFunctions.add(expr.name);
        try {
          saveScopeVar(fn.name, retW);
          fnEnv.set(fn.name, new Array<AigLit>(retW).fill(AIG_FALSE));
          fn.inputs.forEach((inp, idx) => {
            const inpW = inp.range ? rangeWidth(inp.range) : (structTotalWidth(inp.typedefName) ?? 1);
            saveScopeVar(inp.name, inpW, inp.typedefName);
            const argExpr = expr.args[idx];
            const argBits = argExpr ? evalExpr(argExpr, env, inpW) : [AIG_FALSE];
            fnEnv.set(inp.name, resizeBits(argBits, inpW, Boolean(inp.signed)));
          });
          for (const loc of fn.locals) {
            const locW = loc.range ? rangeWidth(loc.range) : (structTotalWidth(loc.typedefName) ?? 1);
            saveScopeVar(loc.name, locW, loc.typedefName);
            const initBits = loc.initialValue
              ? evalExpr(loc.initialValue, fnEnv, locW)
              : new Array<AigLit>(locW).fill(AIG_FALSE);
            fnEnv.set(loc.name, resizeBits(initBits, locW, Boolean(loc.signed)));
          }
          execStmt(fn.body, fnEnv);
          return resizeBits(fnEnv.get(fn.name) ?? [AIG_FALSE], retW, Boolean(fn.signed));
        } finally {
          activeFunctions.delete(expr.name);
          for (const [k, oldW] of savedWidths) {
            if (oldW !== undefined) signalWidth.set(k, oldW);
            else signalWidth.delete(k);
          }
          for (const [k, oldTd] of savedTypedefs) {
            if (oldTd !== undefined) signalTypedef.set(k, oldTd);
            else signalTypedef.delete(k);
          }
        }
      }
    }
  };

  const exprBitWidth = (expr: VerilogExpr): number => {
    return inferExprWidth(expr) ?? 1;
  };

  const assignTarget = (lhs: VerilogExpr, val: AigLit[], env: Map<string, AigLit[]>): void => {
    if (lhs.kind === "identifier") {
      const w = signalWidth.get(lhs.name) ?? val.length;
      env.set(lhs.name, resizeBits(val, w));
    } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const arrMeta = arrayDecls.get(lhs.target.name);
      if (arrMeta) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
            env.set(arrElemName(lhs.target.name, idx), resizeBits(val, arrMeta.elemWidth));
          }
          return;
        }
        const idxBits = evalExpr(lhs.index, env);
        const resized = resizeBits(val, arrMeta.elemWidth);
        for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
          const key = arrElemName(lhs.target.name, idx);
          const cur = env.get(key) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
          const hit = aig.eq(idxBits, parseVerilogNumberBits(String(idx), idxBits.length));
          env.set(
            key,
            cur.map((b, k) => aig.mux(hit, resized[k] ?? AIG_FALSE, b)),
          );
        }
        return;
      }
      const idx = evalConstNumber(lhs.index, params);
      const cur = [...(env.get(lhs.target.name) ?? [AIG_FALSE])];
      if (idx >= 0 && idx < cur.length) cur[idx] = val[0] ?? AIG_FALSE;
      env.set(lhs.target.name, cur);
    } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      const msb = evalConstNumber(lhs.msb, params);
      const lsb = evalConstNumber(lhs.lsb, params);
      const lo = Math.min(msb, lsb);
      const hi = Math.max(msb, lsb);
      const cur = [...(env.get(lhs.target.name) ?? [AIG_FALSE])];
      for (let i = lo; i <= hi; i++) {
        if (i >= 0 && i < cur.length) cur[i] = val[i - lo] ?? AIG_FALSE;
      }
      env.set(lhs.target.name, cur);
    } else if (lhs.kind === "member") {
      const mem = resolveMemberAccess(lhs);
      if (mem) {
        const totalW = signalWidth.get(mem.rootSig) ?? mem.hi + 1;
        const cur = resizeBits(env.get(mem.rootSig) ?? [], totalW);
        for (let i = mem.lo; i <= mem.hi; i++) {
          if (i >= 0 && i < cur.length) cur[i] = val[i - mem.lo] ?? AIG_FALSE;
        }
        env.set(mem.rootSig, cur);
      }
    } else if (lhs.kind === "concat") {
      let offset = 0;
      for (let i = lhs.elements.length - 1; i >= 0; i--) {
        const el = lhs.elements[i]!;
        const ew = exprBitWidth(el);
        assignTarget(el, val.slice(offset, offset + ew), env);
        offset += ew;
      }
    }
  };

  const matchCasePattern = (
    selBits: readonly AigLit[],
    pat: VerilogExpr,
    variant: "case" | "casex" | "casez",
    env: ReadonlyMap<string, AigLit[]>,
  ): AigLit => {
    if (variant !== "case") {
      const buildPatternMask = (expr: VerilogExpr, patHintW: number): Array<0 | 1 | null> | null => {
        if (expr.kind === "number") return parseVerilogPatternMask(expr.raw, variant, patHintW);
        if (expr.kind === "concat") {
          const out: Array<0 | 1 | null> = [];
          for (let i = expr.elements.length - 1; i >= 0; i--) {
            const sub = buildPatternMask(expr.elements[i]!, 1);
            if (!sub) return null;
            out.push(...sub);
          }
          return out;
        }
        return null;
      };
      const mask = buildPatternMask(pat, selBits.length);
      if (mask) {
        let m = AIG_TRUE;
        for (let k = 0; k < selBits.length; k++) {
          const expected = k < mask.length ? mask[k]! : 0;
          if (expected === null) continue;
          const bit = selBits[k] ?? AIG_FALSE;
          m = aig.and(m, expected === 1 ? bit : aig.not(bit));
        }
        return m;
      }
    }
    const patBits = evalExpr(pat, env, selBits.length);
    return aig.eq(selBits, patBits);
  };

  const execStmt = (stmt: VerilogStmt, env: Map<string, AigLit[]>): void => {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) execStmt(s, env);
        return;
      case "blocking_assign":
      case "nonblocking_assign": {
        const targetW = exprBitWidth(stmt.lhs);
        assignTarget(stmt.lhs, evalExpr(stmt.rhs, env, targetW), env);
        return;
      }
      case "if": {
        const cond = evalExpr(stmt.condition, env).reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
        const thenEnv = new Map(env);
        const elseEnv = new Map(env);
        execStmt(stmt.consequent, thenEnv);
        if (stmt.alternate) execStmt(stmt.alternate, elseEnv);
        for (const key of new Set([...thenEnv.keys(), ...elseEnv.keys()])) {
          const tArr = thenEnv.get(key);
          const eArr = elseEnv.get(key);
          if (!tArr || !eArr) continue;
          const w = Math.max(tArr.length, eArr.length);
          let changed = false;
          const merged: AigLit[] = new Array(w);
          for (let i = 0; i < w; i++) {
            const tv = tArr[i] ?? AIG_FALSE;
            const ev = eArr[i] ?? AIG_FALSE;
            if (tv !== ev) changed = true;
            merged[i] = tv === ev ? tv : aig.mux(cond, tv, ev);
          }
          if (changed) env.set(key, merged);
        }
        return;
      }
      case "case": {
        const selBits = evalExpr(stmt.expression, env);
        const defaultItem = stmt.items.find((it) => it.isDefault);
        let curEnv = new Map(env);
        if (defaultItem) execStmt(defaultItem.statement, curEnv);

        for (let i = stmt.items.length - 1; i >= 0; i--) {
          const item = stmt.items[i]!;
          if (item.isDefault) continue;
          let match = AIG_FALSE;
          for (const pat of item.patterns) {
            match = aig.or(match, matchCasePattern(selBits, pat, stmt.variant, env));
          }
          const branchEnv = new Map(env);
          execStmt(item.statement, branchEnv);
          const mergedEnv = new Map(curEnv);
          for (const key of new Set([...branchEnv.keys(), ...curEnv.keys()])) {
            const bArr = branchEnv.get(key);
            const cArr = curEnv.get(key);
            if (!bArr || !cArr) continue;
            const w = Math.max(bArr.length, cArr.length);
            const merged: AigLit[] = new Array(w);
            for (let k = 0; k < w; k++) {
              const bv = bArr[k] ?? AIG_FALSE;
              const cv = cArr[k] ?? AIG_FALSE;
              merged[k] = bv === cv ? bv : aig.mux(match, bv, cv);
            }
            mergedEnv.set(key, merged);
          }
          curEnv = mergedEnv;
        }
        for (const [k, v] of curEnv) env.set(k, v);
        return;
      }
      case "for":
        unrollForStmt(stmt, (body) => execStmt(body, env));
        return;
      case "empty":
        return;
    }
  };

  // Topological dependency ordering (Tarjan SCC) for combinational items + cycle detection
  interface SignalSliceRef {
    name: string;
    lo: number;
    hi: number;
    seqBoundary?: boolean | undefined;
  }
  interface CombUnit {
    kind: "wireInit" | "assign" | "gate" | "combAlways" | "instantiation";
    reads: SignalSliceRef[];
    writes: SignalSliceRef[];
    span: { line: number; column: number };
    run: () => void;
  }

  const slicesOverlap = (a: SignalSliceRef, b: SignalSliceRef): boolean =>
    a.name === b.name && a.lo <= b.hi && b.lo <= a.hi;

  const collectExprReads = (expr: VerilogExpr, reads: SignalSliceRef[], ignoreAssigned?: ReadonlySet<string>): void => {
    switch (expr.kind) {
      case "number":
        return;
      case "identifier":
        if (
          !params.has(expr.name) &&
          signalWidth.has(expr.name) &&
          !latchedSignals.has(expr.name) &&
          !ignoreAssigned?.has(expr.name)
        ) {
          reads.push({ name: expr.name, lo: 0, hi: Math.max(0, (signalWidth.get(expr.name) ?? 1) - 1) });
        }
        return;
      case "index":
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          if (arrMeta) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
                const eName = arrElemName(expr.target.name, idx);
                if (!latchedSignals.has(eName) && !ignoreAssigned?.has(eName)) {
                  reads.push({ name: eName, lo: 0, hi: Math.max(0, arrMeta.elemWidth - 1) });
                }
              }
            } else {
              for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
                const eName = arrElemName(expr.target.name, idx);
                if (!latchedSignals.has(eName) && !ignoreAssigned?.has(eName)) {
                  reads.push({ name: eName, lo: 0, hi: Math.max(0, arrMeta.elemWidth - 1) });
                }
              }
              collectExprReads(expr.index, reads, ignoreAssigned);
            }
            return;
          }
          if (
            signalWidth.has(expr.target.name) &&
            !latchedSignals.has(expr.target.name) &&
            !ignoreAssigned?.has(expr.target.name)
          ) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              reads.push({ name: expr.target.name, lo: idx, hi: idx });
            } else {
              reads.push({
                name: expr.target.name,
                lo: 0,
                hi: Math.max(0, (signalWidth.get(expr.target.name) ?? 1) - 1),
              });
              collectExprReads(expr.index, reads, ignoreAssigned);
            }
            return;
          }
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        collectExprReads(expr.index, reads, ignoreAssigned);
        return;
      case "slice":
        if (expr.target.kind === "identifier" && signalWidth.has(expr.target.name)) {
          if (!latchedSignals.has(expr.target.name) && !ignoreAssigned?.has(expr.target.name)) {
            const msb = evalConstNumber(expr.msb, params);
            const lsb = evalConstNumber(expr.lsb, params);
            reads.push({ name: expr.target.name, lo: Math.min(msb, lsb), hi: Math.max(msb, lsb) });
          }
          return;
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        return;
      case "unary":
        collectExprReads(expr.operand, reads, ignoreAssigned);
        return;
      case "binary":
        collectExprReads(expr.left, reads, ignoreAssigned);
        collectExprReads(expr.right, reads, ignoreAssigned);
        return;
      case "ternary":
        collectExprReads(expr.condition, reads, ignoreAssigned);
        collectExprReads(expr.consequent, reads, ignoreAssigned);
        collectExprReads(expr.alternate, reads, ignoreAssigned);
        return;
      case "concat":
        for (const el of expr.elements) collectExprReads(el, reads, ignoreAssigned);
        return;
      case "replicate":
        for (const el of expr.elements) collectExprReads(el, reads, ignoreAssigned);
        return;
      case "call":
        for (const arg of expr.args) collectExprReads(arg, reads, ignoreAssigned);
        return;
      case "member": {
        const mem = resolveMemberAccess(expr);
        if (mem && signalWidth.has(mem.rootSig)) {
          if (!latchedSignals.has(mem.rootSig) && !ignoreAssigned?.has(mem.rootSig)) {
            reads.push({ name: mem.rootSig, lo: mem.lo, hi: mem.hi });
          }
          return;
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        return;
      }
    }
  };

  const collectLhsWrites = (
    lhs: VerilogExpr,
    writes: SignalSliceRef[],
    indexReads: SignalSliceRef[],
    seqBoundary = false,
  ): void => {
    if (lhs.kind === "identifier") {
      if (signalWidth.has(lhs.name)) {
        writes.push({
          name: lhs.name,
          lo: 0,
          hi: Math.max(0, (signalWidth.get(lhs.name) ?? 1) - 1),
          seqBoundary,
        });
      }
    } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const arrMeta = arrayDecls.get(lhs.target.name);
      if (arrMeta) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
            writes.push({
              name: arrElemName(lhs.target.name, idx),
              lo: 0,
              hi: Math.max(0, arrMeta.elemWidth - 1),
              seqBoundary,
            });
          }
        } else {
          for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
            writes.push({
              name: arrElemName(lhs.target.name, idx),
              lo: 0,
              hi: Math.max(0, arrMeta.elemWidth - 1),
              seqBoundary,
            });
          }
          collectExprReads(lhs.index, indexReads);
        }
      } else if (signalWidth.has(lhs.target.name)) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          writes.push({ name: lhs.target.name, lo: idx, hi: idx, seqBoundary });
        } else {
          writes.push({
            name: lhs.target.name,
            lo: 0,
            hi: Math.max(0, (signalWidth.get(lhs.target.name) ?? 1) - 1),
            seqBoundary,
          });
          collectExprReads(lhs.index, indexReads);
        }
      }
    } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      if (signalWidth.has(lhs.target.name)) {
        const msb = evalConstNumber(lhs.msb, params);
        const lsb = evalConstNumber(lhs.lsb, params);
        writes.push({
          name: lhs.target.name,
          lo: Math.min(msb, lsb),
          hi: Math.max(msb, lsb),
          seqBoundary,
        });
      }
    } else if (lhs.kind === "member") {
      const mem = resolveMemberAccess(lhs);
      if (mem && signalWidth.has(mem.rootSig)) {
        writes.push({ name: mem.rootSig, lo: mem.lo, hi: mem.hi, seqBoundary });
      }
    } else if (lhs.kind === "concat") {
      for (const el of lhs.elements) collectLhsWrites(el, writes, indexReads, seqBoundary);
    }
  };

  const collectCombAlwaysIo = (
    stmt: VerilogStmt,
    reads: SignalSliceRef[],
    writes: SignalSliceRef[],
    assignedBefore: Set<string>,
  ): void => {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) collectCombAlwaysIo(s, reads, writes, assignedBefore);
        return;
      case "blocking_assign":
      case "nonblocking_assign": {
        collectExprReads(stmt.rhs, reads, assignedBefore);
        const localWrites: SignalSliceRef[] = [];
        collectLhsWrites(stmt.lhs, localWrites, reads);
        for (const w of localWrites) {
          writes.push(w);
          const fullW = signalWidth.get(w.name) ?? 1;
          if (w.lo === 0 && w.hi >= fullW - 1) assignedBefore.add(w.name);
        }
        return;
      }
      case "if": {
        collectExprReads(stmt.condition, reads, assignedBefore);
        const thenAssigned = new Set(assignedBefore);
        const elseAssigned = new Set(assignedBefore);
        collectCombAlwaysIo(stmt.consequent, reads, writes, thenAssigned);
        if (stmt.alternate) collectCombAlwaysIo(stmt.alternate, reads, writes, elseAssigned);
        for (const k of thenAssigned) {
          if (elseAssigned.has(k)) assignedBefore.add(k);
        }
        return;
      }
      case "case": {
        collectExprReads(stmt.expression, reads, assignedBefore);
        for (const it of stmt.items) {
          for (const pat of it.patterns) {
            if (stmt.variant === "case") collectExprReads(pat, reads, assignedBefore);
          }
          collectCombAlwaysIo(it.statement, reads, writes, new Set(assignedBefore));
        }
        return;
      }
      case "for":
        unrollForStmt(stmt, (body) => collectCombAlwaysIo(body, reads, writes, assignedBefore));
        return;
      case "empty":
        return;
    }
  };

  const getSubmodRegisteredPorts = (subMod: VerilogModule): Set<string> => {
    const seqDriven = new Set<string>();
    const combDriven = new Set<string>();
    const collectTargetNames = (lhs: VerilogExpr, out: Set<string>): void => {
      if (lhs.kind === "identifier") out.add(lhs.name);
      else if ((lhs.kind === "index" || lhs.kind === "slice") && lhs.target.kind === "identifier") {
        out.add(lhs.target.name);
      } else if (lhs.kind === "member") {
        let cur: VerilogExpr = lhs.target;
        while (cur.kind === "member") cur = cur.target;
        if (cur.kind === "identifier") out.add(cur.name);
      } else if (lhs.kind === "concat") {
        for (const el of lhs.elements) collectTargetNames(el, out);
      }
    };
    const collectStmtNames = (st: VerilogStmt, out: Set<string>): void => {
      if (st.kind === "block") st.statements.forEach((s) => collectStmtNames(s, out));
      else if (st.kind === "if") {
        collectStmtNames(st.consequent, out);
        if (st.alternate) collectStmtNames(st.alternate, out);
      } else if (st.kind === "case") st.items.forEach((it) => collectStmtNames(it.statement, out));
      else if (st.kind === "for") collectStmtNames(st.body, out);
      else if (st.kind === "blocking_assign" || st.kind === "nonblocking_assign") collectTargetNames(st.lhs, out);
    };
    for (const [, net] of subMod.nets) {
      if (net.kind === "wire" && net.initialValue && !net.arraySize) combDriven.add(net.name);
    }
    for (const subItem of subMod.items) {
      if (subItem.kind === "assign") collectTargetNames(subItem.lhs, combDriven);
      else if (subItem.kind === "gate" && subItem.ports[0]) collectTargetNames(subItem.ports[0], combDriven);
      else if (subItem.kind === "instantiation") {
        for (const conn of subItem.connections) collectTargetNames(conn.expr, combDriven);
      } else if (subItem.kind === "always") {
        const clocked = subItem.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        collectStmtNames(subItem.body, clocked ? seqDriven : combDriven);
      }
    }
    const pureReg = new Set<string>();
    for (const s of seqDriven) {
      if (!combDriven.has(s)) pureReg.add(s);
    }
    return pureReg;
  };

  const combUnits: CombUnit[] = [];

  for (const [name, net] of mod.nets) {
    if (net.kind === "wire" && net.initialValue && !net.arraySize) {
      const reads: SignalSliceRef[] = [];
      collectExprReads(net.initialValue, reads);
      const writes: SignalSliceRef[] = [{ name, lo: 0, hi: Math.max(0, (signalWidth.get(name) ?? 1) - 1) }];
      const initExpr = net.initialValue;
      combUnits.push({
        kind: "wireInit",
        reads,
        writes,
        span: net.span,
        run: () => {
          const w = signalWidth.get(name) ?? 1;
          assignTarget({ kind: "identifier", name, span: net.span }, evalExpr(initExpr, signalBits, w), signalBits);
        },
      });
    }
  }

  for (const item of effectiveItems) {
    if (sramSourceItems.has(item)) continue;
    if (item.kind === "assign") {
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      collectExprReads(item.rhs, reads);
      collectLhsWrites(item.lhs, writes, reads);
      combUnits.push({
        kind: "assign",
        reads,
        writes,
        span: item.span,
        run: () => {
          const w = exprBitWidth(item.lhs);
          assignTarget(item.lhs, evalExpr(item.rhs, signalBits, w), signalBits);
        },
      });
    } else if (item.kind === "gate") {
      const outExpr = item.ports[0];
      const inExprs = item.ports.slice(1);
      if (!outExpr || inExprs.length === 0) continue;
      if (
        item.gateType === "bufif0" ||
        item.gateType === "bufif1" ||
        item.gateType === "notif0" ||
        item.gateType === "notif1"
      ) {
        emitDiag(
          "SYNTH_TRISTATE",
          "warning",
          `Tri-state gate primitive '${item.gateType}' lowered to 2-state logic.`,
          item.span,
        );
      }
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      for (const e of inExprs) collectExprReads(e, reads);
      collectLhsWrites(outExpr, writes, reads);
      combUnits.push({
        kind: "gate",
        reads,
        writes,
        span: item.span,
        run: () => {
          const ins = inExprs.map((e) => evalExpr(e, signalBits, 1)[0] ?? AIG_FALSE);
          let res = ins[0]!;
          if (item.gateType === "not") res = aig.not(res);
          else if (item.gateType === "and" || item.gateType === "nand") {
            for (let i = 1; i < ins.length; i++) res = aig.and(res, ins[i]!);
            if (item.gateType === "nand") res = aig.not(res);
          } else if (item.gateType === "or" || item.gateType === "nor") {
            for (let i = 1; i < ins.length; i++) res = aig.or(res, ins[i]!);
            if (item.gateType === "nor") res = aig.not(res);
          } else if (item.gateType === "xor" || item.gateType === "xnor") {
            for (let i = 1; i < ins.length; i++) res = aig.xor(res, ins[i]!);
            if (item.gateType === "xnor") res = aig.not(res);
          } else if (item.gateType === "notif0" || item.gateType === "notif1") {
            res = aig.not(res);
          }
          assignTarget(outExpr, [res], signalBits);
        },
      });
    } else if (item.kind === "always") {
      const isClocked = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
      if (!isClocked) {
        const reads: SignalSliceRef[] = [];
        const writes: SignalSliceRef[] = [];
        collectCombAlwaysIo(item.body, reads, writes, new Set<string>());
        combUnits.push({
          kind: "combAlways",
          reads,
          writes,
          span: item.span,
          run: () => {
            execStmt(item.body, signalBits);
          },
        });
      }
    } else if (item.kind === "instantiation") {
      const subMod = moduleRegistry.get(item.moduleType);
      if (!subMod || visited.has(subMod.name) || visited.size >= 16) continue;
      const pureRegOutputs = getSubmodRegisteredPorts(subMod);
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      item.connections.forEach((conn, idx) => {
        const portName = conn.portName ?? subMod.portOrder[idx];
        if (!portName) return;
        const subPort = subMod.ports.get(portName);
        if (!subPort) return;
        if (subPort.direction === "input") {
          collectExprReads(conn.expr, reads);
        } else {
          collectLhsWrites(conn.expr, writes, reads, pureRegOutputs.has(portName));
        }
      });
      combUnits.push({
        kind: "instantiation",
        reads,
        writes,
        span: item.span,
        run: () => {
          const subParamNames = [...subMod.parameters.keys()];
          const subParamOverrides = new Map<string, number>();
          item.paramOverrides.forEach((ov, idx) => {
            const pName = ov.name ?? subParamNames[idx];
            if (pName) subParamOverrides.set(pName, evalConstNumber(ov.expr, params));
          });

          const subBoundInputs = new Map<string, AigLit[]>();
          const outputBindings: Array<{ portName: string; expr: VerilogExpr }> = [];
          item.connections.forEach((conn, idx) => {
            const portName = conn.portName ?? subMod.portOrder[idx];
            if (!portName) return;
            const subPort = subMod.ports.get(portName);
            if (!subPort) return;
            const pw = rangeWidth(subPort.range);
            if (subPort.direction === "input") {
              subBoundInputs.set(portName, evalExpr(conn.expr, signalBits, pw));
            } else {
              outputBindings.push({ portName, expr: conn.expr });
            }
          });

          const subPrefix = `${prefix}${item.instanceName}.`;
          const nextVisited = new Set(visited);
          nextVisited.add(subMod.name);
          const subRes = elaborateModule(subMod, {
            aig,
            moduleRegistry,
            prefix: subPrefix,
            boundInputs: subBoundInputs,
            paramOverrideValues: subParamOverrides,
            visited: nextVisited,
            diagnostics,
            emittedDiagKeys,
            inferSram: false,
            preEmittedCells,
            extraRootBindings,
            customMacros,
          });
          detectedClockNet = detectedClockNet ?? subRes.clockNet;
          detectedResetNet = detectedResetNet ?? subRes.resetNet;

          for (const outBind of outputBindings) {
            const outBits = subRes.outputPortBits.get(outBind.portName);
            if (outBits) {
              assignTarget(outBind.expr, outBits, signalBits);
            }
          }
        },
      });
    }
  }

  // Build dependency adjacency list: edge u -> v means unit u reads a slice written by unit v (so v must run before u)
  const writersBySignal = new Map<string, Array<{ unitIdx: number; slice: SignalSliceRef }>>();
  for (let i = 0; i < combUnits.length; i++) {
    for (const w of combUnits[i]!.writes) {
      let arr = writersBySignal.get(w.name);
      if (!arr) {
        arr = [];
        writersBySignal.set(w.name, arr);
      }
      arr.push({ unitIdx: i, slice: w });
    }
  }

  const deps: number[][] = Array.from({ length: combUnits.length }, () => []);
  const combDeps: number[][] = Array.from({ length: combUnits.length }, () => []);
  const selfLoop = new Uint8Array(combUnits.length);

  for (let u = 0; u < combUnits.length; u++) {
    const unit = combUnits[u]!;
    const seenDep = new Set<number>();
    const seenCombDep = new Set<number>();
    for (const r of unit.reads) {
      const candidates = writersBySignal.get(r.name);
      if (!candidates) continue;
      for (const cand of candidates) {
        if (!slicesOverlap(r, cand.slice)) continue;
        if (cand.unitIdx === u) {
          selfLoop[u] = 1;
          continue;
        }
        if (!seenDep.has(cand.unitIdx)) {
          seenDep.add(cand.unitIdx);
          deps[u]!.push(cand.unitIdx);
        }
        if (!cand.slice.seqBoundary && !seenCombDep.has(cand.unitIdx)) {
          seenCombDep.add(cand.unitIdx);
          combDeps[u]!.push(cand.unitIdx);
        }
      }
    }
  }

  // Tarjan SCC on `deps` emits SCCs in topological dependency order (dependencies first)
  const nUnits = combUnits.length;
  const tarjanIndex = new Int32Array(nUnits).fill(-1);
  const tarjanLow = new Int32Array(nUnits);
  const onStack = new Uint8Array(nUnits);
  const sccStack: number[] = [];
  const topoSccs: number[][] = [];
  let curIndex = 0;

  const strongConnect = (v: number): void => {
    tarjanIndex[v] = curIndex;
    tarjanLow[v] = curIndex;
    curIndex++;
    sccStack.push(v);
    onStack[v] = 1;

    for (const w of deps[v]!) {
      if (tarjanIndex[w] === -1) {
        strongConnect(w);
        if (tarjanLow[w]! < tarjanLow[v]!) tarjanLow[v] = tarjanLow[w]!;
      } else if (onStack[w]) {
        if (tarjanIndex[w]! < tarjanLow[v]!) tarjanLow[v] = tarjanIndex[w]!;
      }
    }

    if (tarjanLow[v] === tarjanIndex[v]) {
      const scc: number[] = [];
      while (true) {
        const w = sccStack.pop()!;
        onStack[w] = 0;
        scc.push(w);
        if (w === v) break;
      }
      topoSccs.push(scc);
    }
  };

  for (let i = 0; i < nUnits; i++) {
    if (tarjanIndex[i] === -1) strongConnect(i);
  }

  const sccHasPureCombCycle = (scc: number[]): boolean => {
    if (scc.length === 1) return selfLoop[scc[0]!] === 1;
    const members = new Set(scc);
    const localIdx = new Int32Array(nUnits).fill(-1);
    const localLow = new Int32Array(nUnits);
    const localOn = new Uint8Array(nUnits);
    const localStack: number[] = [];
    let lc = 0;
    let foundCycle = false;
    const dfs = (u: number): void => {
      localIdx[u] = lc;
      localLow[u] = lc;
      lc++;
      localStack.push(u);
      localOn[u] = 1;
      for (const w of combDeps[u]!) {
        if (!members.has(w)) continue;
        if (localIdx[w] === -1) {
          dfs(w);
          if (localLow[w]! < localLow[u]!) localLow[u] = localLow[w]!;
        } else if (localOn[w]) {
          if (localIdx[w]! < localLow[u]!) localLow[u] = localIdx[w]!;
        }
      }
      if (localLow[u] === localIdx[u]) {
        let count = 0;
        while (true) {
          const x = localStack.pop()!;
          localOn[x] = 0;
          count++;
          if (x === u) break;
        }
        if (count > 1 || selfLoop[u] === 1) foundCycle = true;
      }
    };
    for (const u of scc) {
      if (localIdx[u] === -1) dfs(u);
    }
    return foundCycle;
  };

  for (const scc of topoSccs) {
    if (scc.length === 1 && !selfLoop[scc[0]!]) {
      combUnits[scc[0]!]!.run();
    } else {
      // Preserve source order inside SCC and break cycle cleanly
      const ordered = [...scc].sort((a, b) => a - b);
      if (sccHasPureCombCycle(ordered)) {
        const sigs = Array.from(new Set(ordered.flatMap((idx) => combUnits[idx]!.writes.map((w) => w.name))));
        emitDiag(
          "SYNTH_COMB_CYCLE",
          "warning",
          `Combinational dependency cycle detected involving signal(s): ${sigs.join(", ")}; breaking loop cleanly.`,
          combUnits[ordered[0]!]!.span,
        );
      }
      for (let pass = 0; pass < 2; pass++) {
        for (const idx of ordered) {
          combUnits[idx]!.run();
        }
      }
    }
  }

  // Evaluate inferred SRAM_1RW address, data & write-enable cones after combinational units settle
  for (const { instanceId, sram } of sramDeferredEval) {
    const weLit = sram.weExpr
      ? evalExpr(sram.weExpr, signalBits).reduce((acc, b) => aig.or(acc, b), AIG_FALSE)
      : AIG_TRUE;
    extraRootBindings.push({ targetCellId: instanceId, pin: "WE", lit: weLit });

    const waddrBits = resizeBits(evalExpr(sram.waddrExpr, signalBits, sram.addrBits), sram.addrBits);
    const wdataBits = resizeBits(evalExpr(sram.wdataExpr, signalBits, sram.dataWidth), sram.dataWidth);
    const raddrBits = resizeBits(evalExpr(sram.raddrExpr, signalBits, sram.addrBits), sram.addrBits);
    for (let i = 0; i < sram.addrBits; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.addrBits === 1 ? "WADDR" : `WADDR[${i}]`,
        lit: waddrBits[i] ?? AIG_FALSE,
      });
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.addrBits === 1 ? "RADDR" : `RADDR[${i}]`,
        lit: raddrBits[i] ?? AIG_FALSE,
      });
    }
    for (let i = 0; i < sram.dataWidth; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.dataWidth === 1 ? "WDATA" : `WDATA[${i}]`,
        lit: wdataBits[i] ?? AIG_FALSE,
      });
    }
  }

  // Evaluate inferred PLA_ROM enable & selector input cones after combinational units settle
  for (const { instanceId, pla } of plaDeferredEval) {
    const enList = pla.enableExprs.length > 0 ? pla.enableExprs : [pla.enableExpr];
    for (let e = 0; e < enList.length; e++) {
      const expr = enList[e] ?? null;
      const enLit = expr ? evalExpr(expr, signalBits).reduce((acc, b) => aig.or(acc, b), AIG_FALSE) : AIG_TRUE;
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: enList.length === 1 ? "EN" : `EN[${e}]`,
        lit: enLit,
      });
    }

    const selBits = resizeBits(signalBits.get(pla.selectorSig) ?? [], pla.inputWidth);
    for (let i = 0; i < pla.inputWidth; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: pla.inputWidth === 1 ? "IN" : `IN[${i}]`,
        lit: selBits[i] ?? AIG_FALSE,
      });
    }
  }

  // Elaborate clocked always blocks into AIG latches (DFF / DFFR)
  for (const item of effectiveItems) {
    if (sramSourceItems.has(item) || plaSourceItems.has(item)) continue;
    if (item.kind !== "always") continue;
    const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edge || (edge.kind !== "posedge" && edge.kind !== "negedge")) continue;

    // Extract synchronous/asynchronous reset if top-level if (rst) ... else ...
    const nextEnv = new Map(signalBits);
    let bodyToExec: VerilogStmt = item.body;
    let resetSig: string | undefined;
    let resetEnv: Map<string, AigLit[]> | undefined;

    const unwrapSingleBlock = (st: VerilogStmt): VerilogStmt =>
      st.kind === "block" && st.statements.length === 1 ? st.statements[0]! : st;
    const inner = unwrapSingleBlock(item.body);
    if (inner.kind === "if" && inner.alternate) {
      if (inner.condition.kind === "identifier") {
        resetSig = inner.condition.name;
      } else if (inner.condition.kind === "unary" && inner.condition.operand.kind === "identifier") {
        resetSig = inner.condition.operand.name;
      }
      if (resetSig) {
        detectedResetNet = detectedResetNet ?? resetSig;
        resetEnv = new Map(signalBits);
        execStmt(inner.consequent, resetEnv);
        bodyToExec = inner.alternate;
      }
    }

    execStmt(bodyToExec, nextEnv);

    const writtenInThisBlock = alwaysWrites.get(item);
    for (const [sigName, meta] of latchedSignals) {
      if (writtenInThisBlock && !writtenInThisBlock.has(sigName)) continue;
      const w = signalWidth.get(sigName) ?? 1;
      const qArr = signalBits.get(sigName) ?? [];
      const dArr = nextEnv.get(sigName) ?? qArr;
      const rArr = resetEnv?.get(sigName);
      for (let i = 0; i < w; i++) {
        const bName = `${prefix}${bitName(sigName, i, w)}`;
        const qLit = qArr[i]!;
        let dLit = dArr[i] ?? qLit;
        const rLit = rArr?.[i];
        const rstVal: 0 | 1 | undefined = rLit === AIG_TRUE ? 1 : rLit === AIG_FALSE ? 0 : undefined;
        // Never attach resetSig to registers that were not actually assigned in the reset branch (e.g. IRHOLD)
        let latchResetNet = rstVal !== undefined ? (resetSig ?? meta.resetNet) : meta.resetNet;
        let latchResetVal: 0 | 1 | undefined = latchResetNet ? rstVal : undefined;
        // For synchronous-only always @(posedge clk) blocks resetting a bit to 1, fold reset into D mux
        if (!meta.resetNet && resetSig && rstVal === 1 && inner.kind === "if") {
          const rstCondBits = evalExpr(inner.condition, signalBits);
          const rstLit = rstCondBits.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
          const posRstLit =
            inner.condition.kind === "unary" && inner.condition.operand.kind === "identifier"
              ? aig.not(rstLit)
              : rstLit;
          dLit = aig.mux(posRstLit, AIG_TRUE, dLit);
          latchResetNet = undefined;
          latchResetVal = undefined;
        }
        aig.addLatch({
          name: bName,
          qLit,
          dLit,
          clockNet: meta.clockNet,
          resetNet: latchResetNet,
          resetVal: latchResetVal,
        });
      }
    }
  }

  // Register outputs (only top-level registers AIG primary outputs; submodules return outputPortBits)
  const outputPortBits = new Map<string, AigLit[]>();
  for (const pName of mod.portOrder) {
    const p = mod.ports.get(pName);
    if (!p || p.direction === "input") continue;
    const w = rangeWidth(p.range);
    const bits = resizeBits(signalBits.get(p.name) ?? [], w);
    outputPortBits.set(p.name, bits);
    if (isTop) {
      for (let i = 0; i < w; i++) {
        aig.addOutput(bitName(p.name, i, w), bits[i] ?? AIG_FALSE);
      }
    }
  }

  return {
    aig,
    clockNet: detectedClockNet,
    resetNet: detectedResetNet,
    outputOrder,
    outputPortBits,
    preEmittedCells,
    extraRootBindings,
    customMacros: Object.keys(customMacros).length > 0 ? customMacros : undefined,
  };
}
