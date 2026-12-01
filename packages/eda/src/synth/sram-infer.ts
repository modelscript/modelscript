// SPDX-License-Identifier: AGPL-3.0-or-later

import type { VerilogExpr, VerilogModule, VerilogModuleItem, VerilogStmt } from "@modelscript/verilog";

export interface InferredSramSpec {
  instanceId: string;
  macroName: string;
  arrayName: string;
  addrBits: number;
  dataWidth: number;
  depth: number;
  clockNet: string;
  weExpr: VerilogExpr | null;
  waddrExpr: VerilogExpr;
  wdataExpr: VerilogExpr;
  raddrExpr: VerilogExpr;
  readTargetSig: string;
  isSyncRead: boolean;
  /** True when inferred as a small microprocessor register-file bank (`32..thresholdBits-1` bits). */
  isRegFile?: boolean | undefined;
  sourceItems: Set<VerilogModuleItem>;
}

interface DetectedArrayWrite {
  clockNet: string;
  weExpr: VerilogExpr | null;
  waddrExpr: VerilogExpr;
  wdataExpr: VerilogExpr;
  item: VerilogModuleItem;
}

interface DetectedArrayRead {
  raddrExpr: VerilogExpr;
  readTargetSig: string;
  isSyncRead: boolean;
  clockNet?: string | undefined;
  item: VerilogModuleItem;
}

function combineAnd(a: VerilogExpr | null, b: VerilogExpr): VerilogExpr {
  if (!a) return b;
  return {
    kind: "binary",
    op: "&&",
    left: a,
    right: b,
    span: { ...a.span, endOffset: b.span.endOffset },
  };
}

function negateExpr(expr: VerilogExpr): VerilogExpr {
  if (expr.kind === "unary" && expr.op === "!") {
    return expr.operand;
  }
  return {
    kind: "unary",
    op: "!",
    operand: expr,
    span: expr.span,
  };
}

function stmtWritesArray(stmt: VerilogStmt | undefined, arrayName: string): boolean {
  if (!stmt) return false;
  switch (stmt.kind) {
    case "block":
      return stmt.statements.some((s) => stmtWritesArray(s, arrayName));
    case "blocking_assign":
    case "nonblocking_assign":
      return stmt.lhs.kind === "index" && stmt.lhs.target.kind === "identifier" && stmt.lhs.target.name === arrayName;
    case "if":
      return stmtWritesArray(stmt.consequent, arrayName) || stmtWritesArray(stmt.alternate, arrayName);
    case "case":
      return stmt.items.some((ci) => stmtWritesArray(ci.statement, arrayName));
    case "for":
      return stmtWritesArray(stmt.body, arrayName);
    case "empty":
      return false;
  }
}

function stmtAssignsOnlyConstants(stmt: VerilogStmt): boolean {
  switch (stmt.kind) {
    case "empty":
      return true;
    case "block":
      return stmt.statements.every(stmtAssignsOnlyConstants);
    case "blocking_assign":
    case "nonblocking_assign":
      return stmt.rhs.kind === "number";
    case "if":
      return stmtAssignsOnlyConstants(stmt.consequent) && (!stmt.alternate || stmtAssignsOnlyConstants(stmt.alternate));
    default:
      return false;
  }
}

function conditionUsesResetSignal(cond: VerilogExpr, resetSignals: ReadonlySet<string>): boolean {
  if (cond.kind === "identifier") {
    return resetSignals.has(cond.name) || /^(?:rst|reset)(?:_n|_b)?$/i.test(cond.name);
  }
  if (cond.kind === "unary" && cond.operand.kind === "identifier") {
    const name = cond.operand.name;
    return resetSignals.has(name) || /^(?:rst|reset)(?:_n|_b)?$/i.test(name);
  }
  return false;
}

function findArrayWriteInStmt(
  stmt: VerilogStmt,
  arrayName: string,
  guard: VerilogExpr | null,
  resetSignals: ReadonlySet<string>,
): { weExpr: VerilogExpr | null; waddrExpr: VerilogExpr; wdataExpr: VerilogExpr } | null {
  switch (stmt.kind) {
    case "block": {
      for (const s of stmt.statements) {
        const found = findArrayWriteInStmt(s, arrayName, guard, resetSignals);
        if (found) return found;
      }
      return null;
    }
    case "nonblocking_assign":
    case "blocking_assign": {
      if (stmt.lhs.kind === "index" && stmt.lhs.target.kind === "identifier" && stmt.lhs.target.name === arrayName) {
        return {
          weExpr: guard,
          waddrExpr: stmt.lhs.index,
          wdataExpr: stmt.rhs,
        };
      }
      return null;
    }
    case "if": {
      const thenWrites = stmtWritesArray(stmt.consequent, arrayName);
      const elseWrites = stmtWritesArray(stmt.alternate, arrayName);
      if (thenWrites) {
        return findArrayWriteInStmt(stmt.consequent, arrayName, combineAnd(guard, stmt.condition), resetSignals);
      }
      if (elseWrites && stmt.alternate) {
        const isResetBranch =
          guard === null &&
          (conditionUsesResetSignal(stmt.condition, resetSignals) || stmtAssignsOnlyConstants(stmt.consequent));
        const nextGuard = isResetBranch ? guard : combineAnd(guard, negateExpr(stmt.condition));
        return findArrayWriteInStmt(stmt.alternate, arrayName, nextGuard, resetSignals);
      }
      return null;
    }
    default:
      return null;
  }
}

function extractArrayIndexExpr(expr: VerilogExpr, arrayName: string): VerilogExpr | null {
  if (expr.kind === "index" && expr.target.kind === "identifier" && expr.target.name === arrayName) {
    return expr.index;
  }
  if (expr.kind === "ternary") {
    return extractArrayIndexExpr(expr.consequent, arrayName) ?? extractArrayIndexExpr(expr.alternate, arrayName);
  }
  return null;
}

function findArrayReadInStmt(
  stmt: VerilogStmt,
  arrayName: string,
): { raddrExpr: VerilogExpr; readTargetSig: string } | null {
  switch (stmt.kind) {
    case "block": {
      for (const s of stmt.statements) {
        const found = findArrayReadInStmt(s, arrayName);
        if (found) return found;
      }
      return null;
    }
    case "nonblocking_assign":
    case "blocking_assign": {
      if (stmt.lhs.kind === "identifier") {
        const idxExpr = extractArrayIndexExpr(stmt.rhs, arrayName);
        if (idxExpr) {
          return {
            raddrExpr: idxExpr,
            readTargetSig: stmt.lhs.name,
          };
        }
      }
      return null;
    }
    case "if": {
      const inThen = findArrayReadInStmt(stmt.consequent, arrayName);
      if (inThen) return inThen;
      if (stmt.alternate) return findArrayReadInStmt(stmt.alternate, arrayName);
      return null;
    }
    case "case": {
      for (const ci of stmt.items) {
        const found = findArrayReadInStmt(ci.statement, arrayName);
        if (found) return found;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Detects behavioral memory arrays (`reg [W-1:0] mem[0:D-1]`) whose total bit count meets
 * `thresholdBits` (default `256`) and that match single-clock write + synchronous or
 * combinational read patterns, returning `InferredSramSpec` entries keyed by `arrayName`.
 */
export function detectBehavioralSrams(
  mod: VerilogModule,
  params: ReadonlyMap<string, number>,
  thresholdBits: number = 256,
  inferRegFile: boolean = true,
): Map<string, InferredSramSpec> {
  void params;
  const result = new Map<string, InferredSramSpec>();
  const alwaysCount = mod.items.reduce((acc, it) => acc + (it.kind === "always" ? 1 : 0), 0);
  const allowSmallRegFile = inferRegFile && alwaysCount >= 4;

  for (const [arrayName, net] of mod.nets) {
    if (!net.arraySize) continue;
    const lo = Math.min(net.arraySize.msb, net.arraySize.lsb);
    const hi = Math.max(net.arraySize.msb, net.arraySize.lsb);
    const depth = hi - lo + 1;
    const dataWidth = net.range ? Math.max(1, Math.abs(net.range.msb - net.range.lsb) + 1) : 1;
    const totalBits = dataWidth * depth;
    const isRegFile = allowSmallRegFile && totalBits >= 32 && totalBits < thresholdBits && depth >= 2 && dataWidth >= 4;
    if (depth <= 0 || (!isRegFile && totalBits < thresholdBits)) continue;

    const addrBits = Math.max(1, Math.ceil(Math.log2(Math.max(2, depth))));

    let detectedWrite: DetectedArrayWrite | null = null;
    let detectedSyncRead: DetectedArrayRead | null = null;
    let detectedCombRead: DetectedArrayRead | null = null;

    for (const item of mod.items) {
      if (item.kind === "always") {
        const clockEdge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
        if (clockEdge && (clockEdge.kind === "posedge" || clockEdge.kind === "negedge")) {
          const resetSignals = new Set<string>();
          for (const s of item.sensitivity) {
            if ((s.kind === "posedge" || s.kind === "negedge") && s.signal !== clockEdge.signal) {
              resetSignals.add(s.signal);
            }
          }

          if (!detectedWrite) {
            const w = findArrayWriteInStmt(item.body, arrayName, null, resetSignals);
            if (w) {
              detectedWrite = {
                clockNet: clockEdge.signal,
                weExpr: w.weExpr,
                waddrExpr: w.waddrExpr,
                wdataExpr: w.wdataExpr,
                item,
              };
            }
          }

          if (!detectedSyncRead) {
            const r = findArrayReadInStmt(item.body, arrayName);
            if (r) {
              detectedSyncRead = {
                raddrExpr: r.raddrExpr,
                readTargetSig: r.readTargetSig,
                isSyncRead: true,
                clockNet: clockEdge.signal,
                item,
              };
            }
          }
        } else if (!detectedCombRead) {
          const r = findArrayReadInStmt(item.body, arrayName);
          if (r) {
            detectedCombRead = {
              raddrExpr: r.raddrExpr,
              readTargetSig: r.readTargetSig,
              isSyncRead: false,
              item,
            };
          }
        }
      } else if (item.kind === "assign" && !detectedCombRead) {
        if (item.lhs.kind === "identifier") {
          const idxExpr = extractArrayIndexExpr(item.rhs, arrayName);
          if (idxExpr) {
            detectedCombRead = {
              raddrExpr: idxExpr,
              readTargetSig: item.lhs.name,
              isSyncRead: false,
              item,
            };
          }
        }
      }
    }

    if (!detectedWrite) continue;
    const chosenRead =
      detectedSyncRead && detectedSyncRead.clockNet === detectedWrite.clockNet
        ? detectedSyncRead
        : (detectedCombRead ?? detectedSyncRead);
    if (!chosenRead) continue;

    const sourceItems = new Set<VerilogModuleItem>([detectedWrite.item, chosenRead.item]);
    result.set(arrayName, {
      instanceId: isRegFile ? `regfile__${arrayName}` : `sram__${arrayName}`,
      macroName: isRegFile ? `REGFILE_${depth}x${dataWidth}` : "SRAM_1RW",
      arrayName,
      addrBits,
      dataWidth,
      depth,
      clockNet: detectedWrite.clockNet,
      weExpr: detectedWrite.weExpr,
      waddrExpr: detectedWrite.waddrExpr,
      wdataExpr: detectedWrite.wdataExpr,
      raddrExpr: chosenRead.raddrExpr,
      readTargetSig: chosenRead.readTargetSig,
      isSyncRead: chosenRead.isSyncRead,
      isRegFile,
      sourceItems,
    });
  }

  return result;
}
