// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Workspace Indexing for ANSI C / C99 / C11 source and header files.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import { CAstParser, parseCScript, tokenizeC, type CExpr, type CInitItem, type CStmt } from "./ast.js";

interface CTypeBounds {
  typeMin?: number | undefined;
  typeMax?: number | undefined;
  isSigned: boolean;
  isFloat: boolean;
}

function computeLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function lineByteSpan(
  source: string,
  lineOffsets: number[],
  line: number | undefined,
): { startOffset: number; endOffset: number } {
  if (line === undefined || line < 1 || line > lineOffsets.length) {
    return { startOffset: 0, endOffset: 0 };
  }
  const startOffset = lineOffsets[line - 1] ?? 0;
  let endOffset = line < lineOffsets.length ? lineOffsets[line]! - 1 : source.length;
  if (endOffset > startOffset && source.charCodeAt(endOffset - 1) === 13) {
    endOffset--;
  }
  return { startOffset, endOffset: Math.max(startOffset, endOffset) };
}

function scanDbcLineHints(source: string): Map<number, string> {
  const hints = new Map<number, string>();
  const len = source.length;
  let line = 1;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "\n") {
          line++;
          i++;
          break;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const start = i + 2;
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      const commentText = source.slice(start, i);
      const m = /@dbc\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(commentText);
      if (m?.[1]) hints.set(line, m[1]);
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      let segStart = i + 2;
      let segLine = line;
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          const seg = source.slice(segStart, i);
          const m = /@dbc\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(seg);
          if (m?.[1]) hints.set(segLine, m[1]);
          i += 2;
          break;
        }
        if (source[i] === "\n") {
          const seg = source.slice(segStart, i);
          const m = /@dbc\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(seg);
          if (m?.[1]) hints.set(segLine, m[1]);
          line++;
          segLine = line;
          segStart = i + 1;
        }
        i++;
      }
      continue;
    }
    i++;
  }

  return hints;
}

function inferCTypeBounds(rawType: string, isPointer?: boolean): CTypeBounds {
  if (isPointer) {
    return { isSigned: false, isFloat: false };
  }
  const normalized = rawType
    .replace(/\b(?:const|volatile|static|extern|register|restrict|auto|inline|_Atomic)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  switch (normalized) {
    case "uint8_t":
    case "uint8":
    case "unsigned char":
      return { typeMin: 0, typeMax: 255, isSigned: false, isFloat: false };
    case "int8_t":
    case "int8":
    case "signed char":
    case "char":
      return { typeMin: -128, typeMax: 127, isSigned: true, isFloat: false };
    case "uint16_t":
    case "uint16":
    case "unsigned short":
    case "unsigned short int":
      return { typeMin: 0, typeMax: 65535, isSigned: false, isFloat: false };
    case "int16_t":
    case "int16":
    case "short":
    case "short int":
    case "signed short":
    case "signed short int":
      return { typeMin: -32768, typeMax: 32767, isSigned: true, isFloat: false };
    case "uint32_t":
    case "uint32":
    case "unsigned int":
    case "unsigned":
    case "unsigned long":
    case "unsigned long int":
      return { typeMin: 0, typeMax: 4294967295, isSigned: false, isFloat: false };
    case "int32_t":
    case "int32":
    case "int":
    case "signed":
    case "signed int":
    case "long":
    case "long int":
    case "signed long":
    case "signed long int":
      return { typeMin: -2147483648, typeMax: 2147483647, isSigned: true, isFloat: false };
    case "uint64_t":
    case "uint64":
    case "unsigned long long":
    case "unsigned long long int":
    case "size_t":
      return { typeMin: 0, typeMax: Number.MAX_SAFE_INTEGER, isSigned: false, isFloat: false };
    case "int64_t":
    case "int64":
    case "long long":
    case "long long int":
    case "signed long long":
    case "signed long long int":
      return { typeMin: Number.MIN_SAFE_INTEGER, typeMax: Number.MAX_SAFE_INTEGER, isSigned: true, isFloat: false };
    case "_Bool":
    case "bool":
    case "boolean":
      return { typeMin: 0, typeMax: 1, isSigned: false, isFloat: false };
    case "float":
    case "float32_t":
    case "float32":
      return { typeMin: -3.4028235e38, typeMax: 3.4028235e38, isSigned: true, isFloat: true };
    case "double":
    case "long double":
    case "float64_t":
    case "float64":
      return { typeMin: -Number.MAX_VALUE, typeMax: Number.MAX_VALUE, isSigned: true, isFloat: true };
    default:
      return { isSigned: true, isFloat: false };
  }
}

function extractArgVar(expr: CExpr | undefined): string | undefined {
  if (!expr) return undefined;
  if (expr.kind === "var") return expr.name;
  if (expr.kind === "addressof") return expr.varName || extractArgVar(expr.target);
  if (expr.kind === "cast") return extractArgVar(expr.expr);
  return undefined;
}

export function canIndexCDocument(uri: string, text = ""): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".c") || lower.endsWith(".h")) return true;
  if (
    text &&
    (/\b(?:void|int|uint8_t|int8_t|uint16_t|int16_t|uint32_t|int32_t|float|double)\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(
      text,
    ) ||
      /^\s*#\s*include\b/m.test(text))
  ) {
    return true;
  }
  return false;
}

export function indexCDocument(ctx: DslIndexFileContext): void {
  const { text } = ctx;
  let stmts: CStmt[];
  try {
    stmts = parseCScript(text);
  } catch {
    try {
      stmts = new CAstParser(tokenizeC(text)).parse();
    } catch {
      return;
    }
  }

  ctx.setParsedModel(stmts);

  const lineOffsets = computeLineOffsets(text);
  const lineHints = scanDbcLineHints(text);

  const emitRteCallIfMatching = (
    callee: string,
    args: readonly CExpr[],
    line: number | undefined,
    parentId: number | null,
    scopePrefix: string,
  ): void => {
    const rteMatch = /^Rte_(Read|Write)_(.+)$/.exec(callee);
    if (!rteMatch) return;
    const direction = rteMatch[1] === "Read" ? "read" : "write";
    const tail = rteMatch[2]!;
    const sep = tail.indexOf("_");
    const portName = sep > 0 && sep < tail.length - 1 ? tail.slice(0, sep) : tail;
    const elementName = sep > 0 && sep < tail.length - 1 ? tail.slice(sep + 1) : tail;

    let argVar: string | undefined;
    for (const arg of args) {
      argVar = extractArgVar(arg);
      if (argVar) break;
    }

    const linkTargets = Array.from(new Set([portName, elementName, ...(argVar ? [argVar] : [])]));
    const span = lineByteSpan(text, lineOffsets, line);
    ctx.addSymbol(
      callee,
      "RteCall",
      parentId,
      span.startOffset,
      span.endOffset,
      {
        direction,
        portName,
        elementName,
        ...(argVar ? { argVar } : {}),
        linkTargets,
        requiresCorrespondence: true,
        ...(line !== undefined ? { line } : {}),
        role: "rte_call",
      },
      {
        ruleName: "CallExpression",
        namePath: scopePrefix ? `${scopePrefix}.${callee}` : callee,
      },
    );
  };

  const walkInitItems = (items: readonly CInitItem[] | undefined, parentId: number | null, scopePrefix: string) => {
    if (!items) return;
    for (const item of items) {
      if (item.expr) walkExpr(item.expr, parentId, scopePrefix);
      if (item.nested) walkInitItems(item.nested, parentId, scopePrefix);
    }
  };

  const walkExpr = (expr: CExpr | undefined, parentId: number | null, scopePrefix: string): void => {
    if (!expr) return;
    switch (expr.kind) {
      case "call":
        emitRteCallIfMatching(expr.callee, expr.args, expr.line, parentId, scopePrefix);
        for (const a of expr.args) walkExpr(a, parentId, scopePrefix);
        break;
      case "indirectCall":
        walkExpr(expr.calleeExpr, parentId, scopePrefix);
        for (const a of expr.args) walkExpr(a, parentId, scopePrefix);
        break;
      case "math":
        for (const a of expr.args) walkExpr(a, parentId, scopePrefix);
        break;
      case "binary":
        walkExpr(expr.left, parentId, scopePrefix);
        walkExpr(expr.right, parentId, scopePrefix);
        break;
      case "unary":
      case "cast":
      case "deref":
        walkExpr(expr.expr, parentId, scopePrefix);
        break;
      case "update":
        walkExpr(expr.target, parentId, scopePrefix);
        break;
      case "ternary":
        walkExpr(expr.cond, parentId, scopePrefix);
        walkExpr(expr.thenExpr, parentId, scopePrefix);
        walkExpr(expr.elseExpr, parentId, scopePrefix);
        break;
      case "sizeof":
      case "alignof":
        walkExpr(expr.targetExpr, parentId, scopePrefix);
        break;
      case "addressof":
        walkExpr(expr.target, parentId, scopePrefix);
        break;
      case "member":
        walkExpr(expr.object, parentId, scopePrefix);
        break;
      case "subscript":
        walkExpr(expr.baseExpr, parentId, scopePrefix);
        walkExpr(expr.indexExpr, parentId, scopePrefix);
        break;
      case "assignExpr":
        walkExpr(expr.target, parentId, scopePrefix);
        walkExpr(expr.value, parentId, scopePrefix);
        break;
      case "comma":
        for (const e of expr.exprs) walkExpr(e, parentId, scopePrefix);
        break;
      case "compoundLiteral":
        walkInitItems(expr.initItems, parentId, scopePrefix);
        break;
      case "generic":
        walkExpr(expr.controlExpr, parentId, scopePrefix);
        for (const assoc of expr.associations) walkExpr(assoc.expr, parentId, scopePrefix);
        break;
      default:
        break;
    }
  };

  const walkStmt = (stmt: CStmt, parentId: number | null, scopePrefix: string): void => {
    switch (stmt.kind) {
      case "func": {
        const funcSpan = lineByteSpan(text, lineOffsets, stmt.line);
        const funcId = ctx.addSymbol(
          stmt.name,
          "Function",
          parentId,
          funcSpan.startOffset,
          funcSpan.endOffset,
          {
            cType: stmt.returnType,
            typeName: stmt.returnType,
            ...(stmt.line !== undefined ? { line: stmt.line } : {}),
            linkTargets: [stmt.name],
            role: "function",
          },
          {
            ruleName: "FunctionDefinition",
            namePath: scopePrefix ? `${scopePrefix}.${stmt.name}` : stmt.name,
          },
        );
        const funcScope = scopePrefix ? `${scopePrefix}.${stmt.name}` : stmt.name;
        for (const param of stmt.params) {
          if (!param.name) continue;
          const bounds = inferCTypeBounds(param.type, param.isPointer);
          ctx.addSymbol(
            param.name,
            "Variable",
            funcId,
            funcSpan.startOffset,
            funcSpan.endOffset,
            {
              cType: param.type,
              typeName: param.type,
              ...(bounds.typeMin !== undefined ? { typeMin: bounds.typeMin } : {}),
              ...(bounds.typeMax !== undefined ? { typeMax: bounds.typeMax } : {}),
              isSigned: bounds.isSigned,
              isFloat: bounds.isFloat,
              ...(stmt.line !== undefined ? { line: stmt.line } : {}),
              linkTargets: [param.name],
              role: "typed_variable",
            },
            {
              ruleName: "VariableDeclarator",
              namePath: `${funcScope}.${param.name}`,
            },
          );
        }
        for (const child of stmt.body) {
          walkStmt(child, funcId, funcScope);
        }
        break;
      }
      case "decl": {
        const declSpan = lineByteSpan(text, lineOffsets, stmt.line);
        const bounds = inferCTypeBounds(stmt.varType, stmt.isPointer);
        const hint = stmt.line !== undefined ? lineHints.get(stmt.line) : undefined;
        ctx.addSymbol(
          stmt.name,
          "Variable",
          parentId,
          declSpan.startOffset,
          declSpan.endOffset,
          {
            cType: stmt.varType,
            typeName: stmt.varType,
            ...(bounds.typeMin !== undefined ? { typeMin: bounds.typeMin } : {}),
            ...(bounds.typeMax !== undefined ? { typeMax: bounds.typeMax } : {}),
            isSigned: bounds.isSigned,
            isFloat: bounds.isFloat,
            ...(stmt.line !== undefined ? { line: stmt.line } : {}),
            linkTargets: [hint ?? stmt.name],
            role: "typed_variable",
          },
          {
            ruleName: "VariableDeclarator",
            namePath: scopePrefix ? `${scopePrefix}.${stmt.name}` : stmt.name,
          },
        );
        walkExpr(stmt.init, parentId, scopePrefix);
        walkExpr(stmt.vlaSizeExpr, parentId, scopePrefix);
        if (stmt.initElements) {
          for (const el of stmt.initElements) walkExpr(el, parentId, scopePrefix);
        }
        walkInitItems(stmt.initItems, parentId, scopePrefix);
        break;
      }
      case "call":
        emitRteCallIfMatching(stmt.callee, stmt.args, stmt.line, parentId, scopePrefix);
        for (const a of stmt.args) walkExpr(a, parentId, scopePrefix);
        break;
      case "expr":
        walkExpr(stmt.expr, parentId, scopePrefix);
        break;
      case "assign":
        if (stmt.target.type === "subscript") walkExpr(stmt.target.indexExpr, parentId, scopePrefix);
        else if (stmt.target.type === "member") walkExpr(stmt.target.object, parentId, scopePrefix);
        else if (stmt.target.type === "derefExpr") walkExpr(stmt.target.expr, parentId, scopePrefix);
        else if (stmt.target.type === "subscriptExpr") {
          walkExpr(stmt.target.base, parentId, scopePrefix);
          walkExpr(stmt.target.indexExpr, parentId, scopePrefix);
        }
        walkExpr(stmt.expr, parentId, scopePrefix);
        break;
      case "if":
        walkExpr(stmt.condition, parentId, scopePrefix);
        for (const s of stmt.thenBody) walkStmt(s, parentId, scopePrefix);
        if (stmt.elseBody) {
          for (const s of stmt.elseBody) walkStmt(s, parentId, scopePrefix);
        }
        break;
      case "while":
        walkExpr(stmt.condition, parentId, scopePrefix);
        for (const s of stmt.body) walkStmt(s, parentId, scopePrefix);
        break;
      case "doWhile":
        for (const s of stmt.body) walkStmt(s, parentId, scopePrefix);
        walkExpr(stmt.condition, parentId, scopePrefix);
        break;
      case "for":
        if (stmt.init) walkStmt(stmt.init, parentId, scopePrefix);
        walkExpr(stmt.condition, parentId, scopePrefix);
        if (stmt.step) walkStmt(stmt.step, parentId, scopePrefix);
        for (const s of stmt.body) walkStmt(s, parentId, scopePrefix);
        break;
      case "switch":
        walkExpr(stmt.expr, parentId, scopePrefix);
        for (const c of stmt.cases) {
          for (const v of c.values) walkExpr(v, parentId, scopePrefix);
          for (const s of c.body) walkStmt(s, parentId, scopePrefix);
        }
        break;
      case "block":
        for (const s of stmt.body) walkStmt(s, parentId, scopePrefix);
        break;
      case "return":
        walkExpr(stmt.expr, parentId, scopePrefix);
        break;
      case "staticAssert":
        walkExpr(stmt.condition, parentId, scopePrefix);
        break;
      case "enumDef":
        for (const ev of stmt.values) {
          if (ev.value && typeof ev.value === "object") {
            walkExpr(ev.value, parentId, scopePrefix);
          }
        }
        break;
      default:
        break;
    }
  };

  for (const stmt of stmts) {
    walkStmt(stmt, null, "");
  }
}
