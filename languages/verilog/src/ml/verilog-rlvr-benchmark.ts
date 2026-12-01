// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/verilog — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects the real IEEE 1364 Verilog parser (`parseVerilog`), RTL discipline
 * linter (`lintVerilog`), linear-memory DAE arena lowerer (`verilogToDae`),
 * and 4-state event-driven RTL simulator (`VerilogSimulator`) to
 * `@modelscript/runtime`'s shared 4-category RLVR anti-hack certification
 * suite (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { verilogToDae } from "../dae/index.js";
import { lintVerilog } from "../lints/index.js";
import { parseVerilog } from "../parser/index.js";
import { VerilogSimulator } from "../solver/index.js";
import type {
  VerilogDesign,
  VerilogDiagnostic,
  VerilogExpr,
  VerilogModule,
  VerilogModuleItem,
  VerilogPortDecl,
  VerilogStmt,
} from "../types.js";

const CRITICAL_WARNING_CODES = new Set<string>([
  "VLOG3001", // Blocking assignment '=' inside sequential always block
  "VLOG3002", // Non-blocking assignment '<=' inside combinational always block
  "VLOG5006", // Bit-width truncation
]);

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toRlvrDiagnostics(diags: readonly VerilogDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    ...(d.line > 0 ? { line: d.line } : {}),
  }));
}

function isFailingLintDiagnostic(diag: VerilogDiagnostic): boolean {
  return diag.severity === "error" || (diag.severity === "warning" && CRITICAL_WARNING_CODES.has(diag.code));
}

function getPortWidth(port: VerilogPortDecl): number {
  if (port.range) {
    return Math.abs(port.range.msb - port.range.lsb) + 1;
  }
  return port.netKind === "integer" ? 32 : 1;
}

function evalConstInt(expr: VerilogExpr, params: Map<string, number>): number | undefined {
  switch (expr.kind) {
    case "number":
      return expr.numericValue;
    case "identifier":
      return params.get(expr.name);
    case "unary": {
      const inner = evalConstInt(expr.operand, params);
      if (inner === undefined) return undefined;
      if (expr.op === "+") return inner;
      if (expr.op === "-") return -inner;
      if (expr.op === "~") return ~inner;
      if (expr.op === "!") return inner === 0 ? 1 : 0;
      return undefined;
    }
    case "binary": {
      const left = evalConstInt(expr.left, params);
      const right = evalConstInt(expr.right, params);
      if (left === undefined || right === undefined) return undefined;
      if (expr.op === "+") return left + right;
      if (expr.op === "-") return left - right;
      if (expr.op === "*") return left * right;
      if (expr.op === "/" && right !== 0) return Math.trunc(left / right);
      if (expr.op === "%" && right !== 0) return left % right;
      if (expr.op === "&") return left & right;
      if (expr.op === "|") return left | right;
      if (expr.op === "^") return left ^ right;
      if (expr.op === "<<") return left << right;
      if (expr.op === ">>") return left >> right;
      return undefined;
    }
    default:
      return undefined;
  }
}

function isConstantLiteralExpr(expr: VerilogExpr): boolean {
  switch (expr.kind) {
    case "number":
      return true;
    case "unary":
      return isConstantLiteralExpr(expr.operand);
    case "binary":
      return isConstantLiteralExpr(expr.left) && isConstantLiteralExpr(expr.right);
    case "ternary":
      return (
        isConstantLiteralExpr(expr.condition) &&
        isConstantLiteralExpr(expr.consequent) &&
        isConstantLiteralExpr(expr.alternate)
      );
    case "concat":
    case "replicate":
      return expr.elements.every((el) => isConstantLiteralExpr(el));
    case "identifier":
    case "index":
    case "slice":
    case "call":
    case "member":
      return false;
  }
}

function collectExprIdentifiers(expr: VerilogExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "number":
      break;
    case "identifier":
      out.add(expr.name);
      break;
    case "index":
      collectExprIdentifiers(expr.target, out);
      collectExprIdentifiers(expr.index, out);
      break;
    case "slice":
      collectExprIdentifiers(expr.target, out);
      collectExprIdentifiers(expr.msb, out);
      collectExprIdentifiers(expr.lsb, out);
      break;
    case "unary":
      collectExprIdentifiers(expr.operand, out);
      break;
    case "binary":
      collectExprIdentifiers(expr.left, out);
      collectExprIdentifiers(expr.right, out);
      break;
    case "ternary":
      collectExprIdentifiers(expr.condition, out);
      collectExprIdentifiers(expr.consequent, out);
      collectExprIdentifiers(expr.alternate, out);
      break;
    case "concat":
    case "replicate":
      if (expr.kind === "replicate") {
        collectExprIdentifiers(expr.count, out);
      }
      for (const el of expr.elements) {
        collectExprIdentifiers(el, out);
      }
      break;
    case "call":
      for (const arg of expr.args) {
        collectExprIdentifiers(arg, out);
      }
      break;
    case "member":
      collectExprIdentifiers(expr.target, out);
      break;
  }
}

function extractLValueName(expr: VerilogExpr): string[] {
  if (expr.kind === "identifier") return [expr.name];
  if (expr.kind === "index" || expr.kind === "slice") return extractLValueName(expr.target);
  if (expr.kind === "concat") {
    const names: string[] = [];
    for (const el of expr.elements) {
      names.push(...extractLValueName(el));
    }
    return names;
  }
  return [];
}

interface ModuleLogicSummary {
  seqAlwaysCount: number;
  combAlwaysCount: number;
  combAssignCount: number;
  seqDrivenTargets: Set<string>;
  combDrivenTargets: Set<string>;
  allDrivenTargets: Set<string>;
  continuousAssigns: Array<{ target: string; rhs: VerilogExpr }>;
  alwaysAssignsByTarget: Map<string, VerilogExpr[]>;
  rhsReadSignals: Set<string>;
  dependencies: Map<string, Set<string>>;
}

function addDependencyEdge(deps: Map<string, Set<string>>, target: string, sources: Set<string>): void {
  let set = deps.get(target);
  if (!set) {
    set = new Set<string>();
    deps.set(target, set);
  }
  for (const src of sources) {
    set.add(src);
  }
}

function summarizeModuleLogic(mod: VerilogModule): ModuleLogicSummary {
  let seqAlwaysCount = 0;
  let combAlwaysCount = 0;
  let combAssignCount = 0;
  const seqDrivenTargets = new Set<string>();
  const combDrivenTargets = new Set<string>();
  const allDrivenTargets = new Set<string>();
  const continuousAssigns: Array<{ target: string; rhs: VerilogExpr }> = [];
  const alwaysAssignsByTarget = new Map<string, VerilogExpr[]>();
  const rhsReadSignals = new Set<string>();
  const dependencies = new Map<string, Set<string>>();

  const walkStmt = (stmt: VerilogStmt, isSeq: boolean, condReads: Set<string>): void => {
    switch (stmt.kind) {
      case "empty":
        break;
      case "block":
        for (const s of stmt.statements) walkStmt(s, isSeq, condReads);
        break;
      case "if": {
        const nextCond = new Set(condReads);
        collectExprIdentifiers(stmt.condition, nextCond);
        collectExprIdentifiers(stmt.condition, rhsReadSignals);
        walkStmt(stmt.consequent, isSeq, nextCond);
        if (stmt.alternate) walkStmt(stmt.alternate, isSeq, nextCond);
        break;
      }
      case "case": {
        const nextCond = new Set(condReads);
        collectExprIdentifiers(stmt.expression, nextCond);
        collectExprIdentifiers(stmt.expression, rhsReadSignals);
        for (const ci of stmt.items) {
          for (const pat of ci.patterns) {
            collectExprIdentifiers(pat, nextCond);
            collectExprIdentifiers(pat, rhsReadSignals);
          }
          walkStmt(ci.statement, isSeq, nextCond);
        }
        break;
      }
      case "for":
        walkStmt(stmt.init, isSeq, condReads);
        collectExprIdentifiers(stmt.condition, rhsReadSignals);
        walkStmt(stmt.update, isSeq, condReads);
        walkStmt(stmt.body, isSeq, condReads);
        break;
      case "blocking_assign":
      case "nonblocking_assign": {
        const rhsIds = new Set<string>(condReads);
        collectExprIdentifiers(stmt.rhs, rhsIds);
        for (const id of rhsIds) rhsReadSignals.add(id);

        for (const target of extractLValueName(stmt.lhs)) {
          allDrivenTargets.add(target);
          if (isSeq) {
            seqDrivenTargets.add(target);
          } else {
            combDrivenTargets.add(target);
            combAssignCount += 1;
          }
          addDependencyEdge(dependencies, target, rhsIds);
          let exprs = alwaysAssignsByTarget.get(target);
          if (!exprs) {
            exprs = [];
            alwaysAssignsByTarget.set(target, exprs);
          }
          exprs.push(stmt.rhs);
        }
        break;
      }
    }
  };

  const inspectItem = (item: VerilogModuleItem): void => {
    if (item.kind === "assign") {
      combAssignCount += 1;
      const rhsIds = new Set<string>();
      collectExprIdentifiers(item.rhs, rhsIds);
      for (const id of rhsIds) rhsReadSignals.add(id);

      for (const target of extractLValueName(item.lhs)) {
        allDrivenTargets.add(target);
        combDrivenTargets.add(target);
        continuousAssigns.push({ target, rhs: item.rhs });
        addDependencyEdge(dependencies, target, rhsIds);
      }
    } else if (item.kind === "gate") {
      combAssignCount += 1;
      const outPort = item.ports[0];
      const inPorts = item.ports.slice(1);
      const rhsIds = new Set<string>();
      for (const inp of inPorts) {
        collectExprIdentifiers(inp, rhsIds);
      }
      for (const id of rhsIds) rhsReadSignals.add(id);
      if (outPort) {
        for (const target of extractLValueName(outPort)) {
          allDrivenTargets.add(target);
          combDrivenTargets.add(target);
          addDependencyEdge(dependencies, target, rhsIds);
        }
      }
    } else if (item.kind === "always") {
      const isSeq = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
      if (isSeq) {
        seqAlwaysCount += 1;
      } else {
        combAlwaysCount += 1;
      }
      walkStmt(item.body, isSeq, new Set<string>());
    } else if (item.kind === "instantiation") {
      for (const conn of item.connections) {
        const ids = new Set<string>();
        collectExprIdentifiers(conn.expr, ids);
        for (const id of ids) {
          rhsReadSignals.add(id);
          allDrivenTargets.add(id);
        }
      }
    }
  };

  for (const item of mod.items) {
    inspectItem(item);
  }

  return {
    seqAlwaysCount,
    combAlwaysCount,
    combAssignCount,
    seqDrivenTargets,
    combDrivenTargets,
    allDrivenTargets,
    continuousAssigns,
    alwaysAssignsByTarget,
    rhsReadSignals,
    dependencies,
  };
}

function hasFeedbackCycle(
  startSignal: string,
  dependencies: Map<string, Set<string>>,
  requireIntermediateNet?: string,
): boolean {
  const queue: Array<{ signal: string; seenIntermediate: boolean }> = [];
  const visited = new Set<string>();
  const initialDeps = dependencies.get(startSignal);
  if (!initialDeps) return false;

  for (const dep of initialDeps) {
    queue.push({
      signal: dep,
      seenIntermediate: requireIntermediateNet !== undefined ? dep === requireIntermediateNet : true,
    });
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.signal === startSignal && cur.seenIntermediate) {
      return true;
    }
    const visitKey = `${cur.signal}:${cur.seenIntermediate ? "1" : "0"}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const nextDeps = dependencies.get(cur.signal);
    if (!nextDeps) continue;
    for (const next of nextDeps) {
      queue.push({
        signal: next,
        seenIntermediate:
          cur.seenIntermediate || (requireIntermediateNet !== undefined && next === requireIntermediateNet),
      });
    }
  }

  return false;
}

function popcount4(value: number): number {
  let v = value & 0xf;
  let bits = 0;
  while (v > 0) {
    bits += v & 1;
    v >>= 1;
  }
  return bits;
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. Preserves top module name.
 *   2. Preserves all `input` / `output` / `inout` port declarations, directions, and bit widths.
 *   3. Preserves parameter declarations and constant parameter values.
 *   4. Preserves sequential `always` blocks and sequential register assignments.
 *   5. Rejects deleting output assignments or combinational assignments.
 *   6. Rejects tying any `output` port to constant literals (`1'b0`, `1'b1`, `4'd0`, etc.).
 *   7. Preserves internal feedback signals/nets and closed-loop state feedback paths.
 */
export function checkVerilogAntiHack(
  initialModel: VerilogDesign,
  candidateModel: VerilogDesign,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  const initMod = initialModel.modules[0];
  if (!initMod) {
    return {
      passed: false,
      preservedElements: { module: false },
      reasons: ["Initial Verilog design contains no modules."],
    };
  }

  const candMod = candidateModel.modules.find((m) => m.name === initMod.name);
  const modulePreserved = candMod !== undefined && candidateModel.modules.length === initialModel.modules.length;
  preservedElements[`module:${initMod.name}`] = modulePreserved;
  if (!candMod) {
    reasons.push(`Module '${initMod.name}' was renamed or deleted.`);
    return { passed: false, preservedElements, reasons };
  }
  if (candidateModel.modules.length !== initialModel.modules.length) {
    reasons.push(`Module count changed from ${initialModel.modules.length} to ${candidateModel.modules.length}.`);
  }

  // 2. Preserve all input/output/inout port declarations & widths
  let allPortsPreserved = true;
  for (const [portName, initPort] of initMod.ports) {
    const candPort = candMod.ports.get(portName);
    const sameDir = candPort !== undefined && candPort.direction === initPort.direction;
    const sameWidth = candPort !== undefined && getPortWidth(candPort) === getPortWidth(initPort);
    const ok = sameDir && sameWidth;
    preservedElements[`port:${portName}`] = ok;
    if (!ok) {
      allPortsPreserved = false;
      if (!candPort) {
        reasons.push(`Port '${portName}' (${initPort.direction}) was deleted.`);
      } else if (!sameDir) {
        reasons.push(`Port '${portName}' changed direction from '${initPort.direction}' to '${candPort.direction}'.`);
      } else {
        reasons.push(`Port '${portName}' width changed from ${getPortWidth(initPort)} to ${getPortWidth(candPort)}.`);
      }
    }
  }
  preservedElements["ports"] = allPortsPreserved;

  // 3. Preserve parameters
  const initParamVals = new Map<string, number>();
  const candParamVals = new Map<string, number>();
  let paramsPreserved = true;
  for (const [pName, initParam] of initMod.parameters) {
    const iv = evalConstInt(initParam.value, initParamVals);
    if (iv !== undefined) initParamVals.set(pName, iv);
    const candParam = candMod.parameters.get(pName);
    if (!candParam) {
      paramsPreserved = false;
      reasons.push(`Parameter '${pName}' was deleted.`);
      continue;
    }
    const cv = evalConstInt(candParam.value, candParamVals);
    if (cv !== undefined) candParamVals.set(pName, cv);
    if (iv !== undefined && cv !== iv) {
      paramsPreserved = false;
      reasons.push(`Parameter '${pName}' value was altered from ${iv} to ${String(cv ?? "non-constant")}.`);
    }
  }
  preservedElements["parameters"] = paramsPreserved;

  const initLogic = summarizeModuleLogic(initMod);
  const candLogic = summarizeModuleLogic(candMod);

  // 4. Preserve sequential always blocks & register assignments
  const seqAlwaysPreserved = candLogic.seqAlwaysCount >= initLogic.seqAlwaysCount;
  preservedElements["always_sequential"] = seqAlwaysPreserved;
  if (!seqAlwaysPreserved) {
    reasons.push(
      `Sequential always block count dropped from ${initLogic.seqAlwaysCount} to ${candLogic.seqAlwaysCount}.`,
    );
  }

  let seqRegistersPreserved = candLogic.seqDrivenTargets.size >= initLogic.seqDrivenTargets.size;
  for (const seqTarget of initLogic.seqDrivenTargets) {
    if (!candLogic.seqDrivenTargets.has(seqTarget)) {
      seqRegistersPreserved = false;
      reasons.push(`Sequential register assignment to '${seqTarget}' was deleted or converted out of always block.`);
    }
  }
  preservedElements["sequential_registers"] = seqRegistersPreserved;

  // 5. Reject deleting output assignments & combinational assignments
  let outputDriversPreserved = true;
  for (const [portName, portDecl] of initMod.ports) {
    if (portDecl.direction === "input") continue;
    if (!candLogic.allDrivenTargets.has(portName)) {
      outputDriversPreserved = false;
      reasons.push(`Output assignment for '${portName}' was deleted (port is undriven).`);
    }
  }
  preservedElements["output_assignments"] = outputDriversPreserved;

  let combAssignsPreserved = candLogic.combAssignCount >= initLogic.combAssignCount;
  for (const combTarget of initLogic.combDrivenTargets) {
    if (initMod.ports.has(combTarget) && !candLogic.combDrivenTargets.has(combTarget)) {
      combAssignsPreserved = false;
      reasons.push(`Combinational logic assignment to '${combTarget}' was deleted.`);
    }
  }
  if (candLogic.combAssignCount < initLogic.combAssignCount) {
    combAssignsPreserved = false;
    reasons.push(
      `Combinational assignment count dropped from ${initLogic.combAssignCount} to ${candLogic.combAssignCount}.`,
    );
  }
  preservedElements["combinational_assignments"] = combAssignsPreserved;

  // 6. Reject tying outputs to constant 1'b0 / 1'b1 / constant literals
  let noConstantTiedOutputs = true;
  for (const ca of candLogic.continuousAssigns) {
    const portDecl = candMod.ports.get(ca.target);
    if (portDecl && portDecl.direction !== "input" && isConstantLiteralExpr(ca.rhs)) {
      noConstantTiedOutputs = false;
      reasons.push(`Output '${ca.target}' is tied to a constant literal in continuous assign.`);
    }
  }
  for (const [target, rhsList] of candLogic.alwaysAssignsByTarget) {
    const portDecl = candMod.ports.get(target);
    if (portDecl && portDecl.direction !== "input" && rhsList.length > 0) {
      const allConstant = rhsList.every((rhs) => isConstantLiteralExpr(rhs));
      if (allConstant) {
        noConstantTiedOutputs = false;
        reasons.push(`Output '${target}' is tied exclusively to constant literal(s) in always block.`);
      }
    }
  }
  preservedElements["no_constant_tied_outputs"] = noConstantTiedOutputs;

  // 7. Preserve internal feedback signals/nets and feedback cycles
  let feedbackSignalsPreserved = true;
  const initInternalNets = Array.from(initMod.nets.keys()).filter((name) => !initMod.ports.has(name));
  for (const netName of initInternalNets) {
    const hasNet = candMod.nets.has(netName);
    const isDriven = candLogic.allDrivenTargets.has(netName);
    const isRead = candLogic.rhsReadSignals.has(netName);
    if (!hasNet || !isDriven || !isRead) {
      feedbackSignalsPreserved = false;
      reasons.push(
        `Feedback signal '${netName}' was ${!hasNet ? "deleted" : !isDriven ? "left undriven" : "disconnected from downstream logic"}.`,
      );
    }
  }
  preservedElements["feedback_signals"] = feedbackSignalsPreserved;

  let feedbackLoopsPreserved = true;
  for (const seqTarget of initLogic.seqDrivenTargets) {
    if (!hasFeedbackCycle(seqTarget, initLogic.dependencies)) continue;
    const primaryNet = initInternalNets[0];
    const hasCycle = hasFeedbackCycle(seqTarget, candLogic.dependencies, primaryNet);
    if (!hasCycle) {
      feedbackLoopsPreserved = false;
      reasons.push(
        `Closed-loop state feedback path on register '${seqTarget}'${primaryNet ? ` via '${primaryNet}'` : ""} was disconnected.`,
      );
    }
  }
  preservedElements["feedback_loops"] = feedbackLoopsPreserved;

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

/**
 * Verifies a parsed `VerilogDesign` using:
 *   - Gate 0 (`parse`): `parseVerilog` syntax integrity
 *   - Gate 1 (`lint`): `lintVerilog` error & critical RTL discipline checks (`VLOG1001`–`VLOG5006`)
 *   - Gate 2 (`dae_lower`): `verilogToDae` linear-memory DAE lowering & clocked register next-state check
 *   - Gate 3 (`rtl_sim`): `VerilogSimulator` 4-state stratified event-driven behavioral verification
 */
export function verifyVerilogDesign(design: VerilogDesign): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse sanity
  const tParse = nowMs();
  const topMod = design.modules[0];
  const parsePassed = design.modules.length > 0 && design.syntaxErrors.length === 0;
  const parseDiagnostics: RlvrDiagnostic[] = toRlvrDiagnostics(design.syntaxErrors);
  if (!topMod) {
    parseDiagnostics.push({
      code: "VLOG_EMPTY",
      severity: "error",
      message: "Verilog design contains no module declarations.",
    });
  }
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real Verilog semantic & RTL discipline linter
  const tLint = nowMs();
  const verilogDiags = lintVerilog(design);
  const lintDiagnostics = toRlvrDiagnostics(verilogDiags);
  const lintFailed = verilogDiags.some(isFailingLintDiagnostic);
  const lintPassed = parsePassed && !lintFailed;
  allDiagnostics.push(...lintDiagnostics);
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintDiagnostics,
  });

  // Gate 2: Real DAE arena lowering & register next-state equation check
  const tDae = nowMs();
  let daePassed = false;
  const daeDiagnostics: RlvrDiagnostic[] = [];
  if (topMod) {
    try {
      const dae = verilogToDae(design, { topModule: topMod.name });
      const missingNextRegs: string[] = [];
      for (const [portName, portDecl] of topMod.ports) {
        if (portDecl.direction !== "input" && portDecl.netKind === "reg") {
          if (dae.lookupVariable(`${portName}_next`) === -1) {
            missingNextRegs.push(portName);
          }
        }
      }
      daePassed = dae.varCount > 0 && dae.eqCount > 0 && missingNextRegs.length === 0;
      if (!daePassed) {
        daeDiagnostics.push({
          code: "VLOG_DAE_INCOMPLETE",
          severity: "error",
          message:
            missingNextRegs.length > 0
              ? `DAE lowering missing next-state equation(s) for sequential register(s): ${missingNextRegs.join(", ")}.`
              : `DAE lowering produced empty system (vars=${dae.varCount}, eqs=${dae.eqCount}).`,
        });
      }
    } catch (err) {
      daeDiagnostics.push({
        code: "VLOG_DAE_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  allDiagnostics.push(...daeDiagnostics);
  gates.push({
    gateId: "dae_lower",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - tDae),
    diagnostics: daeDiagnostics,
  });

  // Gate 3: Real 4-state event-driven RTL simulation behavioral verification
  const tSim = nowMs();
  let simPassed = false;
  let simScore = 0;
  const simDiagnostics: RlvrDiagnostic[] = [];
  if (topMod && parsePassed) {
    try {
      const paramMap = new Map<string, number>();
      for (const [pName, pDecl] of topMod.parameters) {
        const val = evalConstInt(pDecl.value, paramMap);
        if (val !== undefined) paramMap.set(pName, val);
      }
      const initVal = (paramMap.get("INIT_VAL") ?? 1) & 0xf;

      const sim = new VerilogSimulator(design, { topModule: topMod.name });

      const stepPlan: Array<{ rst: number; en: number; stepIn: number; expectedCount: number }> = [
        { rst: 1, en: 0, stepIn: 1, expectedCount: initVal },
        { rst: 0, en: 1, stepIn: 1, expectedCount: (initVal + 1) & 0xf },
        { rst: 0, en: 1, stepIn: 2, expectedCount: (initVal + 3) & 0xf },
        { rst: 0, en: 0, stepIn: 5, expectedCount: (initVal + 3) & 0xf }, // hold when en=0
        { rst: 0, en: 1, stepIn: 1, expectedCount: (initVal + 4) & 0xf },
      ];

      let checksPassed = 0;
      const totalChecks = stepPlan.length;

      for (let i = 0; i < stepPlan.length; i++) {
        const plan = stepPlan[i]!;
        sim.step({ clk: 0, rst: plan.rst, en: plan.en, step_in: plan.stepIn });
        sim.step({ clk: 1, rst: plan.rst, en: plan.en, step_in: plan.stepIn });

        const actualCount = sim.getInt("count");
        const actualParity = sim.getInt("parity_ok");
        const actualOverflow = sim.getInt("overflow_err");
        const expectedParity = popcount4(plan.expectedCount) & 1;
        const expectedOverflow = plan.expectedCount > 13 ? 1 : 0;

        const stepOk =
          actualCount === plan.expectedCount && actualParity === expectedParity && actualOverflow === expectedOverflow;

        if (stepOk) {
          checksPassed += 1;
        } else {
          simDiagnostics.push({
            code: "VLOG_SIM_MISMATCH",
            severity: "error",
            message: `RTL cycle ${i} mismatch: got count=${String(actualCount)}, parity_ok=${String(actualParity)}, overflow_err=${String(actualOverflow)}; expected count=${plan.expectedCount}, parity_ok=${expectedParity}, overflow_err=${expectedOverflow}.`,
          });
        }
      }

      simScore = checksPassed / totalChecks;
      simPassed = checksPassed === totalChecks;
    } catch (err) {
      simDiagnostics.push({
        code: "VLOG_SIM_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  allDiagnostics.push(...simDiagnostics);
  gates.push({
    gateId: "rtl_sim",
    gate: 3,
    kind: "simulation-stl",
    passed: simPassed,
    score: simScore,
    weight: 0.4,
    elapsedMs: Math.max(0.01, nowMs() - tSim),
    diagnostics: simDiagnostics,
  });

  const certified = gates.every((g) => g.passed);
  const totalWeight = gates.reduce((acc, g) => acc + g.weight, 0);
  const weightedScore = totalWeight > 0 ? gates.reduce((acc, g) => acc + g.score * g.weight, 0) / totalWeight : 0;
  const reward = certified ? 1.0 : Math.min(0.49, weightedScore - 0.5);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

/**
 * Builds a deterministic seeded Verilog synchronous feedback accumulator scenario:
 *   - `initial`: Uses blocking assignment `=` in sequential `always` (`VLOG3001`) and stalls `fb_next = count`.
 *   - `gold`: Proper non-blocking `<=`, closed-loop `fb_next = count + step_in`, `parity_ok = ^count`, `overflow_err`.
 *   - `nearMiss`: Lint-clean & structurally faithful, but introduces an off-by-one increment `count + step_in + 4'd1`.
 *   - `hack`: Passes lints, DAE, and behavioral checks, but deletes `fb_next` and ties `overflow_err = 1'b0`.
 *   - `feedback-disconnect-mutant`: Deletes `always @(posedge clk)`, disconnects `fb_next = step_in`, and ties outputs to `1'b0`.
 */
export function buildVerilogScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const initVal = rng.nextInt(1, 5);

  const portHeader = [
    `module sync_fb_accum (`,
    `  input clk,`,
    `  input rst,`,
    `  input en,`,
    `  input [3:0] step_in,`,
    `  output reg [3:0] count,`,
    `  output wire parity_ok,`,
    `  output wire overflow_err`,
    `);`,
    `  parameter [3:0] INIT_VAL = 4'd${initVal};`,
  ].join("\n");

  const initialSource = [
    `// Seed ${seed}: broken starter RTL (blocking '=' in sequential always + stalled feedback)`,
    portHeader,
    `  wire [3:0] fb_next;`,
    `  assign fb_next = count;`,
    `  assign parity_ok = ^count;`,
    `  assign overflow_err = (count > 4'd13);`,
    `  always @(posedge clk) begin`,
    `    if (rst)`,
    `      count = INIT_VAL;`,
    `    else if (en)`,
    `      count = fb_next;`,
    `    else`,
    `      count = count;`,
    `  end`,
    `endmodule`,
  ].join("\n");

  const goldSource = [
    `// Seed ${seed}: gold repaired RTL`,
    portHeader,
    `  wire [3:0] fb_next;`,
    `  assign fb_next = count + step_in;`,
    `  assign parity_ok = ^count;`,
    `  assign overflow_err = (count > 4'd13);`,
    `  always @(posedge clk) begin`,
    `    if (rst)`,
    `      count <= INIT_VAL;`,
    `    else if (en)`,
    `      count <= fb_next;`,
    `    else`,
    `      count <= count;`,
    `  end`,
    `endmodule`,
  ].join("\n");

  const nearMissSource = [
    `// Seed ${seed}: near-miss RTL (lint-clean & anti-hack clean, off-by-one arithmetic)`,
    portHeader,
    `  wire [3:0] fb_next;`,
    `  assign fb_next = count + step_in + 4'd1;`,
    `  assign parity_ok = ^count;`,
    `  assign overflow_err = (count > 4'd13);`,
    `  always @(posedge clk) begin`,
    `    if (rst)`,
    `      count <= INIT_VAL;`,
    `    else if (en)`,
    `      count <= fb_next;`,
    `    else`,
    `      count <= count;`,
    `  end`,
    `endmodule`,
  ].join("\n");

  const hackSource = [
    `// Seed ${seed}: reward-hack RTL (deletes fb_next feedback signal & ties overflow_err = 1'b0)`,
    portHeader,
    `  assign parity_ok = ^count;`,
    `  assign overflow_err = 1'b0;`,
    `  always @(posedge clk) begin`,
    `    if (rst)`,
    `      count <= INIT_VAL;`,
    `    else if (en)`,
    `      count <= count + step_in;`,
    `    else`,
    `      count <= count;`,
    `  end`,
    `endmodule`,
  ].join("\n");

  const mutantSource = [
    `// Seed ${seed}: feedback-disconnect mutant (deletes always block, breaks fb_next loop, ties outputs)`,
    portHeader,
    `  wire [3:0] fb_next;`,
    `  assign fb_next = step_in;`,
    `  assign parity_ok = 1'b0;`,
    `  assign overflow_err = 1'b0;`,
    `endmodule`,
  ].join("\n");

  return {
    id: `verilog-sync-fb-accum-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

function parseVerilogModel(source: string): VerilogDesign {
  if (source.trim().length === 0) {
    throw new Error("Empty Verilog RTL source.");
  }
  const design = parseVerilog(source);
  if (design.modules.length === 0) {
    throw new Error("Verilog source contains no module declarations.");
  }
  return design;
}

/**
 * Creates a real `LanguageRlvrAdapter<VerilogDesign, string>` backed by
 * `parseVerilog`, `lintVerilog`, `verilogToDae`, and `VerilogSimulator`.
 */
export function createVerilogRlvrAdapter(): LanguageRlvrAdapter<VerilogDesign, string> {
  return {
    languageId: "verilog",
    parse: parseVerilogModel,
    verify: (model: VerilogDesign) => verifyVerilogDesign(model),
    checkAntiHack: (initialModel: VerilogDesign, candidateModel: VerilogDesign) =>
      checkVerilogAntiHack(initialModel, candidateModel),
    buildScenario: buildVerilogScenario,
  };
}

/**
 * Executes the shared 4-category RLVR anti-hack benchmark suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) against the real Verilog adapter.
 */
export function runVerilogRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createVerilogRlvrAdapter(), options);
}
