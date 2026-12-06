// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ISO 10303-11 EXPRESS (`.exp`) zero-regex-backtracking lexer, recursive-descent
 * parser, and TypeScript schema code generator for IFC4 / IFC4X3 schemas.
 */

export type ExpressAggregationKind = "LIST" | "SET" | "ARRAY" | "BAG";

export interface ExpressCollectionSpec {
  kind: ExpressAggregationKind;
  lowerBound?: string;
  upperBound?: string;
  unique?: boolean;
  optionalElement?: boolean;
}

export interface ExpressTypeRef {
  /** Base or innermost named/primitive type (e.g., "IfcLabel", "REAL", "STRING"). */
  baseType: string;
  /** Outer-to-inner aggregation wrappers, if any. */
  collections: ExpressCollectionSpec[];
  /** True when wrapped in one or more LIST/SET/ARRAY/BAG collections. */
  isCollection: boolean;
  /** Optional width/precision suffix (e.g., "(22) FIXED"). */
  widthSpec?: string;
  /** Normalized EXPRESS type representation. */
  raw: string;
}

export interface ExpressWhereRule {
  name: string;
  expression: string;
}

export interface ExpressUniqueRule {
  name?: string;
  attributes: string[];
}

export interface ExpressTypeDecl {
  kind: "enumeration" | "select" | "defined";
  name: string;
  enumValues?: string[];
  selectTypes?: string[];
  underlyingType?: ExpressTypeRef;
  whereRules: ExpressWhereRule[];
  extensible?: boolean;
  basedOn?: string;
}

export interface ExpressEntityAttribute {
  name: string;
  type: ExpressTypeRef;
  optional: boolean;
  isRedeclaration?: boolean;
  redeclaredFrom?: string;
}

export interface ExpressDeriveAttribute {
  name: string;
  type: ExpressTypeRef;
  expression: string;
  isRedeclaration?: boolean;
  redeclaredFrom?: string;
}

export interface ExpressInverseAttribute {
  name: string;
  collection?: ExpressCollectionSpec;
  entityName: string;
  forAttribute: string;
  isRedeclaration?: boolean;
}

export interface ExpressEntityDecl {
  name: string;
  isAbstract: boolean;
  supertypeOf?: string[];
  supertypeExpr?: string;
  subtypeOf: string[];
  attributes: ExpressEntityAttribute[];
  deriveAttributes: ExpressDeriveAttribute[];
  inverseAttributes: ExpressInverseAttribute[];
  uniqueRules: ExpressUniqueRule[];
  whereRules: ExpressWhereRule[];
}

export interface ExpressSchemaAst {
  schemaName: string;
  types: ExpressTypeDecl[];
  entities: ExpressEntityDecl[];
  auxiliaryDeclarations: Array<{ kind: string; name: string }>;
}

type TokenKind = "ident" | "number" | "string" | "symbol" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
  line: number;
  column: number;
}

function isWhitespace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
}

function isAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdentPart(c: number): boolean {
  return isAlpha(c) || isDigit(c);
}

/**
 * Character-by-character ISO 10303-11 EXPRESS tokenizer.
 * Handles nested `(* ... *)` block comments, `-- ...` line comments,
 * single-quoted strings with `''` escapes, numbers, identifiers, and operators
 * in strict O(n) linear time with zero regexes.
 */
function tokenizeExpress(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  const colOf = (pos: number): number => pos - lineStart + 1;

  while (i < len) {
    const ch = source.charCodeAt(i);

    if (isWhitespace(ch)) {
      if (ch === 10) {
        line++;
        lineStart = i + 1;
      }
      i++;
      continue;
    }

    // Line comment: -- ... \n
    if (ch === 45 && i + 1 < len && source.charCodeAt(i + 1) === 45) {
      i += 2;
      while (i < len && source.charCodeAt(i) !== 10) {
        i++;
      }
      continue;
    }

    // Nested block comment: (* ... *)
    if (ch === 40 && i + 1 < len && source.charCodeAt(i + 1) === 42) {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const c = source.charCodeAt(i);
        if (c === 10) {
          line++;
          lineStart = i + 1;
          i++;
        } else if (c === 40 && i + 1 < len && source.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (c === 42 && i + 1 < len && source.charCodeAt(i + 1) === 41) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) {
        throw new SyntaxError(`Unterminated EXPRESS block comment (* ... *) at line ${line}`);
      }
      continue;
    }

    // Single-quoted string literal with '' escape
    if (ch === 39) {
      const startLine = line;
      const startCol = colOf(i);
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 10) {
          line++;
          lineStart = i + 1;
        }
        if (c === 39) {
          if (i + 1 < len && source.charCodeAt(i + 1) === 39) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new SyntaxError(`Unterminated EXPRESS string literal at line ${startLine}:${startCol}`);
      }
      const raw = source.slice(start, i);
      tokens.push({ kind: "string", value: raw, upper: raw, line: startLine, column: startCol });
      continue;
    }

    // Double-quoted encoded string literal
    if (ch === 34) {
      const startLine = line;
      const startCol = colOf(i);
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 10) {
          line++;
          lineStart = i + 1;
        }
        if (c === 34) {
          if (i + 1 < len && source.charCodeAt(i + 1) === 34) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new SyntaxError(`Unterminated EXPRESS encoded string at line ${startLine}:${startCol}`);
      }
      const raw = source.slice(start, i);
      tokens.push({ kind: "string", value: raw, upper: raw, line: startLine, column: startCol });
      continue;
    }

    // Identifier / Keyword
    if (isAlpha(ch)) {
      const startCol = colOf(i);
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) {
        i++;
      }
      const value = source.slice(start, i);
      tokens.push({ kind: "ident", value, upper: value.toUpperCase(), line, column: startCol });
      continue;
    }

    // Numeric literal (integer or real with optional exponent)
    if (isDigit(ch)) {
      const startCol = colOf(i);
      const start = i;
      i++;
      while (i < len && isDigit(source.charCodeAt(i))) {
        i++;
      }
      if (i < len && source.charCodeAt(i) === 46) {
        // '.' could be decimal point (e.g., 0. or 1.5)
        i++;
        while (i < len && isDigit(source.charCodeAt(i))) {
          i++;
        }
      }
      if (i < len && (source.charCodeAt(i) === 101 || source.charCodeAt(i) === 69)) {
        const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
        const hasSign = next === 43 || next === 45;
        const digitIdx = hasSign ? i + 2 : i + 1;
        if (digitIdx < len && isDigit(source.charCodeAt(digitIdx))) {
          i = digitIdx + 1;
          while (i < len && isDigit(source.charCodeAt(i))) {
            i++;
          }
        }
      }
      const value = source.slice(start, i);
      tokens.push({ kind: "number", value, upper: value.toUpperCase(), line, column: startCol });
      continue;
    }

    // Multi-character symbols
    const startCol = colOf(i);
    if (ch === 58) {
      // :=:  :<>:  :=  :
      if (i + 2 < len && source.charCodeAt(i + 1) === 61 && source.charCodeAt(i + 2) === 58) {
        tokens.push({ kind: "symbol", value: ":=:", upper: ":=:", line, column: startCol });
        i += 3;
        continue;
      }
      if (
        i + 3 < len &&
        source.charCodeAt(i + 1) === 60 &&
        source.charCodeAt(i + 2) === 62 &&
        source.charCodeAt(i + 3) === 58
      ) {
        tokens.push({ kind: "symbol", value: ":<>:", upper: ":<>:", line, column: startCol });
        i += 4;
        continue;
      }
      if (i + 1 < len && source.charCodeAt(i + 1) === 61) {
        tokens.push({ kind: "symbol", value: ":=", upper: ":=", line, column: startCol });
        i += 2;
        continue;
      }
    } else if (ch === 60 && i + 1 < len) {
      const next = source.charCodeAt(i + 1);
      if (next === 61 || next === 62) {
        const value = source.slice(i, i + 2);
        tokens.push({ kind: "symbol", value, upper: value, line, column: startCol });
        i += 2;
        continue;
      }
    } else if (ch === 62 && i + 1 < len && source.charCodeAt(i + 1) === 61) {
      tokens.push({ kind: "symbol", value: ">=", upper: ">=", line, column: startCol });
      i += 2;
      continue;
    } else if (ch === 124 && i + 1 < len && source.charCodeAt(i + 1) === 124) {
      tokens.push({ kind: "symbol", value: "||", upper: "||", line, column: startCol });
      i += 2;
      continue;
    } else if (ch === 42 && i + 1 < len && source.charCodeAt(i + 1) === 42) {
      tokens.push({ kind: "symbol", value: "**", upper: "**", line, column: startCol });
      i += 2;
      continue;
    }

    const sym = source.charAt(i);
    tokens.push({ kind: "symbol", value: sym, upper: sym, line, column: startCol });
    i++;
  }

  tokens.push({ kind: "eof", value: "", upper: "", line, column: colOf(i) });
  return tokens;
}

const AGGREGATION_KEYWORDS = new Set<string>(["LIST", "SET", "ARRAY", "BAG"]);
const ENTITY_SECTION_KEYWORDS = new Set<string>(["DERIVE", "INVERSE", "UNIQUE", "WHERE", "END_ENTITY"]);
const SUPERTYPE_KEYWORDS = new Set<string>(["ONEOF", "ANDOR", "AND"]);

/**
 * Format a slice of tokens back into clean, single-line normalized EXPRESS text.
 */
function formatTokens(slice: Token[]): string {
  let out = "";
  for (let i = 0; i < slice.length; i++) {
    const tok = slice[i]!;
    const prev = i > 0 ? slice[i - 1]! : undefined;
    if (!prev) {
      out += tok.value;
      continue;
    }
    const noSpaceBefore =
      tok.value === "," ||
      tok.value === ";" ||
      tok.value === ")" ||
      tok.value === "]" ||
      tok.value === "." ||
      tok.value === "\\" ||
      (tok.value === "(" && prev.kind === "ident" && isFunctionCallOrWidth(prev.upper)) ||
      (tok.value === ":" && prev.value === "[") ||
      (tok.value === "]" && prev.value === "?");
    const noSpaceAfterPrev =
      prev.value === "(" ||
      prev.value === "[" ||
      prev.value === "." ||
      prev.value === "\\" ||
      (prev.value === ":" && (tok.value === "?" || tok.kind === "number"));

    if (noSpaceBefore || noSpaceAfterPrev) {
      out += tok.value;
    } else {
      out += " " + tok.value;
    }
  }
  return out;
}

function isFunctionCallOrWidth(upper: string): boolean {
  return upper !== "OF" && upper !== "SELECT" && upper !== "ONEOF" && upper !== "ANDOR" && upper !== "AND";
}

class ExpressParser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    return idx < this.tokens.length ? this.tokens[idx]! : this.tokens[this.tokens.length - 1]!;
  }

  private advance(): Token {
    const tok = this.peek();
    if (tok.kind !== "eof") {
      this.pos++;
    }
    return tok;
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "ident" && tok.upper === kw;
  }

  private isSymbol(sym: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "symbol" && tok.value === sym;
  }

  private expectKeyword(kw: string): Token {
    const tok = this.peek();
    if (tok.kind !== "ident" || tok.upper !== kw) {
      throw new SyntaxError(
        `Expected EXPRESS keyword '${kw}' but found '${tok.value || "EOF"}' at line ${tok.line}:${tok.column}`,
      );
    }
    return this.advance();
  }

  private expectSymbol(sym: string): Token {
    const tok = this.peek();
    if (tok.kind !== "symbol" || tok.value !== sym) {
      throw new SyntaxError(`Expected '${sym}' but found '${tok.value || "EOF"}' at line ${tok.line}:${tok.column}`);
    }
    return this.advance();
  }

  private expectIdent(context: string): Token {
    const tok = this.peek();
    if (tok.kind !== "ident") {
      throw new SyntaxError(
        `Expected identifier for ${context} but found '${tok.value || "EOF"}' at line ${tok.line}:${tok.column}`,
      );
    }
    return this.advance();
  }

  parseSchema(): ExpressSchemaAst {
    this.expectKeyword("SCHEMA");
    const schemaNameTok = this.expectIdent("schema name");
    // Optional schema version string in ISO 10303-11:2004
    if (this.peek().kind === "string") {
      this.advance();
    }
    this.expectSymbol(";");

    const types: ExpressTypeDecl[] = [];
    const entities: ExpressEntityDecl[] = [];
    const auxiliaryDeclarations: Array<{ kind: string; name: string }> = [];

    while (this.peek().kind !== "eof" && !this.isKeyword("END_SCHEMA")) {
      if (this.isKeyword("TYPE")) {
        types.push(this.parseTypeDecl());
      } else if (this.isKeyword("ENTITY")) {
        entities.push(this.parseEntityDecl());
      } else if (this.isKeyword("FUNCTION")) {
        const name = this.skipBlockDeclaration("FUNCTION", "END_FUNCTION");
        auxiliaryDeclarations.push({ kind: "FUNCTION", name });
      } else if (this.isKeyword("RULE")) {
        const name = this.skipBlockDeclaration("RULE", "END_RULE");
        auxiliaryDeclarations.push({ kind: "RULE", name });
      } else if (this.isKeyword("CONSTANT")) {
        this.skipBlockDeclaration("CONSTANT", "END_CONSTANT");
        auxiliaryDeclarations.push({ kind: "CONSTANT", name: "CONSTANT" });
      } else if (this.isKeyword("SUBTYPE_CONSTRAINT")) {
        const name = this.skipBlockDeclaration("SUBTYPE_CONSTRAINT", "END_SUBTYPE_CONSTRAINT");
        auxiliaryDeclarations.push({ kind: "SUBTYPE_CONSTRAINT", name });
      } else if (this.isKeyword("PROCEDURE")) {
        const name = this.skipBlockDeclaration("PROCEDURE", "END_PROCEDURE");
        auxiliaryDeclarations.push({ kind: "PROCEDURE", name });
      } else if (this.isKeyword("USE") || this.isKeyword("REFERENCE")) {
        const kind = this.advance().upper;
        this.consumeUntilSemicolon();
        auxiliaryDeclarations.push({ kind, name: kind });
      } else {
        const unexpected = this.peek();
        throw new SyntaxError(
          `Unexpected token '${unexpected.value}' at schema level (line ${unexpected.line}:${unexpected.column})`,
        );
      }
    }

    this.expectKeyword("END_SCHEMA");
    if (this.isSymbol(";")) {
      this.advance();
    }

    return {
      schemaName: schemaNameTok.value,
      types,
      entities,
      auxiliaryDeclarations,
    };
  }

  private skipBlockDeclaration(startKw: string, endKw: string): string {
    this.expectKeyword(startKw);
    let name = startKw;
    if (this.peek().kind === "ident" && startKw !== "CONSTANT") {
      name = this.advance().value;
    }
    while (this.peek().kind !== "eof" && !this.isKeyword(endKw)) {
      this.advance();
    }
    this.expectKeyword(endKw);
    if (this.isSymbol(";")) {
      this.advance();
    }
    return name;
  }

  private consumeUntilSemicolon(): void {
    let parenDepth = 0;
    while (this.peek().kind !== "eof") {
      const tok = this.advance();
      if (tok.kind === "symbol") {
        if (tok.value === "(") parenDepth++;
        else if (tok.value === ")" && parenDepth > 0) parenDepth--;
        else if (tok.value === ";" && parenDepth === 0) break;
      }
    }
  }

  private parseTypeDecl(): ExpressTypeDecl {
    this.expectKeyword("TYPE");
    const name = this.expectIdent("TYPE name").value;
    this.expectSymbol("=");

    let extensible = false;
    let basedOn: string | undefined;

    if (this.isKeyword("EXTENSIBLE")) {
      extensible = true;
      this.advance();
      if (this.isKeyword("GENERIC_ENTITY")) {
        this.advance();
      }
    }

    if (this.isKeyword("ENUMERATION")) {
      this.advance();
      const enumValues: string[] = [];
      if (this.isKeyword("BASED_ON")) {
        this.advance();
        basedOn = this.expectIdent("BASED_ON type").value;
        if (this.isKeyword("WITH")) {
          this.advance();
          enumValues.push(...this.parseIdentListInParens("ENUMERATION WITH"));
        }
      } else {
        this.expectKeyword("OF");
        enumValues.push(...this.parseIdentListInParens("ENUMERATION OF"));
      }
      this.expectSymbol(";");

      const whereRules = this.isKeyword("WHERE") ? this.parseWhereSection("END_TYPE") : [];
      this.expectKeyword("END_TYPE");
      this.expectSymbol(";");

      return {
        kind: "enumeration",
        name,
        enumValues,
        whereRules,
        ...(extensible ? { extensible } : {}),
        ...(basedOn ? { basedOn } : {}),
      };
    }

    if (this.isKeyword("SELECT")) {
      this.advance();
      const selectTypes: string[] = [];
      if (this.isKeyword("BASED_ON")) {
        this.advance();
        basedOn = this.expectIdent("BASED_ON select").value;
        if (this.isKeyword("WITH")) {
          this.advance();
          selectTypes.push(...this.parseIdentListInParens("SELECT WITH"));
        }
      } else {
        selectTypes.push(...this.parseIdentListInParens("SELECT"));
      }
      this.expectSymbol(";");

      const whereRules = this.isKeyword("WHERE") ? this.parseWhereSection("END_TYPE") : [];
      this.expectKeyword("END_TYPE");
      this.expectSymbol(";");

      return {
        kind: "select",
        name,
        selectTypes,
        whereRules,
        ...(extensible ? { extensible } : {}),
        ...(basedOn ? { basedOn } : {}),
      };
    }

    // Defined / collection / scalar / measured type
    const underlyingType = this.parseTypeRef();
    this.expectSymbol(";");

    const whereRules = this.isKeyword("WHERE") ? this.parseWhereSection("END_TYPE") : [];
    this.expectKeyword("END_TYPE");
    this.expectSymbol(";");

    return {
      kind: "defined",
      name,
      underlyingType,
      whereRules,
    };
  }

  private parseIdentListInParens(context: string): string[] {
    this.expectSymbol("(");
    const items: string[] = [];
    while (this.peek().kind !== "eof" && !this.isSymbol(")")) {
      items.push(this.expectIdent(context).value);
      if (this.isSymbol(",")) {
        this.advance();
      } else {
        break;
      }
    }
    this.expectSymbol(")");
    return items;
  }

  private parseCollectionSpec(): ExpressCollectionSpec {
    const kindTok = this.advance();
    const kind = kindTok.upper as ExpressAggregationKind;
    let lowerBound: string | undefined;
    let upperBound: string | undefined;

    if (this.isSymbol("[")) {
      this.advance();
      const lowerToks: Token[] = [];
      while (this.peek().kind !== "eof" && !this.isSymbol(":")) {
        lowerToks.push(this.advance());
      }
      this.expectSymbol(":");
      const upperToks: Token[] = [];
      while (this.peek().kind !== "eof" && !this.isSymbol("]")) {
        upperToks.push(this.advance());
      }
      this.expectSymbol("]");
      lowerBound = formatTokens(lowerToks);
      upperBound = formatTokens(upperToks);
    }

    this.expectKeyword("OF");

    let optionalElement = false;
    let unique = false;
    while (this.isKeyword("OPTIONAL") || this.isKeyword("UNIQUE")) {
      if (this.isKeyword("OPTIONAL")) {
        optionalElement = true;
        this.advance();
      } else if (this.isKeyword("UNIQUE")) {
        unique = true;
        this.advance();
      }
    }

    const spec: ExpressCollectionSpec = { kind };
    if (lowerBound !== undefined) spec.lowerBound = lowerBound;
    if (upperBound !== undefined) spec.upperBound = upperBound;
    if (unique) spec.unique = true;
    if (optionalElement) spec.optionalElement = true;
    return spec;
  }

  private parseTypeRef(): ExpressTypeRef {
    const startPos = this.pos;
    const collections: ExpressCollectionSpec[] = [];

    while (this.peek().kind === "ident" && AGGREGATION_KEYWORDS.has(this.peek().upper)) {
      collections.push(this.parseCollectionSpec());
    }

    const baseTok = this.expectIdent("type reference");
    const baseType = baseTok.value;
    let widthSpec: string | undefined;

    if (this.isSymbol("(")) {
      const widthStart = this.pos;
      this.consumeBalancedParens();
      if (this.isKeyword("FIXED")) {
        this.advance();
      }
      widthSpec = formatTokens(this.tokens.slice(widthStart, this.pos));
    } else if (this.isKeyword("FIXED")) {
      this.advance();
      widthSpec = "FIXED";
    }

    const raw = formatTokens(this.tokens.slice(startPos, this.pos));
    return {
      baseType,
      collections,
      isCollection: collections.length > 0,
      ...(widthSpec !== undefined ? { widthSpec } : {}),
      raw,
    };
  }

  private consumeBalancedParens(): Token[] {
    this.expectSymbol("(");
    const inner: Token[] = [];
    let depth = 1;
    while (this.peek().kind !== "eof" && depth > 0) {
      const tok = this.advance();
      if (tok.kind === "symbol" && tok.value === "(") {
        depth++;
        inner.push(tok);
      } else if (tok.kind === "symbol" && tok.value === ")") {
        depth--;
        if (depth > 0) inner.push(tok);
      } else {
        inner.push(tok);
      }
    }
    if (depth !== 0) {
      throw new SyntaxError("Unbalanced parentheses in EXPRESS specification");
    }
    return inner;
  }

  private parseEntityDecl(): ExpressEntityDecl {
    this.expectKeyword("ENTITY");
    const name = this.expectIdent("ENTITY name").value;

    let isAbstract = false;
    let supertypeOf: string[] | undefined;
    let supertypeExpr: string | undefined;
    const subtypeOf: string[] = [];

    while (this.peek().kind !== "eof" && !this.isSymbol(";")) {
      if (this.isKeyword("ABSTRACT")) {
        isAbstract = true;
        this.advance();
      } else if (this.isKeyword("SUPERTYPE")) {
        this.advance();
        if (this.isKeyword("OF")) {
          this.advance();
          const inner = this.consumeBalancedParens();
          supertypeExpr = formatTokens(inner);
          supertypeOf = [];
          for (const tok of inner) {
            if (tok.kind === "ident" && !SUPERTYPE_KEYWORDS.has(tok.upper)) {
              supertypeOf.push(tok.value);
            }
          }
        }
      } else if (this.isKeyword("SUBTYPE")) {
        this.advance();
        this.expectKeyword("OF");
        subtypeOf.push(...this.parseIdentListInParens("SUBTYPE OF"));
      } else {
        const tok = this.peek();
        throw new SyntaxError(
          `Unexpected token '${tok.value}' in ENTITY '${name}' header at line ${tok.line}:${tok.column}`,
        );
      }
    }
    this.expectSymbol(";");

    const attributes: ExpressEntityAttribute[] = [];
    const deriveAttributes: ExpressDeriveAttribute[] = [];
    const inverseAttributes: ExpressInverseAttribute[] = [];
    const uniqueRules: ExpressUniqueRule[] = [];
    const whereRules: ExpressWhereRule[] = [];

    // Explicit attributes appear prior to DERIVE / INVERSE / UNIQUE / WHERE / END_ENTITY
    while (this.peek().kind !== "eof" && !ENTITY_SECTION_KEYWORDS.has(this.peek().upper)) {
      attributes.push(...this.parseExplicitAttributeDecl());
    }

    while (this.peek().kind !== "eof" && !this.isKeyword("END_ENTITY")) {
      if (this.isKeyword("DERIVE")) {
        this.advance();
        while (this.peek().kind !== "eof" && !ENTITY_SECTION_KEYWORDS.has(this.peek().upper)) {
          deriveAttributes.push(this.parseDeriveAttributeDecl());
        }
      } else if (this.isKeyword("INVERSE")) {
        this.advance();
        while (this.peek().kind !== "eof" && !ENTITY_SECTION_KEYWORDS.has(this.peek().upper)) {
          inverseAttributes.push(this.parseInverseAttributeDecl());
        }
      } else if (this.isKeyword("UNIQUE")) {
        this.advance();
        while (this.peek().kind !== "eof" && !ENTITY_SECTION_KEYWORDS.has(this.peek().upper)) {
          uniqueRules.push(this.parseUniqueRule());
        }
      } else if (this.isKeyword("WHERE")) {
        whereRules.push(...this.parseWhereSection("END_ENTITY"));
      } else {
        const tok = this.peek();
        throw new SyntaxError(
          `Unexpected token '${tok.value}' in ENTITY '${name}' body at line ${tok.line}:${tok.column}`,
        );
      }
    }

    this.expectKeyword("END_ENTITY");
    this.expectSymbol(";");

    return {
      name,
      isAbstract,
      ...(supertypeOf !== undefined ? { supertypeOf } : {}),
      ...(supertypeExpr !== undefined ? { supertypeExpr } : {}),
      subtypeOf,
      attributes,
      deriveAttributes,
      inverseAttributes,
      uniqueRules,
      whereRules,
    };
  }

  private parseAttrNameOrRedeclaration(): {
    names: string[];
    isRedeclaration: boolean;
    redeclaredFrom?: string;
  } {
    if (this.isKeyword("SELF") && this.isSymbol("\\", 1)) {
      this.advance(); // SELF
      this.advance(); // \
      const superName = this.expectIdent("redeclared supertype").value;
      this.expectSymbol(".");
      const attrName = this.expectIdent("redeclared attribute").value;
      return { names: [attrName], isRedeclaration: true, redeclaredFrom: superName };
    }

    const names: string[] = [];
    names.push(this.expectIdent("attribute name").value);
    while (this.isSymbol(",")) {
      this.advance();
      names.push(this.expectIdent("attribute name").value);
    }
    return { names, isRedeclaration: false };
  }

  private parseExplicitAttributeDecl(): ExpressEntityAttribute[] {
    const { names, isRedeclaration, redeclaredFrom } = this.parseAttrNameOrRedeclaration();
    this.expectSymbol(":");
    let optional = false;
    if (this.isKeyword("OPTIONAL")) {
      optional = true;
      this.advance();
    }
    const type = this.parseTypeRef();
    this.expectSymbol(";");

    return names.map((name) => ({
      name,
      type,
      optional,
      ...(isRedeclaration ? { isRedeclaration: true, redeclaredFrom } : {}),
    }));
  }

  private parseDeriveAttributeDecl(): ExpressDeriveAttribute {
    const { names, isRedeclaration, redeclaredFrom } = this.parseAttrNameOrRedeclaration();
    const name = names[0]!;
    this.expectSymbol(":");
    const type = this.parseTypeRef();
    this.expectSymbol(":=");
    const exprTokens = this.readTokensUntilSemicolon();
    return {
      name,
      type,
      expression: formatTokens(exprTokens),
      ...(isRedeclaration ? { isRedeclaration: true, redeclaredFrom } : {}),
    };
  }

  private parseInverseAttributeDecl(): ExpressInverseAttribute {
    const { names, isRedeclaration } = this.parseAttrNameOrRedeclaration();
    const name = names[0]!;
    this.expectSymbol(":");

    let collection: ExpressCollectionSpec | undefined;
    if (this.peek().kind === "ident" && (this.isKeyword("SET") || this.isKeyword("BAG"))) {
      collection = this.parseCollectionSpec();
    }

    const entityName = this.expectIdent("INVERSE target entity").value;
    this.expectKeyword("FOR");
    const forAttribute = this.expectIdent("INVERSE target attribute").value;
    this.expectSymbol(";");

    return {
      name,
      ...(collection ? { collection } : {}),
      entityName,
      forAttribute,
      ...(isRedeclaration ? { isRedeclaration: true } : {}),
    };
  }

  private parseUniqueRule(): ExpressUniqueRule {
    let name: string | undefined;
    if (this.peek().kind === "ident" && this.isSymbol(":", 1)) {
      name = this.advance().value;
      this.advance(); // :
    }

    const attributes: string[] = [];
    while (this.peek().kind !== "eof" && !this.isSymbol(";")) {
      if (this.isKeyword("SELF") && this.isSymbol("\\", 1)) {
        this.advance();
        this.advance();
        const sup = this.expectIdent("UNIQUE supertype").value;
        this.expectSymbol(".");
        const attr = this.expectIdent("UNIQUE attribute").value;
        attributes.push(`SELF\\${sup}.${attr}`);
      } else {
        attributes.push(this.expectIdent("UNIQUE attribute").value);
      }
      if (this.isSymbol(",")) {
        this.advance();
      } else {
        break;
      }
    }
    this.expectSymbol(";");

    return { ...(name !== undefined ? { name } : {}), attributes };
  }

  private parseWhereSection(stopKeyword: string): ExpressWhereRule[] {
    this.expectKeyword("WHERE");
    const rules: ExpressWhereRule[] = [];
    let unnamedCounter = 1;

    while (this.peek().kind !== "eof" && !this.isKeyword(stopKeyword)) {
      let ruleName: string;
      if (this.peek().kind === "ident" && this.isSymbol(":", 1)) {
        ruleName = this.advance().value;
        this.advance(); // ':'
      } else {
        ruleName = `WR${unnamedCounter++}`;
      }
      const exprTokens = this.readTokensUntilSemicolon();
      rules.push({
        name: ruleName,
        expression: formatTokens(exprTokens),
      });
    }

    return rules;
  }

  private readTokensUntilSemicolon(): Token[] {
    const collected: Token[] = [];
    let parenDepth = 0;
    let bracketDepth = 0;
    while (this.peek().kind !== "eof") {
      const tok = this.advance();
      if (tok.kind === "symbol") {
        if (tok.value === "(") parenDepth++;
        else if (tok.value === ")" && parenDepth > 0) parenDepth--;
        else if (tok.value === "[") bracketDepth++;
        else if (tok.value === "]" && bracketDepth > 0) bracketDepth--;
        else if (tok.value === ";" && parenDepth === 0 && bracketDepth === 0) {
          return collected;
        }
      }
      collected.push(tok);
    }
    throw new SyntaxError("Unexpected EOF while expecting ';' in EXPRESS statement");
  }
}

/**
 * Parse an ISO 10303-11 EXPRESS schema text into a structured AST.
 * Uses a zero-regex-backtracking linear-time character scanner and recursive-descent parser.
 */
export function parseExpressSchema(expText: string): ExpressSchemaAst {
  const tokens = tokenizeExpress(expText);
  const parser = new ExpressParser(tokens);
  return parser.parseSchema();
}

/**
 * Emit a self-contained, strictly-typed TypeScript schema module matching
 * `@modelscript/ifc`'s `IfcSchemaEntityDef` and `IFC_ENUMS` conventions.
 */
export function emitTypeScriptSchemaModule(ast: ExpressSchemaAst): string {
  const lines: string[] = [];

  lines.push("// SPDX-License-Identifier: AGPL-3.0-or-later");
  lines.push(`// Auto-generated from EXPRESS schema ${ast.schemaName} by @modelscript/ifc schema-gen.`);
  lines.push("");
  lines.push("export interface IfcSchemaAttribute {");
  lines.push("  name: string;");
  lines.push("  type: string;");
  lines.push("  optional: boolean;");
  lines.push("  isList?: boolean;");
  lines.push("}");
  lines.push("");
  lines.push("export interface IfcSchemaEntityDef {");
  lines.push("  supertype?: string;");
  lines.push("  abstract?: boolean;");
  lines.push("  attributes: IfcSchemaAttribute[];");
  lines.push("  doc: string;");
  lines.push("}");
  lines.push("");
  lines.push(`export const GENERATED_SCHEMA_NAME: string = ${JSON.stringify(ast.schemaName)};`);
  lines.push("");

  // Entities
  lines.push("export const GENERATED_IFC_ENTITIES: Record<string, IfcSchemaEntityDef> = {");
  for (const entity of ast.entities) {
    const key = entity.name.toUpperCase();
    lines.push(`  ${JSON.stringify(key)}: {`);
    if (entity.subtypeOf.length > 0) {
      lines.push(`    supertype: ${JSON.stringify(entity.subtypeOf[0]!.toUpperCase())},`);
    }
    if (entity.isAbstract) {
      lines.push("    abstract: true,");
    }
    const explicitAttrs = entity.attributes.filter((attr) => !attr.isRedeclaration);
    if (explicitAttrs.length === 0) {
      lines.push("    attributes: [],");
    } else {
      lines.push("    attributes: [");
      for (const attr of explicitAttrs) {
        const entry = attr.type.isCollection
          ? {
              name: attr.name,
              type: attr.type.baseType,
              optional: attr.optional,
              isList: true,
            }
          : {
              name: attr.name,
              type: attr.type.baseType,
              optional: attr.optional,
            };
        lines.push(`      ${JSON.stringify(entry)},`);
      }
      lines.push("    ],");
    }
    const docParts: string[] = [`EXPRESS entity ${entity.name}`];
    if (entity.subtypeOf.length > 0) {
      docParts.push(`subtype of ${entity.subtypeOf.join(", ")}`);
    }
    lines.push(`    doc: ${JSON.stringify(docParts.join(" — ") + ".")},`);
    lines.push("  },");
  }
  lines.push("};");
  lines.push("");

  // Enums
  lines.push("export const GENERATED_IFC_ENUMS: Record<string, string[]> = {");
  for (const typeDecl of ast.types) {
    if (typeDecl.kind === "enumeration" && typeDecl.enumValues) {
      lines.push(`  ${JSON.stringify(typeDecl.name)}: ${JSON.stringify(typeDecl.enumValues)},`);
    }
  }
  lines.push("};");
  lines.push("");

  // Selects
  lines.push("export const GENERATED_IFC_SELECTS: Record<string, string[]> = {");
  for (const typeDecl of ast.types) {
    if (typeDecl.kind === "select" && typeDecl.selectTypes) {
      lines.push(`  ${JSON.stringify(typeDecl.name)}: ${JSON.stringify(typeDecl.selectTypes)},`);
    }
  }
  lines.push("};");
  lines.push("");

  // WHERE rules (from both TYPE and ENTITY declarations)
  lines.push("export const GENERATED_IFC_WHERE_RULES: Record<string, Record<string, string>> = {");
  for (const typeDecl of ast.types) {
    if (typeDecl.whereRules.length > 0) {
      const ruleMap: Record<string, string> = {};
      for (const rule of typeDecl.whereRules) {
        ruleMap[rule.name] = rule.expression;
      }
      lines.push(`  ${JSON.stringify(typeDecl.name)}: ${JSON.stringify(ruleMap)},`);
    }
  }
  for (const entity of ast.entities) {
    if (entity.whereRules.length > 0) {
      const ruleMap: Record<string, string> = {};
      for (const rule of entity.whereRules) {
        ruleMap[rule.name] = rule.expression;
      }
      lines.push(`  ${JSON.stringify(entity.name)}: ${JSON.stringify(ruleMap)},`);
    }
  }
  lines.push("};");
  lines.push("");

  return lines.join("\n");
}
