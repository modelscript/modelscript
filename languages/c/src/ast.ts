// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Procedural C AST, Lexer, and WASM GLR CST Lowerer.
 *
 * Fast zero-allocation tokenization (`tokenizeC` / `CAstParser`) and WebAssembly GLR CST
 * lowering (`parseCScript`) for procedural C control blocks, C99/C11 routines,
 * simulation equations, S-functions, and filter routines.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "../src-gen/bindings.js";

export interface CFieldDef {
  type: string;
  name: string;
  isAnonymous?: boolean | undefined;
  isPointer?: boolean | undefined;
  pointerDepth?: number | undefined;
  arraySize?: number | undefined;
  arrayDims?: number[] | undefined;
  bitWidth?: number | undefined;
  isFunctionPointer?: boolean | undefined;
  alignOverride?: number | undefined;
  alignOverrideType?: string | undefined;
}

export interface CInitItem {
  field?: string | undefined;
  index?: number | undefined;
  expr?: CExpr | undefined;
  nested?: CInitItem[] | undefined;
}

export interface CStructDef {
  isUnion: boolean;
  name: string;
  fields: CFieldDef[];
}

export interface CTypedefDef {
  alias: string;
  targetType: string;
  isPointer?: boolean | undefined;
  pointerDepth?: number | undefined;
  isFunctionPointer?: boolean | undefined;
}

export interface CProgramTypeMetadata {
  structs: Map<string, CStructDef>;
  typedefs: Map<string, CTypedefDef>;
  enums: Map<string, number>;
}

const programTypeMetadataMap = new WeakMap<CStmt[], CProgramTypeMetadata>();

/**
 * Returns struct/union, typedef, and enum definitions collected when parsing `stmts`.
 */
export function getCProgramTypeMetadata(stmts: CStmt[]): CProgramTypeMetadata | undefined {
  return programTypeMetadataMap.get(stmts);
}

/**
 * Merges struct/union, typedef, and enum metadata from multiple translation-unit
 * AST arrays onto a combined AST array (used by multi-file workspace linking).
 */
export function mergeCProgramTypeMetadata(targetAst: CStmt[], sourceAsts: readonly CStmt[][]): void {
  const merged: CProgramTypeMetadata = {
    structs: new Map(),
    typedefs: new Map(),
    enums: new Map(),
  };
  for (const src of sourceAsts) {
    const meta = programTypeMetadataMap.get(src);
    if (!meta) continue;
    for (const [k, v] of meta.structs) merged.structs.set(k, v);
    for (const [k, v] of meta.typedefs) merged.typedefs.set(k, v);
    for (const [k, v] of meta.enums) merged.enums.set(k, v);
  }
  programTypeMetadataMap.set(targetAst, merged);
}

export interface CSwitchCase {
  values: CExpr[];
  isDefault?: boolean | undefined;
  body: CStmt[];
  hasBreak?: boolean | undefined;
  line?: number | undefined;
  col?: number | undefined;
}

export type CStmt =
  | {
      kind: "assign";
      target:
        | { type: "var"; name: string }
        | { type: "subscript"; arrayName: string; indexExpr: CExpr }
        | { type: "port"; portName: string }
        | { type: "deref"; pointerName: string }
        | { type: "member"; object: CExpr; field: string; isArrow: boolean }
        | { type: "derefExpr"; expr: CExpr }
        | { type: "subscriptExpr"; base: CExpr; indexExpr: CExpr };
      op: "=" | "+=" | "-=" | "*=" | "/=";
      expr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "decl";
      varType: string;
      name: string;
      isPointer?: boolean | undefined;
      pointerDepth?: number | undefined;
      isFunctionPointer?: boolean | undefined;
      isExtern?: boolean | undefined;
      arraySize?: number | undefined;
      arrayDims?: number[] | undefined;
      vlaSizeExpr?: CExpr | undefined;
      alignOverride?: number | undefined;
      alignOverrideType?: string | undefined;
      init?: CExpr | undefined;
      initElements?: CExpr[] | undefined;
      initItems?: CInitItem[] | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "if";
      condition: CExpr;
      thenBody: CStmt[];
      elseBody?: CStmt[] | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "switch";
      expr: CExpr;
      cases: CSwitchCase[];
      nestedCases?: { label: string; values: CExpr[]; isDefault: boolean }[] | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "while";
      condition: CExpr;
      body: CStmt[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "doWhile";
      condition: CExpr;
      body: CStmt[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "for";
      init?: CStmt | undefined;
      condition?: CExpr | undefined;
      step?: CStmt | undefined;
      body: CStmt[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "call";
      callee: string;
      args: CExpr[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "expr";
      expr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "return";
      expr?: CExpr | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "break";
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "continue";
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "label";
      name: string;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "goto";
      target: string;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "block";
      body: CStmt[];
      line: number;
      col?: number | undefined;
    }
  | {
      kind: "structDef";
      isUnion: boolean;
      name: string;
      fields: CFieldDef[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "enumDef";
      name?: string | undefined;
      values: { name: string; value?: number | CExpr | undefined }[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "typedef";
      alias: string;
      targetType: string;
      isPointer?: boolean | undefined;
      pointerDepth?: number | undefined;
      isFunctionPointer?: boolean | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "func";
      returnType: string;
      name: string;
      params: {
        type: string;
        name: string;
        isPointer?: boolean | undefined;
        pointerDepth?: number | undefined;
        isFunctionPointer?: boolean | undefined;
      }[];
      isVariadic?: boolean | undefined;
      returnsFnPtr?: boolean | undefined;
      body: CStmt[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "staticAssert";
      condition: CExpr;
      message?: string | undefined;
      line?: number | undefined;
      col?: number | undefined;
    };

export type CExpr =
  | { kind: "number"; value: number; raw?: string | undefined; line?: number | undefined; col?: number | undefined }
  | { kind: "string"; value: string; line?: number | undefined; col?: number | undefined }
  | {
      kind: "boolean";
      value: boolean;
      isNull?: boolean | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | { kind: "var"; name: string; line?: number | undefined; col?: number | undefined }
  | { kind: "port"; portName: string; line?: number | undefined; col?: number | undefined }
  | { kind: "special"; name: "TIME" | "DT" | "FIRST_STEP"; line?: number | undefined; col?: number | undefined }
  | {
      kind: "subscript";
      arrayName: string;
      baseExpr?: CExpr | undefined;
      indexExpr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "binary";
      op:
        | "+"
        | "-"
        | "*"
        | "/"
        | "%"
        | "=="
        | "!="
        | "<"
        | "<="
        | ">"
        | ">="
        | "&&"
        | "||"
        | "&"
        | "|"
        | "^"
        | "<<"
        | ">>";
      left: CExpr;
      right: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | { kind: "unary"; op: "!" | "-" | "~" | "+"; expr: CExpr; line?: number | undefined; col?: number | undefined }
  | {
      kind: "update";
      op: "++" | "--";
      prefix: boolean;
      target: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "ternary";
      cond: CExpr;
      thenExpr: CExpr;
      elseExpr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "cast";
      targetType: string;
      expr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "sizeof";
      targetType?: string | undefined;
      targetExpr?: CExpr | undefined;
      fallbackSize?: number | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "deref";
      expr: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "addressof";
      varName: string;
      target?: CExpr | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "member";
      object: CExpr;
      field: string;
      isArrow: boolean;
      line?: number | undefined;
      col?: number | undefined;
    }
  | { kind: "call"; callee: string; args: CExpr[]; line?: number | undefined; col?: number | undefined }
  | { kind: "indirectCall"; calleeExpr: CExpr; args: CExpr[]; line?: number | undefined; col?: number | undefined }
  | { kind: "math"; func: string; args: CExpr[]; line?: number | undefined; col?: number | undefined }
  | {
      kind: "compoundLiteral";
      targetType: string;
      initItems: CInitItem[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "assignExpr";
      target: CExpr;
      op: "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "&=" | "|=" | "^=" | "<<=" | ">>=";
      value: CExpr;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "comma";
      exprs: CExpr[];
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "alignof";
      targetType?: string | undefined;
      targetExpr?: CExpr | undefined;
      line?: number | undefined;
      col?: number | undefined;
    }
  | {
      kind: "generic";
      controlExpr: CExpr;
      associations: { typeName?: string | undefined; isDefault?: boolean | undefined; expr: CExpr }[];
      line?: number | undefined;
      col?: number | undefined;
    };

// =============================================================================
// Tokenizer
// =============================================================================

export type CTokenType =
  | "KEYWORD"
  | "TYPE"
  | "IDENT"
  | "PORT"
  | "NUMBER"
  | "STRING"
  | "OP"
  | "ASSIGN_OP"
  | "LPAREN"
  | "RPAREN"
  | "LBRACKET"
  | "RBRACKET"
  | "LBRACE"
  | "RBRACE"
  | "COMMA"
  | "SEMICOLON";

export interface CToken {
  type: CTokenType;
  value: string;
  line: number;
  col: number;
}

const C_KEYWORDS = new Set([
  "if",
  "else",
  "switch",
  "case",
  "default",
  "while",
  "do",
  "for",
  "goto",
  "return",
  "break",
  "continue",
  "sizeof",
  "typedef",
  "struct",
  "union",
  "enum",
  "const",
  "true",
  "false",
  "NULL",
]);

const C_TYPES = new Set([
  "void",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "signed",
  "unsigned",
  "bool",
  "size_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
  "float32_t",
  "float64_t",
  "real_T",
  "time_T",
]);

export const C_MATH_FUNCS = new Set([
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
  "sqrt",
  "fabs",
  "pow",
  "fmin",
  "fmax",
  "floor",
  "ceil",
]);

export function tokenizeC(text: string): CToken[] {
  const tokens: CToken[] = [];
  let i = 0;
  const n = text.length;
  let line = 1;
  let lineStart = 0;

  while (i < n) {
    const ch = text[i]!;

    // Newlines
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment //
    if (ch === "/" && i + 1 < n && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && i + 1 < n && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i += 2;
      continue;
    }

    const col = i - lineStart + 1;

    // Single-character delimiters
    if (ch === "(") {
      tokens.push({ type: "LPAREN", value: "(", line, col });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "RPAREN", value: ")", line, col });
      i++;
      continue;
    }
    if (ch === "[") {
      tokens.push({ type: "LBRACKET", value: "[", line, col });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ type: "RBRACKET", value: "]", line, col });
      i++;
      continue;
    }
    if (ch === "{") {
      tokens.push({ type: "LBRACE", value: "{", line, col });
      i++;
      continue;
    }
    if (ch === "}") {
      tokens.push({ type: "RBRACE", value: "}", line, col });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "COMMA", value: ",", line, col });
      i++;
      continue;
    }
    if (ch === ";") {
      tokens.push({ type: "SEMICOLON", value: ";", line, col });
      i++;
      continue;
    }

    // Port reference (e.g. $In, $Out, $u)
    if (ch === "$") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(text[j]!)) j++;
      tokens.push({ type: "PORT", value: text.slice(i + 1, j), line, col });
      i = j;
      continue;
    }

    // String literal "..."
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') {
        if (text[j] === "\\") j++;
        j++;
      }
      tokens.push({ type: "STRING", value: text.slice(i + 1, j), line, col });
      i = j + 1;
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(text[i + 1]!))) {
      let j = i;
      while (j < n) {
        if (/[0-9.fFlLuU]/.test(text[j]!)) {
          j++;
        } else if ((text[j] === "e" || text[j] === "E") && j + 1 < n) {
          j++;
          if (text[j] === "+" || text[j] === "-") j++;
        } else {
          break;
        }
      }
      tokens.push({ type: "NUMBER", value: text.slice(i, j), line, col });
      i = j;
      continue;
    }

    // Multi-character assignment operators (+=, -=, *=, /=, %=)
    if (/[+\-*/%]/.test(ch) && i + 1 < n && text[i + 1] === "=") {
      tokens.push({ type: "ASSIGN_OP", value: text.slice(i, i + 2), line, col });
      i += 2;
      continue;
    }

    // Multi-character equality / relational / logical / shift / inc-dec / arrow operators
    if (i + 1 < n) {
      const two = text.slice(i, i + 2);
      if (["==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "++", "--", "->"].includes(two)) {
        tokens.push({ type: "OP", value: two, line, col });
        i += 2;
        continue;
      }
    }

    // Assignment operator =
    if (ch === "=") {
      tokens.push({ type: "ASSIGN_OP", value: "=", line, col });
      i++;
      continue;
    }

    // Single-character operators (+, -, *, /, %, <, >, !, ~, &, |, ^, ?, :, .)
    if (/[+\-*/%<>!~&|^?:.]/.test(ch)) {
      tokens.push({ type: "OP", value: ch, line, col });
      i++;
      continue;
    }

    // Identifier / Keyword / Type
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(text[j]!)) j++;
      const val = text.slice(i, j);
      if (C_KEYWORDS.has(val)) {
        tokens.push({ type: "KEYWORD", value: val, line, col });
      } else if (C_TYPES.has(val)) {
        tokens.push({ type: "TYPE", value: val, line, col });
      } else {
        tokens.push({ type: "IDENT", value: val, line, col });
      }
      i = j;
      continue;
    }

    // Unknown character skip
    i++;
  }

  return tokens;
}

// =============================================================================
// Recursive Descent Parser
// =============================================================================

export class CAstParser {
  private tokens: CToken[];
  private pos = 0;

  constructor(tokens: CToken[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): CToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): CToken | undefined {
    return this.tokens[this.pos++];
  }

  private match(type: CTokenType, val?: string): boolean {
    const t = this.peek();
    if (!t) return false;
    if (t.type !== type) return false;
    if (val !== undefined && t.value !== val) return false;
    this.pos++;
    return true;
  }

  public parse(): CStmt[] {
    const stmts: CStmt[] = [];
    while (this.pos < this.tokens.length) {
      const s = this.parseStatement();
      if (s) stmts.push(s);
      else this.pos++;
    }
    return stmts;
  }

  private parseStatement(): CStmt | null {
    const t = this.peek();
    if (!t) return null;

    if (t.type === "SEMICOLON") {
      this.pos++;
      return null;
    }

    if (t.type === "KEYWORD") {
      if (t.value === "if") return this.parseIf();
      if (t.value === "switch") return this.parseSwitch();
      if (t.value === "while") return this.parseWhile();
      if (t.value === "for") return this.parseFor();
      if (t.value === "return") return this.parseReturn();
      if (t.value === "break") {
        this.pos++;
        this.match("SEMICOLON");
        return { kind: "break", line: t.line, col: t.col };
      }
      if (t.value === "continue") {
        this.pos++;
        this.match("SEMICOLON");
        return { kind: "continue", line: t.line, col: t.col };
      }
      if (
        t.value === "const" &&
        (this.peek(1)?.type === "TYPE" || (this.peek(1)?.type === "KEYWORD" && this.peek(1)?.value === "struct"))
      ) {
        this.pos++; // consume 'const' qualifier before type
        return this.parseDeclaration();
      }
      if (t.value === "struct" && this.peek(1)?.type === "IDENT") {
        // Skip struct type definitions `struct foo { ... };` cleanly; parse `struct foo *p = ...;` as declaration
        if (this.peek(2)?.type === "LBRACE") {
          this.pos += 3;
          let depth = 1;
          while (this.pos < this.tokens.length && depth > 0) {
            const cur = this.next()!;
            if (cur.type === "LBRACE") depth++;
            else if (cur.type === "RBRACE") depth--;
          }
          this.match("SEMICOLON");
          return null;
        }
        return this.parseDeclaration();
      }
    }

    if (t.type === "TYPE") {
      return this.parseDeclaration();
    }

    if (t.type === "LBRACE") {
      // Compound block
      const open = this.next()!;
      const inner: CStmt[] = [];
      while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACE") {
        const s = this.parseStatement();
        if (s) inner.push(s);
      }
      this.match("RBRACE");
      return { kind: "block", body: inner, line: open.line, col: open.col };
    }

    return this.parseAssignmentOrCall();
  }

  private parseIf(): CStmt {
    const kw = this.next()!; // consume 'if'
    this.match("LPAREN");
    const cond = this.parseExpression();
    this.match("RPAREN");

    const thenBody = this.parseBlockOrSingle();
    let elseBody: CStmt[] | undefined;

    if (this.peek()?.type === "KEYWORD" && this.peek()?.value === "else") {
      this.pos++; // consume 'else'
      elseBody = this.parseBlockOrSingle();
    }

    return {
      kind: "if",
      condition: cond,
      thenBody,
      elseBody,
      line: kw.line,
      col: kw.col,
    };
  }

  private parseSwitch(): CStmt {
    const kw = this.next()!; // consume 'switch'
    this.match("LPAREN");
    const expr = this.parseExpression();
    this.match("RPAREN");
    this.match("LBRACE");

    const cases: CSwitchCase[] = [];
    while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACE") {
      const tok = this.peek();
      if (!tok) break;

      if (tok.type === "KEYWORD" && (tok.value === "case" || tok.value === "default")) {
        const values: CExpr[] = [];
        let isDefault = false;
        const caseLine = tok.line;
        const caseCol = tok.col;

        // Collect consecutive `case X:` or `default:` labels sharing a body
        while (this.peek()?.type === "KEYWORD" && (this.peek()?.value === "case" || this.peek()?.value === "default")) {
          const labelTok = this.next()!;
          if (labelTok.value === "case") {
            values.push(this.parseExpression());
          } else {
            isDefault = true;
          }
          this.match("OP", ":");
        }

        const body: CStmt[] = [];
        let hasBreak = false;
        while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACE") {
          const nextTok = this.peek();
          if (nextTok?.type === "KEYWORD" && (nextTok.value === "case" || nextTok.value === "default")) {
            break;
          }
          const s = this.parseStatement();
          if (s) {
            if (s.kind === "break") {
              hasBreak = true;
            }
            body.push(s);
          } else {
            this.pos++;
          }
        }

        cases.push({
          values,
          isDefault,
          body,
          hasBreak,
          line: caseLine,
          col: caseCol,
        });
      } else {
        this.pos++;
      }
    }

    this.match("RBRACE");
    return {
      kind: "switch",
      expr,
      cases,
      line: kw.line,
      col: kw.col,
    };
  }

  private parseWhile(): CStmt {
    const kw = this.next()!; // consume 'while'
    this.match("LPAREN");
    const cond = this.parseExpression();
    this.match("RPAREN");
    const body = this.parseBlockOrSingle();
    return { kind: "while", condition: cond, body, line: kw.line, col: kw.col };
  }

  private parseFor(): CStmt {
    const kw = this.next()!; // consume 'for'
    this.match("LPAREN");
    const init = this.parseStatement();
    let cond: CExpr | undefined;
    if (this.peek()?.type !== "SEMICOLON") {
      cond = this.parseExpression();
    }
    this.match("SEMICOLON");
    let step: CStmt | undefined;
    if (this.peek()?.type !== "RPAREN") {
      step = this.parseAssignmentOrCall(false) ?? undefined;
    }
    this.match("RPAREN");
    const body = this.parseBlockOrSingle();
    return {
      kind: "for",
      init: init ?? undefined,
      condition: cond,
      step: step ?? undefined,
      body,
      line: kw.line,
      col: kw.col,
    };
  }

  private parseReturn(): CStmt {
    const kw = this.next()!; // consume 'return'
    let expr: CExpr | undefined;
    if (this.peek()?.type !== "SEMICOLON") {
      expr = this.parseExpression();
    }
    this.match("SEMICOLON");
    return { kind: "return", expr, line: kw.line, col: kw.col };
  }

  private parseBlockOrSingle(): CStmt[] {
    if (this.peek()?.type === "LBRACE") {
      this.pos++;
      const stmts: CStmt[] = [];
      while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACE") {
        const s = this.parseStatement();
        if (s) stmts.push(s);
      }
      this.match("RBRACE");
      return stmts;
    }
    const single = this.parseStatement();
    return single ? [single] : [];
  }

  private parseDeclaration(): CStmt | null {
    const typeToken = this.next()!;
    let varType = typeToken.value;
    if (typeToken.type === "KEYWORD" && typeToken.value === "struct" && this.peek()?.type === "IDENT") {
      varType += ` ${this.next()!.value}`;
    } else {
      // Consume multi-word C type specifiers (e.g., `unsigned int`, `long double`)
      while (this.peek()?.type === "TYPE") {
        varType += ` ${this.next()!.value}`;
      }
    }

    let pointerDepth = 0;
    while (this.peek()?.type === "OP" && this.peek()?.value === "*") {
      this.pos++; // Pointer specifier
      pointerDepth++;
    }
    const isPointer = pointerDepth > 0;
    const nameToken = this.match("IDENT")
      ? this.tokens[this.pos - 1]!
      : { value: "var", line: typeToken.line, col: typeToken.col };

    // Function declaration or definition: Type name(params) { ... }
    if (this.peek()?.type === "LPAREN") {
      this.pos++; // consume '('
      const params: {
        type: string;
        name: string;
        isPointer?: boolean | undefined;
        pointerDepth?: number | undefined;
      }[] = [];
      while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
        if (this.peek()?.type === "KEYWORD" && this.peek()?.value === "const") {
          this.pos++;
        }
        let pType = "double";
        if (this.peek()?.type === "KEYWORD" && this.peek()?.value === "struct" && this.peek(1)?.type === "IDENT") {
          pType = `${this.next()!.value} ${this.next()!.value}`;
        } else if (this.peek()?.type === "TYPE" || this.peek()?.type === "IDENT") {
          pType = this.next()!.value;
          while (this.peek()?.type === "TYPE") {
            pType += ` ${this.next()!.value}`;
          }
        }
        let paramPtrDepth = 0;
        while (this.peek()?.type === "OP" && this.peek()?.value === "*") {
          this.pos++;
          paramPtrDepth++;
        }
        if (this.peek()?.type === "IDENT") {
          const pName = this.next()!.value;
          params.push({
            type: pType,
            name: pName,
            ...(paramPtrDepth > 0 ? { isPointer: true, pointerDepth: paramPtrDepth } : {}),
          });
        }
        if (this.peek()?.type === "COMMA") {
          this.pos++;
        } else {
          break;
        }
      }
      this.match("RPAREN");
      if (this.peek()?.type === "SEMICOLON") {
        this.pos++;
        return null;
      }
      const body = this.parseBlockOrSingle();
      return {
        kind: "func",
        returnType: varType,
        name: nameToken.value,
        params,
        body,
        line: typeToken.line,
        col: typeToken.col,
      };
    }

    // Optional array dimension: Type arr[N]
    let arraySize: number | undefined;
    if (this.peek()?.type === "LBRACKET") {
      this.pos++;
      if (this.peek()?.type !== "RBRACKET") {
        const sizeExpr = this.parseExpression();
        if (sizeExpr.kind === "number") {
          arraySize = Math.max(0, Math.trunc(sizeExpr.value));
        }
      }
      this.match("RBRACKET");
    }

    let init: CExpr | undefined;
    let initElements: CExpr[] | undefined;
    if (this.peek()?.type === "ASSIGN_OP" && this.peek()?.value === "=") {
      this.pos++;
      if (this.peek()?.type === "LBRACE") {
        this.pos++;
        initElements = [];
        while (this.pos < this.tokens.length && this.peek()?.type !== "RBRACE") {
          initElements.push(this.parseExpression());
          if (this.peek()?.type === "COMMA") this.pos++;
        }
        this.match("RBRACE");
        if (arraySize === undefined) {
          arraySize = initElements.length;
        }
      } else {
        init = this.parseExpression();
      }
    }
    this.match("SEMICOLON");
    return {
      kind: "decl",
      varType,
      name: nameToken.value,
      ...(isPointer ? { isPointer: true, pointerDepth } : {}),
      ...(arraySize !== undefined ? { arraySize } : {}),
      init,
      ...(initElements !== undefined ? { initElements } : {}),
      line: nameToken.line,
      col: nameToken.col,
    };
  }

  private parseAssignmentOrCall(consumeSemicolon = true): CStmt | null {
    const t = this.peek();
    if (!t) return null;

    // Pointer dereference assignment: *p = expr;
    if (t.type === "OP" && t.value === "*" && this.peek(1)?.type === "IDENT") {
      const starTok = this.next()!;
      const ptrName = this.next()!.value;
      if (this.peek()?.type === "ASSIGN_OP") {
        const op = this.next()!.value as "=" | "+=" | "-=" | "*=" | "/=";
        const expr = this.parseExpression();
        if (consumeSemicolon) this.match("SEMICOLON");
        return {
          kind: "assign",
          target: { type: "deref", pointerName: ptrName },
          op,
          expr,
          line: starTok.line,
          col: starTok.col,
        };
      }
    }

    // Prefix ++var or --var
    if (t.type === "OP" && (t.value === "++" || t.value === "--")) {
      const opTok = this.next()!;
      if (this.peek()?.type === "IDENT") {
        const name = this.next()!.value;
        if (consumeSemicolon) this.match("SEMICOLON");
        return {
          kind: "assign",
          target: { type: "var", name },
          op: opTok.value === "++" ? "+=" : "-=",
          expr: { kind: "number", value: 1, line: opTok.line, col: opTok.col },
          line: opTok.line,
          col: opTok.col,
        };
      }
    }

    // Port assignment $Port = expr;
    if (t.type === "PORT") {
      const portTok = this.next()!;
      const portName = portTok.value;
      if (this.peek()?.type === "ASSIGN_OP") {
        const op = this.next()!.value as "=" | "+=" | "-=" | "*=" | "/=";
        const expr = this.parseExpression();
        if (consumeSemicolon) this.match("SEMICOLON");
        return {
          kind: "assign",
          target: { type: "port", portName },
          op,
          expr,
          line: portTok.line,
          col: portTok.col,
        };
      }
    }

    if (t.type === "IDENT") {
      const idTok = this.next()!;
      const name = idTok.value;

      // Postfix var++ or var--
      if (this.peek()?.type === "OP" && (this.peek()?.value === "++" || this.peek()?.value === "--")) {
        const opTok = this.next()!;
        if (consumeSemicolon) this.match("SEMICOLON");
        return {
          kind: "assign",
          target: { type: "var", name },
          op: opTok.value === "++" ? "+=" : "-=",
          expr: { kind: "number", value: 1, line: opTok.line, col: opTok.col },
          line: idTok.line,
          col: idTok.col,
        };
      }

      // Function call statement: callee(args);
      if (this.peek()?.type === "LPAREN") {
        this.pos++;
        const args: CExpr[] = [];
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          args.push(this.parseExpression());
          if (this.peek()?.type === "COMMA") this.pos++;
        }
        this.match("RPAREN");
        if (consumeSemicolon) this.match("SEMICOLON");
        return { kind: "call", callee: name, args, line: idTok.line, col: idTok.col };
      }

      // Array subscript assignment: arr[idx] = expr;
      if (this.peek()?.type === "LBRACKET") {
        this.pos++;
        const idx = this.parseExpression();
        this.match("RBRACKET");
        if (this.peek()?.type === "ASSIGN_OP") {
          const op = this.next()!.value as "=" | "+=" | "-=" | "*=" | "/=";
          const expr = this.parseExpression();
          if (consumeSemicolon) this.match("SEMICOLON");
          return {
            kind: "assign",
            target: { type: "subscript", arrayName: name, indexExpr: idx },
            op,
            expr,
            line: idTok.line,
            col: idTok.col,
          };
        }
      }

      // Variable assignment: x = expr;
      if (this.peek()?.type === "ASSIGN_OP") {
        const op = this.next()!.value as "=" | "+=" | "-=" | "*=" | "/=";
        const expr = this.parseExpression();
        if (consumeSemicolon) this.match("SEMICOLON");
        return { kind: "assign", target: { type: "var", name }, op, expr, line: idTok.line, col: idTok.col };
      }
    }

    // Skip to next semicolon
    if (consumeSemicolon) {
      while (this.pos < this.tokens.length && this.peek()?.type !== "SEMICOLON") {
        this.pos++;
      }
      this.match("SEMICOLON");
    }
    return null;
  }

  public parseExpression(): CExpr {
    return this.parseTernary();
  }

  private parseTernary(): CExpr {
    const cond = this.parseLogicalOr();
    if (this.peek()?.type === "OP" && this.peek()?.value === "?") {
      const qTok = this.next()!;
      const thenExpr = this.parseExpression();
      this.match("OP", ":");
      const elseExpr = this.parseTernary();
      return {
        kind: "ternary",
        cond,
        thenExpr,
        elseExpr,
        line: cond.line ?? qTok.line,
        col: cond.col ?? qTok.col,
      };
    }
    return cond;
  }

  private parseLogicalOr(): CExpr {
    let left = this.parseLogicalAnd();
    while (this.peek()?.type === "OP" && this.peek()?.value === "||") {
      const opTok = this.next()!;
      const right = this.parseLogicalAnd();
      left = { kind: "binary", op: "||", left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseLogicalAnd(): CExpr {
    let left = this.parseBitwiseOr();
    while (this.peek()?.type === "OP" && this.peek()?.value === "&&") {
      const opTok = this.next()!;
      const right = this.parseBitwiseOr();
      left = { kind: "binary", op: "&&", left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseBitwiseOr(): CExpr {
    let left = this.parseBitwiseXor();
    while (this.peek()?.type === "OP" && this.peek()?.value === "|") {
      const opTok = this.next()!;
      const right = this.parseBitwiseXor();
      left = { kind: "binary", op: "|", left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseBitwiseXor(): CExpr {
    let left = this.parseBitwiseAnd();
    while (this.peek()?.type === "OP" && this.peek()?.value === "^") {
      const opTok = this.next()!;
      const right = this.parseBitwiseAnd();
      left = { kind: "binary", op: "^", left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseBitwiseAnd(): CExpr {
    let left = this.parseEquality();
    while (this.peek()?.type === "OP" && this.peek()?.value === "&") {
      const opTok = this.next()!;
      const right = this.parseEquality();
      left = { kind: "binary", op: "&", left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseEquality(): CExpr {
    let left = this.parseRelational();
    while (this.peek()?.type === "OP" && ["==", "!="].includes(this.peek()!.value)) {
      const opTok = this.next()!;
      const op = opTok.value as "==" | "!=";
      const right = this.parseRelational();
      left = { kind: "binary", op, left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseRelational(): CExpr {
    let left = this.parseShift();
    while (this.peek()?.type === "OP" && ["<", "<=", ">", ">="].includes(this.peek()!.value)) {
      const opTok = this.next()!;
      const op = opTok.value as "<" | "<=" | ">" | ">=";
      const right = this.parseShift();
      left = { kind: "binary", op, left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseShift(): CExpr {
    let left = this.parseAdditive();
    while (this.peek()?.type === "OP" && ["<<", ">>"].includes(this.peek()!.value)) {
      const opTok = this.next()!;
      const op = opTok.value as "<<" | ">>";
      const right = this.parseAdditive();
      left = { kind: "binary", op, left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseAdditive(): CExpr {
    let left = this.parseMultiplicative();
    while (this.peek()?.type === "OP" && ["+", "-"].includes(this.peek()!.value)) {
      const opTok = this.next()!;
      const op = opTok.value as "+" | "-";
      const right = this.parseMultiplicative();
      left = { kind: "binary", op, left, right, line: left.line ?? opTok.line, col: left.col ?? opTok.col };
    }
    return left;
  }

  private parseMultiplicative(): CExpr {
    let left = this.parseUnary();
    while (this.peek()?.type === "OP" && ["*", "/", "%"].includes(this.peek()!.value)) {
      const opTok = this.next()!;
      const op = opTok.value as "*" | "/" | "%";
      const right = this.parseUnary();
      left = { kind: "binary", op, left, right, line: opTok.line, col: opTok.col };
    }
    return left;
  }

  private parseUnary(): CExpr {
    const t = this.peek();

    // C-style type cast: (type)expr or (const type *)expr
    if (t?.type === "LPAREN") {
      let look = 1;
      if (this.peek(look)?.type === "KEYWORD" && this.peek(look)?.value === "const") {
        look++;
      }
      if (this.peek(look)?.type === "TYPE") {
        const typeParts: string[] = [];
        while (this.peek(look)?.type === "TYPE") {
          typeParts.push(this.peek(look)!.value);
          look++;
        }
        while (this.peek(look)?.type === "OP" && this.peek(look)?.value === "*") {
          typeParts.push("*");
          look++;
        }
        if (this.peek(look)?.type === "RPAREN") {
          this.pos += look + 1; // consume '(...)'
          const expr = this.parseUnary();
          return {
            kind: "cast",
            targetType: typeParts.join(" "),
            expr,
            line: t.line,
            col: t.col,
          };
        }
      }
    }

    // Pointer dereference: *expr
    if (t && t.type === "OP" && t.value === "*") {
      this.pos++;
      const expr = this.parseUnary();
      return { kind: "deref", expr, line: t.line, col: t.col };
    }

    // Address-of: &var or &expr (e.g. &l->head, &(*p)->next)
    if (t && t.type === "OP" && t.value === "&") {
      this.pos++;
      const target = this.parseUnary();
      const varName = target.kind === "var" ? target.name : "";
      return { kind: "addressof", varName, target, line: t.line, col: t.col };
    }

    if (t && t.type === "OP" && ["-", "!", "~", "+"].includes(t.value)) {
      this.pos++;
      const expr = this.parseUnary();
      return { kind: "unary", op: t.value as "!" | "-" | "~" | "+", expr, line: t.line, col: t.col };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): CExpr {
    let expr = this.parsePrimary();
    while (this.peek()?.type === "OP" && (this.peek()?.value === "->" || this.peek()?.value === ".")) {
      const opTok = this.next()!;
      const isArrow = opTok.value === "->";
      const fieldTok = this.match("IDENT")
        ? this.tokens[this.pos - 1]!
        : { value: "", line: opTok.line, col: opTok.col };
      expr = {
        kind: "member",
        object: expr,
        field: fieldTok.value,
        isArrow,
        line: opTok.line,
        col: opTok.col,
      };
    }
    return expr;
  }

  private parsePrimary(): CExpr {
    const t = this.peek();
    if (!t) return { kind: "number", value: 0 };

    if (t.type === "NUMBER") {
      this.pos++;
      const val = parseFloat(t.value.replace(/[fFlLuU]/g, ""));
      return { kind: "number", value: isNaN(val) ? 0 : val, raw: t.value, line: t.line, col: t.col };
    }

    if (t.type === "STRING") {
      this.pos++;
      return { kind: "string", value: t.value, line: t.line, col: t.col };
    }

    if (t.type === "PORT") {
      this.pos++;
      return { kind: "port", portName: t.value, line: t.line, col: t.col };
    }

    if (t.type === "KEYWORD") {
      if (t.value === "true") {
        this.pos++;
        return { kind: "boolean", value: true, line: t.line, col: t.col };
      }
      if (t.value === "false" || t.value === "NULL") {
        this.pos++;
        return { kind: "boolean", value: false, isNull: t.value === "NULL", line: t.line, col: t.col };
      }
    }

    if (t.type === "IDENT") {
      const idTok = this.next()!;
      const name = idTok.value;

      if (name === "TIME" || name === "DT" || name === "FIRST_STEP") {
        return { kind: "special", name, line: idTok.line, col: idTok.col };
      }

      // Function call or math intrinsic
      if (this.peek()?.type === "LPAREN") {
        this.pos++;
        const args: CExpr[] = [];
        while (this.pos < this.tokens.length && this.peek()?.type !== "RPAREN") {
          args.push(this.parseExpression());
          if (this.peek()?.type === "COMMA") this.pos++;
        }
        this.match("RPAREN");
        if (C_MATH_FUNCS.has(name.toLowerCase())) {
          return { kind: "math", func: name.toLowerCase(), args, line: idTok.line, col: idTok.col };
        }
        return { kind: "call", callee: name, args, line: idTok.line, col: idTok.col };
      }

      // Array subscript reference
      if (this.peek()?.type === "LBRACKET") {
        this.pos++;
        const idx = this.parseExpression();
        this.match("RBRACKET");
        return { kind: "subscript", arrayName: name, indexExpr: idx, line: idTok.line, col: idTok.col };
      }

      return { kind: "var", name, line: idTok.line, col: idTok.col };
    }

    if (t.type === "LPAREN") {
      this.pos++;
      const inner = this.parseExpression();
      this.match("RPAREN");
      return inner;
    }

    this.pos++;
    return { kind: "number", value: 0, line: t.line, col: t.col };
  }
}

// =============================================================================
// WASM GLR CST-to-CStmt[] / CExpr Lowerer
// =============================================================================

const MS_PORT_PREFIX = "__ms_port__";
const MS_ISR_PREFIX = "__ms_isr__";

const DEFAULT_KNOWN_TYPEDEFS = new Set<string>([
  "real_T",
  "time_T",
  "FILE",
  "pthread_mutex_t",
  "ssize_t",
  "ptrdiff_t",
  "intptr_t",
  "uintptr_t",
  "int_least64_t",
  "uint_least64_t",
  "int_fast64_t",
  "uint_fast64_t",
  "SemaphoreHandle_t",
  "osMutexId_t",
  "TickType_t",
  "BaseType_t",
  "UBaseType_t",
  "atomic_bool",
  "atomic_char",
  "atomic_schar",
  "atomic_uchar",
  "atomic_short",
  "atomic_ushort",
  "atomic_int",
  "atomic_uint",
  "atomic_long",
  "atomic_ulong",
  "atomic_llong",
  "atomic_ullong",
  "atomic_int64_t",
  "atomic_uint64_t",
  "atomic_int_least64_t",
  "atomic_uint_least64_t",
  "atomic_size_t",
  "atomic_flag",
]);

const C_BIN_PREC: Record<string, number> = {
  "||": 4,
  "&&": 5,
  "|": 6,
  "^": 7,
  "&": 8,
  "==": 9,
  "!=": 9,
  "<": 10,
  "<=": 10,
  ">": 10,
  ">=": 10,
  "<<": 11,
  ">>": 11,
  "+": 12,
  "-": 12,
  "*": 13,
  "/": 13,
  "%": 13,
};

type CBinaryOp = Extract<CExpr, { kind: "binary" }>["op"];
type CAssignOp = Extract<CStmt, { kind: "assign" }>["op"];

const DIRECT_ASSIGN_OPS = new Set<string>(["=", "+=", "-=", "*=", "/="]);
const COMPOUND_DESUGAR_OPS: Record<string, CBinaryOp> = {
  "%=": "%",
  "&=": "&",
  "|=": "|",
  "^=": "^",
  "<<=": "<<",
  ">>=": ">>",
};

function isWsChar(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12;
}

function isIdentStartCode(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}

function isIdentPartCode(ch: number): boolean {
  return isIdentStartCode(ch) || (ch >= 48 && ch <= 57);
}

/**
 * Sanitizes C source before WASM GLR parsing while preserving 1-based line numbers:
 *  - Blanks `#...` preprocessor directive lines (including `\` continuations)
 *  - Encodes `$Port` references outside strings/comments as `__ms_port__Port`
 *  - Rewrites top-level `ISR(VECTOR) {` headers to `void __ms_isr__VECTOR(void) {`
 */
function sanitizeCSourceForWasmParser(source: string): string {
  const len = source.length;
  let out = "";
  let i = 0;
  let atLineStart = true;
  let inDirective = false;
  let inLineComment = false;
  let inBlockComment = false;
  let quote = 0;
  let braceDepth = 0;
  let atTopStmtStart = true;

  while (i < len) {
    const ch = source.charCodeAt(i);
    const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;

    if (ch === 10) {
      // '\n'
      if (inDirective) {
        // Check if preceding non-\r char was '\'
        let k = i - 1;
        if (k >= 0 && source.charCodeAt(k) === 13) k--;
        while (k >= 0 && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k--;
        inDirective = k >= 0 && source.charCodeAt(k) === 92;
      }
      inLineComment = false;
      atLineStart = true;
      out += "\n";
      i++;
      continue;
    }

    if (ch === 13) {
      out += "\r";
      i++;
      continue;
    }

    if (inDirective || inLineComment) {
      out += inLineComment ? source[i]! : " ";
      i++;
      continue;
    }

    if (inBlockComment) {
      out += source[i]!;
      if (ch === 42 && next === 47) {
        out += "/";
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (quote !== 0) {
      out += source[i]!;
      if (ch === 92 && i + 1 < len) {
        out += source[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = 0;
      i++;
      continue;
    }

    if (atLineStart && (ch === 32 || ch === 9)) {
      out += source[i]!;
      i++;
      continue;
    }

    if (atLineStart && ch === 35) {
      // '#' preprocessor directive
      inDirective = true;
      atLineStart = false;
      out += " ";
      i++;
      continue;
    }
    atLineStart = false;

    // Comments
    if (ch === 47 && next === 47) {
      inLineComment = true;
      out += "//";
      i += 2;
      continue;
    }
    if (ch === 47 && next === 42) {
      inBlockComment = true;
      out += "/*";
      i += 2;
      continue;
    }

    // String / Char literal
    if (ch === 34 || ch === 39) {
      quote = ch;
      atTopStmtStart = false;
      out += source[i]!;
      i++;
      continue;
    }

    // Track brace depth for top-level ISR(...) macro detection
    if (ch === 123) {
      // '{'
      braceDepth++;
      atTopStmtStart = false;
      out += "{";
      i++;
      continue;
    }
    if (ch === 125) {
      // '}'
      braceDepth = Math.max(0, braceDepth - 1);
      atTopStmtStart = braceDepth === 0;
      out += "}";
      i++;
      continue;
    }
    if (ch === 59) {
      // ';'
      if (braceDepth === 0) atTopStmtStart = true;
      out += ";";
      i++;
      continue;
    }

    // Port reference `$Port`
    if (ch === 36 && i + 1 < len && isIdentStartCode(next)) {
      let j = i + 2;
      while (j < len && isIdentPartCode(source.charCodeAt(j))) j++;
      out += MS_PORT_PREFIX + source.slice(i + 1, j);
      atTopStmtStart = false;
      i = j;
      continue;
    }

    // Top-level `ISR(VECTOR) {`
    if (
      braceDepth === 0 &&
      atTopStmtStart &&
      source.startsWith("ISR", i) &&
      (i + 3 >= len || !isIdentPartCode(source.charCodeAt(i + 3)))
    ) {
      let k = i + 3;
      while (k < len && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
      if (k < len && source.charCodeAt(k) === 40) {
        // '('
        k++;
        while (k < len && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
        const vecStart = k;
        if (k < len && isIdentStartCode(source.charCodeAt(k))) {
          k++;
          while (k < len && isIdentPartCode(source.charCodeAt(k))) k++;
          const vecName = source.slice(vecStart, k);
          while (k < len && (source.charCodeAt(k) === 32 || source.charCodeAt(k) === 9)) k++;
          if (k < len && source.charCodeAt(k) === 41) {
            // ')'
            let m = k + 1;
            while (m < len && isWsChar(source.charCodeAt(m))) m++;
            if (m < len && source.charCodeAt(m) === 123) {
              // '{'
              out += `void ${MS_ISR_PREFIX}${vecName}(void)`;
              atTopStmtStart = false;
              i = k + 1;
              continue;
            }
          }
        }
      }
    }

    if (!isWsChar(ch)) {
      atTopStmtStart = false;
    }
    out += source[i]!;
    i++;
  }

  return out;
}

function cstPos(node: SyntaxNode): { line: number; col: number } {
  return {
    line: node.startPosition.row + 1,
    col: node.startPosition.column + 1,
  };
}

function parseCNumberLiteral(raw: string): number {
  const s = raw.trim();
  if (!s) return 0;
  let end = s.length;
  const isHex = s.length >= 2 && s[0] === "0" && (s[1] === "x" || s[1] === "X");
  const isBin = s.length >= 2 && s[0] === "0" && (s[1] === "b" || s[1] === "B");

  while (end > 0) {
    const ch = s[end - 1]!;
    if ((ch === "f" || ch === "F") && !isHex) {
      end--;
    } else if (ch === "u" || ch === "U" || ch === "l" || ch === "L") {
      end--;
    } else {
      break;
    }
  }

  const core = s.slice(0, end);
  if (!core) return 0;

  if (isHex) {
    const val = Number.parseInt(core.slice(2), 16);
    return Number.isNaN(val) ? 0 : val;
  }
  if (isBin) {
    const val = Number.parseInt(core.slice(2), 2);
    return Number.isNaN(val) ? 0 : val;
  }
  if (core.length > 1 && core[0] === "0" && !core.includes(".") && !core.includes("e") && !core.includes("E")) {
    const val = Number.parseInt(core, 8);
    if (!Number.isNaN(val)) return val;
  }

  const val = Number.parseFloat(core);
  return Number.isNaN(val) ? 0 : val;
}

function parseCCharLiteral(raw: string): number {
  const s = raw.trim();
  const inner = s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'" ? s.slice(1, -1) : s;
  if (!inner) return 0;
  if (inner[0] !== "\\") return inner.charCodeAt(0);
  if (inner.length < 2) return 0;
  const esc = inner[1]!;
  switch (esc) {
    case "0":
      return 0;
    case "n":
      return 10;
    case "r":
      return 13;
    case "t":
      return 9;
    case "b":
      return 8;
    case "f":
      return 12;
    case "v":
      return 11;
    case "a":
      return 7;
    case "x": {
      const val = Number.parseInt(inner.slice(2), 16);
      return Number.isNaN(val) ? 0 : val;
    }
    default:
      if (esc >= "0" && esc <= "7") {
        const val = Number.parseInt(inner.slice(1), 8);
        return Number.isNaN(val) ? 0 : val;
      }
      return esc.charCodeAt(0);
  }
}

function estimateSizeofType(typeStr: string): number {
  const norm = typeStr.trim().toLowerCase();
  if (norm.includes("*")) return 8;
  if (norm.includes("char") || norm === "bool" || norm === "_bool" || norm === "int8_t" || norm === "uint8_t") {
    return 1;
  }
  if (norm.includes("short") || norm === "int16_t" || norm === "uint16_t") {
    return 2;
  }
  if (
    norm.includes("long long") ||
    norm.includes("long double") ||
    norm === "double" ||
    norm === "long" ||
    norm === "unsigned long" ||
    norm === "int64_t" ||
    norm === "uint64_t" ||
    norm === "size_t" ||
    norm === "real_t" ||
    norm === "time_t"
  ) {
    return 8;
  }
  return 4;
}

function evalStaticIntExpr(expr: CExpr, enums: ReadonlyMap<string, number>): number | undefined {
  switch (expr.kind) {
    case "number":
      return Math.trunc(expr.value);
    case "boolean":
      return expr.value ? 1 : 0;
    case "var":
      return enums.get(expr.name);
    case "unary": {
      const inner = evalStaticIntExpr(expr.expr, enums);
      if (inner === undefined) return undefined;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return +inner;
      if (expr.op === "~") return ~inner;
      if (expr.op === "!") return inner === 0 ? 1 : 0;
      return inner;
    }
    case "binary": {
      const l = evalStaticIntExpr(expr.left, enums);
      const r = evalStaticIntExpr(expr.right, enums);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? Math.trunc(l / r) : undefined;
        case "%":
          return r !== 0 ? l % r : undefined;
        case "<<":
          return l << r;
        case ">>":
          return l >> r;
        case "&":
          return l & r;
        case "|":
          return l | r;
        case "^":
          return l ^ r;
        case "==":
          return l === r ? 1 : 0;
        case "!=":
          return l !== r ? 1 : 0;
        case "<":
          return l < r ? 1 : 0;
        case "<=":
          return l <= r ? 1 : 0;
        case ">":
          return l > r ? 1 : 0;
        case ">=":
          return l >= r ? 1 : 0;
        case "&&":
          return l !== 0 && r !== 0 ? 1 : 0;
        case "||":
          return l !== 0 || r !== 0 ? 1 : 0;
      }
      break;
    }
    default:
      return undefined;
  }
}

class CCstLowerer {
  private readonly knownTypedefs = new Set<string>(DEFAULT_KNOWN_TYPEDEFS);
  private readonly fakeCastNodes = new WeakSet<CExpr>();
  private readonly metadata: CProgramTypeMetadata = {
    structs: new Map<string, CStructDef>(),
    typedefs: new Map<string, CTypedefDef>(),
    enums: new Map<string, number>(),
  };
  private anonStructCounter = 0;
  private switchCounter = 0;
  private readonly switchCaseStack: {
    switchId: number;
    seq: number;
    entries: { label: string; values: CExpr[]; isDefault: boolean }[];
  }[] = [];

  public lowerRoot(root: SyntaxNode): CStmt[] {
    const out: CStmt[] = [];
    for (const child of root.namedChildren) {
      if (child.type === "ERROR" || child.isMissing) continue;
      if (child.type === "FunctionDefinition") {
        const fn = this.lowerFunctionDefinition(child);
        if (fn) out.push(fn);
      } else {
        out.push(...this.lowerStatementOrDecl(child));
      }
    }
    programTypeMetadataMap.set(out, this.metadata);
    return out;
  }

  private extractAlignasOverride(node: SyntaxNode): { alignOverride?: number; alignOverrideType?: string } {
    const spec = node.namedChildren.find((c) => c.type === "AlignasSpecifier");
    if (!spec) return {};
    const arg = spec.childForFieldName("alignment") ?? spec.namedChildren[0] ?? null;
    if (!arg) return {};
    if (arg.type === "TypeName") {
      return { alignOverrideType: this.extractTypeNameInfo(arg).typeText };
    }
    const val = evalStaticIntExpr(this.lowerExpr(arg), this.metadata.enums);
    return val !== undefined && val > 0 ? { alignOverride: val } : {};
  }

  private lowerStaticAssert(node: SyntaxNode): CStmt {
    const { line, col } = cstPos(node);
    const condNode = node.childForFieldName("condition") ?? node.namedChildren[0] ?? null;
    const msgNode =
      node.childForFieldName("message") ?? node.namedChildren.find((c) => c.type === "STRING_LITERAL") ?? null;
    const rawMsg = msgNode?.text.trim();
    const message = rawMsg && rawMsg.length >= 2 ? rawMsg.slice(1, -1) : undefined;
    return {
      kind: "staticAssert",
      condition: condNode ? this.lowerExpr(condNode) : { kind: "number", value: 1, line, col },
      ...(message !== undefined ? { message } : {}),
      line,
      col,
    };
  }

  private registerStructOrUnionFromSpec(specNode: SyntaxNode): string | undefined {
    const isUnion = specNode.type === "UnionSpecifier";
    const nameNode = specNode.childForFieldName("name");
    const rawName = nameNode?.text.trim();
    const bodyNode = specNode.childForFieldName("body") ?? null;
    const prefix = isUnion ? "union" : "struct";
    const tag = rawName ? `${prefix} ${rawName}` : `${prefix} __anon_${++this.anonStructCounter}`;

    if (bodyNode) {
      const fields: CFieldDef[] = [];
      for (const fieldDecl of bodyNode.namedChildren) {
        if (fieldDecl.type !== "StructFieldDeclaration") continue;
        const fieldTypeSpec =
          fieldDecl.childForFieldName("type") ??
          fieldDecl.namedChildren.find((c) => c.type === "TypeSpecifier") ??
          null;
        const fieldBaseType = this.extractTypeSpecifierText(fieldTypeSpec);
        const fieldAlign = this.extractAlignasOverride(fieldDecl);
        const declList =
          fieldDecl.childForFieldName("declarators") ??
          fieldDecl.namedChildren.find((c) => c.type === "StructDeclaratorList") ??
          null;
        if (!declList) {
          if (fieldBaseType.startsWith("struct ") || fieldBaseType.startsWith("union ")) {
            fields.push({ type: fieldBaseType, name: "", isAnonymous: true });
          }
          continue;
        }
        for (const sDecl of declList.namedChildren) {
          if (sDecl.type !== "StructDeclarator") continue;
          const dNode = sDecl.namedChildren.find((c) => c.type === "Declarator") ?? null;
          const colonIdx = sDecl.children.findIndex((c) => !c.isNamed && c.text.trim() === ":");
          const bitWidthNode =
            colonIdx >= 0 ? (sDecl.children.slice(colonIdx + 1).find((c) => c.isNamed) ?? null) : null;
          const bitWidth = bitWidthNode
            ? evalStaticIntExpr(this.lowerExpr(bitWidthNode), this.metadata.enums)
            : undefined;
          if (!dNode) {
            if (bitWidth !== undefined) {
              fields.push({ type: fieldBaseType, name: "", bitWidth });
            }
            continue;
          }
          const info = this.unwrapDeclarator(dNode);
          const fieldDims: number[] = [];
          const slots = info.arrayDimSlots.length > 0 ? info.arrayDimSlots : info.arrayDimExprNodes;
          for (const szNode of slots) {
            const val = szNode ? evalStaticIntExpr(this.lowerExpr(szNode), this.metadata.enums) : 0;
            fieldDims.push(val !== undefined ? Math.max(0, val) : 0);
          }
          fields.push({
            type: fieldBaseType,
            name: info.name,
            ...(info.pointerDepth > 0 ? { isPointer: true, pointerDepth: info.pointerDepth } : {}),
            ...(info.isFunctionPointer ? { isFunctionPointer: true } : {}),
            ...(fieldDims.length > 0 ? { arraySize: fieldDims[0], arrayDims: fieldDims } : {}),
            ...(bitWidth !== undefined ? { bitWidth } : {}),
            ...(fieldAlign.alignOverride !== undefined ? { alignOverride: fieldAlign.alignOverride } : {}),
            ...(fieldAlign.alignOverrideType !== undefined ? { alignOverrideType: fieldAlign.alignOverrideType } : {}),
          });
        }
      }
      this.metadata.structs.set(tag, { isUnion, name: tag, fields });
    }

    return tag;
  }

  private registerEnumFromSpec(specNode: SyntaxNode): void {
    const bodyNode = specNode.childForFieldName("body") ?? null;
    if (!bodyNode) return;
    let nextVal = 0;
    for (const item of bodyNode.namedChildren) {
      if (item.type !== "Enumerator") continue;
      const nameNode = item.childForFieldName("name") ?? item.namedChildren[0] ?? null;
      const name = nameNode?.text.trim();
      if (!name) continue;
      const valNode = item.childForFieldName("value") ?? null;
      if (valNode) {
        const evaluated = evalStaticIntExpr(this.lowerExpr(valNode), this.metadata.enums);
        if (evaluated !== undefined) nextVal = evaluated;
      }
      this.metadata.enums.set(name, nextVal);
      nextVal++;
    }
  }

  private extractTypeSpecifierText(specNode: SyntaxNode | null): string {
    if (!specNode) return "int";
    const inner = specNode.type === "TypeSpecifier" ? (specNode.namedChildren[0] ?? specNode) : specNode;
    switch (inner.type) {
      case "PrimitiveType":
        return inner.text.trim().split(/\s+/).filter(Boolean).join(" ");
      case "AtomicTypeSpecifier": {
        const typeNameNode =
          inner.childForFieldName("type") ?? inner.namedChildren.find((c) => c.type === "TypeName") ?? null;
        return this.extractTypeNameInfo(typeNameNode).typeText;
      }
      case "StructSpecifier": {
        const body = inner.childForFieldName("body");
        if (body) {
          return this.registerStructOrUnionFromSpec(inner) ?? "struct";
        }
        const nameNode = inner.childForFieldName("name");
        return nameNode ? `struct ${nameNode.text.trim()}` : "struct";
      }
      case "UnionSpecifier": {
        const body = inner.childForFieldName("body");
        if (body) {
          return this.registerStructOrUnionFromSpec(inner) ?? "union";
        }
        const nameNode = inner.childForFieldName("name");
        return nameNode ? `union ${nameNode.text.trim()}` : "union";
      }
      case "EnumSpecifier": {
        if (inner.childForFieldName("body")) {
          this.registerEnumFromSpec(inner);
        }
        const nameNode = inner.childForFieldName("name");
        return nameNode ? `enum ${nameNode.text.trim()}` : "enum";
      }
      case "TypedefName":
        return (inner.childForFieldName("name")?.text ?? inner.text).trim();
      default:
        return inner.text.trim() || "int";
    }
  }

  private countPointerStars(node: SyntaxNode | null): number {
    if (!node) return 0;
    let count = 0;
    for (const child of node.children) {
      if (!child.isNamed && child.text === "*") {
        count++;
      } else if (child.type === "FunctionPointerDeclarator" || child.type === "ArrayPointerDeclarator") {
        for (const sub of child.children) {
          if (!sub.isNamed && sub.text === "*") count++;
        }
      }
    }
    return count;
  }

  private extractTypeNameInfo(typeNameNode: SyntaxNode | null): {
    typeText: string;
    isBareTypedefName: boolean;
    bareName: string;
  } {
    if (!typeNameNode) return { typeText: "int", isBareTypedefName: false, bareName: "" };
    const hasQual = typeNameNode.namedChildren.some((c) => c.type === "TypeQualifier");
    const ts =
      typeNameNode.childForFieldName("type") ??
      typeNameNode.namedChildren.find((c) => c.type === "TypeSpecifier") ??
      null;
    const absDecl =
      typeNameNode.childForFieldName("declarator") ??
      typeNameNode.namedChildren.find((c) => c.type === "AbstractDeclarator") ??
      null;

    const baseType = this.extractTypeSpecifierText(ts);
    const ptrCount = this.countPointerStars(absDecl);
    let typeText = ptrCount > 0 ? `${baseType} ${"*".repeat(ptrCount)}` : baseType;
    if (absDecl && absDecl.text.includes("[")) {
      const bracketStart = absDecl.text.indexOf("[");
      const arrSuffix = absDecl.text.slice(bracketStart).replace(/\s+/g, "");
      if (arrSuffix.startsWith("[")) {
        typeText = `${typeText}${arrSuffix}`;
      }
    }

    const innerTs = ts?.type === "TypeSpecifier" ? (ts.namedChildren[0] ?? ts) : ts;
    const isBareTypedefName = !hasQual && !absDecl && innerTs?.type === "TypedefName";
    const bareName = isBareTypedefName ? baseType : "";

    return { typeText, isBareTypedefName, bareName };
  }

  private unwrapDeclarator(declNode: SyntaxNode | null): {
    name: string;
    nameNode: SyntaxNode | null;
    pointerDepth: number;
    isFunction: boolean;
    isFunctionPointer: boolean;
    isArrayPointer: boolean;
    isArray: boolean;
    arraySizeExprNode: SyntaxNode | null;
    arrayDimExprNodes: SyntaxNode[];
    arrayDimSlots: (SyntaxNode | null)[];
  } {
    if (!declNode) {
      return {
        name: "var",
        nameNode: null,
        pointerDepth: 0,
        isFunction: false,
        isFunctionPointer: false,
        isArrayPointer: false,
        isArray: false,
        arraySizeExprNode: null,
        arrayDimExprNodes: [],
        arrayDimSlots: [],
      };
    }
    const pointerDepth = this.countPointerStars(declNode);
    const inner =
      declNode.namedChildren.find(
        (c) =>
          c.type === "VariableDeclarator" ||
          c.type === "ArrayDeclarator" ||
          c.type === "ArrayPointerDeclarator" ||
          c.type === "FunctionDeclarator" ||
          c.type === "FunctionPointerDeclarator",
      ) ?? declNode;

    const nameNode =
      inner.childForFieldName("name") ?? inner.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
    const name = nameNode?.text.trim() ?? "var";
    const isFunction = inner.type === "FunctionDeclarator";
    const isFunctionPointer = inner.type === "FunctionPointerDeclarator";
    const isArrayPointer = inner.type === "ArrayPointerDeclarator";

    const arrayDimSlots: (SyntaxNode | null)[] = [];
    if (inner.type === "ArrayDeclarator" || isArrayPointer || isFunctionPointer) {
      let inBrackets = false;
      let curExpr: SyntaxNode | null = null;
      for (const ch of inner.children) {
        if (!ch.isNamed && ch.text.trim() === "[") {
          inBrackets = true;
          curExpr = null;
        } else if (!ch.isNamed && ch.text.trim() === "]") {
          if (inBrackets) {
            arrayDimSlots.push(curExpr);
            inBrackets = false;
            curExpr = null;
          }
        } else if (inBrackets && ch !== nameNode && ch.type === "Expression") {
          curExpr = ch;
        }
      }
    }
    const isArray =
      inner.type === "ArrayDeclarator" || isArrayPointer || (isFunctionPointer && arrayDimSlots.length > 0);
    const arrayDimExprNodes = arrayDimSlots.filter((x): x is SyntaxNode => x !== null);
    const arraySizeExprNode = arrayDimExprNodes[0] ?? null;

    return {
      name,
      nameNode,
      pointerDepth,
      isFunction,
      isFunctionPointer,
      isArrayPointer,
      isArray,
      arraySizeExprNode,
      arrayDimExprNodes,
      arrayDimSlots,
    };
  }

  private lowerFunctionDefinition(fnNode: SyntaxNode): CStmt | null {
    const { line, col } = cstPos(fnNode);
    const retSpec =
      fnNode.childForFieldName("returnType") ?? fnNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const baseReturnType = this.extractTypeSpecifierText(retSpec);
    const fnDecl =
      fnNode.childForFieldName("declarator") ??
      fnNode.namedChildren.find(
        (c) => c.type === "FunctionDeclarator" || c.type === "FuncReturningFuncPtrDeclarator",
      ) ??
      null;
    const returnsFnPtr = fnDecl?.type === "FuncReturningFuncPtrDeclarator";
    let retPtrCount = 0;
    for (const child of fnNode.children) {
      if (child === fnDecl) break;
      if (!child.isNamed && child.text === "*") retPtrCount++;
    }
    const returnType = retPtrCount > 0 ? `${baseReturnType} ${"*".repeat(retPtrCount)}` : baseReturnType;

    const nameNode =
      fnDecl?.childForFieldName("name") ?? fnDecl?.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
    let name = nameNode?.text.trim() ?? "fn";
    if (name.startsWith(MS_ISR_PREFIX)) {
      name = `ISR(${name.slice(MS_ISR_PREFIX.length)})`;
    }

    const params: {
      type: string;
      name: string;
      isPointer?: boolean | undefined;
      pointerDepth?: number | undefined;
      isFunctionPointer?: boolean | undefined;
    }[] = [];
    const paramList =
      fnDecl?.childForFieldName("parameters") ?? fnDecl?.namedChildren.find((c) => c.type === "ParameterList") ?? null;

    let isVariadic = false;
    if (paramList) {
      isVariadic = paramList.children.some((c) => !c.isNamed && c.text === "...");
      for (const pDecl of paramList.namedChildren) {
        if (pDecl.type !== "ParameterDeclaration") continue;
        if (pDecl.text.trim() === "void") continue;
        const pTypeSpec =
          pDecl.childForFieldName("type") ?? pDecl.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
        const pType = this.extractTypeSpecifierText(pTypeSpec);
        const declNode =
          pDecl.childForFieldName("declarator") ?? pDecl.namedChildren.find((c) => c.type === "Declarator") ?? null;
        if (!declNode) continue;
        const info = this.unwrapDeclarator(declNode);
        if (!info.nameNode) continue;
        let effectiveType = pType;
        let effectivePtrDepth = info.pointerDepth;
        if (info.isArrayPointer) {
          const slots = info.arrayDimSlots.length > 0 ? info.arrayDimSlots : info.arrayDimExprNodes;
          const targetDims: number[] = [];
          for (const slotNode of slots) {
            const val = slotNode ? evalStaticIntExpr(this.lowerExpr(slotNode), this.metadata.enums) : undefined;
            targetDims.push(val !== undefined ? Math.max(0, val) : 0);
          }
          if (targetDims.length > 0) {
            effectiveType = `${effectiveType}${targetDims.map((d) => `[${d}]`).join("")}`;
          }
        } else if (info.isArray && !info.isFunctionPointer) {
          const slots = info.arrayDimSlots.length > 0 ? info.arrayDimSlots : info.arrayDimExprNodes;
          const tailDims: number[] = [];
          for (let di = 1; di < slots.length; di++) {
            const slotNode = slots[di];
            const val = slotNode ? evalStaticIntExpr(this.lowerExpr(slotNode), this.metadata.enums) : undefined;
            tailDims.push(val !== undefined ? Math.max(0, val) : 0);
          }
          if (tailDims.length > 0) {
            effectiveType = `${effectiveType}${tailDims.map((d) => `[${d}]`).join("")}`;
          }
          effectivePtrDepth += 1;
        }
        params.push({
          type: effectiveType,
          name: info.name,
          ...(effectivePtrDepth > 0 ? { isPointer: true, pointerDepth: effectivePtrDepth } : {}),
          ...(info.isFunctionPointer ? { isFunctionPointer: true } : {}),
        });
      }
    }

    const bodyNode =
      fnNode.childForFieldName("body") ?? fnNode.namedChildren.find((c) => c.type === "CompoundStatement") ?? null;
    const body = bodyNode ? this.lowerCompoundBody(bodyNode) : [];

    return {
      kind: "func",
      returnType,
      name,
      params,
      ...(isVariadic ? { isVariadic: true } : {}),
      ...(returnsFnPtr ? { returnsFnPtr: true } : {}),
      body,
      line,
      col,
    };
  }

  private collectInitializerItems(initListNode: SyntaxNode): CInitItem[] {
    const items: CInitItem[] = [];
    for (const child of initListNode.namedChildren) {
      if (child.type === "InitializerList") {
        items.push({ nested: this.collectInitializerItems(child) });
      } else if (child.type === "DesignatedInitializer") {
        const designators = child.namedChildren.filter((c) => c.type === "Designator");
        const lastDes = designators[designators.length - 1];
        const fieldNode = lastDes?.childForFieldName("field") ?? null;
        const indexNode = lastDes?.childForFieldName("index") ?? null;
        const fieldName = fieldNode?.text.trim();
        const indexVal = indexNode ? evalStaticIntExpr(this.lowerExpr(indexNode), this.metadata.enums) : undefined;
        const valNode = child.childForFieldName("value") ?? child.namedChildren[child.namedChildren.length - 1] ?? null;
        if (valNode?.type === "InitializerList") {
          items.push({
            ...(fieldName ? { field: fieldName } : {}),
            ...(indexVal !== undefined ? { index: indexVal } : {}),
            nested: this.collectInitializerItems(valNode),
          });
        } else if (valNode) {
          items.push({
            ...(fieldName ? { field: fieldName } : {}),
            ...(indexVal !== undefined ? { index: indexVal } : {}),
            expr: this.lowerExpr(valNode),
          });
        }
      } else if (child.type === "Expression") {
        items.push({ expr: this.lowerExpr(child) });
      }
    }
    return items;
  }

  private collectInitializerElements(initListNode: SyntaxNode, out: CExpr[]): void {
    for (const child of initListNode.namedChildren) {
      if (child.type === "InitializerList") {
        this.collectInitializerElements(child, out);
      } else if (child.type === "DesignatedInitializer") {
        const valNode = child.childForFieldName("value") ?? child.namedChildren[child.namedChildren.length - 1] ?? null;
        if (valNode?.type === "InitializerList") {
          this.collectInitializerElements(valNode, out);
        } else if (valNode) {
          out.push(this.lowerExpr(valNode));
        }
      } else if (child.type === "Expression") {
        out.push(this.lowerExpr(child));
      }
    }
  }

  private lowerDeclaration(declNode: SyntaxNode): CStmt[] {
    const isTypedef = declNode.namedChildren.some(
      (c) => c.type === "StorageClassSpecifier" && c.text.trim() === "typedef",
    );
    const isExtern = declNode.namedChildren.some(
      (c) => c.type === "StorageClassSpecifier" && c.text.trim() === "extern",
    );
    const typeSpec =
      declNode.childForFieldName("type") ?? declNode.namedChildren.find((c) => c.type === "TypeSpecifier") ?? null;
    const varType = this.extractTypeSpecifierText(typeSpec);
    const declAlign = this.extractAlignasOverride(declNode);
    const initList =
      declNode.childForFieldName("declarators") ??
      declNode.namedChildren.find((c) => c.type === "InitDeclaratorList") ??
      null;

    if (!initList) return [];

    if (isTypedef) {
      for (const initDecl of initList.namedChildren) {
        if (initDecl.type !== "InitDeclarator") continue;
        const dNode =
          initDecl.childForFieldName("declarator") ??
          initDecl.namedChildren.find((c) => c.type === "Declarator") ??
          null;
        const info = this.unwrapDeclarator(dNode);
        if (info.nameNode) {
          this.knownTypedefs.add(info.name);
          this.metadata.typedefs.set(info.name, {
            alias: info.name,
            targetType: varType,
            ...(info.pointerDepth > 0 ? { isPointer: true, pointerDepth: info.pointerDepth } : {}),
            ...(info.isFunctionPointer ? { isFunctionPointer: true } : {}),
          });
        }
      }
      return [];
    }

    const stmts: CStmt[] = [];
    for (const initDecl of initList.namedChildren) {
      if (initDecl.type !== "InitDeclarator") continue;
      const dNode =
        initDecl.childForFieldName("declarator") ?? initDecl.namedChildren.find((c) => c.type === "Declarator") ?? null;
      const info = this.unwrapDeclarator(dNode);
      if (info.isFunction) continue; // Skip function prototypes

      const loc = cstPos(info.nameNode ?? initDecl);
      const dims: number[] = [];
      let vlaSizeExpr: CExpr | undefined;
      for (let dIdx = 0; dIdx < info.arrayDimExprNodes.length; dIdx++) {
        const szExpr = this.lowerExpr(info.arrayDimExprNodes[dIdx]!);
        const constDim = evalStaticIntExpr(szExpr, this.metadata.enums);
        if (constDim !== undefined) {
          dims.push(Math.max(0, constDim));
        } else if (dIdx === 0 && info.arrayDimExprNodes.length === 1) {
          vlaSizeExpr = szExpr;
        }
      }
      let arraySize: number | undefined = info.isArrayPointer ? undefined : dims[0];
      let declVarType = varType;
      let declDims = dims;
      if (info.isArrayPointer && dims.length > 0) {
        declVarType = `${varType}${dims.map((d) => `[${d}]`).join("")}`;
        declDims = [];
      }

      let init: CExpr | undefined;
      let initElements: CExpr[] | undefined;
      let initItems: CInitItem[] | undefined;
      const initNode = initDecl.childForFieldName("initializer") ?? null;
      if (initNode) {
        if (initNode.type === "InitializerList") {
          initElements = [];
          this.collectInitializerElements(initNode, initElements);
          initItems = this.collectInitializerItems(initNode);
          if (info.isArray && !info.isArrayPointer && arraySize === undefined && !vlaSizeExpr) {
            arraySize = initElements.length;
            declDims.push(arraySize);
          }
        } else {
          init = this.lowerExpr(initNode);
        }
      }

      stmts.push({
        kind: "decl",
        varType: declVarType,
        name: info.name,
        ...(info.pointerDepth > 0 ? { isPointer: true, pointerDepth: info.pointerDepth } : {}),
        ...(info.isFunctionPointer ? { isFunctionPointer: true } : {}),
        ...(isExtern ? { isExtern: true } : {}),
        ...(arraySize !== undefined ? { arraySize } : {}),
        ...(declDims.length > 0 ? { arrayDims: declDims } : {}),
        ...(vlaSizeExpr !== undefined ? { vlaSizeExpr } : {}),
        ...(declAlign.alignOverride !== undefined ? { alignOverride: declAlign.alignOverride } : {}),
        ...(declAlign.alignOverrideType !== undefined ? { alignOverrideType: declAlign.alignOverrideType } : {}),
        init,
        ...(initElements !== undefined ? { initElements } : {}),
        ...(initItems !== undefined ? { initItems } : {}),
        line: loc.line,
        col: loc.col,
      });
    }

    return stmts;
  }

  private lowerCompoundBody(compoundNode: SyntaxNode): CStmt[] {
    const out: CStmt[] = [];
    for (const child of compoundNode.namedChildren) {
      if (child.type === "ERROR" || child.isMissing) continue;
      out.push(...this.lowerStatementOrDecl(child));
    }
    return out;
  }

  private lowerBlockOrSingle(stmtNode: SyntaxNode | null): CStmt[] {
    if (!stmtNode) return [];
    const inner = stmtNode.type === "Statement" ? (stmtNode.namedChildren[0] ?? null) : stmtNode;
    if (!inner || inner.type === "ERROR" || inner.isMissing) return [];
    if (inner.type === "CompoundStatement") {
      return this.lowerCompoundBody(inner);
    }
    return this.lowerStatementOrDecl(inner);
  }

  private lowerStatementOrDecl(node: SyntaxNode): CStmt[] {
    const inner = node.type === "Statement" ? (node.namedChildren[0] ?? null) : node;
    if (!inner || inner.type === "ERROR" || inner.isMissing) return [];

    const { line, col } = cstPos(inner);

    switch (inner.type) {
      case "Declaration":
        return this.lowerDeclaration(inner);

      case "StaticAssertDeclaration":
        return [this.lowerStaticAssert(inner)];

      case "CompoundStatement":
        return [{ kind: "block", body: this.lowerCompoundBody(inner), line, col }];

      case "ExpressionStatement": {
        const exprNode = inner.childForFieldName("expr") ?? inner.namedChildren[0] ?? null;
        if (!exprNode) return [];
        const stmt = this.lowerExprAsStmt(exprNode);
        return stmt ? [stmt] : [];
      }

      case "IfStatement": {
        const condNode = inner.childForFieldName("condition") ?? null;
        const consNode = inner.childForFieldName("consequence") ?? null;
        const altNode = inner.childForFieldName("alternative") ?? null;
        return [
          {
            kind: "if",
            condition: condNode ? this.lowerExpr(condNode) : { kind: "number", value: 0, line, col },
            thenBody: this.lowerBlockOrSingle(consNode),
            elseBody: altNode ? this.lowerBlockOrSingle(altNode) : undefined,
            line,
            col,
          },
        ];
      }

      case "WhileStatement": {
        const condNode = inner.childForFieldName("condition") ?? null;
        const bodyNode = inner.childForFieldName("body") ?? null;
        return [
          {
            kind: "while",
            condition: condNode ? this.lowerExpr(condNode) : { kind: "number", value: 0, line, col },
            body: this.lowerBlockOrSingle(bodyNode),
            line,
            col,
          },
        ];
      }

      case "DoWhileStatement": {
        const bodyNode = inner.childForFieldName("body") ?? null;
        const condNode = inner.childForFieldName("condition") ?? null;
        const bodyStmts = this.lowerBlockOrSingle(bodyNode);
        const condition = condNode ? this.lowerExpr(condNode) : { kind: "number" as const, value: 0, line, col };
        return [{ kind: "doWhile", condition, body: bodyStmts, line, col }];
      }

      case "ForStatement": {
        const initNode = inner.childForFieldName("init") ?? null;
        const condNode = inner.childForFieldName("condition") ?? null;
        const stepNode = inner.childForFieldName("step") ?? null;
        const bodyNode = inner.childForFieldName("body") ?? null;

        let init: CStmt | undefined;
        if (initNode) {
          const loweredInit = this.lowerStatementOrDecl(initNode);
          init = loweredInit[0];
        }
        const condition = condNode ? this.lowerExpr(condNode) : undefined;
        const step = stepNode ? (this.lowerExprAsStmt(stepNode) ?? undefined) : undefined;
        const body = this.lowerBlockOrSingle(bodyNode);
        return [{ kind: "for", init, condition, step, body, line, col }];
      }

      case "SwitchStatement":
        return [this.lowerSwitch(inner)];

      case "ReturnStatement": {
        const valNode = inner.childForFieldName("value") ?? inner.namedChildren[0] ?? null;
        return [{ kind: "return", expr: valNode ? this.lowerExpr(valNode) : undefined, line, col }];
      }

      case "BreakStatement":
        return [{ kind: "break", line, col }];

      case "ContinueStatement":
        return [{ kind: "continue", line, col }];

      case "GotoStatement": {
        const targetNode = inner.childForFieldName("label") ?? inner.namedChildren[0] ?? null;
        const target = targetNode?.text.trim() ?? "";
        return target ? [{ kind: "goto", target, line, col }] : [];
      }

      case "LabeledStatement": {
        const labelNode = inner.childForFieldName("label") ?? inner.namedChildren[0] ?? null;
        const name = labelNode?.text.trim() ?? "";
        return name ? [{ kind: "label", name, line, col }] : [];
      }

      case "CaseClause":
      case "DefaultClause": {
        const collector = this.switchCaseStack[this.switchCaseStack.length - 1];
        if (!collector) return [];
        const label = `__ms_sw_${collector.switchId}_c_${collector.seq++}`;
        const isDefault = inner.type === "DefaultClause";
        const values: CExpr[] = [];
        if (!isDefault) {
          const valNode = inner.childForFieldName("value") ?? inner.namedChildren[0] ?? null;
          if (valNode) values.push(this.lowerExpr(valNode));
        }
        collector.entries.push({ label, values, isDefault });
        return [{ kind: "label", name: label, line, col }];
      }

      default:
        return [];
    }
  }

  private lowerSwitch(swNode: SyntaxNode): CStmt {
    const { line, col } = cstPos(swNode);
    const condNode = swNode.childForFieldName("condition") ?? null;
    const expr = condNode ? this.lowerExpr(condNode) : { kind: "number" as const, value: 0, line, col };
    const bodyOuter = swNode.childForFieldName("body") ?? null;
    const bodyInner = bodyOuter?.type === "Statement" ? (bodyOuter.namedChildren[0] ?? null) : bodyOuter;

    const collector = {
      switchId: ++this.switchCounter,
      seq: 0,
      entries: [] as { label: string; values: CExpr[]; isDefault: boolean }[],
    };
    this.switchCaseStack.push(collector);

    const cases: CSwitchCase[] = [];
    try {
      if (bodyInner && bodyInner.type === "CompoundStatement") {
        const items = bodyInner.namedChildren;
        let idx = 0;
        while (idx < items.length) {
          const cur = items[idx]!;
          const innerCur = cur.type === "Statement" ? (cur.namedChildren[0] ?? cur) : cur;
          if (innerCur.type !== "CaseClause" && innerCur.type !== "DefaultClause") {
            idx++;
            continue;
          }

          const casePos = cstPos(innerCur);
          const values: CExpr[] = [];
          let isDefault = false;
          while (idx < items.length) {
            const item = items[idx]!;
            const labelNode = item.type === "Statement" ? (item.namedChildren[0] ?? item) : item;
            if (labelNode.type === "CaseClause") {
              const valNode = labelNode.childForFieldName("value") ?? labelNode.namedChildren[0] ?? null;
              if (valNode) values.push(this.lowerExpr(valNode));
              idx++;
            } else if (labelNode.type === "DefaultClause") {
              isDefault = true;
              idx++;
            } else {
              break;
            }
          }

          const body: CStmt[] = [];
          let hasBreak = false;
          while (idx < items.length) {
            const item = items[idx]!;
            const stmtNode = item.type === "Statement" ? (item.namedChildren[0] ?? item) : item;
            if (stmtNode.type === "CaseClause" || stmtNode.type === "DefaultClause") {
              break;
            }
            for (const s of this.lowerStatementOrDecl(stmtNode)) {
              if (s.kind === "break") hasBreak = true;
              body.push(s);
            }
            idx++;
          }

          cases.push({
            values,
            isDefault,
            body,
            hasBreak,
            line: casePos.line,
            col: casePos.col,
          });
        }
      }
    } finally {
      this.switchCaseStack.pop();
    }

    return {
      kind: "switch",
      expr,
      cases,
      ...(collector.entries.length > 0 ? { nestedCases: collector.entries } : {}),
      line,
      col,
    };
  }

  private unwrapExprWrapper(node: SyntaxNode | null): SyntaxNode | null {
    let cur = node;
    while (cur) {
      if (cur.type === "Expression" || cur.type === "PostfixExpression") {
        cur = cur.namedChildren[0] ?? null;
        continue;
      }
      if (cur.type === "UnaryExpression") {
        const hasOp = cur.children.some((c) => !c.isNamed);
        if (!hasOp && cur.namedChildren.length === 1) {
          cur = cur.namedChildren[0] ?? null;
          continue;
        }
      }
      break;
    }
    return cur;
  }

  private lowerAssignTarget(leftNode: SyntaxNode | null): Extract<CStmt, { kind: "assign" }>["target"] | null {
    const inner = this.unwrapExprWrapper(leftNode);
    if (!inner) return null;

    if (inner.type === "PrimaryExpression") {
      const idNode =
        inner.childForFieldName("name") ?? inner.namedChildren.find((c) => c.type === "IDENTIFIER") ?? null;
      if (idNode) {
        const rawName = idNode.text.trim();
        if (rawName.startsWith(MS_PORT_PREFIX)) {
          return { type: "port", portName: rawName.slice(MS_PORT_PREFIX.length) };
        }
        return { type: "var", name: rawName };
      }
      const parenExpr = inner.childForFieldName("expression") ?? null;
      if (parenExpr) return this.lowerAssignTarget(parenExpr);
    }

    if (inner.type === "IDENTIFIER") {
      const rawName = inner.text.trim();
      if (rawName.startsWith(MS_PORT_PREFIX)) {
        return { type: "port", portName: rawName.slice(MS_PORT_PREFIX.length) };
      }
      return { type: "var", name: rawName };
    }

    if (inner.type === "SubscriptExpression") {
      const arrNode = inner.childForFieldName("array") ?? null;
      const idxNode = inner.childForFieldName("index") ?? null;
      const arrExpr = arrNode ? this.lowerExpr(arrNode) : null;
      const indexExpr = idxNode ? this.lowerExpr(idxNode) : { kind: "number" as const, value: 0 };
      if (arrExpr?.kind === "var") {
        return { type: "subscript", arrayName: arrExpr.name, indexExpr };
      }
      if (arrExpr?.kind === "port") {
        return { type: "subscript", arrayName: `$${arrExpr.portName}`, indexExpr };
      }
      if (arrExpr) {
        return { type: "subscriptExpr", base: arrExpr, indexExpr };
      }
    }

    if (inner.type === "MemberExpression" || inner.type === "PointerMemberExpression") {
      const targetNode = inner.childForFieldName("target") ?? inner.namedChildren[0] ?? null;
      const fieldNode = inner.childForFieldName("field") ?? inner.namedChildren[1] ?? null;
      const isArrow = inner.type === "PointerMemberExpression";
      const objExpr = this.lowerExpr(targetNode);
      const fieldName = fieldNode?.text.trim() ?? "";
      if (fieldName) {
        return { type: "member", object: objExpr, field: fieldName, isArrow };
      }
    }

    if (inner.type === "UnaryExpression") {
      const opTok = inner.children.find((c) => !c.isNamed)?.text.trim();
      if (opTok === "*") {
        const operandNode = inner.childForFieldName("operand") ?? null;
        const opTarget = this.unwrapExprWrapper(operandNode);
        if (opTarget?.type === "PrimaryExpression") {
          const idNode = opTarget.childForFieldName("name") ?? null;
          if (idNode) {
            return { type: "deref", pointerName: idNode.text.trim() };
          }
        } else if (opTarget?.type === "IDENTIFIER") {
          return { type: "deref", pointerName: opTarget.text.trim() };
        }
        if (operandNode) {
          return { type: "derefExpr", expr: this.lowerExpr(operandNode) };
        }
      }
    }

    return null;
  }

  private lowerExprAsStmt(exprNode: SyntaxNode): CStmt | null {
    const inner = this.unwrapExprWrapper(exprNode);
    if (!inner) return null;
    const { line, col } = cstPos(inner);

    if (inner.type === "AssignmentExpression") {
      const leftNode = inner.childForFieldName("left") ?? null;
      const opText = inner.childForFieldName("operator")?.text.trim() ?? "=";
      const rightNode = inner.childForFieldName("right") ?? null;
      const target = this.lowerAssignTarget(leftNode);
      if (!target || !rightNode) return null;

      const rhsExpr = this.lowerExpr(rightNode);
      if (DIRECT_ASSIGN_OPS.has(opText)) {
        return {
          kind: "assign",
          target,
          op: opText as CAssignOp,
          expr: rhsExpr,
          line,
          col,
        };
      }
      const binOp = COMPOUND_DESUGAR_OPS[opText];
      if (binOp && leftNode) {
        return {
          kind: "assign",
          target,
          op: "=",
          expr: {
            kind: "binary",
            op: binOp,
            left: this.lowerExpr(leftNode),
            right: rhsExpr,
            line,
            col,
          },
          line,
          col,
        };
      }
      return null;
    }

    if (inner.type === "PostfixIncrement") {
      const operand = inner.childForFieldName("operand") ?? inner.namedChildren[0] ?? null;
      const opTok = inner.children.find((c) => !c.isNamed)?.text.trim();
      const target = this.lowerAssignTarget(operand);
      if (!target || (opTok !== "++" && opTok !== "--")) return null;
      return {
        kind: "assign",
        target,
        op: opTok === "++" ? "+=" : "-=",
        expr: { kind: "number", value: 1, line, col },
        line,
        col,
      };
    }

    if (inner.type === "UnaryExpression") {
      const opTok = inner.children.find((c) => !c.isNamed)?.text.trim();
      if (opTok === "++" || opTok === "--") {
        const operand = inner.childForFieldName("operand") ?? null;
        const target = this.lowerAssignTarget(operand);
        if (!target) return null;
        return {
          kind: "assign",
          target,
          op: opTok === "++" ? "+=" : "-=",
          expr: { kind: "number", value: 1, line, col },
          line,
          col,
        };
      }
    }

    if (inner.type === "CallExpression") {
      const callExpr = this.lowerCallExpression(inner);
      if (callExpr.kind === "call") {
        return { kind: "call", callee: callExpr.callee, args: callExpr.args, line, col };
      }
      if (callExpr.kind === "math") {
        return { kind: "call", callee: callExpr.func, args: callExpr.args, line, col };
      }
      return { kind: "expr", expr: callExpr, line, col };
    }

    return { kind: "expr", expr: this.lowerExpr(inner), line, col };
  }

  private lowerCallExpression(callNode: SyntaxNode): CExpr {
    const { line, col } = cstPos(callNode);
    const calleeNode = callNode.childForFieldName("callee") ?? null;
    const argsNode = callNode.childForFieldName("arguments") ?? null;
    const args: CExpr[] = [];
    if (argsNode) {
      for (const arg of argsNode.namedChildren) {
        if (arg.type === "Expression") {
          args.push(this.lowerExpr(arg));
        }
      }
    }

    const calleeExpr = calleeNode ? this.lowerExpr(calleeNode) : null;
    if (calleeExpr && calleeExpr.kind !== "var") {
      return { kind: "indirectCall", calleeExpr, args, line, col };
    }

    const calleeName = calleeExpr?.kind === "var" ? calleeExpr.name : (calleeNode?.text.trim() ?? "fn");
    if (C_MATH_FUNCS.has(calleeName.toLowerCase())) {
      return { kind: "math", func: calleeName.toLowerCase(), args, line, col };
    }
    return { kind: "call", callee: calleeName, args, line, col };
  }

  private lowerExpr(node: SyntaxNode | null): CExpr {
    if (!node) return { kind: "number", value: 0 };
    const { line, col } = cstPos(node);

    switch (node.type) {
      case "Expression":
      case "PostfixExpression":
        return this.lowerExpr(node.namedChildren[0] ?? null);

      case "CommaExpression": {
        const exprs = node.namedChildren.filter((c) => c.type === "Expression").map((c) => this.lowerExpr(c));
        if (exprs.length === 1) return exprs[0]!;
        return { kind: "comma", exprs, line, col };
      }

      case "GenericSelection": {
        const ctrlNode = node.childForFieldName("controlling") ?? node.namedChildren[0] ?? null;
        const associations: { typeName?: string | undefined; isDefault?: boolean | undefined; expr: CExpr }[] = [];
        for (const ch of node.namedChildren) {
          if (ch.type !== "GenericAssociation") continue;
          const typeNode = ch.childForFieldName("type") ?? ch.namedChildren.find((c) => c.type === "TypeName") ?? null;
          const valNode = ch.childForFieldName("value") ?? ch.namedChildren[ch.namedChildren.length - 1] ?? null;
          const expr = this.lowerExpr(valNode);
          if (typeNode) {
            associations.push({ typeName: this.extractTypeNameInfo(typeNode).typeText, expr });
          } else {
            associations.push({ isDefault: true, expr });
          }
        }
        return { kind: "generic", controlExpr: this.lowerExpr(ctrlNode), associations, line, col };
      }

      case "PrimaryExpression": {
        const genericNode = node.namedChildren.find((c) => c.type === "GenericSelection");
        if (genericNode) return this.lowerExpr(genericNode);
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          const text = nameNode.text.trim();
          const nPos = cstPos(nameNode);
          if (text === "true") return { kind: "boolean", value: true, line: nPos.line, col: nPos.col };
          if (text === "false") return { kind: "boolean", value: false, line: nPos.line, col: nPos.col };
          if (text === "NULL") return { kind: "boolean", value: false, isNull: true, line: nPos.line, col: nPos.col };
          if (text === "TIME" || text === "DT" || text === "FIRST_STEP") {
            return { kind: "special", name: text, line: nPos.line, col: nPos.col };
          }
          if (text.startsWith(MS_PORT_PREFIX)) {
            return { kind: "port", portName: text.slice(MS_PORT_PREFIX.length), line: nPos.line, col: nPos.col };
          }
          return { kind: "var", name: text, line: nPos.line, col: nPos.col };
        }
        const numNode = node.childForFieldName("number");
        if (numNode) {
          const raw = numNode.text.trim();
          const nPos = cstPos(numNode);
          return { kind: "number", value: parseCNumberLiteral(raw), raw, line: nPos.line, col: nPos.col };
        }
        const strNode = node.childForFieldName("string");
        if (strNode) {
          const raw = strNode.text;
          const val = raw.length >= 2 && raw[0] === '"' && raw[raw.length - 1] === '"' ? raw.slice(1, -1) : raw;
          const sPos = cstPos(strNode);
          return { kind: "string", value: val, line: sPos.line, col: sPos.col };
        }
        const charNode = node.childForFieldName("char");
        if (charNode) {
          const raw = charNode.text;
          const cPos = cstPos(charNode);
          return { kind: "number", value: parseCCharLiteral(raw), raw, line: cPos.line, col: cPos.col };
        }
        const innerExpr = node.childForFieldName("expression") ?? node.namedChildren[0] ?? null;
        const loweredInner = this.lowerExpr(innerExpr);
        this.fakeCastNodes.delete(loweredInner);
        return loweredInner;
      }

      case "IDENTIFIER": {
        const text = node.text.trim();
        if (text === "true") return { kind: "boolean", value: true, line, col };
        if (text === "false") return { kind: "boolean", value: false, line, col };
        if (text === "NULL") return { kind: "boolean", value: false, isNull: true, line, col };
        if (text === "TIME" || text === "DT" || text === "FIRST_STEP") {
          return { kind: "special", name: text, line, col };
        }
        if (text.startsWith(MS_PORT_PREFIX)) {
          return { kind: "port", portName: text.slice(MS_PORT_PREFIX.length), line, col };
        }
        return { kind: "var", name: text, line, col };
      }

      case "BinaryExpression": {
        const leftNode = node.childForFieldName("left") ?? node.namedChildren[0] ?? null;
        const rightNode = node.childForFieldName("right") ?? node.namedChildren[1] ?? null;
        const opTok = node.children.find((c) => !c.isNamed)?.text.trim() as CBinaryOp | undefined;
        const op: CBinaryOp = opTok ?? "+";
        const left = this.lowerExpr(leftNode);
        const right = this.lowerExpr(rightNode);

        // Rebalance GLR `(ident) op1 y op2 z` when `(ident) op1 y` was misparsed as a cast
        if (left.kind === "binary" && this.fakeCastNodes.has(left)) {
          const p1 = C_BIN_PREC[left.op] ?? 0;
          const p2 = C_BIN_PREC[op] ?? 0;
          if (p1 < p2) {
            return {
              kind: "binary",
              op: left.op,
              left: left.left,
              right: {
                kind: "binary",
                op,
                left: left.right,
                right,
                line: left.right.line ?? line,
                col: left.right.col ?? col,
              },
              line: left.line ?? line,
              col: left.col ?? col,
            };
          }
        }

        return {
          kind: "binary",
          op,
          left,
          right,
          line: left.line ?? line,
          col: left.col ?? col,
        };
      }

      case "ConditionalExpression": {
        const cond = this.lowerExpr(node.childForFieldName("condition") ?? null);
        const thenExpr = this.lowerExpr(node.childForFieldName("consequence") ?? null);
        const elseExpr = this.lowerExpr(node.childForFieldName("alternative") ?? null);
        return { kind: "ternary", cond, thenExpr, elseExpr, line: cond.line ?? line, col: cond.col ?? col };
      }

      case "CastExpression": {
        const typeNode = node.childForFieldName("type") ?? null;
        const valNode = node.childForFieldName("value") ?? null;
        const typeInfo = this.extractTypeNameInfo(typeNode);

        // Disambiguate `(ident) - y` / `(ident) + y` / `(ident) * y` / `(ident) & y`
        // when `ident` is a variable (not a known typedef).
        if (
          typeInfo.isBareTypedefName &&
          typeInfo.bareName &&
          !this.knownTypedefs.has(typeInfo.bareName) &&
          valNode?.type === "UnaryExpression"
        ) {
          const unaryOp = valNode.children.find((c) => !c.isNamed)?.text.trim();
          const operandNode = valNode.childForFieldName("operand") ?? null;
          if (operandNode && (unaryOp === "-" || unaryOp === "+" || unaryOp === "*" || unaryOp === "&")) {
            const leftExpr: CExpr = typeInfo.bareName.startsWith(MS_PORT_PREFIX)
              ? { kind: "port", portName: typeInfo.bareName.slice(MS_PORT_PREFIX.length), line, col }
              : { kind: "var", name: typeInfo.bareName, line, col };
            const binExpr: CExpr = {
              kind: "binary",
              op: unaryOp,
              left: leftExpr,
              right: this.lowerExpr(operandNode),
              line,
              col,
            };
            this.fakeCastNodes.add(binExpr);
            return binExpr;
          }
        }

        return {
          kind: "cast",
          targetType: typeInfo.typeText,
          expr: this.lowerExpr(valNode),
          line,
          col,
        };
      }

      case "UnaryExpression": {
        const opTok = node.children.find((c) => !c.isNamed)?.text.trim();
        if (opTok === "_Alignof" || opTok === "alignof") {
          const typeArg = node.childForFieldName("type") ?? node.namedChildren[0] ?? null;
          if (typeArg?.type === "TypeName") {
            const info = this.extractTypeNameInfo(typeArg);
            return { kind: "alignof", targetType: info.typeText, line, col };
          }
          return { kind: "alignof", ...(typeArg ? { targetExpr: this.lowerExpr(typeArg) } : {}), line, col };
        }
        if (opTok === "sizeof") {
          const typeArg = node.childForFieldName("type") ?? node.childForFieldName("operand") ?? null;
          if (typeArg?.type === "TypeName") {
            const info = this.extractTypeNameInfo(typeArg);
            if (
              info.isBareTypedefName &&
              !this.metadata.typedefs.has(info.bareName) &&
              !this.metadata.structs.has(info.bareName) &&
              !this.metadata.enums.has(info.bareName)
            ) {
              return {
                kind: "sizeof",
                targetExpr: { kind: "var", name: info.bareName, line, col },
                fallbackSize: 4,
                line,
                col,
              };
            }
            const cleanType = info.typeText.trim();
            if (
              !cleanType.endsWith("*") &&
              (cleanType.startsWith("struct ") ||
                cleanType.startsWith("union ") ||
                this.metadata.structs.has(cleanType) ||
                this.metadata.typedefs.has(cleanType))
            ) {
              return {
                kind: "sizeof",
                targetType: info.typeText,
                fallbackSize: estimateSizeofType(info.typeText),
                line,
                col,
              };
            }
            return { kind: "number", value: estimateSizeofType(info.typeText), raw: node.text, line, col };
          }
          if (typeArg) {
            return { kind: "sizeof", targetExpr: this.lowerExpr(typeArg), fallbackSize: 4, line, col };
          }
          return { kind: "number", value: 4, raw: node.text, line, col };
        }

        const operand = node.childForFieldName("operand") ?? null;
        if (!operand) {
          return this.lowerExpr(node.namedChildren[0] ?? null);
        }

        if (opTok === "*") {
          return { kind: "deref", expr: this.lowerExpr(operand), line, col };
        }
        if (opTok === "&") {
          const target = this.lowerExpr(operand);
          const varName = target.kind === "var" ? target.name : "";
          return { kind: "addressof", varName, target, line, col };
        }
        if (opTok === "-" || opTok === "+" || opTok === "!" || opTok === "~") {
          return { kind: "unary", op: opTok, expr: this.lowerExpr(operand), line, col };
        }
        if (opTok === "++" || opTok === "--") {
          return {
            kind: "update",
            op: opTok,
            prefix: true,
            target: this.lowerExpr(operand),
            line,
            col,
          };
        }
        return this.lowerExpr(operand);
      }

      case "CallExpression":
        return this.lowerCallExpression(node);

      case "SubscriptExpression": {
        const arrNode = node.childForFieldName("array") ?? null;
        const idxNode = node.childForFieldName("index") ?? null;
        const arrExpr = this.lowerExpr(arrNode);
        const indexExpr = this.lowerExpr(idxNode);
        let arrayName = "";
        let needsBaseExpr = false;
        if (arrExpr.kind === "var") arrayName = arrExpr.name;
        else if (arrExpr.kind === "port") arrayName = `$${arrExpr.portName}`;
        else {
          needsBaseExpr = true;
          if (arrExpr.kind === "subscript") arrayName = arrExpr.arrayName;
          else if (arrExpr.kind === "member") {
            const base = arrExpr.object.kind === "var" ? arrExpr.object.name : "";
            arrayName = base ? `${base}${arrExpr.isArrow ? "->" : "."}${arrExpr.field}` : arrExpr.field;
          }
        }
        return {
          kind: "subscript",
          arrayName,
          ...(needsBaseExpr ? { baseExpr: arrExpr } : {}),
          indexExpr,
          line,
          col,
        };
      }

      case "MemberExpression":
      case "PointerMemberExpression": {
        const targetNode = node.childForFieldName("target") ?? node.namedChildren[0] ?? null;
        const fieldNode = node.childForFieldName("field") ?? node.namedChildren[1] ?? null;
        const isArrow = node.type === "PointerMemberExpression";
        return {
          kind: "member",
          object: this.lowerExpr(targetNode),
          field: fieldNode?.text.trim() ?? "",
          isArrow,
          line,
          col,
        };
      }

      case "PostfixIncrement": {
        const operand = node.childForFieldName("operand") ?? node.namedChildren[0] ?? null;
        const opTok = node.children.find((c) => !c.isNamed)?.text.trim();
        return {
          kind: "update",
          op: opTok === "--" ? "--" : "++",
          prefix: false,
          target: this.lowerExpr(operand),
          line,
          col,
        };
      }

      case "AssignmentExpression": {
        const leftNode = node.childForFieldName("left") ?? null;
        const opText = (node.childForFieldName("operator")?.text.trim() ?? "=") as Extract<
          CExpr,
          { kind: "assignExpr" }
        >["op"];
        const rightNode = node.childForFieldName("right") ?? null;
        if (leftNode && rightNode) {
          return {
            kind: "assignExpr",
            target: this.lowerExpr(leftNode),
            op: opText,
            value: this.lowerExpr(rightNode),
            line,
            col,
          };
        }
        return this.lowerExpr(rightNode);
      }

      case "CompoundLiteral": {
        const typeNode = node.childForFieldName("type") ?? null;
        const initListNode = node.childForFieldName("initializer") ?? null;
        const typeInfo = this.extractTypeNameInfo(typeNode);
        const initItems = initListNode ? this.collectInitializerItems(initListNode) : [];
        return { kind: "compoundLiteral", targetType: typeInfo.typeText, initItems, line, col };
      }

      default:
        return { kind: "number", value: 0, line, col };
    }
  }
}

/**
 * Parses C source code into procedural `CStmt[]` AST using the `@modelscript/c`
 * WebAssembly GLR parser (`parser.wasm`) after line-preserving preprocessor blanking.
 */
export function parseCScript(source: string): CStmt[] {
  const sanitized = sanitizeCSourceForWasmParser(source);
  const parser = getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
  const tree = parser.parse(sanitized);
  const root = (tree?.rootNode as SyntaxNode | undefined) ?? null;
  if (!root) return [];
  return new CCstLowerer().lowerRoot(root);
}
