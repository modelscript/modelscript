// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fortran Procedural AST, Lexer, and WASM GLR CST Lowerer.
 *
 * Translates normalized Fortran CSTs (`normalizeFortranSource` + WebAssembly GLR parser)
 * into a typed procedural AST (`FortranModuleAst`, `FortranUnitAst`, `FortranStmt`, `FortranExpr`).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "../src-gen/bindings.js";
import { normalizeFortranSource, type NormalizedFortran } from "./lints/normalize.js";

export type FortranSubscript =
  | { kind: "index"; expr: FortranExpr }
  | {
      kind: "slice";
      start?: FortranExpr | undefined;
      end?: FortranExpr | undefined;
      stride?: FortranExpr | undefined;
    };

export interface FortranArraySpec {
  name: string;
  rank: number;
  allocatable: boolean;
  dims: { lower: number; upper: number }[];
}

export type FortranStmt =
  | {
      kind: "assign";
      target:
        | { type: "var"; name: string }
        | { type: "port"; portName: string }
        | { type: "state"; array: "storf" | "stori" | "storl" | "stord" | "storc"; indexExpr: FortranExpr }
        | { type: "array"; name: string; subscripts: FortranSubscript[] };
      expr: FortranExpr;
      line?: number | undefined;
    }
  | {
      kind: "if";
      condition: FortranExpr;
      thenBody: FortranStmt[];
      elseBody?: FortranStmt[] | undefined;
      line?: number | undefined;
    }
  | {
      kind: "do";
      loopVar: string;
      startExpr: FortranExpr;
      endExpr: FortranExpr;
      stepExpr?: FortranExpr | undefined;
      body: FortranStmt[];
      line?: number | undefined;
    }
  | {
      kind: "doWhile";
      condition: FortranExpr;
      body: FortranStmt[];
      line?: number | undefined;
    }
  | {
      kind: "selectCase";
      selector: FortranExpr;
      cases: FortranCaseBranch[];
      defaultBody?: FortranStmt[] | undefined;
      line?: number | undefined;
    }
  | {
      kind: "exit";
      line?: number | undefined;
    }
  | {
      kind: "cycle";
      line?: number | undefined;
    }
  | {
      kind: "return";
      line?: number | undefined;
    }
  | {
      kind: "subroutine";
      name: string;
      params: string[];
      body: FortranStmt[];
      line?: number | undefined;
    }
  | {
      kind: "function";
      name: string;
      params: string[];
      returnVar?: string | undefined;
      body: FortranStmt[];
      line?: number | undefined;
    }
  | {
      kind: "call";
      subroutine: string;
      args: FortranExpr[];
      line?: number | undefined;
    }
  | {
      kind: "allocate";
      items: { name: string; dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] }[];
      line?: number | undefined;
    }
  | {
      kind: "deallocate";
      names: string[];
      line?: number | undefined;
    }
  | {
      kind: "stateAdvance";
      array: "storf" | "stori" | "storl" | "stord" | "storc";
      delta: number;
      deltaExpr?: FortranExpr | undefined;
      line?: number | undefined;
    };

export type FortranCaseValue =
  | { kind: "value"; expr: FortranExpr }
  | { kind: "range"; lower?: FortranExpr | undefined; upper?: FortranExpr | undefined };

export interface FortranCaseBranch {
  values: FortranCaseValue[];
  isDefault?: boolean | undefined;
  body: FortranStmt[];
  line?: number | undefined;
}

export type FortranExpr =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "var"; name: string }
  | { kind: "port"; portName: string }
  | { kind: "special"; name: "TIME" | "DELT" | "FIRSTSTEP" | "TIMEZERO" | "LASTSTEP" }
  | { kind: "state"; array: "storf" | "stori" | "storl" | "stord" | "storc"; indexExpr: FortranExpr }
  | { kind: "arrayAccess"; name: string; subscripts: FortranSubscript[] }
  | { kind: "arrayConstructor"; elements: FortranExpr[] }
  | {
      kind: "binary";
      op: "+" | "-" | "*" | "/" | "^" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||";
      left: FortranExpr;
      right: FortranExpr;
    }
  | { kind: "unary"; op: "!" | "-"; expr: FortranExpr }
  | { kind: "math"; func: string; args: FortranExpr[] };

export interface FortranRoutineSignature {
  name: string;
  kind: "subroutine" | "function" | "program" | "module" | "script";
  returnVar?: string | undefined;
  args: string[];
  inputs: string[];
  outputs: string[];
  locals: string[];
  constants: Record<string, number>;
  arrays: Record<string, FortranArraySpec>;
  usedModules?: string[] | undefined;
  optionals?: string[] | undefined;
}

export interface FortranUnitAst {
  name: string;
  kind: "subroutine" | "function" | "program" | "module" | "script";
  returnVar?: string | undefined;
  signature: FortranRoutineSignature;
  stmts: FortranStmt[];
  calledRoutines: string[];
  usedModules: string[];
  startLine: number;
  endLine: number;
}

export interface FortranModuleAst {
  units: Map<string, FortranUnitAst>;
  moduleConstants: Record<string, number>;
  entryUnit: FortranUnitAst;
  callGraph: Map<string, string[]>;
}

function getFortranWasmParser() {
  return getOrLoadLanguageWasmParser("fortran", import.meta.url, createWasmParserSync);
}

// Pre-warm the singleton WASM GLR parser on module load in Node.js so first-call
// AST lowering / signature extraction does not incur cold instantiation latency.
try {
  getFortranWasmParser();
} catch {
  // Ignore when running in browser environments where parser is registered asynchronously.
}

function unwrapStatementNode(node: SyntaxNode): SyntaxNode | null {
  if (node.type === "Statement" || node.type === "ProgramUnit") {
    return node.namedChildren.find((c) => c.type !== "NUMBER") ?? node.namedChildren[0] ?? null;
  }
  return node;
}

function getCstLine(node: SyntaxNode, norm: NormalizedFortran): number {
  return norm.mapSpan(node.startIndex, node.endIndex).line;
}

function getCstEndLine(node: SyntaxNode, norm: NormalizedFortran): number {
  const lastIdx = node.endIndex > node.startIndex ? node.endIndex - 1 : node.startIndex;
  return norm.positionAt(norm.mapOffset(lastIdx)).line;
}

function parseFortranNumberLiteral(raw: string): number {
  let s = raw.trim();
  if (!s) return 0;
  const underscoreIdx = s.indexOf("_");
  if (underscoreIdx !== -1) {
    s = s.slice(0, underscoreIdx);
  }
  let normalized = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "d" || ch === "D" || ch === "q" || ch === "Q") {
      normalized += "e";
    } else {
      normalized += ch;
    }
  }
  const val = Number.parseFloat(normalized);
  return Number.isNaN(val) ? 0 : val;
}

function splitCstAroundColons(node: SyntaxNode): SyntaxNode[][] {
  const parts: SyntaxNode[][] = [[]];
  for (const ch of node.children) {
    if (ch.text === ":") {
      parts.push([]);
    } else if (ch.isNamed) {
      parts[parts.length - 1]!.push(ch);
    }
  }
  return parts;
}

function extractUnitNameNode(unitNode: SyntaxNode): SyntaxNode | null {
  return unitNode.children.find((c) => c.type === "IDENTIFIER") ?? null;
}

function extractResultVarNode(unitNode: SyntaxNode): SyntaxNode | null {
  const ch = unitNode.children;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i]!.type === "RESULT_KEYWORD") {
      for (let j = i + 1; j < ch.length && j <= i + 3; j++) {
        if (ch[j]!.type === "IDENTIFIER") return ch[j]!;
      }
    }
  }
  return null;
}

function evalCstConstantExpr(
  node: SyntaxNode | null | undefined,
  constants: Record<string, number>,
): number | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "NUMBER":
      return parseFortranNumberLiteral(node.text);
    case "IDENTIFIER": {
      const t = node.text.trim();
      return constants[t] ?? constants[t.toLowerCase()] ?? constants[t.toUpperCase()];
    }
    case "Expression":
    case "ArgumentItem":
      return evalCstConstantExpr(node.namedChildren[0], constants);
    case "SubscriptItem":
      if (node.children.some((c) => c.text === ":")) return undefined;
      return evalCstConstantExpr(node.namedChildren[0], constants);
    case "PrimaryExpression":
      return evalCstConstantExpr(node.namedChildren[0], constants);
    case "UnaryExpression": {
      const val = evalCstConstantExpr(node.namedChildren[node.namedChildren.length - 1], constants);
      if (val === undefined) return undefined;
      for (const ch of node.children) {
        if (ch.text === "-") return -val;
        if (ch.text === "+") return val;
      }
      return undefined;
    }
    case "BinaryExpression": {
      const left = evalCstConstantExpr(node.namedChildren[0], constants);
      const right = evalCstConstantExpr(node.namedChildren[node.namedChildren.length - 1], constants);
      if (left === undefined || right === undefined) return undefined;
      for (const ch of node.children) {
        if (ch.text === "+") return left + right;
        if (ch.text === "-") return left - right;
        if (ch.text === "*") return left * right;
        if (ch.text === "/") return right === 0 ? undefined : left / right;
        if (ch.type === "POWER_OP") return Math.pow(left, right);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function extractDimensionSpecFromCst(
  dimListNode: SyntaxNode,
  constants: Record<string, number>,
): { dims: { lower: number; upper: number }[]; deferred: boolean; rank: number } {
  let deferred = false;
  const dims: { lower: number; upper: number }[] = [];
  const items = dimListNode.namedChildren.filter((c) => c.type === "SubscriptItem");

  for (const item of items) {
    const parts = splitCstAroundColons(item);
    if (parts.length === 1) {
      const raw = item.text.trim();
      if (raw === "*") {
        deferred = true;
      } else {
        const val = evalCstConstantExpr(parts[0]?.[0], constants);
        dims.push({ lower: 1, upper: val !== undefined ? Math.trunc(val) : 1 });
      }
    } else {
      const loNode = parts[0]?.[0];
      const hiNode = parts[1]?.[0];
      if (!hiNode || hiNode.text.trim() === "*") {
        deferred = true;
      } else {
        const loVal = loNode ? evalCstConstantExpr(loNode, constants) : 1;
        const hiVal = evalCstConstantExpr(hiNode, constants);
        dims.push({
          lower: loVal !== undefined ? Math.trunc(loVal) : 1,
          upper: hiVal !== undefined ? Math.trunc(hiVal) : 1,
        });
      }
    }
  }

  return { dims, deferred, rank: Math.max(1, items.length) };
}

function collectSignatureStatements(
  stmtNodes: readonly SyntaxNode[],
  inputs: Set<string>,
  outputs: Set<string>,
  locals: Set<string>,
  constants: Record<string, number>,
  arrays: Record<string, FortranArraySpec>,
  usedModules: Set<string>,
  optionals: Set<string>,
): void {
  for (const rawStmt of stmtNodes) {
    const stmt = unwrapStatementNode(rawStmt);
    if (!stmt) continue;

    if (stmt.type === "UseStatement") {
      const modNode = stmt.children.find((c) => c.type === "IDENTIFIER");
      const modName = modNode?.text.trim();
      if (modName) usedModules.add(modName);
      continue;
    }

    if (stmt.type === "ParameterStatement") {
      const list = stmt.namedChildren.find((c) => c.type === "ParameterAssignmentList");
      if (list) {
        for (const pa of list.namedChildren) {
          if (pa.type !== "ParameterAssignment") continue;
          const pName = pa.children.find((c) => c.type === "IDENTIFIER")?.text.trim();
          const pVal = evalCstConstantExpr(
            pa.namedChildren.find((c) => c.type === "Expression"),
            constants,
          );
          if (pName && pVal !== undefined) {
            constants[pName] = pVal;
          }
        }
      }
      continue;
    }

    if (stmt.type === "DimensionStatement") {
      const declList = stmt.namedChildren.find((c) => c.type === "DeclaratorList");
      if (declList) {
        for (const decl of declList.namedChildren) {
          if (decl.type !== "Declarator") continue;
          const vName = decl.children.find((c) => c.type === "IDENTIFIER")?.text.trim();
          const dimList = decl.namedChildren.find((c) => c.type === "DimensionList");
          if (vName && dimList) {
            const parsed = extractDimensionSpecFromCst(dimList, constants);
            arrays[vName] = {
              name: vName,
              rank: parsed.rank,
              allocatable: parsed.deferred,
              dims: parsed.dims,
            };
          }
        }
      }
      continue;
    }

    if (stmt.type === "DeclarationStatement") {
      let intent: "in" | "out" | "inout" | null = null;
      let isAllocatableAttr = false;
      let isOptionalAttr = false;
      let attrDimSpec: { dims: { lower: number; upper: number }[]; deferred: boolean; rank: number } | null = null;

      for (const ch of stmt.children) {
        if (ch.type !== "AttributeSpec") continue;
        for (const ac of ch.children) {
          if (ac.type === "INTENT_SPEC") {
            let normIntent = "";
            for (let i = 0; i < ac.text.length; i++) {
              const code = ac.text.charCodeAt(i);
              if (code !== 32 && code !== 9) normIntent += ac.text[i]!.toLowerCase();
            }
            if (normIntent === "inout") intent = "inout";
            else if (normIntent === "out") intent = "out";
            else if (normIntent === "in") intent = "in";
          } else if (ac.type === "ALLOCATABLE_KEYWORD") {
            isAllocatableAttr = true;
          } else if (ac.type === "OPTIONAL_KEYWORD") {
            isOptionalAttr = true;
          } else if (ac.type === "DimensionList") {
            attrDimSpec = extractDimensionSpecFromCst(ac, constants);
          }
        }
      }

      const declList = stmt.namedChildren.find((c) => c.type === "DeclaratorList");
      if (!declList) continue;

      for (const decl of declList.namedChildren) {
        if (decl.type !== "Declarator") continue;
        const vName = decl.children.find((c) => c.type === "IDENTIFIER")?.text.trim();
        if (!vName) continue;
        if (isOptionalAttr) optionals.add(vName);

        if (intent === "in") {
          inputs.add(vName);
        } else if (intent === "out") {
          outputs.add(vName);
        } else if (intent === "inout") {
          inputs.add(vName);
          outputs.add(vName);
        } else {
          locals.add(vName);
        }

        const initNode = decl.namedChildren.find((c) => c.type === "Expression");
        if (initNode) {
          const val = evalCstConstantExpr(initNode, constants);
          if (val !== undefined) {
            constants[vName] = val;
          }
        }

        const itemDimList = decl.namedChildren.find((c) => c.type === "DimensionList");
        if (itemDimList) {
          const parsed = extractDimensionSpecFromCst(itemDimList, constants);
          arrays[vName] = {
            name: vName,
            rank: parsed.rank,
            allocatable: isAllocatableAttr || parsed.deferred,
            dims: parsed.dims,
          };
        } else if (attrDimSpec) {
          arrays[vName] = {
            name: vName,
            rank: attrDimSpec.rank,
            allocatable: isAllocatableAttr || attrDimSpec.deferred,
            dims: attrDimSpec.dims.map((d) => ({ ...d })),
          };
        } else if (isAllocatableAttr) {
          arrays[vName] = {
            name: vName,
            rank: 1,
            allocatable: true,
            dims: [],
          };
        }
      }
    }
  }
}

function extractSignatureFromUnitCst(
  unitNode: SyntaxNode | null,
  stmtNodes: readonly SyntaxNode[],
  inheritedConstants: Record<string, number>,
  norm?: NormalizedFortran,
): FortranRoutineSignature {
  let name = "main";
  let kind: FortranRoutineSignature["kind"] = "script";
  let returnVar: string | undefined;
  const args: string[] = [];
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const locals = new Set<string>();
  const constants: Record<string, number> = { ...inheritedConstants };
  const arrays: Record<string, FortranArraySpec> = {};
  const usedModules = new Set<string>();
  const optionals = new Set<string>();

  if (unitNode) {
    if (unitNode.type === "SubroutineDeclaration" || unitNode.type === "SeparateModuleSubprogram") {
      kind = "subroutine";
      name = extractUnitNameNode(unitNode)?.text.trim() ?? "anonymous";
      const paramList = unitNode.namedChildren.find((c) => c.type === "ParameterList");
      if (paramList) {
        for (const p of paramList.namedChildren) {
          if (p.type === "IDENTIFIER") args.push(p.text.trim());
        }
      }
    } else if (unitNode.type === "FunctionDeclaration") {
      kind = "function";
      name = extractUnitNameNode(unitNode)?.text.trim() ?? "anonymous";
      const paramList = unitNode.namedChildren.find((c) => c.type === "ParameterList");
      if (paramList) {
        for (const p of paramList.namedChildren) {
          if (p.type === "IDENTIFIER") args.push(p.text.trim());
        }
      }
      const resNode = extractResultVarNode(unitNode);
      returnVar = resNode?.text.trim() || name;
      outputs.add(returnVar);
    } else if (unitNode.type === "ProgramDeclaration") {
      kind = "program";
      name = extractUnitNameNode(unitNode)?.text.trim() ?? "main";
    } else if (unitNode.type === "ModuleDeclaration" || unitNode.type === "SubmoduleDeclaration") {
      kind = "module";
      name = extractUnitNameNode(unitNode)?.text.trim() ?? "main";
    }
  }

  collectSignatureStatements(stmtNodes, inputs, outputs, locals, constants, arrays, usedModules, optionals);

  if (!unitNode && norm) {
    for (const r of norm.localReals) {
      if (!inputs.has(r) && !outputs.has(r)) locals.add(r);
    }
    for (const iv of norm.localInts) {
      if (!inputs.has(iv) && !outputs.has(iv)) locals.add(iv);
    }
  }

  return {
    name,
    kind,
    returnVar,
    args,
    inputs: Array.from(inputs),
    outputs: Array.from(outputs),
    locals: Array.from(locals),
    constants,
    arrays,
    usedModules: Array.from(usedModules),
    ...(optionals.size > 0 ? { optionals: Array.from(optionals) } : {}),
  };
}

/**
 * Extracts subroutine/function header, intent(in)/intent(out) ports, local variables,
 * constant initializers, and array dimension specifications from a Fortran source segment
 * using the normalized WASM GLR CST.
 */
export function extractFortranSignature(
  source: string,
  inheritedConstants: Record<string, number> = {},
): FortranRoutineSignature {
  const norm = normalizeFortranSource(source);
  const parser = getFortranWasmParser();
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;

  if (!root) {
    return extractSignatureFromUnitCst(null, [], inheritedConstants, norm);
  }

  let firstUnit: SyntaxNode | null = null;
  const topStmts: SyntaxNode[] = [];
  for (const ch of root.children) {
    const inner = ch.type === "ProgramUnit" ? unwrapStatementNode(ch) : ch;
    if (
      inner &&
      (inner.type === "SubroutineDeclaration" ||
        inner.type === "FunctionDeclaration" ||
        inner.type === "ProgramDeclaration" ||
        inner.type === "ModuleDeclaration" ||
        inner.type === "SubmoduleDeclaration")
    ) {
      if (!firstUnit) firstUnit = inner;
    } else if (ch.type === "Statement") {
      topStmts.push(ch);
    }
  }

  if (firstUnit) {
    const unitStmts = firstUnit.children.filter((c) => c.type === "Statement");
    return extractSignatureFromUnitCst(firstUnit, unitStmts, inheritedConstants, norm);
  }

  return extractSignatureFromUnitCst(null, topStmts, inheritedConstants, norm);
}

// =============================================================================
// Tokenizer
// =============================================================================

type TokenType =
  | "KEYWORD"
  | "IDENT"
  | "STRING"
  | "PORT"
  | "NUMBER"
  | "OP"
  | "LPAREN"
  | "RPAREN"
  | "LBRACK"
  | "RBRACK"
  | "COLON"
  | "COMMA"
  | "ASSIGN";

export interface Token {
  type: TokenType;
  value: string;
  line?: number | undefined;
}

const FORTRAN_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elseif",
  "endif",
  "do",
  "while",
  "enddo",
  "select",
  "selectcase",
  "case",
  "default",
  "endselect",
  "exit",
  "cycle",
  "end",
  "endsubroutine",
  "endfunction",
  "call",
  "subroutine",
  "function",
  "program",
  "module",
  "contains",
  "use",
  "allocate",
  "deallocate",
  "implicit",
  "none",
  "return",
  "continue",
  "parameter",
  "true",
  "false",
]);

const FORTRAN_MATH_FUNCS = new Set([
  "sqrt",
  "abs",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "exp",
  "log",
  "log10",
  "min",
  "max",
  "mod",
  "sign",
  "sum",
  "maxval",
  "minval",
  "size",
  "dot_product",
  "matmul",
]);

export function tokenizeFortran(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const n = text.length;

  while (i < n) {
    const ch = text[i]!;

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Inline Fortran comment '!' (when not '!=')
    if (ch === "!" && text[i + 1] !== "=") {
      while (i < n && text[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Fortran 90 array constructor (/ ... /)
    if (ch === "(" && text[i + 1] === "/") {
      tokens.push({ type: "LBRACK", value: "(/", line });
      i += 2;
      continue;
    }
    if (ch === "/" && text[i + 1] === ")") {
      tokens.push({ type: "RBRACK", value: "/)", line });
      i += 2;
      continue;
    }

    if (ch === "[") {
      tokens.push({ type: "LBRACK", value: "[", line });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ type: "RBRACK", value: "]", line });
      i++;
      continue;
    }

    if (ch === ":") {
      if (text[i + 1] === ":") {
        i += 2; // Skip '::' declaration separator
      } else {
        tokens.push({ type: "COLON", value: ":", line });
        i++;
      }
      continue;
    }

    if (ch === "(") {
      tokens.push({ type: "LPAREN", value: "(", line });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "RPAREN", value: ")", line });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "COMMA", value: ",", line });
      i++;
      continue;
    }

    // String literals ("..." or '...')
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let strVal = "";
      while (i < n && text[i] !== quote) {
        if (text[i] === "\n") line++;
        strVal += text[i]!;
        i++;
      }
      if (i < n && text[i] === quote) {
        i++;
      }
      tokens.push({ type: "STRING", value: strVal, line });
      continue;
    }

    // Port references starting with '$'
    if (ch === "$") {
      i++;
      let portName = "";
      while (i < n && /[A-Za-z0-9_]/.test(text[i]!)) {
        portName += text[i]!;
        i++;
      }
      tokens.push({ type: "PORT", value: portName, line });
      continue;
    }

    // Assignment or equality
    if (ch === "=") {
      if (text[i + 1] === "=") {
        tokens.push({ type: "OP", value: "==", line });
        i += 2;
      } else {
        tokens.push({ type: "ASSIGN", value: "=", line });
        i++;
      }
      continue;
    }

    // Multi-char operators: <=, >=, !=, /=, &&, ||, **
    const two = text.slice(i, i + 2);
    if (["<=", ">=", "!=", "/=", "&&", "||", "**"].includes(two)) {
      const opVal = two === "**" ? "^" : two === "/=" ? "!=" : two;
      tokens.push({ type: "OP", value: opVal, line });
      i += 2;
      continue;
    }

    // Single-character operators: +, -, *, /, <, >, !
    if ("+-*/<>!".includes(ch)) {
      tokens.push({ type: "OP", value: ch, line });
      i++;
      continue;
    }

    // Fortran dot operators e.g. .AND., .OR., .NOT., .EQ., .NE., .GT., .GE., .LT., .LE.
    if (ch === ".") {
      const dotMatch = /^\.([A-Za-z]+)\./i.exec(text.slice(i));
      if (dotMatch) {
        const dotOp = dotMatch[1]!.toUpperCase();
        let mapped = "";
        switch (dotOp) {
          case "AND":
            mapped = "&&";
            break;
          case "OR":
            mapped = "||";
            break;
          case "NOT":
            mapped = "!";
            break;
          case "EQ":
            mapped = "==";
            break;
          case "NE":
            mapped = "!=";
            break;
          case "GT":
            mapped = ">";
            break;
          case "GE":
            mapped = ">=";
            break;
          case "LT":
            mapped = "<";
            break;
          case "LE":
            mapped = "<=";
            break;
          case "TRUE":
            tokens.push({ type: "KEYWORD", value: "true", line });
            i += dotMatch[0].length;
            continue;
          case "FALSE":
            tokens.push({ type: "KEYWORD", value: "false", line });
            i += dotMatch[0].length;
            continue;
        }
        if (mapped) {
          tokens.push({ type: "OP", value: mapped, line });
          i += dotMatch[0].length;
          continue;
        }
      }
    }

    // Numbers (integers, floats, scientific notation 1e-3, 1.0E6, 1.0D6)
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      let numStr = "";
      while (i < n && /[0-9.eEdD+-]/.test(text[i]!)) {
        if ((text[i] === "+" || text[i] === "-") && !/[eEdD]/.test(numStr.slice(-1))) {
          break;
        }
        numStr += text[i]!;
        i++;
      }
      // Skip optional Fortran kind suffix like _8 or _dp
      if (i < n && text[i] === "_") {
        i++;
        while (i < n && /[A-Za-z0-9_]/.test(text[i]!)) i++;
      }
      tokens.push({ type: "NUMBER", value: numStr.replace(/[dD]/g, "e"), line });
      continue;
    }

    // Identifiers & Keywords
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < n && /[A-Za-z0-9_]/.test(text[i]!)) {
        ident += text[i]!;
        i++;
      }
      const lower = ident.toLowerCase();
      if (FORTRAN_KEYWORDS.has(lower)) {
        tokens.push({ type: "KEYWORD", value: lower, line });
      } else {
        tokens.push({ type: "IDENT", value: ident, line });
      }
      continue;
    }

    // Skip unhandled characters
    i++;
  }

  return tokens;
}

// =============================================================================
// AST Parser
// =============================================================================

export class FortranAstParser {
  private pos = 0;

  constructor(
    private tokens: Token[],
    private parseSubprogramsAsNodes: boolean = false,
  ) {}

  public parseProgram(): FortranStmt[] {
    const stmts: FortranStmt[] = [];
    while (this.pos < this.tokens.length) {
      const stmt = this.parseStatement();
      if (stmt) {
        stmts.push(stmt);
      }
    }
    return stmts;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++]!;
  }

  private checkKeyword(val: string): boolean {
    const tok = this.peek();
    return tok?.type === "KEYWORD" && tok.value.toLowerCase() === val.toLowerCase();
  }

  private isEndIf(): boolean {
    if (this.checkKeyword("endif")) return true;
    if (
      this.checkKeyword("end") &&
      this.tokens[this.pos + 1]?.type === "KEYWORD" &&
      this.tokens[this.pos + 1]?.value === "if"
    ) {
      return true;
    }
    return false;
  }

  private consumeEndIf(): void {
    if (this.checkKeyword("endif")) {
      this.consume();
    } else if (this.checkKeyword("end")) {
      this.consume();
      if (this.checkKeyword("if")) this.consume();
    }
  }

  private isElseIf(): boolean {
    if (this.checkKeyword("elseif")) return true;
    if (
      this.checkKeyword("else") &&
      this.tokens[this.pos + 1]?.type === "KEYWORD" &&
      this.tokens[this.pos + 1]?.value === "if"
    ) {
      return true;
    }
    return false;
  }

  private consumeElseIf(): void {
    if (this.checkKeyword("elseif")) {
      this.consume();
    } else if (this.checkKeyword("else")) {
      this.consume();
      if (this.checkKeyword("if")) this.consume();
    }
  }

  private isEndDo(): boolean {
    if (this.checkKeyword("enddo")) return true;
    if (
      this.checkKeyword("end") &&
      this.tokens[this.pos + 1]?.type === "KEYWORD" &&
      this.tokens[this.pos + 1]?.value === "do"
    ) {
      return true;
    }
    return false;
  }

  private consumeEndDo(): void {
    if (this.checkKeyword("enddo")) {
      this.consume();
    } else if (this.checkKeyword("end")) {
      this.consume();
      if (this.checkKeyword("do")) this.consume();
    }
  }

  private isEndSelect(): boolean {
    if (this.checkKeyword("endselect")) return true;
    if (
      this.checkKeyword("end") &&
      this.tokens[this.pos + 1]?.type === "KEYWORD" &&
      this.tokens[this.pos + 1]?.value === "select"
    ) {
      return true;
    }
    return false;
  }

  private consumeEndSelect(): void {
    if (this.checkKeyword("endselect")) {
      this.consume();
    } else if (this.checkKeyword("end")) {
      this.consume();
      if (this.checkKeyword("select")) this.consume();
    }
  }

  private isCaseBoundary(): boolean {
    return this.checkKeyword("case") || this.isEndSelect();
  }

  private isEndSubroutine(): boolean {
    if (this.checkKeyword("endsubroutine")) return true;
    if (this.checkKeyword("end")) {
      const next = this.tokens[this.pos + 1];
      if (next?.type === "KEYWORD" && next.value === "subroutine") return true;
      // Standalone END not followed by if/do/select/function/program/module on same line
      const endLine = this.peek()?.line;
      if (!next || next.line !== endLine) return true;
    }
    return false;
  }

  private consumeEndSubroutine(): void {
    const endLine = this.peek()?.line;
    if (this.checkKeyword("endsubroutine")) {
      this.consume();
      if (this.peek()?.type === "IDENT" && this.peek()?.line === endLine) this.consume();
    } else if (this.checkKeyword("end")) {
      this.consume();
      if (this.checkKeyword("subroutine")) this.consume();
      if (this.peek()?.type === "IDENT" && this.peek()?.line === endLine) this.consume();
    }
  }

  private isEndFunction(): boolean {
    if (this.checkKeyword("endfunction")) return true;
    if (this.checkKeyword("end")) {
      const next = this.tokens[this.pos + 1];
      if (next?.type === "KEYWORD" && next.value === "function") return true;
      const endLine = this.peek()?.line;
      if (!next || next.line !== endLine) return true;
    }
    return false;
  }

  private consumeEndFunction(): void {
    const endLine = this.peek()?.line;
    if (this.checkKeyword("endfunction")) {
      this.consume();
      if (this.peek()?.type === "IDENT" && this.peek()?.line === endLine) this.consume();
    } else if (this.checkKeyword("end")) {
      this.consume();
      if (this.checkKeyword("function")) this.consume();
      if (this.peek()?.type === "IDENT" && this.peek()?.line === endLine) this.consume();
    }
  }

  private parseCaseValues(): FortranCaseValue[] {
    const values: FortranCaseValue[] = [];
    while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
      if (this.peek()?.type === "COLON") {
        this.consume(); // eat ':'
        let upper: FortranExpr | undefined;
        if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN") {
          upper = this.parseExpr();
        }
        values.push({ kind: "range", upper });
      } else {
        const first = this.parseExpr();
        if (this.peek()?.type === "COLON") {
          this.consume(); // eat ':'
          let upper: FortranExpr | undefined;
          if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN") {
            upper = this.parseExpr();
          }
          values.push({ kind: "range", lower: first, upper });
        } else {
          values.push({ kind: "value", expr: first });
        }
      }
      if (this.peek()?.type === "COMMA") {
        this.consume();
      } else {
        break;
      }
    }
    return values;
  }

  private parseSubscriptList(): FortranSubscript[] {
    const subs: FortranSubscript[] = [];
    while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
      if (this.peek()?.type === "COLON") {
        this.consume(); // eat ':'
        let end: FortranExpr | undefined;
        let stride: FortranExpr | undefined;
        if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN" && this.peek()?.type !== "COLON") {
          end = this.parseExpr();
        }
        if (this.peek()?.type === "COLON") {
          this.consume();
          if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN") {
            stride = this.parseExpr();
          }
        }
        subs.push({ kind: "slice", end, stride });
      } else {
        const first = this.parseExpr();
        if (this.peek()?.type === "COLON") {
          this.consume(); // eat ':'
          let end: FortranExpr | undefined;
          let stride: FortranExpr | undefined;
          if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN" && this.peek()?.type !== "COLON") {
            end = this.parseExpr();
          }
          if (this.peek()?.type === "COLON") {
            this.consume();
            if (this.peek()?.type !== "COMMA" && this.peek()?.type !== "RPAREN") {
              stride = this.parseExpr();
            }
          }
          subs.push({ kind: "slice", start: first, end, stride });
        } else {
          subs.push({ kind: "index", expr: first });
        }
      }
      if (this.peek()?.type === "COMMA") {
        this.consume();
      } else {
        break;
      }
    }
    return subs;
  }

  private parseStatement(): FortranStmt | null {
    const tok = this.peek();
    if (!tok) return null;
    const stmtLine = tok.line;

    // 0. Handle SUBROUTINE / FUNCTION / PROGRAM / MODULE headers
    if (this.checkKeyword("subroutine") || this.checkKeyword("function")) {
      const unitKind = this.consume().value.toLowerCase() as "subroutine" | "function";
      const name = this.peek()?.type === "IDENT" ? this.consume().value : "anonymous";
      const params: string[] = [];
      if (this.peek()?.type === "LPAREN") {
        this.consume(); // eat '('
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          if (this.peek()?.type === "IDENT") {
            params.push(this.consume().value);
          } else {
            this.consume();
          }
          if (this.peek()?.type === "COMMA") this.consume();
        }
        if (this.peek()?.type === "RPAREN") this.consume();
      }
      // Optional RESULT(var)
      let returnVar: string | undefined;
      if (this.peek()?.type === "IDENT" && this.peek()?.value.toLowerCase() === "result") {
        this.consume();
        if (this.peek()?.type === "LPAREN") {
          this.consume();
          if (this.peek()?.type === "IDENT") returnVar = this.consume().value;
          if (this.peek()?.type === "RPAREN") this.consume();
        }
      }
      if (this.parseSubprogramsAsNodes) {
        const body: FortranStmt[] = [];
        while (this.pos < this.tokens.length) {
          if (unitKind === "subroutine" ? this.isEndSubroutine() : this.isEndFunction()) {
            if (unitKind === "subroutine") this.consumeEndSubroutine();
            else this.consumeEndFunction();
            break;
          }
          const inner = this.parseStatement();
          if (inner) body.push(inner);
        }
        if (unitKind === "subroutine") {
          return { kind: "subroutine", name, params, body, line: stmtLine };
        }
        return { kind: "function", name, params, returnVar, body, line: stmtLine };
      }
      return null;
    }

    if (this.checkKeyword("program") || this.checkKeyword("module")) {
      this.consume();
      if (this.peek()?.type === "IDENT") this.consume();
      return null;
    }

    if (this.checkKeyword("use")) {
      this.consume();
      if (this.peek()?.type === "IDENT") this.consume();
      return null;
    }

    if (this.checkKeyword("contains")) {
      this.consume();
      return null;
    }

    if (this.checkKeyword("implicit")) {
      this.consume();
      if (this.checkKeyword("none")) this.consume();
      return null;
    }

    if (this.checkKeyword("exit")) {
      this.consume();
      return { kind: "exit", line: stmtLine };
    }

    if (this.checkKeyword("cycle")) {
      this.consume();
      return { kind: "cycle", line: stmtLine };
    }

    if (this.checkKeyword("return")) {
      this.consume();
      return { kind: "return", line: stmtLine };
    }

    if (this.checkKeyword("continue")) {
      this.consume();
      return null;
    }

    if (this.checkKeyword("endsubroutine") || this.checkKeyword("endfunction")) {
      this.consume();
      if (this.peek()?.type === "IDENT" && this.peek()?.line === stmtLine) {
        this.consume();
      }
      return null;
    }

    if (this.checkKeyword("end")) {
      this.consume();
      if (
        this.checkKeyword("subroutine") ||
        this.checkKeyword("function") ||
        this.checkKeyword("program") ||
        this.checkKeyword("module")
      ) {
        this.consume();
        if (this.peek()?.type === "IDENT" && this.peek()?.line === stmtLine) {
          this.consume();
        }
      }
      return null;
    }

    // ALLOCATE(A(n, m), B(k))
    if (this.checkKeyword("allocate")) {
      this.consume(); // eat 'allocate'
      const items: { name: string; dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] }[] = [];
      if (this.peek()?.type === "LPAREN") {
        this.consume();
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          if (this.peek()?.type === "IDENT") {
            const arrName = this.consume().value;
            const dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] = [];
            if (this.peek()?.type === "LPAREN") {
              this.consume();
              const subs = this.parseSubscriptList();
              for (const s of subs) {
                if (s.kind === "index") {
                  dims.push({ upper: s.expr });
                } else {
                  dims.push({
                    lower: s.start,
                    upper: s.end ?? { kind: "number", value: 1 },
                  });
                }
              }
              if (this.peek()?.type === "RPAREN") this.consume();
            }
            items.push({ name: arrName, dims });
          } else {
            this.consume();
          }
          if (this.peek()?.type === "COMMA") this.consume();
        }
        if (this.peek()?.type === "RPAREN") this.consume();
      }
      return { kind: "allocate", items, line: stmtLine };
    }

    // DEALLOCATE(A, B)
    if (this.checkKeyword("deallocate")) {
      this.consume(); // eat 'deallocate'
      const names: string[] = [];
      if (this.peek()?.type === "LPAREN") {
        this.consume();
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          if (this.peek()?.type === "IDENT") {
            names.push(this.consume().value);
          } else {
            this.consume();
          }
          if (this.peek()?.type === "COMMA") this.consume();
        }
        if (this.peek()?.type === "RPAREN") this.consume();
      }
      return { kind: "deallocate", names, line: stmtLine };
    }

    // PARAMETER (NAME = EXPR, ...)
    if (this.checkKeyword("parameter")) {
      this.consume();
      if (this.peek()?.type === "LPAREN") {
        this.consume();
        if (this.peek()?.type === "IDENT" && this.tokens[this.pos + 1]?.type === "ASSIGN") {
          const name = this.consume().value;
          this.consume(); // '='
          const expr = this.parseExpr();
          while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
            this.consume();
          }
          if (this.peek()?.type === "RPAREN") this.consume();
          return { kind: "assign", target: { type: "var", name }, expr, line: stmtLine };
        }
      }
      return null;
    }

    // 1. IF Statement: IF (cond) THEN ... ELSE ... ENDIF or single-line IF (cond) stmt
    if (this.checkKeyword("if")) {
      this.consume(); // eat 'if'
      if (this.peek()?.type !== "LPAREN") return null;
      this.consume(); // eat '('
      const condition = this.parseExpr();
      if (this.peek()?.type === "RPAREN") {
        this.consume(); // eat ')'
      }

      // Check for block IF: 'THEN'
      if (this.checkKeyword("then")) {
        this.consume(); // eat 'then'
        const thenBody: FortranStmt[] = [];
        const elseBody: FortranStmt[] = [];
        let inElse = false;

        while (this.pos < this.tokens.length) {
          if (this.isEndIf()) {
            this.consumeEndIf();
            break;
          } else if (this.isElseIf()) {
            const elseIfLine = this.peek()?.line;
            this.consumeElseIf();
            if (this.peek()?.type === "LPAREN") this.consume();
            const elseIfCond = this.parseExpr();
            if (this.peek()?.type === "RPAREN") this.consume();
            if (this.checkKeyword("then")) this.consume();
            const nested = this.parseBlockUntilEndif();
            elseBody.push({
              kind: "if",
              condition: elseIfCond,
              thenBody: nested.thenBody,
              elseBody: nested.elseBody,
              line: elseIfLine,
            });
            break;
          } else if (this.checkKeyword("else")) {
            this.consume();
            inElse = true;
          } else {
            const innerStmt = this.parseStatement();
            if (innerStmt) {
              if (inElse) elseBody.push(innerStmt);
              else thenBody.push(innerStmt);
            }
          }
        }

        return {
          kind: "if",
          condition,
          thenBody,
          elseBody: elseBody.length > 0 ? elseBody : undefined,
          line: stmtLine,
        };
      } else {
        // Single-line IF: IF (cond) assignment/call/exit/cycle/return
        const singleStmt = this.parseStatement();
        return {
          kind: "if",
          condition,
          thenBody: singleStmt ? [singleStmt] : [],
          line: stmtLine,
        };
      }
    }

    // 1b. DO Statement: DO var = start, end [, step] ... END DO or DO WHILE (cond) ... END DO
    if (this.checkKeyword("do")) {
      this.consume(); // eat 'do'
      if (this.peek()?.type === "NUMBER") {
        this.consume();
      }
      if (this.checkKeyword("while")) {
        this.consume(); // eat 'while'
        if (this.peek()?.type === "LPAREN") this.consume();
        const condition = this.parseExpr();
        if (this.peek()?.type === "RPAREN") this.consume();
        const body: FortranStmt[] = [];
        while (this.pos < this.tokens.length) {
          if (this.isEndDo()) {
            this.consumeEndDo();
            break;
          }
          const inner = this.parseStatement();
          if (inner) body.push(inner);
        }
        return {
          kind: "doWhile",
          condition,
          body,
          line: stmtLine,
        };
      }
      if (this.peek()?.type === "IDENT" && this.tokens[this.pos + 1]?.type === "ASSIGN") {
        const loopVar = this.consume().value;
        this.consume(); // eat '='
        const startExpr = this.parseExpr();
        if (this.peek()?.type === "COMMA") this.consume();
        const endExpr = this.parseExpr();
        let stepExpr: FortranExpr | undefined;
        if (this.peek()?.type === "COMMA") {
          this.consume();
          stepExpr = this.parseExpr();
        }
        const body: FortranStmt[] = [];
        while (this.pos < this.tokens.length) {
          if (this.isEndDo()) {
            this.consumeEndDo();
            break;
          }
          const inner = this.parseStatement();
          if (inner) body.push(inner);
        }
        return {
          kind: "do",
          loopVar,
          startExpr,
          endExpr,
          stepExpr,
          body,
          line: stmtLine,
        };
      }
      // Unconditional DO ... END DO loop (exited via EXIT)
      const body: FortranStmt[] = [];
      while (this.pos < this.tokens.length) {
        if (this.isEndDo()) {
          this.consumeEndDo();
          break;
        }
        const inner = this.parseStatement();
        if (inner) body.push(inner);
      }
      return {
        kind: "doWhile",
        condition: { kind: "boolean", value: true },
        body,
        line: stmtLine,
      };
    }

    // 1c. SELECT CASE (expr) ... CASE (...) ... CASE DEFAULT ... END SELECT
    if (this.checkKeyword("select") || this.checkKeyword("selectcase")) {
      const firstKw = this.consume().value.toLowerCase();
      if (firstKw === "select" && this.checkKeyword("case")) {
        this.consume(); // eat 'case'
      }
      if (this.peek()?.type === "LPAREN") this.consume();
      const selector = this.parseExpr();
      if (this.peek()?.type === "RPAREN") this.consume();

      const cases: FortranCaseBranch[] = [];
      let defaultBody: FortranStmt[] | undefined;

      while (this.pos < this.tokens.length) {
        if (this.isEndSelect()) {
          this.consumeEndSelect();
          break;
        }
        if (this.checkKeyword("case")) {
          const caseLine = this.peek()?.line;
          this.consume(); // eat 'case'
          if (this.checkKeyword("default")) {
            this.consume(); // eat 'default'
            const branchBody: FortranStmt[] = [];
            while (this.pos < this.tokens.length && !this.isCaseBoundary()) {
              const s = this.parseStatement();
              if (s) branchBody.push(s);
            }
            defaultBody = branchBody;
            cases.push({ values: [], isDefault: true, body: branchBody, line: caseLine });
          } else if (this.peek()?.type === "LPAREN") {
            this.consume(); // eat '('
            const values = this.parseCaseValues();
            if (this.peek()?.type === "RPAREN") this.consume();
            const branchBody: FortranStmt[] = [];
            while (this.pos < this.tokens.length && !this.isCaseBoundary()) {
              const s = this.parseStatement();
              if (s) branchBody.push(s);
            }
            cases.push({ values, body: branchBody, line: caseLine });
          } else {
            // Single unparenthesized case value fallback
            const v = this.parseExpr();
            const branchBody: FortranStmt[] = [];
            while (this.pos < this.tokens.length && !this.isCaseBoundary()) {
              const s = this.parseStatement();
              if (s) branchBody.push(s);
            }
            cases.push({ values: [{ kind: "value", expr: v }], body: branchBody, line: caseLine });
          }
        } else {
          // Skip unexpected token before first CASE
          this.consume();
        }
      }

      return {
        kind: "selectCase",
        selector,
        cases,
        defaultBody,
        line: stmtLine,
      };
    }

    // 2. CALL Statement: CALL Subroutine(args)
    if (this.checkKeyword("call")) {
      this.consume(); // eat 'call'
      const subName = this.consume().value;
      const args: FortranExpr[] = [];
      if (this.peek()?.type === "LPAREN") {
        this.consume();
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          args.push(this.parseExpr());
          if (this.peek()?.type === "COMMA") {
            this.consume();
          }
        }
        if (this.peek()?.type === "RPAREN") this.consume();
      }
      return { kind: "call", subroutine: subName, args, line: stmtLine };
    }

    // 3. Assignment Statement: target = expr
    if (tok.type === "PORT") {
      this.consume();
      if (this.peek()?.type === "ASSIGN") {
        this.consume();
        const expr = this.parseExpr();
        return { kind: "assign", target: { type: "port", portName: tok.value }, expr, line: stmtLine };
      }
      return null;
    } else if (tok.type === "IDENT") {
      const name = tok.value;
      const upper = name.toUpperCase();

      // Check state pointer advance: NSTORF = NSTORF + <expr>, NSTORI = NSTORI + <expr>, etc.
      if (
        (upper === "NSTORF" || upper === "NSTORI" || upper === "NSTORL" || upper === "NSTORD" || upper === "NSTORC") &&
        this.tokens[this.pos + 1]?.type === "ASSIGN"
      ) {
        this.consume(); // eat name
        this.consume(); // eat '='
        const rhsExpr = this.parseExpr();
        const array =
          upper === "NSTORI"
            ? ("stori" as const)
            : upper === "NSTORL"
              ? ("storl" as const)
              : upper === "NSTORD"
                ? ("stord" as const)
                : upper === "NSTORC"
                  ? ("storc" as const)
                  : ("storf" as const);
        if (
          rhsExpr.kind === "binary" &&
          rhsExpr.op === "+" &&
          rhsExpr.left.kind === "var" &&
          rhsExpr.left.name.toUpperCase() === upper
        ) {
          const deltaExpr = rhsExpr.right;
          const delta = deltaExpr.kind === "number" ? Math.trunc(deltaExpr.value) : 1;
          return { kind: "stateAdvance", array, delta, deltaExpr, line: stmtLine };
        }
        if (
          rhsExpr.kind === "binary" &&
          rhsExpr.op === "-" &&
          rhsExpr.left.kind === "var" &&
          rhsExpr.left.name.toUpperCase() === upper
        ) {
          const deltaExpr: FortranExpr = { kind: "unary", op: "-", expr: rhsExpr.right };
          const delta = rhsExpr.right.kind === "number" ? -Math.trunc(rhsExpr.right.value) : -1;
          return { kind: "stateAdvance", array, delta, deltaExpr, line: stmtLine };
        }
        return { kind: "assign", target: { type: "var", name }, expr: rhsExpr, line: stmtLine };
      }

      // Check state array assignment: STORF(idx) = ... or STORI/STORL/STORD/STORC(idx) = ...
      if (upper === "STORF" || upper === "STORI" || upper === "STORL" || upper === "STORD" || upper === "STORC") {
        if (this.tokens[this.pos + 1]?.type === "LPAREN") {
          this.consume();
          this.consume(); // eat '('
          const indexExpr = this.parseExpr();
          if (this.peek()?.type === "RPAREN") this.consume();
          if (this.peek()?.type === "ASSIGN") {
            this.consume();
            const expr = this.parseExpr();
            const array =
              upper === "STORI"
                ? ("stori" as const)
                : upper === "STORL"
                  ? ("storl" as const)
                  : upper === "STORD"
                    ? ("stord" as const)
                    : upper === "STORC"
                      ? ("storc" as const)
                      : ("storf" as const);
            return { kind: "assign", target: { type: "state", array, indexExpr }, expr, line: stmtLine };
          }
          return null;
        }
      }

      // Skip type keywords like REAL(8), INTENT(IN), INTEGER, DOUBLE PRECISION, etc.
      if (
        [
          "REAL",
          "INTEGER",
          "DOUBLE",
          "PRECISION",
          "LOGICAL",
          "COMPLEX",
          "CHARACTER",
          "INTENT",
          "DIMENSION",
          "SAVE",
          "ALLOCATABLE",
          "OPTIONAL",
          "VALUE",
          "PURE",
          "ELEMENTAL",
          "RECURSIVE",
        ].includes(upper)
      ) {
        this.consume();
        if (this.peek()?.type === "LPAREN") {
          let depth = 0;
          while (this.pos < this.tokens.length) {
            const t = this.consume();
            if (t.type === "LPAREN") depth++;
            else if (t.type === "RPAREN") {
              depth--;
              if (depth <= 0) break;
            }
          }
        }
        return null;
      }

      // Check general array / slice assignment: A(i, j) = expr or A(1:3) = expr
      this.consume(); // eat identifier
      if (this.peek()?.type === "LPAREN") {
        this.consume(); // eat '('
        const subscripts = this.parseSubscriptList();
        if (this.peek()?.type === "RPAREN") this.consume();
        if (this.peek()?.type === "ASSIGN") {
          this.consume(); // eat '='
          const expr = this.parseExpr();
          return {
            kind: "assign",
            target: { type: "array", name, subscripts },
            expr,
            line: stmtLine,
          };
        }
        return null;
      }

      // Standard variable assignment: Var = Expr
      if (this.peek()?.type === "ASSIGN") {
        this.consume();
        const expr = this.parseExpr();
        return { kind: "assign", target: { type: "var", name }, expr, line: stmtLine };
      }
      return null;
    }

    // Skip stray token
    this.consume();
    return null;
  }

  private parseBlockUntilEndif(): { thenBody: FortranStmt[]; elseBody?: FortranStmt[] | undefined } {
    const thenBody: FortranStmt[] = [];
    const elseBody: FortranStmt[] = [];
    let inElse = false;

    while (this.pos < this.tokens.length) {
      if (this.isEndIf()) {
        this.consumeEndIf();
        break;
      } else if (this.isElseIf()) {
        const elseIfLine = this.peek()?.line;
        this.consumeElseIf();
        if (this.peek()?.type === "LPAREN") this.consume();
        const elseIfCond = this.parseExpr();
        if (this.peek()?.type === "RPAREN") this.consume();
        if (this.checkKeyword("then")) this.consume();
        const nested = this.parseBlockUntilEndif();
        elseBody.push({
          kind: "if",
          condition: elseIfCond,
          thenBody: nested.thenBody,
          elseBody: nested.elseBody,
          line: elseIfLine,
        });
        break;
      } else if (this.checkKeyword("else")) {
        this.consume();
        inElse = true;
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          if (inElse) elseBody.push(stmt);
          else thenBody.push(stmt);
        }
      }
    }

    return { thenBody, elseBody: elseBody.length > 0 ? elseBody : undefined };
  }

  // ===========================================================================
  // Expression Parser (Precedence Climbing)
  // ===========================================================================

  public parseExpr(): FortranExpr {
    return this.parseLogicalOr();
  }

  private parseLogicalOr(): FortranExpr {
    let left = this.parseLogicalAnd();
    while (this.peek()?.type === "OP" && this.peek()?.value === "||") {
      this.consume();
      const right = this.parseLogicalAnd();
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  private parseLogicalAnd(): FortranExpr {
    let left = this.parseEquality();
    while (this.peek()?.type === "OP" && this.peek()?.value === "&&") {
      this.consume();
      const right = this.parseEquality();
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  private parseEquality(): FortranExpr {
    let left = this.parseRelational();
    while (this.peek()?.type === "OP" && (this.peek()?.value === "==" || this.peek()?.value === "!=")) {
      const op = this.consume().value as "==" | "!=";
      const right = this.parseRelational();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseRelational(): FortranExpr {
    let left = this.parseAdditive();
    while (this.peek()?.type === "OP" && ["<", "<=", ">", ">="].includes(this.peek()?.value ?? "")) {
      const op = this.consume().value as "<" | "<=" | ">" | ">=";
      const right = this.parseAdditive();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseAdditive(): FortranExpr {
    let left = this.parseMultiplicative();
    while (this.peek()?.type === "OP" && (this.peek()?.value === "+" || this.peek()?.value === "-")) {
      const op = this.consume().value as "+" | "-";
      const right = this.parseMultiplicative();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): FortranExpr {
    let left = this.parsePower();
    while (this.peek()?.type === "OP" && (this.peek()?.value === "*" || this.peek()?.value === "/")) {
      const op = this.consume().value as "*" | "/";
      const right = this.parsePower();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parsePower(): FortranExpr {
    let left = this.parseUnary();
    while (this.peek()?.type === "OP" && this.peek()?.value === "^") {
      this.consume();
      const right = this.parseUnary();
      left = { kind: "binary", op: "^", left, right };
    }
    return left;
  }

  private parseUnary(): FortranExpr {
    const tok = this.peek();
    if (tok?.type === "OP" && (tok.value === "!" || tok.value === "-")) {
      const op = this.consume().value as "!" | "-";
      return { kind: "unary", op, expr: this.parseUnary() };
    }
    if (tok?.type === "OP" && tok.value === "+") {
      this.consume();
      return this.parseUnary();
    }
    return this.parsePrimary();
  }

  private parsePrimary(): FortranExpr {
    const tok = this.consume();
    if (!tok) return { kind: "number", value: 0 };

    if (tok.type === "LPAREN") {
      const inner = this.parseExpr();
      if (this.peek()?.type === "RPAREN") {
        this.consume();
      }
      return inner;
    }

    // Array constructor: [1.0, 2.0, 3.0] or (/ 1.0, 2.0, 3.0 /)
    if (tok.type === "LBRACK") {
      const elements: FortranExpr[] = [];
      while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACK") {
        elements.push(this.parseExpr());
        if (this.peek()?.type === "COMMA") this.consume();
      }
      if (this.peek()?.type === "RBRACK") this.consume();
      return { kind: "arrayConstructor", elements };
    }

    if (tok.type === "NUMBER") {
      return { kind: "number", value: parseFloat(tok.value) || 0 };
    }

    if (tok.type === "STRING") {
      return { kind: "string", value: tok.value };
    }

    if (tok.type === "KEYWORD") {
      if (tok.value === "true") return { kind: "boolean", value: true };
      if (tok.value === "false") return { kind: "boolean", value: false };
    }

    if (tok.type === "PORT") {
      return { kind: "port", portName: tok.value };
    }

    if (tok.type === "IDENT") {
      const upper = tok.value.toUpperCase();
      const lower = tok.value.toLowerCase();

      // Special EMTDC runtime identifiers
      if (
        upper === "TIME" ||
        upper === "DELT" ||
        upper === "FIRSTSTEP" ||
        upper === "TIMEZERO" ||
        upper === "LASTSTEP"
      ) {
        return { kind: "special", name: upper };
      }

      // State register reads: STORF(idx), STORI(idx), STORL(idx), STORD(idx), STORC(idx)
      if (upper === "STORF" || upper === "STORI" || upper === "STORL" || upper === "STORD" || upper === "STORC") {
        if (this.peek()?.type === "LPAREN") {
          this.consume();
          const indexExpr = this.parseExpr();
          if (this.peek()?.type === "RPAREN") this.consume();
          const array =
            upper === "STORI"
              ? "stori"
              : upper === "STORL"
                ? "storl"
                : upper === "STORD"
                  ? "stord"
                  : upper === "STORC"
                    ? "storc"
                    : "storf";
          return {
            kind: "state",
            array,
            indexExpr,
          };
        }
      }

      // Math & array intrinsic functions: e.g. sqrt(x), abs(x), sum(A), dot_product(u, v)
      if (FORTRAN_MATH_FUNCS.has(lower)) {
        if (this.peek()?.type === "LPAREN") {
          this.consume();
          const args: FortranExpr[] = [];
          while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
            args.push(this.parseExpr());
            if (this.peek()?.type === "COMMA") this.consume();
          }
          if (this.peek()?.type === "RPAREN") this.consume();
          return { kind: "math", func: lower, args };
        }
      }

      // General array access A(i, j), array slice A(1:3), or user-defined function call f(x, y)
      if (this.peek()?.type === "LPAREN") {
        this.consume(); // eat '('
        const subscripts = this.parseSubscriptList();
        if (this.peek()?.type === "RPAREN") this.consume();
        return { kind: "arrayAccess", name: tok.value, subscripts };
      }

      return { kind: "var", name: tok.value };
    }

    return { kind: "number", value: 0 };
  }
}

// =============================================================================
// WASM GLR CST-to-AST Lowerer
// =============================================================================

function lowerCstSubscriptItem(itemNode: SyntaxNode): FortranSubscript {
  let target = itemNode;
  if (target.type === "ArgumentItem") {
    const kw = target.namedChildren.find((c) => c.type === "KeywordArgument");
    if (kw) {
      target =
        kw.namedChildren.find((c) => c.type === "SubscriptItem") ??
        kw.namedChildren[kw.namedChildren.length - 1] ??
        target;
    } else {
      target = target.namedChildren.find((c) => c.type === "SubscriptItem") ?? target.namedChildren[0] ?? target;
    }
  }
  if (target.type === "SubscriptItem") {
    const parts = splitCstAroundColons(target);
    if (parts.length >= 2) {
      const start = parts[0]?.[0] ? lowerCstExpr(parts[0][0]) : undefined;
      const end = parts[1]?.[0] ? lowerCstExpr(parts[1][0]) : undefined;
      const stride = parts[2]?.[0] ? lowerCstExpr(parts[2][0]) : undefined;
      return { kind: "slice", start, end, stride };
    }
    return { kind: "index", expr: lowerCstExpr(parts[0]?.[0]) };
  }
  return { kind: "index", expr: lowerCstExpr(target) };
}

function lowerCstArgumentListToSubscripts(argsNode: SyntaxNode | null | undefined): FortranSubscript[] {
  if (!argsNode) return [];
  const subs: FortranSubscript[] = [];
  for (const child of argsNode.namedChildren) {
    if (child.type === "ArgumentItem") {
      subs.push(lowerCstSubscriptItem(child));
    }
  }
  return subs;
}

function lowerCstArgumentListToExprs(argsNode: SyntaxNode | null | undefined): FortranExpr[] {
  if (!argsNode) return [];
  const exprs: FortranExpr[] = [];
  for (const child of argsNode.namedChildren) {
    if (child.type === "ArgumentItem") {
      exprs.push(lowerCstExpr(child));
    }
  }
  return exprs;
}

function mapStateArrayName(upper: string): "storf" | "stori" | "storl" | "stord" | "storc" | null {
  switch (upper) {
    case "STORF":
      return "storf";
    case "STORI":
      return "stori";
    case "STORL":
      return "storl";
    case "STORD":
      return "stord";
    case "STORC":
      return "storc";
    default:
      return null;
  }
}

function mapStatePointerName(upper: string): "storf" | "stori" | "storl" | "stord" | "storc" | null {
  switch (upper) {
    case "NSTORF":
      return "storf";
    case "NSTORI":
      return "stori";
    case "NSTORL":
      return "storl";
    case "NSTORD":
      return "stord";
    case "NSTORC":
      return "storc";
    default:
      return null;
  }
}

function lowerCstStringLiteral(raw: string): string {
  if (raw.length >= 2) {
    const q = raw[0];
    if ((q === "'" || q === '"') && raw[raw.length - 1] === q) {
      const inner = raw.slice(1, -1);
      return inner.split(q + q).join(q);
    }
  }
  return raw;
}

function lowerCstBinaryOp(
  node: SyntaxNode,
): "+" | "-" | "*" | "/" | "^" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" {
  for (const ch of node.children) {
    if (ch.type === "LOGICAL_OR") return "||";
    if (ch.type === "LOGICAL_AND") return "&&";
    if (ch.type === "POWER_OP") return "^";
    if (ch.type === "CONCAT_OP") return "+";
    if (ch.type === "EQUALITY_OP") {
      const t = ch.text.trim().toLowerCase();
      return t === "==" || t === ".eq." ? "==" : "!=";
    }
    if (ch.type === "RELATIONAL_OP") {
      const t = ch.text.trim().toLowerCase();
      if (t === "<" || t === ".lt.") return "<";
      if (t === "<=" || t === ".le.") return "<=";
      if (t === ">" || t === ".gt.") return ">";
      return ">=";
    }
    if (ch.text === "+") return "+";
    if (ch.text === "-") return "-";
    if (ch.text === "*") return "*";
    if (ch.text === "/") return "/";
  }
  return "+";
}

function lowerCstExpr(node: SyntaxNode | null | undefined): FortranExpr {
  if (!node) return { kind: "number", value: 0 };

  switch (node.type) {
    case "Expression":
      return lowerCstExpr(node.namedChildren[0]);

    case "ArgumentItem": {
      const kw = node.namedChildren.find((c) => c.type === "KeywordArgument");
      if (kw) {
        return lowerCstExpr(
          kw.namedChildren.find((c) => c.type === "SubscriptItem") ?? kw.namedChildren[kw.namedChildren.length - 1],
        );
      }
      return lowerCstExpr(node.namedChildren[0]);
    }

    case "SubscriptItem": {
      const parts = splitCstAroundColons(node);
      return lowerCstExpr(parts[0]?.[0]);
    }

    case "PrimaryExpression":
      return lowerCstExpr(node.namedChildren[0]);

    case "BinaryExpression": {
      const leftNode = node.namedChildren[0];
      const rightNode = node.namedChildren[node.namedChildren.length - 1];
      return {
        kind: "binary",
        op: lowerCstBinaryOp(node),
        left: lowerCstExpr(leftNode),
        right: lowerCstExpr(rightNode),
      };
    }

    case "UnaryExpression": {
      const operand = lowerCstExpr(node.namedChildren[node.namedChildren.length - 1]);
      for (const ch of node.children) {
        if (ch.type === "LOGICAL_NOT" || ch.text === "!") {
          return { kind: "unary", op: "!", expr: operand };
        }
        if (ch.text === "-") {
          return { kind: "unary", op: "-", expr: operand };
        }
        if (ch.text === "+") {
          return operand;
        }
      }
      return operand;
    }

    case "StateRef": {
      const arrText = (node.children.find((c) => c.type === "STATE_ARRAY")?.text ?? "").trim().toUpperCase();
      const indexNode = node.namedChildren.find((c) => c.type === "Expression") ?? node.namedChildren[1];
      return {
        kind: "state",
        array: mapStateArrayName(arrText) ?? "storf",
        indexExpr: lowerCstExpr(indexNode),
      };
    }

    case "PortRef": {
      const nameNode = node.children.find((c) => c.type === "PORT_IDENTIFIER");
      if (nameNode) {
        const raw = nameNode.text.trim();
        return { kind: "port", portName: raw.startsWith("$") ? raw.slice(1) : raw };
      }
      const dimNode = node.children.find((c) => c.type === "DIM_DIRECTIVE");
      if (dimNode) {
        return { kind: "var", name: dimNode.text.trim() };
      }
      const raw = node.text.trim();
      return { kind: "port", portName: raw.startsWith("$") ? raw.slice(1) : raw };
    }

    case "ComponentRef": {
      let compact = "";
      for (let i = 0; i < node.text.length; i++) {
        const c = node.text.charCodeAt(i);
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13) compact += node.text[i]!;
      }
      return { kind: "var", name: compact };
    }

    case "ArrayOrCallRef": {
      const calleeNode =
        node.namedChildren.find((c) => c.type === "ComponentRef" || c.type === "IDENTIFIER") ?? node.namedChildren[0];
      let calleeName = "";
      if (calleeNode) {
        for (let i = 0; i < calleeNode.text.length; i++) {
          const c = calleeNode.text.charCodeAt(i);
          if (c !== 32 && c !== 9 && c !== 10 && c !== 13) calleeName += calleeNode.text[i]!;
        }
      } else {
        calleeName = "unknown";
      }
      const upper = calleeName.toUpperCase();
      const lower = calleeName.toLowerCase();
      const argsNode = node.namedChildren.find((c) => c.type === "ArgumentList");

      const stateArr = mapStateArrayName(upper);
      if (stateArr) {
        const firstArg = argsNode?.namedChildren.find((c) => c.type === "ArgumentItem");
        return {
          kind: "state",
          array: stateArr,
          indexExpr: lowerCstExpr(firstArg),
        };
      }

      if (FORTRAN_MATH_FUNCS.has(lower)) {
        return {
          kind: "math",
          func: lower,
          args: lowerCstArgumentListToExprs(argsNode),
        };
      }

      return {
        kind: "arrayAccess",
        name: calleeName,
        subscripts: lowerCstArgumentListToSubscripts(argsNode),
      };
    }

    case "ArrayConstructor": {
      const argsNode = node.namedChildren.find((c) => c.type === "ArgumentList");
      return {
        kind: "arrayConstructor",
        elements: lowerCstArgumentListToExprs(argsNode),
      };
    }

    case "SPECIAL_CONSTANT": {
      const upper = node.text.trim().toUpperCase();
      if (
        upper === "TIME" ||
        upper === "DELT" ||
        upper === "FIRSTSTEP" ||
        upper === "TIMEZERO" ||
        upper === "LASTSTEP"
      ) {
        return { kind: "special", name: upper };
      }
      return { kind: "var", name: node.text.trim() };
    }

    case "NUMBER":
      return { kind: "number", value: parseFortranNumberLiteral(node.text) };

    case "STRING":
      return { kind: "string", value: lowerCstStringLiteral(node.text) };

    case "BOOLEAN":
      return { kind: "boolean", value: node.text.trim().toUpperCase() === ".TRUE." };

    case "IDENTIFIER": {
      const raw = node.text.trim();
      const upper = raw.toUpperCase();
      if (
        upper === "TIME" ||
        upper === "DELT" ||
        upper === "FIRSTSTEP" ||
        upper === "TIMEZERO" ||
        upper === "LASTSTEP"
      ) {
        return { kind: "special", name: upper };
      }
      return { kind: "var", name: raw };
    }

    default:
      if (node.namedChildren.length > 0) {
        return lowerCstExpr(node.namedChildren[0]);
      }
      return { kind: "number", value: 0 };
  }
}

function lowerCstAssignment(node: SyntaxNode, norm: NormalizedFortran): FortranStmt | null {
  const line = getCstLine(node, norm);
  const targetWrapper = node.namedChildren.find((c) => c.type === "Target") ?? node.namedChildren[0];
  const targetInner =
    targetWrapper?.type === "Target" ? (targetWrapper.namedChildren[0] ?? targetWrapper) : targetWrapper;
  const valueNode =
    node.namedChildren.find((c) => c.type === "Expression") ?? node.namedChildren[node.namedChildren.length - 1];
  if (!targetInner || !valueNode) return null;

  const rhsExpr = lowerCstExpr(valueNode);

  if (targetInner.type === "PortRef") {
    const portRaw =
      targetInner.children.find((c) => c.type === "PORT_IDENTIFIER")?.text.trim() ?? targetInner.text.trim();
    const portName = portRaw.startsWith("$") ? portRaw.slice(1) : portRaw;
    return { kind: "assign", target: { type: "port", portName }, expr: rhsExpr, line };
  }

  if (targetInner.type === "StateRef") {
    const arrText = (targetInner.children.find((c) => c.type === "STATE_ARRAY")?.text ?? "").trim().toUpperCase();
    const indexNode = targetInner.namedChildren.find((c) => c.type === "Expression") ?? targetInner.namedChildren[1];
    return {
      kind: "assign",
      target: { type: "state", array: mapStateArrayName(arrText) ?? "storf", indexExpr: lowerCstExpr(indexNode) },
      expr: rhsExpr,
      line,
    };
  }

  if (targetInner.type === "ArrayOrCallRef") {
    const calleeNode =
      targetInner.namedChildren.find((c) => c.type === "ComponentRef" || c.type === "IDENTIFIER") ??
      targetInner.namedChildren[0];
    let calleeName = "";
    if (calleeNode) {
      for (let i = 0; i < calleeNode.text.length; i++) {
        const c = calleeNode.text.charCodeAt(i);
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13) calleeName += calleeNode.text[i]!;
      }
    } else {
      calleeName = "unknown";
    }
    const upper = calleeName.toUpperCase();
    const argsNode = targetInner.namedChildren.find((c) => c.type === "ArgumentList");

    const stateArr = mapStateArrayName(upper);
    if (stateArr) {
      const firstArg = argsNode?.namedChildren.find((c) => c.type === "ArgumentItem");
      return {
        kind: "assign",
        target: { type: "state", array: stateArr, indexExpr: lowerCstExpr(firstArg) },
        expr: rhsExpr,
        line,
      };
    }

    return {
      kind: "assign",
      target: {
        type: "array",
        name: calleeName,
        subscripts: lowerCstArgumentListToSubscripts(argsNode),
      },
      expr: rhsExpr,
      line,
    };
  }

  if (targetInner.type === "ComponentRef") {
    let compact = "";
    for (let i = 0; i < targetInner.text.length; i++) {
      const c = targetInner.text.charCodeAt(i);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) compact += targetInner.text[i]!;
    }
    return { kind: "assign", target: { type: "var", name: compact }, expr: rhsExpr, line };
  }

  const name = targetInner.text.trim();
  const upper = name.toUpperCase();
  const ptrArray = mapStatePointerName(upper);
  if (ptrArray) {
    if (
      rhsExpr.kind === "binary" &&
      rhsExpr.op === "+" &&
      rhsExpr.left.kind === "var" &&
      rhsExpr.left.name.toUpperCase() === upper
    ) {
      const deltaExpr = rhsExpr.right;
      const delta = deltaExpr.kind === "number" ? Math.trunc(deltaExpr.value) : 1;
      return { kind: "stateAdvance", array: ptrArray, delta, deltaExpr, line };
    }
    if (
      rhsExpr.kind === "binary" &&
      rhsExpr.op === "-" &&
      rhsExpr.left.kind === "var" &&
      rhsExpr.left.name.toUpperCase() === upper
    ) {
      const deltaExpr: FortranExpr = { kind: "unary", op: "-", expr: rhsExpr.right };
      const delta = rhsExpr.right.kind === "number" ? -Math.trunc(rhsExpr.right.value) : -1;
      return { kind: "stateAdvance", array: ptrArray, delta, deltaExpr, line };
    }
  }

  return { kind: "assign", target: { type: "var", name }, expr: rhsExpr, line };
}

function lowerCstStatementNodes(
  nodes: readonly SyntaxNode[],
  norm: NormalizedFortran,
  parseSubprogramsAsNodes: boolean,
): FortranStmt[] {
  const out: FortranStmt[] = [];
  for (const n of nodes) {
    lowerCstNodeInto(n, norm, parseSubprogramsAsNodes, out);
  }
  return out;
}

function lowerCstSubprogramUnit(
  unitNode: SyntaxNode,
  norm: NormalizedFortran,
  parseSubprogramsAsNodes: boolean,
  out: FortranStmt[],
): void {
  const line = getCstLine(unitNode, norm);
  const stmtChildren: SyntaxNode[] = [];
  const containedChildren: SyntaxNode[] = [];
  let sawContains = false;
  for (const c of unitNode.children) {
    if (c.type === "CONTAINS_KEYWORD") {
      sawContains = true;
      continue;
    }
    if (
      sawContains &&
      (c.type === "SubroutineDeclaration" || c.type === "FunctionDeclaration" || c.type === "SeparateModuleSubprogram")
    ) {
      containedChildren.push(c);
    } else if (c.type === "Statement") {
      stmtChildren.push(c);
    }
  }

  if (
    parseSubprogramsAsNodes &&
    (unitNode.type === "SubroutineDeclaration" || unitNode.type === "FunctionDeclaration")
  ) {
    const name = extractUnitNameNode(unitNode)?.text.trim() ?? "anonymous";
    const paramList = unitNode.namedChildren.find((c) => c.type === "ParameterList");
    const params: string[] = [];
    if (paramList) {
      for (const p of paramList.namedChildren) {
        if (p.type === "IDENTIFIER") params.push(p.text.trim());
      }
    }
    const body = lowerCstStatementNodes(stmtChildren, norm, parseSubprogramsAsNodes);
    for (const sub of containedChildren) {
      lowerCstSubprogramUnit(sub, norm, parseSubprogramsAsNodes, body);
    }
    if (unitNode.type === "SubroutineDeclaration") {
      out.push({ kind: "subroutine", name, params, body, line });
    } else {
      const returnVar = extractResultVarNode(unitNode)?.text.trim();
      out.push({ kind: "function", name, params, returnVar, body, line });
    }
    return;
  }

  for (const s of stmtChildren) {
    lowerCstNodeInto(s, norm, parseSubprogramsAsNodes, out);
  }
  for (const sub of containedChildren) {
    lowerCstSubprogramUnit(sub, norm, parseSubprogramsAsNodes, out);
  }
}

function lowerCstNodeInto(
  rawNode: SyntaxNode,
  norm: NormalizedFortran,
  parseSubprogramsAsNodes: boolean,
  out: FortranStmt[],
): void {
  const node = rawNode.type === "Statement" || rawNode.type === "ProgramUnit" ? unwrapStatementNode(rawNode) : rawNode;
  if (!node) return;
  const line = getCstLine(rawNode, norm);

  switch (node.type) {
    case "SubroutineDeclaration":
    case "FunctionDeclaration":
    case "ProgramDeclaration":
    case "ModuleDeclaration":
    case "SubmoduleDeclaration":
    case "SeparateModuleSubprogram":
      lowerCstSubprogramUnit(node, norm, parseSubprogramsAsNodes, out);
      return;

    case "AssignmentStatement": {
      const stmt = lowerCstAssignment(node, norm);
      if (stmt) out.push(stmt);
      return;
    }

    case "ParameterStatement": {
      const list = node.namedChildren.find((c) => c.type === "ParameterAssignmentList");
      if (list) {
        for (const pa of list.namedChildren) {
          if (pa.type !== "ParameterAssignment") continue;
          const name = pa.children.find((c) => c.type === "IDENTIFIER")?.text.trim();
          const valNode = pa.namedChildren.find((c) => c.type === "Expression");
          if (name && valNode) {
            out.push({
              kind: "assign",
              target: { type: "var", name },
              expr: lowerCstExpr(valNode),
              line: getCstLine(pa, norm),
            });
          }
        }
      }
      return;
    }

    case "BlockIfStatement": {
      const condNode = node.namedChildren.find((c) => c.type === "Expression");
      const condition = lowerCstExpr(condNode);
      const thenStmts: SyntaxNode[] = [];
      const elseIfClauses: SyntaxNode[] = [];
      let elseClause: SyntaxNode | null = null;
      for (const ch of node.children) {
        if (ch.type === "Statement") thenStmts.push(ch);
        else if (ch.type === "ElseIfClause") elseIfClauses.push(ch);
        else if (ch.type === "ElseClause") elseClause = ch;
      }
      const thenBody = lowerCstStatementNodes(thenStmts, norm, parseSubprogramsAsNodes);
      let elseBody: FortranStmt[] | undefined = elseClause
        ? lowerCstStatementNodes(
            elseClause.children.filter((c) => c.type === "Statement"),
            norm,
            parseSubprogramsAsNodes,
          )
        : undefined;

      for (let i = elseIfClauses.length - 1; i >= 0; i--) {
        const eic = elseIfClauses[i]!;
        const eicCond = lowerCstExpr(eic.namedChildren.find((c) => c.type === "Expression"));
        const eicThen = lowerCstStatementNodes(
          eic.children.filter((c) => c.type === "Statement"),
          norm,
          parseSubprogramsAsNodes,
        );
        elseBody = [
          {
            kind: "if",
            condition: eicCond,
            thenBody: eicThen,
            elseBody: elseBody && elseBody.length > 0 ? elseBody : undefined,
            line: getCstLine(eic, norm),
          },
        ];
      }

      out.push({
        kind: "if",
        condition,
        thenBody,
        elseBody: elseBody && elseBody.length > 0 ? elseBody : undefined,
        line,
      });
      return;
    }

    case "InlineIfStatement": {
      const condNode = node.namedChildren.find((c) => c.type === "Expression");
      const actionNode = node.namedChildren.find((c) => c.type === "InlineAction");
      const actionInner = actionNode?.type === "InlineAction" ? actionNode.namedChildren[0] : actionNode;
      const thenBody: FortranStmt[] = [];
      if (actionInner) {
        lowerCstNodeInto(actionInner, norm, parseSubprogramsAsNodes, thenBody);
      }
      out.push({
        kind: "if",
        condition: lowerCstExpr(condNode),
        thenBody,
        line,
      });
      return;
    }

    case "DoStatement":
    case "LabeledDoStatement": {
      const varNode = node.children.find((c) => c.type === "IDENTIFIER") ?? null;
      const exprs = node.namedChildren.filter((c) => c.type === "Expression");
      const body = lowerCstStatementNodes(
        node.children.filter((c) => c.type === "Statement"),
        norm,
        parseSubprogramsAsNodes,
      );
      if (varNode) {
        const loopVar = varNode.text.trim();
        const startExpr = lowerCstExpr(exprs[0]);
        const endExpr = lowerCstExpr(exprs[1]);
        const stepExpr = exprs[2] ? lowerCstExpr(exprs[2]) : undefined;
        out.push({ kind: "do", loopVar, startExpr, endExpr, stepExpr, body, line });
      } else {
        out.push({
          kind: "doWhile",
          condition: { kind: "boolean", value: true },
          body,
          line,
        });
      }
      return;
    }

    case "DoWhileStatement": {
      const condNode = node.namedChildren.find((c) => c.type === "Expression");
      const body = lowerCstStatementNodes(
        node.children.filter((c) => c.type === "Statement"),
        norm,
        parseSubprogramsAsNodes,
      );
      out.push({ kind: "doWhile", condition: lowerCstExpr(condNode), body, line });
      return;
    }

    case "DoConcurrentStatement": {
      const header = node.namedChildren.find((c) => c.type === "DoConcurrentHeader");
      const triplets = header?.namedChildren.filter((c) => c.type === "ForallTriplet") ?? [];
      const maskNode = header?.namedChildren.find((c) => c.type === "Expression");
      let body = lowerCstStatementNodes(
        node.children.filter((c) => c.type === "Statement"),
        norm,
        parseSubprogramsAsNodes,
      );
      if (maskNode) {
        body = [{ kind: "if", condition: lowerCstExpr(maskNode), thenBody: body, line }];
      }
      for (let i = triplets.length - 1; i >= 0; i--) {
        const t = triplets[i]!;
        const loopVar = t.children.find((c) => c.type === "IDENTIFIER")?.text.trim() ?? "i";
        const tExprs = t.namedChildren.filter((c) => c.type === "Expression");
        const startExpr = lowerCstExpr(tExprs[0]);
        const endExpr = lowerCstExpr(tExprs[1]);
        const stepExpr = tExprs[2] ? lowerCstExpr(tExprs[2]) : undefined;
        body = [{ kind: "do", loopVar, startExpr, endExpr, stepExpr, body, line }];
      }
      for (const s of body) out.push(s);
      return;
    }

    case "SelectCaseStatement": {
      const selector = lowerCstExpr(node.namedChildren.find((c) => c.type === "Expression"));
      const cases: FortranCaseBranch[] = [];
      let defaultBody: FortranStmt[] | undefined;

      for (const ch of node.children) {
        if (ch.type !== "CaseClause") continue;
        const caseLine = getCstLine(ch, norm);
        const branchBody = lowerCstStatementNodes(
          ch.children.filter((c) => c.type === "Statement"),
          norm,
          parseSubprogramsAsNodes,
        );
        if (ch.children.some((c) => c.type === "DEFAULT_KEYWORD")) {
          defaultBody = branchBody;
          cases.push({ values: [], isDefault: true, body: branchBody, line: caseLine });
        } else {
          const selList = ch.namedChildren.find((c) => c.type === "CaseSelectorList");
          const values: FortranCaseValue[] = [];
          if (selList) {
            for (const cs of selList.namedChildren) {
              if (cs.type !== "CaseSelector") continue;
              const parts = splitCstAroundColons(cs);
              if (parts.length >= 2) {
                values.push({
                  kind: "range",
                  lower: parts[0]?.[0] ? lowerCstExpr(parts[0][0]) : undefined,
                  upper: parts[1]?.[0] ? lowerCstExpr(parts[1][0]) : undefined,
                });
              } else {
                values.push({ kind: "value", expr: lowerCstExpr(parts[0]?.[0]) });
              }
            }
          }
          cases.push({ values, body: branchBody, line: caseLine });
        }
      }

      out.push({ kind: "selectCase", selector, cases, defaultBody, line });
      return;
    }

    case "BlockStatement": {
      const inner = lowerCstStatementNodes(
        node.children.filter((c) => c.type === "Statement"),
        norm,
        parseSubprogramsAsNodes,
      );
      for (const s of inner) out.push(s);
      return;
    }

    case "CallStatement": {
      const subNode = node.namedChildren.find((c) => c.type === "ComponentRef" || c.type === "IDENTIFIER");
      let subroutine = "unknown";
      if (subNode) {
        subroutine = "";
        for (let i = 0; i < subNode.text.length; i++) {
          const c = subNode.text.charCodeAt(i);
          if (c !== 32 && c !== 9 && c !== 10 && c !== 13) subroutine += subNode.text[i]!;
        }
      }
      const argsNode = node.namedChildren.find((c) => c.type === "ArgumentList");
      out.push({
        kind: "call",
        subroutine,
        args: lowerCstArgumentListToExprs(argsNode),
        line,
      });
      return;
    }

    case "AllocateStatement": {
      const argsNode = node.namedChildren.find((c) => c.type === "ArgumentList");
      const items: { name: string; dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] }[] = [];
      if (argsNode) {
        for (const argItem of argsNode.namedChildren) {
          if (argItem.type !== "ArgumentItem") continue;
          if (argItem.namedChildren.some((c) => c.type === "KeywordArgument")) continue;
          const subItem = argItem.namedChildren.find((c) => c.type === "SubscriptItem");
          const expr = subItem?.namedChildren.find((c) => c.type === "Expression");
          const prim = expr?.namedChildren.find((c) => c.type === "PrimaryExpression");
          const inner = prim?.namedChildren[0];
          if (inner?.type === "ArrayOrCallRef") {
            const arrName =
              (
                inner.namedChildren.find((c) => c.type === "ComponentRef" || c.type === "IDENTIFIER") ??
                inner.namedChildren[0]
              )?.text.trim() ?? "";
            const dimArgs = inner.namedChildren.find((c) => c.type === "ArgumentList");
            const subs = lowerCstArgumentListToSubscripts(dimArgs);
            const dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[] = [];
            for (const s of subs) {
              if (s.kind === "index") {
                dims.push({ upper: s.expr });
              } else {
                dims.push({ lower: s.start, upper: s.end ?? { kind: "number", value: 1 } });
              }
            }
            if (arrName) items.push({ name: arrName, dims });
          } else if (inner?.type === "IDENTIFIER") {
            items.push({ name: inner.text.trim(), dims: [] });
          }
        }
      }
      out.push({ kind: "allocate", items, line });
      return;
    }

    case "DeallocateStatement": {
      const argsNode = node.namedChildren.find((c) => c.type === "ArgumentList");
      const names: string[] = [];
      if (argsNode) {
        for (const argItem of argsNode.namedChildren) {
          if (argItem.type !== "ArgumentItem") continue;
          if (argItem.namedChildren.some((c) => c.type === "KeywordArgument")) continue;
          const idNode = argItem.descendantsOfType("IDENTIFIER")[0];
          if (idNode) names.push(idNode.text.trim());
        }
      }
      out.push({ kind: "deallocate", names, line });
      return;
    }

    case "ExitStatement":
      out.push({ kind: "exit", line });
      return;

    case "CycleStatement":
      out.push({ kind: "cycle", line });
      return;

    case "ReturnStatement":
      out.push({ kind: "return", line });
      return;

    case "ERROR": {
      for (const ch of node.children) {
        if (
          ch.type === "ProgramUnit" ||
          ch.type === "Statement" ||
          ch.type === "SubroutineDeclaration" ||
          ch.type === "FunctionDeclaration" ||
          ch.type === "ProgramDeclaration" ||
          ch.type === "ModuleDeclaration"
        ) {
          lowerCstNodeInto(ch, norm, parseSubprogramsAsNodes, out);
        }
      }
      return;
    }

    default:
      return;
  }
}

export function parseFortranScript(code: string): FortranStmt[] {
  const norm = normalizeFortranSource(code);
  const parser = getFortranWasmParser();
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;
  if (!root) return [];
  return lowerCstStatementNodes(root.children, norm, false);
}

/**
 * Parses Fortran source into a structured AST statement list, preserving
 * `SUBROUTINE` / `FUNCTION` blocks as first-class AST nodes alongside
 * `if`, `do`, `doWhile`, `selectCase`, `exit`, `cycle`, `return`, `call`, and `assign`.
 */
export function parseFortranAst(code: string): FortranStmt[] {
  const norm = normalizeFortranSource(code);
  const parser = getFortranWasmParser();
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;
  const stmts = root ? lowerCstStatementNodes(root.children, norm, true) : [];
  Object.defineProperty(stmts, "statements", {
    value: stmts,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(stmts, "body", {
    value: stmts,
    enumerable: false,
    configurable: true,
  });
  return stmts;
}

function collectCallsFromExpr(expr: FortranExpr, out: Set<string>, arrayNames: Set<string>): void {
  switch (expr.kind) {
    case "binary":
      collectCallsFromExpr(expr.left, out, arrayNames);
      collectCallsFromExpr(expr.right, out, arrayNames);
      break;
    case "unary":
      collectCallsFromExpr(expr.expr, out, arrayNames);
      break;
    case "math":
      for (const a of expr.args) collectCallsFromExpr(a, out, arrayNames);
      break;
    case "arrayConstructor":
      for (const e of expr.elements) collectCallsFromExpr(e, out, arrayNames);
      break;
    case "arrayAccess": {
      const u = expr.name.toUpperCase();
      if (!arrayNames.has(u)) {
        out.add(u);
      }
      for (const s of expr.subscripts) {
        if (s.kind === "index") collectCallsFromExpr(s.expr, out, arrayNames);
        else {
          if (s.start) collectCallsFromExpr(s.start, out, arrayNames);
          if (s.end) collectCallsFromExpr(s.end, out, arrayNames);
          if (s.stride) collectCallsFromExpr(s.stride, out, arrayNames);
        }
      }
      break;
    }
    default:
      break;
  }
}

function collectCallsFromStmts(stmts: FortranStmt[], out: Set<string>, arrayNames: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "call") {
      out.add(s.subroutine.toUpperCase());
      for (const a of s.args) collectCallsFromExpr(a, out, arrayNames);
    } else if (s.kind === "assign") {
      collectCallsFromExpr(s.expr, out, arrayNames);
    } else if (s.kind === "if") {
      collectCallsFromExpr(s.condition, out, arrayNames);
      collectCallsFromStmts(s.thenBody, out, arrayNames);
      if (s.elseBody) collectCallsFromStmts(s.elseBody, out, arrayNames);
    } else if (s.kind === "do") {
      collectCallsFromExpr(s.startExpr, out, arrayNames);
      collectCallsFromExpr(s.endExpr, out, arrayNames);
      if (s.stepExpr) collectCallsFromExpr(s.stepExpr, out, arrayNames);
      collectCallsFromStmts(s.body, out, arrayNames);
    } else if (s.kind === "doWhile") {
      collectCallsFromExpr(s.condition, out, arrayNames);
      collectCallsFromStmts(s.body, out, arrayNames);
    } else if (s.kind === "selectCase") {
      collectCallsFromExpr(s.selector, out, arrayNames);
      for (const c of s.cases) {
        collectCallsFromStmts(c.body, out, arrayNames);
      }
      if (s.defaultBody) collectCallsFromStmts(s.defaultBody, out, arrayNames);
    } else if (s.kind === "subroutine" || s.kind === "function") {
      collectCallsFromStmts(s.body, out, arrayNames);
    }
  }
}

/**
 * Parses a Fortran file containing one or more `MODULE`, `PROGRAM`, `SUBROUTINE`, or `FUNCTION`
 * units (including `CONTAINS` subprograms) into a structured `FortranModuleAst` with call graph
 * using the unified WASM GLR CST.
 */
export function parseFortranModule(source: string): FortranModuleAst {
  const norm = normalizeFortranSource(source);
  const parser = getFortranWasmParser();
  const tree = parser.parse(norm.code);
  const root = tree?.rootNode as SyntaxNode | undefined;

  const units = new Map<string, FortranUnitAst>();
  const moduleConstants: Record<string, number> = {};
  const callGraph = new Map<string, string[]>();
  const lineCount = Math.max(1, norm.lineStarts.length);

  if (!root) {
    const sig = extractSignatureFromUnitCst(null, [], moduleConstants, norm);
    const unit: FortranUnitAst = {
      name: sig.name,
      kind: sig.kind,
      returnVar: sig.returnVar,
      signature: sig,
      stmts: [],
      calledRoutines: [],
      usedModules: sig.usedModules ?? [],
      startLine: 1,
      endLine: lineCount,
    };
    units.set(unit.name.toUpperCase(), unit);
    callGraph.set(unit.name.toUpperCase(), []);
    return { units, moduleConstants, entryUnit: unit, callGraph };
  }

  let entryUnit: FortranUnitAst | undefined;
  let hasModuleWrapper = false;
  const topLevelStmtNodes: SyntaxNode[] = [];
  const moduleOnlyNodes: SyntaxNode[] = [];

  const registerSubprogramOrProgram = (unitNode: SyntaxNode, inheritedConsts: Record<string, number>): void => {
    const directStmts = unitNode.children.filter((c) => c.type === "Statement");
    const sig = extractSignatureFromUnitCst(unitNode, directStmts, inheritedConsts, norm);
    const stmts = lowerCstStatementNodes(directStmts, norm, false);
    const arrayNames = new Set(Object.keys(sig.arrays).map((k) => k.toUpperCase()));
    const calledSet = new Set<string>();
    collectCallsFromStmts(stmts, calledSet, arrayNames);

    const kind: FortranUnitAst["kind"] =
      unitNode.type === "FunctionDeclaration"
        ? "function"
        : unitNode.type === "ProgramDeclaration"
          ? "program"
          : "subroutine";

    const unit: FortranUnitAst = {
      name: sig.name,
      kind,
      returnVar: sig.returnVar,
      signature: sig,
      stmts,
      calledRoutines: Array.from(calledSet),
      usedModules: sig.usedModules ?? [],
      startLine: getCstLine(unitNode, norm),
      endLine: getCstEndLine(unitNode, norm),
    };
    units.set(unit.name.toUpperCase(), unit);
    callGraph.set(unit.name.toUpperCase(), unit.calledRoutines);

    if (unit.kind === "program" || !entryUnit) {
      entryUnit = unit;
    }

    // Register internal CONTAINS subprograms if present
    let sawContains = false;
    for (const ch of unitNode.children) {
      if (ch.type === "CONTAINS_KEYWORD") {
        sawContains = true;
        continue;
      }
      if (sawContains && (ch.type === "SubroutineDeclaration" || ch.type === "FunctionDeclaration")) {
        registerSubprogramOrProgram(ch, sig.constants);
      }
    }
  };

  const visitTopLevelNode = (ch: SyntaxNode): void => {
    const inner = ch.type === "ProgramUnit" ? unwrapStatementNode(ch) : ch;
    if (!inner) return;

    if (inner.type === "ModuleDeclaration" || inner.type === "SubmoduleDeclaration") {
      hasModuleWrapper = true;
      moduleOnlyNodes.push(inner);
      const specStmts = inner.children.filter((c) => c.type === "Statement");
      const modSig = extractSignatureFromUnitCst(inner, specStmts, moduleConstants, norm);
      Object.assign(moduleConstants, modSig.constants);

      let sawContains = false;
      for (const mc of inner.children) {
        if (mc.type === "CONTAINS_KEYWORD") {
          sawContains = true;
          continue;
        }
        if (
          sawContains &&
          (mc.type === "SubroutineDeclaration" ||
            mc.type === "FunctionDeclaration" ||
            mc.type === "SeparateModuleSubprogram")
        ) {
          registerSubprogramOrProgram(mc, moduleConstants);
        }
      }
      return;
    }

    if (
      inner.type === "ProgramDeclaration" ||
      inner.type === "SubroutineDeclaration" ||
      inner.type === "FunctionDeclaration"
    ) {
      registerSubprogramOrProgram(inner, moduleConstants);
      return;
    }

    if (ch.type === "Statement") {
      topLevelStmtNodes.push(ch);
      return;
    }

    if (ch.type === "ERROR") {
      for (const ec of ch.children) {
        if (
          ec.type === "ProgramUnit" ||
          ec.type === "Statement" ||
          ec.type === "SubroutineDeclaration" ||
          ec.type === "FunctionDeclaration" ||
          ec.type === "ProgramDeclaration" ||
          ec.type === "ModuleDeclaration"
        ) {
          visitTopLevelNode(ec);
        }
      }
    }
  };

  for (const ch of root.children) {
    visitTopLevelNode(ch);
  }

  // Handle top-level script statements outside any SUBROUTINE/FUNCTION/PROGRAM/MODULE
  if (!hasModuleWrapper && topLevelStmtNodes.length > 0) {
    const topLevelStmts = lowerCstStatementNodes(topLevelStmtNodes, norm, false);
    if (topLevelStmts.length > 0 || units.size === 0) {
      const sig = extractSignatureFromUnitCst(null, topLevelStmtNodes, moduleConstants, norm);
      const arrayNames = new Set(Object.keys(sig.arrays).map((k) => k.toUpperCase()));
      const calledSet = new Set<string>();
      collectCallsFromStmts(topLevelStmts, calledSet, arrayNames);
      const scriptUnit: FortranUnitAst = {
        name: "main",
        kind: "script",
        signature: { ...sig, name: "main", kind: "script" },
        stmts: topLevelStmts,
        calledRoutines: Array.from(calledSet),
        usedModules: sig.usedModules ?? [],
        startLine: 1,
        endLine: lineCount,
      };
      units.set("MAIN", scriptUnit);
      callGraph.set("MAIN", scriptUnit.calledRoutines);
      entryUnit = scriptUnit;
    }
  }

  // Fallback if only module header(s) without CONTAINS or empty/malformed source
  if (units.size === 0) {
    if (moduleOnlyNodes.length > 0) {
      const modNode = moduleOnlyNodes[0]!;
      const specStmts = modNode.children.filter((c) => c.type === "Statement");
      const sig = extractSignatureFromUnitCst(modNode, specStmts, moduleConstants, norm);
      const modUnit: FortranUnitAst = {
        name: sig.name,
        kind: "module",
        returnVar: sig.returnVar,
        signature: sig,
        stmts: [],
        calledRoutines: [],
        usedModules: sig.usedModules ?? [],
        startLine: getCstLine(modNode, norm),
        endLine: getCstEndLine(modNode, norm),
      };
      units.set(modUnit.name.toUpperCase(), modUnit);
      callGraph.set(modUnit.name.toUpperCase(), []);
      entryUnit = modUnit;
    } else {
      const sig = extractSignatureFromUnitCst(null, topLevelStmtNodes, moduleConstants, norm);
      const unit: FortranUnitAst = {
        name: sig.name,
        kind: sig.kind,
        returnVar: sig.returnVar,
        signature: sig,
        stmts: [],
        calledRoutines: [],
        usedModules: sig.usedModules ?? [],
        startLine: 1,
        endLine: lineCount,
      };
      units.set(unit.name.toUpperCase(), unit);
      callGraph.set(unit.name.toUpperCase(), []);
      entryUnit = unit;
    }
  }

  // If no explicit PROGRAM or top-level script, prefer a subroutine that calls other subroutines in the module
  if (entryUnit && entryUnit.kind !== "program" && entryUnit.kind !== "script" && units.size > 1) {
    for (const u of units.values()) {
      if (u.kind === "subroutine" && u.calledRoutines.some((c) => units.has(c))) {
        entryUnit = u;
        break;
      }
    }
  }

  return {
    units,
    moduleConstants,
    entryUnit: entryUnit!,
    callGraph,
  };
}
