// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static topology and parameter linter for `@modelscript/bondgraph`.
 */

import { BondgraphErrorCode } from "../errors.js";
import { parseBondgraph } from "../parser/index.js";
import type { BondgraphProgram, BondgraphSpan } from "../types.js";

export interface BondgraphDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

const ONE_PORT_KINDS = new Set<string>(["SE", "SF", "I", "C", "R"]);
const TWO_PORT_KINDS = new Set<string>(["TF", "GY"]);

function emitDiag(
  out: BondgraphDiagnostic[],
  spec: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: BondgraphSpan,
): void {
  out.push({
    code: spec.code,
    id: spec.id,
    rule: spec.rule,
    severity: spec.severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  });
}

/**
 * Lints a Bond Graph source string or parsed `BondgraphProgram` for syntax,
 * symbol, parameter, and topological errors.
 */
export function lintBondgraph(textOrProgram: string | BondgraphProgram): BondgraphDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseBondgraph(textOrProgram) : textOrProgram;
  const diags: BondgraphDiagnostic[] = [];

  // 1. Parse diagnostics (BG1001)
  for (const pd of program.parseDiagnostics) {
    emitDiag(diags, BondgraphErrorCode.SYNTAX_ERROR, pd.message, pd.span);
  }

  // 2. Duplicate node declarations (BG2001)
  const seenNodes = new Set<string>();
  for (const decl of program.nodeList) {
    if (decl.declaredAs === "implicit") continue;
    if (seenNodes.has(decl.name)) {
      emitDiag(
        diags,
        BondgraphErrorCode.DUPLICATE_NODE,
        BondgraphErrorCode.DUPLICATE_NODE.message(decl.name),
        decl.span,
      );
    } else {
      seenNodes.add(decl.name);
    }
  }

  // 3. Duplicate parameter / initial condition declarations (BG2003)
  const seenParams = new Set<string>();
  for (const p of program.paramList) {
    const key = `${p.kind}:${p.name}`;
    if (seenParams.has(key)) {
      emitDiag(diags, BondgraphErrorCode.DUPLICATE_PARAM, BondgraphErrorCode.DUPLICATE_PARAM.message(p.name), p.span);
    } else {
      seenParams.add(key);
    }
  }

  // 4. Parameter value validation (BG3002) and undefined valueExpr references (BG2002)
  for (const node of program.nodes.values()) {
    let val = node.value;
    if (val === undefined && node.valueExpr !== undefined) {
      const param = program.parameters.get(node.valueExpr);
      if (param) {
        val = param.value;
      } else {
        emitDiag(
          diags,
          BondgraphErrorCode.UNDEFINED_NODE,
          `Parameter '${node.valueExpr}' referenced by '${node.name}' is not declared.`,
          node.span,
        );
      }
    }

    if (val !== undefined) {
      if ((node.kind === "I" || node.kind === "C") && val <= 0) {
        emitDiag(
          diags,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE.message(
            node.name,
            `${node.kind} storage element requires a strictly positive parameter (got ${val})`,
          ),
          node.span,
        );
      } else if (node.kind === "R" && val < 0) {
        emitDiag(
          diags,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE.message(
            node.name,
            `R dissipative element cannot be negative (got ${val})`,
          ),
          node.span,
        );
      } else if ((node.kind === "TF" || node.kind === "GY") && val === 0) {
        emitDiag(
          diags,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE,
          BondgraphErrorCode.INVALID_PARAMETER_VALUE.message(
            node.name,
            `${node.kind} transducer modulus cannot be zero`,
          ),
          node.span,
        );
      }
    }
  }

  // 5. Bond endpoint existence & degree/self-loop topology checks (BG2002, BG3001)
  const degree = new Map<string, number>();
  for (const node of program.nodes.keys()) {
    degree.set(node, 0);
  }

  for (const bond of program.bonds) {
    if (bond.from === bond.to) {
      emitDiag(
        diags,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY.message(`self-loop power bond '${bond.from} -> ${bond.to}'`),
        bond.span,
      );
    }

    if (!program.nodes.has(bond.from)) {
      emitDiag(
        diags,
        BondgraphErrorCode.UNDEFINED_NODE,
        BondgraphErrorCode.UNDEFINED_NODE.message(bond.from),
        bond.span,
      );
    } else {
      degree.set(bond.from, (degree.get(bond.from) ?? 0) + 1);
    }

    if (!program.nodes.has(bond.to)) {
      emitDiag(diags, BondgraphErrorCode.UNDEFINED_NODE, BondgraphErrorCode.UNDEFINED_NODE.message(bond.to), bond.span);
    } else {
      degree.set(bond.to, (degree.get(bond.to) ?? 0) + 1);
    }
  }

  // 6. Element port-count validation (BG3001) & disconnected nodes (BG4002)
  for (const node of program.nodes.values()) {
    if (node.declaredAs === "implicit") continue;
    const deg = degree.get(node.name) ?? 0;
    if (deg === 0) {
      emitDiag(
        diags,
        BondgraphErrorCode.DISCONNECTED_NODE,
        BondgraphErrorCode.DISCONNECTED_NODE.message(node.name, node.kind),
        node.span,
      );
      continue;
    }

    if (ONE_PORT_KINDS.has(node.kind) && deg > 1) {
      emitDiag(
        diags,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY.message(
          `1-port ${node.kind} element '${node.name}' has ${deg} connected bonds (expected 1)`,
        ),
        node.span,
      );
    } else if (TWO_PORT_KINDS.has(node.kind) && deg !== 2) {
      emitDiag(
        diags,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY,
        BondgraphErrorCode.INVALID_BOND_TOPOLOGY.message(
          `2-port ${node.kind} transducer '${node.name}' has ${deg} connected bonds (expected 2)`,
        ),
        node.span,
      );
    }
  }

  // 7. Missing END terminator (BG4001)
  if (!program.hasEnd && (program.nodes.size > 0 || program.bonds.length > 0)) {
    const fallbackSpan: BondgraphSpan = program.systemSpan ?? {
      line: 1,
      col: 1,
      startOffset: 0,
      endOffset: 1,
    };
    emitDiag(diags, BondgraphErrorCode.MISSING_END, BondgraphErrorCode.MISSING_END.message(), fallbackSpan);
  }

  return diags;
}
