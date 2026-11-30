// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVerilog,
  type BitRange,
  type VerilogDesign,
  type VerilogExpr,
  type VerilogGateType,
  type VerilogModule,
  type VerilogStmt,
} from "@modelscript/verilog";
import type {
  DigitalCell,
  DigitalCellKind,
  DigitalDesign,
  DigitalFsm,
  DigitalFsmState,
  DigitalFsmTransition,
  DigitalModule,
  DigitalNet,
  DigitalPort,
} from "./types.js";

function bitWidth(range?: BitRange): number {
  if (!range) return 1;
  return Math.max(1, Math.abs(range.msb - range.lsb) + 1);
}

function collectExprIdentifiers(expr: VerilogExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "identifier":
      out.add(expr.name);
      return;
    case "index":
      collectExprIdentifiers(expr.target, out);
      collectExprIdentifiers(expr.index, out);
      return;
    case "slice":
      collectExprIdentifiers(expr.target, out);
      collectExprIdentifiers(expr.msb, out);
      collectExprIdentifiers(expr.lsb, out);
      return;
    case "unary":
      collectExprIdentifiers(expr.operand, out);
      return;
    case "binary":
      collectExprIdentifiers(expr.left, out);
      collectExprIdentifiers(expr.right, out);
      return;
    case "ternary":
      collectExprIdentifiers(expr.condition, out);
      collectExprIdentifiers(expr.consequent, out);
      collectExprIdentifiers(expr.alternate, out);
      return;
    case "concat":
    case "replicate":
      for (const el of expr.elements) collectExprIdentifiers(el, out);
      return;
    case "number":
      return;
  }
}

function formatVerilogExpr(expr: VerilogExpr): string {
  switch (expr.kind) {
    case "number":
      return expr.raw;
    case "identifier":
      return expr.name;
    case "index":
      return `${formatVerilogExpr(expr.target)}[${formatVerilogExpr(expr.index)}]`;
    case "slice":
      return `${formatVerilogExpr(expr.target)}[${formatVerilogExpr(expr.msb)}:${formatVerilogExpr(expr.lsb)}]`;
    case "unary":
      return `${expr.op}${formatVerilogExpr(expr.operand)}`;
    case "binary":
      return `${formatVerilogExpr(expr.left)} ${expr.op} ${formatVerilogExpr(expr.right)}`;
    case "ternary":
      return `${formatVerilogExpr(expr.condition)} ? ${formatVerilogExpr(expr.consequent)} : ${formatVerilogExpr(expr.alternate)}`;
    case "concat":
      return `{${expr.elements.map(formatVerilogExpr).join(", ")}}`;
    case "replicate":
      return `{${formatVerilogExpr(expr.count)}{${expr.elements.map(formatVerilogExpr).join(", ")}}}`;
    case "call":
      return `${expr.name}(${expr.args.map(formatVerilogExpr).join(", ")})`;
    case "member":
      return `${formatVerilogExpr(expr.target)}.${expr.field}`;
  }
}

function targetName(expr: VerilogExpr): string | null {
  if (expr.kind === "identifier") return expr.name;
  if (expr.kind === "index" || expr.kind === "slice") return targetName(expr.target);
  return null;
}

function collectStmtTargetsAndReads(stmt: VerilogStmt, writes: Set<string>, reads: Set<string>): void {
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) collectStmtTargetsAndReads(s, writes, reads);
      return;
    case "blocking_assign":
    case "nonblocking_assign": {
      const lhsName = targetName(stmt.lhs);
      if (lhsName) writes.add(lhsName);
      else collectExprIdentifiers(stmt.lhs, writes);
      collectExprIdentifiers(stmt.rhs, reads);
      return;
    }
    case "if":
      collectExprIdentifiers(stmt.condition, reads);
      collectStmtTargetsAndReads(stmt.consequent, writes, reads);
      if (stmt.alternate) collectStmtTargetsAndReads(stmt.alternate, writes, reads);
      return;
    case "case":
      collectExprIdentifiers(stmt.expression, reads);
      for (const item of stmt.items) {
        for (const p of item.patterns) collectExprIdentifiers(p, reads);
        collectStmtTargetsAndReads(item.statement, writes, reads);
      }
      return;
    case "empty":
      return;
  }
}

function mapVerilogGateKind(gateType: VerilogGateType): DigitalCellKind {
  switch (gateType) {
    case "bufif0":
    case "bufif1":
    case "notif0":
    case "notif1":
      return "tristate";
    default:
      return gateType;
  }
}

function classifyAssignExpr(expr: VerilogExpr): DigitalCellKind {
  if (expr.kind === "ternary") return "mux";
  if (expr.kind === "binary") {
    if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "%") return "alu";
    if (expr.op === "&" || expr.op === "&&") return "and";
    if (expr.op === "|" || expr.op === "||") return "or";
    if (expr.op === "^") return "xor";
    if (expr.op === "~^" || expr.op === "^~") return "xnor";
  }
  if (expr.kind === "unary" && (expr.op === "!" || expr.op === "~")) return "not";
  return "assign";
}

function markReachability(
  states: DigitalFsmState[],
  transitions: DigitalFsmTransition[],
  resetState?: string,
): string[] {
  const start = resetState ?? states[0]?.name;
  const visited = new Set<string>();
  if (start) {
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const tr of transitions) {
        if (tr.from === curr && !visited.has(tr.to)) {
          visited.add(tr.to);
          queue.push(tr.to);
        }
      }
    }
  }
  const unreachable: string[] = [];
  for (const st of states) {
    st.isReachable = visited.has(st.name);
    if (!st.isReachable) unreachable.push(st.name);
  }
  return unreachable;
}

function extractVerilogFsms(mod: VerilogModule): DigitalFsm[] {
  const fsms: DigitalFsm[] = [];
  const paramEncodings = new Map<string, string>();
  for (const [name, p] of mod.parameters) {
    paramEncodings.set(name, formatVerilogExpr(p.value));
  }

  // Track clocked state registers: regName -> { clk, rst, resetState, nextStateSignal }
  const clockedRegs = new Map<
    string,
    {
      clk?: string | undefined;
      rst?: string | undefined;
      resetState?: string | undefined;
      nextStateSignal?: string | undefined;
    }
  >();

  for (const item of mod.items) {
    if (item.kind !== "always") continue;
    const edgeItem = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edgeItem || (edgeItem.kind !== "posedge" && edgeItem.kind !== "negedge")) continue;
    const clk = edgeItem.signal;
    const rstItem = item.sensitivity.find((s) => (s.kind === "posedge" || s.kind === "negedge") && s.signal !== clk);
    const rst = rstItem && (rstItem.kind === "posedge" || rstItem.kind === "negedge") ? rstItem.signal : undefined;

    const inspectSeq = (stmt: VerilogStmt): void => {
      if (stmt.kind === "block") {
        for (const s of stmt.statements) inspectSeq(s);
        return;
      }
      if (stmt.kind === "if") {
        // Check reset branch assignment
        if (stmt.consequent.kind === "nonblocking_assign" || stmt.consequent.kind === "blocking_assign") {
          const regName = targetName(stmt.consequent.lhs);
          if (regName && stmt.consequent.rhs.kind === "identifier") {
            const existing = clockedRegs.get(regName) ?? {};
            existing.clk = clk;
            existing.rst = rst ?? formatVerilogExpr(stmt.condition);
            existing.resetState = stmt.consequent.rhs.name;
            clockedRegs.set(regName, existing);
          }
        }
        if (stmt.alternate) inspectSeq(stmt.alternate);
        return;
      }
      if (stmt.kind === "nonblocking_assign" || stmt.kind === "blocking_assign") {
        const regName = targetName(stmt.lhs);
        if (regName && stmt.rhs.kind === "identifier") {
          const existing = clockedRegs.get(regName) ?? {};
          existing.clk = existing.clk ?? clk;
          existing.nextStateSignal = stmt.rhs.name;
          clockedRegs.set(regName, existing);
        }
      }
    };
    inspectSeq(item.body);
  }

  let fsmCounter = 0;
  const extractCaseFsm = (
    stmt: VerilogStmt,
    stateSig: string,
    clockSignal?: string,
    resetSignal?: string,
    resetState?: string,
    nextStateSignal?: string,
  ): void => {
    if (stmt.kind !== "case") return;
    const stateMap = new Map<string, DigitalFsmState>();
    const transitions: DigitalFsmTransition[] = [];

    const ensureState = (name: string): DigitalFsmState => {
      let s = stateMap.get(name);
      if (!s) {
        s = {
          name,
          encoding: paramEncodings.get(name),
          isReset: name === resetState,
          mooreOutputs: {},
        };
        stateMap.set(name, s);
      }
      return s;
    };

    const collectBranch = (
      branch: VerilogStmt,
      fromState: string,
      guardParts: string[],
      stObj: DigitalFsmState,
    ): void => {
      if (branch.kind === "block") {
        for (const s of branch.statements) collectBranch(s, fromState, guardParts, stObj);
        return;
      }
      if (branch.kind === "blocking_assign" || branch.kind === "nonblocking_assign") {
        const lhs = targetName(branch.lhs);
        if (lhs && (lhs === stateSig || lhs === nextStateSignal)) {
          const toState = formatVerilogExpr(branch.rhs);
          ensureState(toState);
          transitions.push({
            from: fromState,
            to: toState,
            condition: guardParts.length > 0 ? guardParts.join(" && ") : "1",
          });
        } else if (lhs && guardParts.length === 0) {
          stObj.mooreOutputs[lhs] = formatVerilogExpr(branch.rhs);
        }
        return;
      }
      if (branch.kind === "if") {
        const condStr = formatVerilogExpr(branch.condition);
        collectBranch(branch.consequent, fromState, [...guardParts, condStr], stObj);
        if (branch.alternate) {
          collectBranch(branch.alternate, fromState, [...guardParts, `!(${condStr})`], stObj);
        }
      }
    };

    for (const item of stmt.items) {
      if (item.isDefault || item.patterns.length === 0) continue;
      for (const pat of item.patterns) {
        const stName = formatVerilogExpr(pat);
        const stObj = ensureState(stName);
        collectBranch(item.statement, stName, [], stObj);
      }
    }

    if (stateMap.size >= 2 && transitions.length >= 1) {
      const states = [...stateMap.values()];
      const resolvedReset = resetState ?? states[0]?.name;
      if (resolvedReset) {
        for (const s of states) s.isReset = s.name === resolvedReset;
      }
      const unreachableStates = markReachability(states, transitions, resolvedReset);
      fsms.push({
        name: `${mod.name}_fsm_${fsmCounter++}`,
        stateSignal: stateSig,
        nextStateSignal,
        clockSignal,
        resetSignal,
        resetState: resolvedReset,
        states,
        transitions,
        unreachableStates,
      });
    }
  };

  for (const item of mod.items) {
    if (item.kind !== "always") continue;
    const scanCases = (stmt: VerilogStmt): void => {
      if (stmt.kind === "block") {
        for (const s of stmt.statements) scanCases(s);
        return;
      }
      if (stmt.kind === "if") {
        scanCases(stmt.consequent);
        if (stmt.alternate) scanCases(stmt.alternate);
        return;
      }
      if (stmt.kind === "case") {
        const sel = targetName(stmt.expression);
        if (sel && clockedRegs.has(sel)) {
          const meta = clockedRegs.get(sel)!;
          extractCaseFsm(stmt, sel, meta.clk, meta.rst, meta.resetState, meta.nextStateSignal);
        } else if (sel && item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge")) {
          const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
          const clk = edge && (edge.kind === "posedge" || edge.kind === "negedge") ? edge.signal : undefined;
          extractCaseFsm(stmt, sel, clk);
        }
      }
    };
    scanCases(item.body);
  }

  return fsms;
}

/**
 * Converts IEEE 1364 Verilog source text or a parsed `VerilogDesign` into Unified Digital IR.
 */
export function verilogToDigitalIr(input: string | VerilogDesign): DigitalDesign {
  const design = typeof input === "string" ? parseVerilog(input) : input;
  const modules: DigitalModule[] = [];

  for (const mod of design.modules) {
    const ports: DigitalPort[] = [];
    for (const pName of mod.portOrder) {
      const p = mod.ports.get(pName);
      if (!p) continue;
      ports.push({
        name: p.name,
        direction: p.direction,
        width: bitWidth(p.range),
        span: {
          line: p.span.line,
          column: p.span.column,
          startOffset: p.span.startOffset,
          endOffset: p.span.endOffset,
        },
      });
    }

    const nets: DigitalNet[] = [];
    for (const [, net] of mod.nets) {
      nets.push({
        name: net.name,
        kind: net.kind === "reg" ? "reg" : net.kind === "parameter" || net.kind === "localparam" ? "param" : "wire",
        width: bitWidth(net.range),
        span: {
          line: net.span.line,
          column: net.span.column,
          startOffset: net.span.startOffset,
          endOffset: net.span.endOffset,
        },
      });
    }

    const cells: DigitalCell[] = [];
    let cellIdx = 0;

    for (const item of mod.items) {
      if (item.kind === "gate") {
        const kind = mapVerilogGateKind(item.gateType);
        const outExpr = item.ports[0];
        const outName = outExpr ? (targetName(outExpr) ?? formatVerilogExpr(outExpr)) : `g_out_${cellIdx}`;
        const inputs = item.ports.slice(1).map((p, idx) => ({
          pin: `in${idx}`,
          net: targetName(p) ?? formatVerilogExpr(p),
        }));
        cells.push({
          id: `${mod.name}_gate_${cellIdx++}`,
          name: item.instanceName ?? `${item.gateType}_${cellIdx}`,
          kind,
          inputs,
          outputs: [{ pin: "out", net: outName }],
          label: item.gateType.toUpperCase(),
          span: {
            line: item.span.line,
            column: item.span.column,
            startOffset: item.span.startOffset,
            endOffset: item.span.endOffset,
          },
        });
      } else if (item.kind === "assign") {
        const reads = new Set<string>();
        collectExprIdentifiers(item.rhs, reads);
        const outName = targetName(item.lhs) ?? formatVerilogExpr(item.lhs);
        const kind = classifyAssignExpr(item.rhs);
        cells.push({
          id: `${mod.name}_assign_${cellIdx++}`,
          name: `${kind}_${outName}`,
          kind,
          inputs: [...reads].map((r, i) => ({ pin: `i${i}`, net: r })),
          outputs: [{ pin: "y", net: outName }],
          label: `${outName} = ${formatVerilogExpr(item.rhs)}`.slice(0, 32),
          span: {
            line: item.span.line,
            column: item.span.column,
            startOffset: item.span.startOffset,
            endOffset: item.span.endOffset,
          },
        });
      } else if (item.kind === "always") {
        const isClocked = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        const writes = new Set<string>();
        const reads = new Set<string>();
        collectStmtTargetsAndReads(item.body, writes, reads);
        for (const s of item.sensitivity) {
          if (s.kind !== "wildcard") reads.add(s.signal);
        }
        const kind: DigitalCellKind = isClocked ? "dff" : "process";
        const firstOut = [...writes][0] ?? `proc_${cellIdx}`;
        cells.push({
          id: `${mod.name}_always_${cellIdx++}`,
          name: isClocked ? `DFF_${firstOut}` : `COMB_${firstOut}`,
          kind,
          inputs: [...reads].filter((r) => !writes.has(r)).map((r, i) => ({ pin: `d${i}`, net: r })),
          outputs: [...writes].map((w, i) => ({ pin: `q${i}`, net: w })),
          label: isClocked ? `always @(edge) -> ${firstOut}` : `always @(*) -> ${firstOut}`,
          span: {
            line: item.span.line,
            column: item.span.column,
            startOffset: item.span.startOffset,
            endOffset: item.span.endOffset,
          },
        });
      } else if (item.kind === "instantiation") {
        const inputs: Array<{ pin: string; net: string }> = [];
        const outputs: Array<{ pin: string; net: string }> = [];
        item.connections.forEach((conn, idx) => {
          const pin = conn.portName ?? `p${idx}`;
          const net = targetName(conn.expr) ?? formatVerilogExpr(conn.expr);
          if (/^(y|q|out|dout|z|sum|cout|miso|mosi|sclk|cs)/i.test(pin)) {
            outputs.push({ pin, net });
          } else {
            inputs.push({ pin, net });
          }
        });
        cells.push({
          id: `${mod.name}_inst_${cellIdx++}`,
          name: item.instanceName,
          kind: "submodule",
          moduleType: item.moduleType,
          inputs,
          outputs,
          label: `${item.instanceName}: ${item.moduleType}`,
          span: {
            line: item.span.line,
            column: item.span.column,
            startOffset: item.span.startOffset,
            endOffset: item.span.endOffset,
          },
        });
      }
    }

    const fsms = extractVerilogFsms(mod);
    modules.push({
      name: mod.name,
      sourceLanguage: "verilog",
      ports,
      nets,
      cells,
      fsms,
      span: {
        line: mod.span.line,
        column: mod.span.column,
        startOffset: mod.span.startOffset,
        endOffset: mod.span.endOffset,
      },
    });
  }

  // Pick top module as one not instantiated by others, else last module
  const instantiated = new Set<string>();
  for (const m of modules) {
    for (const c of m.cells) {
      if (c.kind === "submodule" && c.moduleType) instantiated.add(c.moduleType);
    }
  }
  const root = modules.find((m) => !instantiated.has(m.name)) ?? modules[modules.length - 1];

  return {
    topModule: root?.name ?? "TOP",
    sourceLanguage: "verilog",
    modules,
  };
}
