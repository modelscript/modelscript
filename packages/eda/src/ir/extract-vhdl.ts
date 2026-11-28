// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVhdl,
  type VhdlArchitecture,
  type VhdlDesignFile,
  type VhdlEntity,
  type VhdlExpr,
  type VhdlSeqStmt,
} from "@modelscript/vhdl";
import type {
  DigitalCell,
  DigitalDesign,
  DigitalFsm,
  DigitalFsmState,
  DigitalFsmTransition,
  DigitalModule,
  DigitalNet,
  DigitalPort,
} from "./types.js";

function mapVhdlDir(dir: string): "input" | "output" | "inout" {
  if (dir === "in") return "input";
  if (dir === "out" || dir === "buffer") return "output";
  return "inout";
}

function formatVhdlExpr(expr: VhdlExpr): string {
  switch (expr.kind) {
    case "ident":
      return expr.name;
    case "intLiteral":
    case "realLiteral":
      return expr.raw;
    case "charLiteral":
      return `'${expr.value}'`;
    case "bitString":
      return `${expr.base ?? ""}"${expr.value}"`;
    case "stringLiteral":
      return `"${expr.value}"`;
    case "boolLiteral":
      return String(expr.value);
    case "unary":
      return `${expr.op} ${formatVhdlExpr(expr.operand)}`;
    case "binary":
      return `${formatVhdlExpr(expr.left)} ${expr.op} ${formatVhdlExpr(expr.right)}`;
    case "index":
      return `${expr.target}(${formatVhdlExpr(expr.index)})`;
    case "slice":
      return `${expr.target}(${formatVhdlExpr(expr.range.left)} ${expr.range.direction} ${formatVhdlExpr(expr.range.right)})`;
    case "attribute":
      return `${expr.target}'${expr.attr}`;
    case "call":
      return `${expr.name}(${expr.args.map(formatVhdlExpr).join(", ")})`;
    case "others":
      return `(others => ${formatVhdlExpr(expr.value)})`;
    case "aggregate":
      return `(${expr.elements.map((e) => (e.choice ? `${e.choice} => ` : "") + formatVhdlExpr(e.value)).join(", ")})`;
  }
}

function collectVhdlExprSignals(expr: VhdlExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "ident":
      out.add(expr.name);
      return;
    case "unary":
      collectVhdlExprSignals(expr.operand, out);
      return;
    case "binary":
      collectVhdlExprSignals(expr.left, out);
      collectVhdlExprSignals(expr.right, out);
      return;
    case "index":
      out.add(expr.target);
      collectVhdlExprSignals(expr.index, out);
      return;
    case "slice":
      out.add(expr.target);
      return;
    case "attribute":
      out.add(expr.target);
      return;
    case "call":
      for (const arg of expr.args) collectVhdlExprSignals(arg, out);
      return;
    case "others":
      collectVhdlExprSignals(expr.value, out);
      return;
    case "aggregate":
      for (const el of expr.elements) collectVhdlExprSignals(el.value, out);
      return;
    default:
      return;
  }
}

function collectSeqStmtSignals(stmts: readonly VhdlSeqStmt[], writes: Set<string>, reads: Set<string>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "signalAssign":
      case "varAssign":
        writes.add(s.target.name);
        collectVhdlExprSignals(s.value, reads);
        break;
      case "if":
        collectVhdlExprSignals(s.condition, reads);
        collectSeqStmtSignals(s.thenBranch, writes, reads);
        for (const ei of s.elsifs) {
          collectVhdlExprSignals(ei.condition, reads);
          collectSeqStmtSignals(ei.body, writes, reads);
        }
        if (s.elseBranch) collectSeqStmtSignals(s.elseBranch, writes, reads);
        break;
      case "case":
        collectVhdlExprSignals(s.expr, reads);
        for (const alt of s.alternatives) collectSeqStmtSignals(alt.body, writes, reads);
        break;
      case "forLoop":
        collectSeqStmtSignals(s.body, writes, reads);
        break;
      default:
        break;
    }
  }
}

function hasClockEdge(expr: VhdlExpr): boolean {
  if (
    expr.kind === "call" &&
    (expr.name.toLowerCase() === "rising_edge" || expr.name.toLowerCase() === "falling_edge")
  ) {
    return true;
  }
  if (expr.kind === "attribute" && expr.attr.toLowerCase() === "event") return true;
  if (expr.kind === "binary") return hasClockEdge(expr.left) || hasClockEdge(expr.right);
  return false;
}

function markVhdlReachability(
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

function extractVhdlFsms(arch: VhdlArchitecture): DigitalFsm[] {
  const enumTypes = new Map<string, string[]>();
  for (const t of arch.types) {
    if (t.kind === "enum" && t.enumLiterals && t.enumLiterals.length >= 2) {
      enumTypes.set(t.name.toLowerCase(), t.enumLiterals);
    }
  }

  const enumSignals = new Map<string, string[]>();
  for (const sig of arch.signals) {
    const lits = enumTypes.get(sig.type.name.toLowerCase());
    if (lits) enumSignals.set(sig.name, lits);
  }

  // Detect state register process: reset state & nextStateSignal
  const regMeta = new Map<
    string,
    {
      clockSignal?: string | undefined;
      resetSignal?: string | undefined;
      resetState?: string | undefined;
      nextStateSignal?: string | undefined;
    }
  >();

  for (const stmt of arch.statements) {
    if (stmt.kind !== "process") continue;
    const inspectReg = (seq: readonly VhdlSeqStmt[]): void => {
      for (const s of seq) {
        if (s.kind === "if") {
          const clkEdgeThen = hasClockEdge(s.condition);
          if (!clkEdgeThen && s.thenBranch.length > 0 && s.thenBranch[0]?.kind === "signalAssign") {
            const assign = s.thenBranch[0];
            const val = formatVhdlExpr(assign.value);
            const meta = regMeta.get(assign.target.name) ?? {};
            const rstReads = new Set<string>();
            collectVhdlExprSignals(s.condition, rstReads);
            meta.resetSignal = [...rstReads][0];
            meta.resetState = val;
            regMeta.set(assign.target.name, meta);
          }
          for (const ei of s.elsifs) {
            if (hasClockEdge(ei.condition) && ei.body[0]?.kind === "signalAssign") {
              const assign = ei.body[0];
              const meta = regMeta.get(assign.target.name) ?? {};
              const clkReads = new Set<string>();
              collectVhdlExprSignals(ei.condition, clkReads);
              meta.clockSignal = [...clkReads][0];
              if (assign.value.kind === "ident") {
                meta.nextStateSignal = assign.value.name;
              }
              regMeta.set(assign.target.name, meta);
            }
          }
          inspectReg(s.thenBranch);
          if (s.elseBranch) inspectReg(s.elseBranch);
        }
      }
    };
    inspectReg(stmt.body);
  }

  const fsms: DigitalFsm[] = [];
  let fsmIdx = 0;

  for (const stmt of arch.statements) {
    if (stmt.kind !== "process") continue;
    for (const s of stmt.body) {
      if (s.kind !== "case") continue;
      const selName = formatVhdlExpr(s.expr);
      const isKnownEnum = enumSignals.has(selName);
      const meta = regMeta.get(selName);
      if (!isKnownEnum && !meta) continue;

      const nextSig = meta?.nextStateSignal ?? selName;
      const stateMap = new Map<string, DigitalFsmState>();
      const transitions: DigitalFsmTransition[] = [];

      const enumLits = enumSignals.get(selName) ?? [];
      for (let i = 0; i < enumLits.length; i++) {
        const lit = enumLits[i]!;
        stateMap.set(lit, {
          name: lit,
          encoding: String(i),
          isReset: lit === meta?.resetState,
          mooreOutputs: {},
        });
      }

      const ensureState = (name: string): DigitalFsmState => {
        let st = stateMap.get(name);
        if (!st) {
          st = { name, isReset: name === meta?.resetState, mooreOutputs: {} };
          stateMap.set(name, st);
        }
        return st;
      };

      const walkCaseBody = (
        body: readonly VhdlSeqStmt[],
        fromState: string,
        guards: string[],
        stObj: DigitalFsmState,
      ): void => {
        for (const bs of body) {
          if (bs.kind === "signalAssign" || bs.kind === "varAssign") {
            if (bs.target.name === selName || bs.target.name === nextSig) {
              const toState = formatVhdlExpr(bs.value);
              ensureState(toState);
              transitions.push({
                from: fromState,
                to: toState,
                condition: guards.length > 0 ? guards.join(" and ") : "true",
              });
            } else if (guards.length === 0) {
              stObj.mooreOutputs[bs.target.name] = formatVhdlExpr(bs.value);
            }
          } else if (bs.kind === "if") {
            const cond = formatVhdlExpr(bs.condition);
            walkCaseBody(bs.thenBranch, fromState, [...guards, cond], stObj);
            for (const ei of bs.elsifs) {
              walkCaseBody(ei.body, fromState, [...guards, formatVhdlExpr(ei.condition)], stObj);
            }
            if (bs.elseBranch) {
              walkCaseBody(bs.elseBranch, fromState, [...guards, `not (${cond})`], stObj);
            }
          }
        }
      };

      for (const alt of s.alternatives) {
        for (const ch of alt.choices) {
          if (ch.toLowerCase() === "others") continue;
          const stObj = ensureState(ch);
          walkCaseBody(alt.body, ch, [], stObj);
        }
      }

      if (stateMap.size >= 2 && transitions.length >= 1) {
        const states = [...stateMap.values()];
        const resolvedReset = meta?.resetState ?? states[0]?.name;
        for (const st of states) st.isReset = st.name === resolvedReset;
        const unreachableStates = markVhdlReachability(states, transitions, resolvedReset);
        fsms.push({
          name: `${arch.entityName}_fsm_${fsmIdx++}`,
          stateSignal: selName,
          nextStateSignal: meta?.nextStateSignal,
          clockSignal: meta?.clockSignal,
          resetSignal: meta?.resetSignal,
          resetState: resolvedReset,
          states,
          transitions,
          unreachableStates,
        });
      }
    }
  }

  return fsms;
}

/**
 * Converts VHDL design source text or a parsed `VhdlDesignFile` into Unified Digital IR.
 */
export function vhdlToDigitalIr(input: string | VhdlDesignFile): DigitalDesign {
  const design = typeof input === "string" ? parseVhdl(input) : input;
  const archByEntity = new Map<string, VhdlArchitecture>();
  for (const arch of design.architectures) {
    archByEntity.set(arch.entityName.toLowerCase(), arch);
  }

  const modules: DigitalModule[] = [];
  const entities: VhdlEntity[] = design.entities;

  for (const ent of entities) {
    const arch = archByEntity.get(ent.name.toLowerCase());
    const ports: DigitalPort[] = ent.ports.map((p) => ({
      name: p.name,
      direction: mapVhdlDir(p.direction),
      width: Math.max(1, p.type.width ?? 1),
      span: { line: p.span.line, column: p.span.column, startOffset: p.span.startOffset, endOffset: p.span.endOffset },
    }));

    const nets: DigitalNet[] = (arch?.signals ?? []).map((sig) => ({
      name: sig.name,
      kind: "signal",
      width: Math.max(1, sig.type.width ?? 1),
      span: {
        line: sig.span.line,
        column: sig.span.column,
        startOffset: sig.span.startOffset,
        endOffset: sig.span.endOffset,
      },
    }));

    const cells: DigitalCell[] = [];
    let cellIdx = 0;
    for (const stmt of arch?.statements ?? []) {
      if (stmt.kind === "process") {
        const writes = new Set<string>();
        const reads = new Set<string>();
        collectSeqStmtSignals(stmt.body, writes, reads);
        for (const s of stmt.sensitivity) reads.add(s);
        const isClocked = stmt.body.some(
          (bs) => bs.kind === "if" && (hasClockEdge(bs.condition) || bs.elsifs.some((e) => hasClockEdge(e.condition))),
        );
        const firstOut = [...writes][0] ?? `proc_${cellIdx}`;
        cells.push({
          id: `${ent.name}_proc_${cellIdx++}`,
          name: stmt.label ?? (isClocked ? `DFF_${firstOut}` : `PROC_${firstOut}`),
          kind: isClocked ? "dff" : "process",
          inputs: [...reads].filter((r) => !writes.has(r)).map((r, i) => ({ pin: `i${i}`, net: r })),
          outputs: [...writes].map((w, i) => ({ pin: `o${i}`, net: w })),
          label: stmt.label ?? `${isClocked ? "clocked" : "comb"} -> ${firstOut}`,
          span: {
            line: stmt.span.line,
            column: stmt.span.column,
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
          },
        });
      } else if (stmt.kind === "condSignalAssign") {
        const reads = new Set<string>();
        for (const br of stmt.branches) {
          collectVhdlExprSignals(br.value, reads);
          if (br.condition) collectVhdlExprSignals(br.condition, reads);
        }
        cells.push({
          id: `${ent.name}_csa_${cellIdx++}`,
          name: stmt.label ?? `assign_${stmt.target.name}`,
          kind: stmt.branches.length > 1 ? "mux" : "assign",
          inputs: [...reads].map((r, i) => ({ pin: `i${i}`, net: r })),
          outputs: [{ pin: "y", net: stmt.target.name }],
          label: `${stmt.target.name} <= ...`,
          span: {
            line: stmt.span.line,
            column: stmt.span.column,
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
          },
        });
      } else if (stmt.kind === "selectedSignalAssign") {
        const reads = new Set<string>();
        collectVhdlExprSignals(stmt.selector, reads);
        for (const alt of stmt.alternatives) collectVhdlExprSignals(alt.value, reads);
        cells.push({
          id: `${ent.name}_ssa_${cellIdx++}`,
          name: stmt.label ?? `mux_${stmt.target.name}`,
          kind: "mux",
          inputs: [...reads].map((r, i) => ({ pin: `i${i}`, net: r })),
          outputs: [{ pin: "y", net: stmt.target.name }],
          label: `with ${formatVhdlExpr(stmt.selector)} select ${stmt.target.name}`,
          span: {
            line: stmt.span.line,
            column: stmt.span.column,
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
          },
        });
      } else if (stmt.kind === "componentInst") {
        const inputs: Array<{ pin: string; net: string }> = [];
        const outputs: Array<{ pin: string; net: string }> = [];
        stmt.portMap.forEach((pm, idx) => {
          const pin = pm.formal ?? `p${idx}`;
          const net = formatVhdlExpr(pm.actual);
          if (/^(y|q|out|dout|z|sum|cout)/i.test(pin)) outputs.push({ pin, net });
          else inputs.push({ pin, net });
        });
        cells.push({
          id: `${ent.name}_inst_${cellIdx++}`,
          name: stmt.label,
          kind: "submodule",
          moduleType: stmt.componentName,
          inputs,
          outputs,
          label: `${stmt.label}: ${stmt.componentName}`,
          span: {
            line: stmt.span.line,
            column: stmt.span.column,
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
          },
        });
      }
    }

    modules.push({
      name: ent.name,
      sourceLanguage: "vhdl",
      ports,
      nets,
      cells,
      fsms: arch ? extractVhdlFsms(arch) : [],
      span: {
        line: ent.span.line,
        column: ent.span.column,
        startOffset: ent.span.startOffset,
        endOffset: ent.span.endOffset,
      },
    });
  }

  const topModule = modules[modules.length - 1]?.name ?? "TOP";
  return {
    topModule,
    sourceLanguage: "vhdl",
    modules,
  };
}
