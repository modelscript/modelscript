// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for ENPORT / Bond Graph models (`.bg`, `.enp`, `.enport`).
 */

import { BondgraphErrorCode } from "../errors.js";
import type {
  BondgraphBond,
  BondgraphElementKind,
  BondgraphNodeDecl,
  BondgraphParamDecl,
  BondgraphParseDiagnostic,
  BondgraphProgram,
  BondgraphSpan,
} from "../types.js";

const ONE_OR_TWO_PORT_TYPES = new Set<string>(["SE", "SF", "I", "C", "R", "TF", "GY"]);
const ALL_ELEMENT_TYPES = new Set<string>(["SE", "SF", "I", "C", "R", "TF", "GY", "0", "1"]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENDPOINT_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|[01])$/;
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?$/;

function parseNumericLiteral(raw: string): number | undefined {
  const normalized = raw.trim().replace(/[dD]/g, "e");
  if (!NUMBER_RE.test(normalized)) return undefined;
  const val = Number(normalized);
  return Number.isFinite(val) ? val : undefined;
}

function stripLineComment(rawLine: string): string {
  const trimmed = rawLine.trimStart();
  if (trimmed.startsWith("*")) {
    return "";
  }
  const hashIdx = rawLine.indexOf("#");
  return hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine;
}

function makeSpan(line: number, col: number, startOffset: number, endOffset: number): BondgraphSpan {
  return {
    line,
    col,
    startOffset,
    endOffset: Math.max(startOffset + 1, endOffset),
  };
}

function parseValueSpec(
  rhs: string,
  span: BondgraphSpan,
  parseDiagnostics: BondgraphParseDiagnostic[],
): { value?: number | undefined; valueExpr?: string | undefined; ok: boolean } {
  const trimmed = rhs.trim();
  if (!trimmed) {
    parseDiagnostics.push({
      code: BondgraphErrorCode.SYNTAX_ERROR.id,
      message: BondgraphErrorCode.SYNTAX_ERROR.message("missing value after '='"),
      span,
    });
    return { ok: false };
  }
  const num = parseNumericLiteral(trimmed);
  if (num !== undefined) {
    return { value: num, ok: true };
  }
  if (IDENT_RE.test(trimmed)) {
    return { valueExpr: trimmed, ok: true };
  }
  parseDiagnostics.push({
    code: BondgraphErrorCode.SYNTAX_ERROR.id,
    message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid value expression '${trimmed}'`),
    span,
  });
  return { ok: false };
}

/**
 * Parses an ENPORT / Bond Graph source string into a `BondgraphProgram` IR.
 */
export function parseBondgraph(text: string, _uri: string = "sample.bg"): BondgraphProgram {
  const nodes = new Map<string, BondgraphNodeDecl>();
  const nodeList: BondgraphNodeDecl[] = [];
  const parameters = new Map<string, BondgraphParamDecl>();
  const initialConditions = new Map<string, BondgraphParamDecl>();
  const paramList: BondgraphParamDecl[] = [];
  const bonds: BondgraphBond[] = [];
  const parseDiagnostics: BondgraphParseDiagnostic[] = [];

  let systemName = "BondGraphSystem";
  let systemSpan: BondgraphSpan | undefined;
  let hasEnd = false;

  const registerNode = (decl: BondgraphNodeDecl): void => {
    nodeList.push(decl);
    if (!nodes.has(decl.name)) {
      nodes.set(decl.name, decl);
    }
  };

  const registerImplicitJunction = (endpoint: string, span: BondgraphSpan): void => {
    if ((endpoint === "0" || endpoint === "1") && !nodes.has(endpoint)) {
      const decl: BondgraphNodeDecl = {
        name: endpoint,
        kind: endpoint,
        declaredAs: "implicit",
        span,
      };
      nodes.set(endpoint, decl);
      nodeList.push(decl);
    }
  };

  let offset = 0;
  let lineNum = 0;
  const len = text.length;

  while (offset <= len) {
    const nlIdx = text.indexOf("\n", offset);
    const lineEndWithCr = nlIdx === -1 ? len : nlIdx;
    const rawLine = text.slice(offset, lineEndWithCr).replace(/\r$/, "");
    lineNum++;

    const codePart = stripLineComment(rawLine);
    const leadingWs = codePart.search(/\S/);
    const trimmed = codePart.trim();

    if (trimmed.length > 0) {
      const col = leadingWs >= 0 ? leadingWs + 1 : 1;
      const startOffset = offset + Math.max(0, leadingWs);
      const endOffset = startOffset + trimmed.length;
      const span = makeSpan(lineNum, col, startOffset, endOffset);

      const upper = trimmed.toUpperCase();

      // 1. END / STOP
      if (upper === "END" || upper === "STOP") {
        hasEnd = true;
      }
      // 2. SYSTEM <name>
      else if (/^SYSTEM\b/i.test(trimmed)) {
        const m = /^SYSTEM\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(trimmed);
        if (m && m[1]) {
          systemName = m[1];
          systemSpan = span;
        } else {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid SYSTEM declaration '${trimmed}'`),
            span,
          });
        }
      }
      // 3. PARAM / PARAMETER / INCON / IC
      else if (/^(?:PARAM(?:ETER)?|INCON|IC)\b/i.test(trimmed)) {
        const headerMatch = /^(PARAM(?:ETER)?|INCON|IC)\s+(.+)$/i.exec(trimmed);
        if (!headerMatch || !headerMatch[1] || !headerMatch[2]) {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`malformed parameter statement '${trimmed}'`),
            span,
          });
        } else {
          const kwUpper = headerMatch[1].toUpperCase();
          const declKind: "PARAM" | "INCON" = kwUpper === "INCON" || kwUpper === "IC" ? "INCON" : "PARAM";
          const items = headerMatch[2].split(",");
          for (const item of items) {
            const itemTrimmed = item.trim();
            const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(itemTrimmed);
            if (!kv || !kv[1] || !kv[2]) {
              parseDiagnostics.push({
                code: BondgraphErrorCode.SYNTAX_ERROR.id,
                message: BondgraphErrorCode.SYNTAX_ERROR.message(`expected 'name = value' in '${itemTrimmed}'`),
                span,
              });
              continue;
            }
            const num = parseNumericLiteral(kv[2]);
            if (num === undefined) {
              parseDiagnostics.push({
                code: BondgraphErrorCode.SYNTAX_ERROR.id,
                message: BondgraphErrorCode.SYNTAX_ERROR.message(
                  `expected numeric value for '${kv[1]}', got '${kv[2].trim()}'`,
                ),
                span,
              });
              continue;
            }
            const paramDecl: BondgraphParamDecl = {
              kind: declKind,
              name: kv[1],
              value: num,
              span,
            };
            paramList.push(paramDecl);
            if (declKind === "PARAM") {
              if (!parameters.has(paramDecl.name)) {
                parameters.set(paramDecl.name, paramDecl);
              }
            } else if (!initialConditions.has(paramDecl.name)) {
              initialConditions.set(paramDecl.name, paramDecl);
            }
          }
        }
      }
      // 4. JUNCTION <0|1> <name>
      else if (/^JUNCTION\b/i.test(trimmed)) {
        const m = /^JUNCTION\s+([01])\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(trimmed);
        if (m && m[1] && m[2]) {
          const jKind = m[1] as "0" | "1";
          registerNode({
            name: m[2],
            kind: jKind,
            declaredAs: "junction",
            span,
          });
        } else {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid JUNCTION declaration '${trimmed}'`),
            span,
          });
        }
      }
      // 5. BOND <from> -> <to>
      else if (/^BOND\b/i.test(trimmed)) {
        const m = /^BOND\s+([^\s]+)\s*->\s*([^\s]+)$/i.exec(trimmed);
        if (m && m[1] && m[2] && ENDPOINT_RE.test(m[1]) && ENDPOINT_RE.test(m[2])) {
          const from = m[1];
          const to = m[2];
          registerImplicitJunction(from, span);
          registerImplicitJunction(to, span);
          const idx = bonds.length + 1;
          bonds.push({
            id: `b${idx}`,
            index: idx,
            from,
            to,
            explicitSyntax: "BOND",
            span,
          });
        } else {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid BOND statement '${trimmed}'`),
            span,
          });
        }
      }
      // 6. Direct bond: <from> -> <to>
      else if (trimmed.includes("->")) {
        const m = /^([^\s]+)\s*->\s*([^\s]+)$/.exec(trimmed);
        if (m && m[1] && m[2] && ENDPOINT_RE.test(m[1]) && ENDPOINT_RE.test(m[2])) {
          const from = m[1];
          const to = m[2];
          registerImplicitJunction(from, span);
          registerImplicitJunction(to, span);
          const idx = bonds.length + 1;
          bonds.push({
            id: `b${idx}`,
            index: idx,
            from,
            to,
            explicitSyntax: "DIRECT",
            span,
          });
        } else {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid power bond '${trimmed}'`),
            span,
          });
        }
      }
      // 7. NODE / ELEMENT <name> <TYPE> [= <val>] or NODE / ELEMENT <TYPE> <name> [= <val>]
      else if (/^(?:NODE|ELEMENT)\b/i.test(trimmed)) {
        const eqIdx = trimmed.indexOf("=");
        const lhs = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
        const rhs = eqIdx >= 0 ? trimmed.slice(eqIdx + 1) : undefined;
        const parts = lhs.split(/\s+/);
        if (parts.length !== 3 || !parts[1] || !parts[2]) {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid NODE/ELEMENT declaration '${trimmed}'`),
            span,
          });
        } else {
          const tok1 = parts[1];
          const tok2 = parts[2];
          const tok1Upper = tok1.toUpperCase();
          const tok2Upper = tok2.toUpperCase();

          let name: string | undefined;
          let kind: BondgraphElementKind | undefined;
          if (ALL_ELEMENT_TYPES.has(tok2Upper) && IDENT_RE.test(tok1)) {
            name = tok1;
            kind = tok2Upper as BondgraphElementKind;
          } else if (ALL_ELEMENT_TYPES.has(tok1Upper) && IDENT_RE.test(tok2)) {
            kind = tok1Upper as BondgraphElementKind;
            name = tok2;
          }

          if (!name || !kind) {
            parseDiagnostics.push({
              code: BondgraphErrorCode.SYNTAX_ERROR.id,
              message: BondgraphErrorCode.SYNTAX_ERROR.message(`invalid NODE/ELEMENT declaration '${trimmed}'`),
              span,
            });
          } else {
            let value: number | undefined;
            let valueExpr: string | undefined;
            let ok = true;
            if (rhs !== undefined) {
              const parsed = parseValueSpec(rhs, span, parseDiagnostics);
              value = parsed.value;
              valueExpr = parsed.valueExpr;
              ok = parsed.ok;
            }
            if (ok) {
              registerNode({
                name,
                kind,
                value,
                valueExpr,
                declaredAs: "node",
                span,
              });
            }
          }
        }
      }
      // 8. Shorthand junction: <0|1> <name>
      else if (/^[01]\s+[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
        const parts = trimmed.split(/\s+/);
        const jKind = parts[0] as "0" | "1";
        const jName = parts[1]!;
        registerNode({
          name: jName,
          kind: jKind,
          declaredAs: "junction",
          span,
        });
      }
      // 9. Element declaration: <SE|SF|I|C|R|TF|GY> <name> [= <val>]
      else {
        const eqIdx = trimmed.indexOf("=");
        const lhs = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
        const rhs = eqIdx >= 0 ? trimmed.slice(eqIdx + 1) : undefined;
        const parts = lhs.split(/\s+/);
        const kindUpper = parts[0]?.toUpperCase() ?? "";
        const elemName = parts[1];

        if (parts.length === 2 && ONE_OR_TWO_PORT_TYPES.has(kindUpper) && elemName && IDENT_RE.test(elemName)) {
          let value: number | undefined;
          let valueExpr: string | undefined;
          let ok = true;
          if (rhs !== undefined) {
            const parsed = parseValueSpec(rhs, span, parseDiagnostics);
            value = parsed.value;
            valueExpr = parsed.valueExpr;
            ok = parsed.ok;
          }
          if (ok) {
            registerNode({
              name: elemName,
              kind: kindUpper as BondgraphElementKind,
              value,
              valueExpr,
              declaredAs: "element",
              span,
            });
          }
        } else {
          parseDiagnostics.push({
            code: BondgraphErrorCode.SYNTAX_ERROR.id,
            message: BondgraphErrorCode.SYNTAX_ERROR.message(`unrecognized statement '${trimmed}'`),
            span,
          });
        }
      }
    }

    if (nlIdx === -1) break;
    offset = nlIdx + 1;
  }

  return {
    systemName,
    systemSpan,
    nodes,
    nodeList,
    parameters,
    initialConditions,
    paramList,
    bonds,
    hasEnd,
    parseDiagnostics,
  };
}
