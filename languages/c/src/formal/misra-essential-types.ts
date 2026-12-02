// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MISRA C:2012/2023 Essential Type Model & Static Checker (Rules 10.1–10.8).
 *
 * Classifies C types and `CExpr` AST nodes into MISRA's 6 essential categories
 * (`Boolean | Character | Signed | Unsigned | Floating | Enum`) with bit-width
 * (`8 | 16 | 32 | 64`) and checks:
 *   - Rule 10.1: Inappropriate essential type for operator
 *   - Rule 10.3: Narrowing or cross-category assignment (with interval-assisted
 *                distinction between provably-safe and risky narrowing)
 *   - Rule 10.4: Mixed essential type categories in usual arithmetic conversions
 *   - Rule 10.5: Inappropriate essential type cast
 *   - Rule 10.6: Assigning a composite expression to a wider essential type
 *   - Rule 10.7: Composite expression paired with a wider operand
 *   - Rule 10.8: Casting a composite expression to a different category or wider type
 */

import {
  checkIntegerOverflow,
  INTEGER_TYPE_SPECS,
  integerBoundsForSpec,
  NumericalInterval,
  type IntegerBitWidthSpec,
} from "@modelscript/runtime";
import { CAstParser, tokenizeC, type CExpr, type CStmt, type CToken } from "../ast.js";

export type MisraEssentialCategory = "Boolean" | "Character" | "Signed" | "Unsigned" | "Floating" | "Enum";

export type MisraBitWidth = 8 | 16 | 32 | 64;

export interface MisraEssentialType {
  readonly category: MisraEssentialCategory;
  readonly bits: MisraBitWidth;
  readonly isPointer?: boolean | undefined;
  readonly isConstant?: boolean | undefined;
  readonly constantValue?: number | undefined;
  readonly enumName?: string | undefined;
  readonly rawType?: string | undefined;
}

export type MisraEssentialRule = "10.1" | "10.3" | "10.4" | "10.5" | "10.6" | "10.7" | "10.8";

export type MisraEssentialDiagnosticCode =
  "MISRA_10_1" | "MISRA_10_3" | "MISRA_10_4" | "MISRA_10_5" | "MISRA_10_6" | "MISRA_10_7" | "MISRA_10_8";

export interface MisraEssentialDiagnostic {
  readonly code: MisraEssentialDiagnosticCode;
  readonly rule: MisraEssentialRule;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly line: number;
  readonly col: number;
  readonly provablySafe?: boolean | undefined;
  readonly interval?: { readonly min: number; readonly max: number } | undefined;
}

export interface MisraEssentialTypeOptions {
  readonly intervals?: ReadonlyMap<string, { readonly min: number; readonly max: number }> | undefined;
}

interface ParsedMisraSource {
  readonly stmts: CStmt[];
  readonly enumNames: Set<string>;
  readonly enumerators: Map<string, string>;
  readonly charLiteralLocs: Set<string>;
}

const EXTRA_C_TYPES = new Set([
  "uint64_t",
  "int64_t",
  "uintptr_t",
  "intptr_t",
  "_Bool",
  "boolean_T",
  "real32_T",
  "real64_T",
]);

const STRIP_QUALIFIERS = new Set(["static", "volatile", "extern", "inline", "register", "restrict"]);

const EXTRA_INT_SPECS: Readonly<Record<string, IntegerBitWidthSpec>> = {
  "long int": { bits: 64, signed: true },
  "long long": { bits: 64, signed: true },
  "long long int": { bits: 64, signed: true },
  "signed long": { bits: 64, signed: true },
  "signed long int": { bits: 64, signed: true },
  "signed long long": { bits: 64, signed: true },
  "unsigned long int": { bits: 64, signed: false },
  "unsigned long long": { bits: 64, signed: false },
  "unsigned long long int": { bits: 64, signed: false },
  "short int": { bits: 16, signed: true },
  "signed short": { bits: 16, signed: true },
  "signed short int": { bits: 16, signed: true },
  "unsigned short int": { bits: 16, signed: false },
  uintptr_t: { bits: 64, signed: false },
  intptr_t: { bits: 64, signed: true },
};

function locKey(line: number, col: number): string {
  return `${line}:${col}`;
}

function collectCharLiteralLocations(source: string): Set<string> {
  const locs = new Set<string>();
  let line = 1;
  let lineStart = 0;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") i++;
        if (source[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      const col = i - lineStart + 1;
      locs.add(locKey(line, col));
      locs.add(locKey(line, col + 1));
      i++;
      while (i < n && source[i] !== "'" && source[i] !== "\n") {
        if (source[i] === "\\") i++;
        i++;
      }
      if (source[i] === "'") i++;
      continue;
    }
    i++;
  }
  return locs;
}

/**
 * Tokenizes and parses C source while preserving `uint64_t`, `int64_t`, `_Bool`,
 * `enum` definitions, hex literals, and exact source line/column coordinates.
 */
export function parseCMisraSource(source: string): ParsedMisraSource {
  const preservedLines = source
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  const charLiteralLocs = collectCharLiteralLocations(preservedLines);
  const rawTokens = tokenizeC(preservedLines);

  // Merge hex/binary literals tokenized as NUMBER("0") + IDENT("xFF...")
  const mergedTokens: CToken[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const cur = rawTokens[i];
    if (!cur) continue;
    const nxt = rawTokens[i + 1];
    if (
      cur.type === "NUMBER" &&
      cur.value === "0" &&
      nxt &&
      nxt.type === "IDENT" &&
      nxt.line === cur.line &&
      nxt.col === cur.col + cur.value.length &&
      /^[xXbB][0-9a-fA-F]+[uUlL]*$/.test(nxt.value)
    ) {
      mergedTokens.push({
        type: "NUMBER",
        value: cur.value + nxt.value,
        line: cur.line,
        col: cur.col,
      });
      i++;
      continue;
    }
    mergedTokens.push(cur);
  }

  const enumNames = new Set<string>();
  const enumerators = new Map<string, string>();
  const normalized: CToken[] = [];

  for (let i = 0; i < mergedTokens.length; i++) {
    const tok = mergedTokens[i];
    if (!tok) continue;

    // Strip storage/qualifier identifiers not in ast.ts C_TYPES
    if (tok.type === "IDENT" && STRIP_QUALIFIERS.has(tok.value)) {
      continue;
    }

    // Handle `typedef enum [Tag] { A, B } Name;`
    if (tok.type === "KEYWORD" && tok.value === "typedef" && mergedTokens[i + 1]?.value === "enum") {
      let j = i + 2;
      let enumTag = "anon_enum";
      const tTag = mergedTokens[j];
      if (tTag && tTag.type === "IDENT") {
        enumTag = tTag.value;
        j++;
      }
      if (mergedTokens[j]?.type === "LBRACE") {
        j++;
        const members: string[] = [];
        while (j < mergedTokens.length && mergedTokens[j]?.type !== "RBRACE") {
          const m = mergedTokens[j];
          if (m && m.type === "IDENT") {
            members.push(m.value);
          }
          while (j < mergedTokens.length && mergedTokens[j]?.type !== "COMMA" && mergedTokens[j]?.type !== "RBRACE") {
            j++;
          }
          if (mergedTokens[j]?.type === "COMMA") j++;
        }
        if (mergedTokens[j]?.type === "RBRACE") j++;
        let aliasName = enumTag;
        const tAlias = mergedTokens[j];
        if (tAlias && tAlias.type === "IDENT") {
          aliasName = tAlias.value;
          j++;
        }
        enumNames.add(aliasName);
        if (enumTag !== "anon_enum") enumNames.add(enumTag);
        for (const mem of members) {
          enumerators.set(mem, aliasName);
        }
        if (mergedTokens[j]?.type === "SEMICOLON") j++;
        i = j - 1;
        continue;
      }
    }

    // Handle `enum Name { A, B };` or `enum Name var ...`
    if (tok.type === "KEYWORD" && tok.value === "enum") {
      const nameTok = mergedTokens[i + 1];
      if (nameTok && nameTok.type === "IDENT" && mergedTokens[i + 2]?.type === "LBRACE") {
        const enumName = nameTok.value;
        enumNames.add(enumName);
        let j = i + 3;
        while (j < mergedTokens.length && mergedTokens[j]?.type !== "RBRACE") {
          const m = mergedTokens[j];
          if (m && m.type === "IDENT") {
            enumerators.set(m.value, enumName);
          }
          while (j < mergedTokens.length && mergedTokens[j]?.type !== "COMMA" && mergedTokens[j]?.type !== "RBRACE") {
            j++;
          }
          if (mergedTokens[j]?.type === "COMMA") j++;
        }
        if (mergedTokens[j]?.type === "RBRACE") j++;
        if (mergedTokens[j]?.type === "SEMICOLON") j++;
        i = j - 1;
        continue;
      }
      if (nameTok && nameTok.type === "IDENT") {
        enumNames.add(nameTok.value);
        normalized.push({
          type: "TYPE",
          value: `enum:${nameTok.value}`,
          line: tok.line,
          col: tok.col,
        });
        i++;
        continue;
      }
    }

    if (tok.type === "IDENT" && enumNames.has(tok.value)) {
      normalized.push({
        type: "TYPE",
        value: `enum:${tok.value}`,
        line: tok.line,
        col: tok.col,
      });
      continue;
    }

    if (tok.type === "IDENT" && EXTRA_C_TYPES.has(tok.value)) {
      normalized.push({
        type: "TYPE",
        value: tok.value,
        line: tok.line,
        col: tok.col,
      });
      continue;
    }

    normalized.push(tok);
  }

  const stmts = new CAstParser(normalized).parse();
  return { stmts, enumNames, enumerators, charLiteralLocs };
}

/**
 * Classifies a C type string into MISRA C's 6 essential categories and bit-width.
 */
export function classifyCType(
  typeStr: string,
  enumTypes?: ReadonlySet<string>,
  isPointerFlag?: boolean,
): MisraEssentialType | null {
  const trimmed = typeStr.trim();
  if (!trimmed) return null;

  if (isPointerFlag || trimmed.includes("*")) {
    return { category: "Unsigned", bits: 64, isPointer: true, rawType: typeStr };
  }

  const cleaned = trimmed
    .replace(/\b(const|volatile|static|extern|inline|register|restrict)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned === "void") return null;

  if (cleaned.startsWith("enum:")) {
    return { category: "Enum", bits: 32, enumName: cleaned.slice(5), rawType: typeStr };
  }
  if (cleaned.startsWith("enum ")) {
    return { category: "Enum", bits: 32, enumName: cleaned.slice(5).trim(), rawType: typeStr };
  }
  if (enumTypes?.has(cleaned)) {
    return { category: "Enum", bits: 32, enumName: cleaned, rawType: typeStr };
  }

  if (cleaned === "bool" || cleaned === "_Bool" || cleaned === "boolean_T") {
    return { category: "Boolean", bits: 8, rawType: typeStr };
  }

  if (cleaned === "char") {
    return { category: "Character", bits: 8, rawType: typeStr };
  }

  if (cleaned === "float" || cleaned === "real32_T") {
    return { category: "Floating", bits: 32, rawType: typeStr };
  }

  if (
    cleaned === "double" ||
    cleaned === "long double" ||
    cleaned === "real_T" ||
    cleaned === "time_T" ||
    cleaned === "real64_T"
  ) {
    return { category: "Floating", bits: 64, rawType: typeStr };
  }

  const spec = INTEGER_TYPE_SPECS[cleaned] ?? EXTRA_INT_SPECS[cleaned];
  if (spec) {
    return {
      category: spec.signed ? "Signed" : "Unsigned",
      bits: spec.bits,
      rawType: typeStr,
    };
  }

  if (cleaned.startsWith("struct ")) {
    return null;
  }

  return null;
}

function smallestUnsignedBits(value: number, raw?: string): MisraBitWidth {
  if (raw && /[lL]/.test(raw)) return 64;
  if (value >= 0 && value <= 0xff) return 8;
  if (value >= 0 && value <= 0xffff) return 16;
  if (value >= 0 && value <= 0xffffffff) return 32;
  return 64;
}

function smallestSignedBits(value: number, raw?: string): MisraBitWidth {
  if (raw && /[lL]/.test(raw)) return 64;
  if (value >= -128 && value <= 127) return 8;
  if (value >= -32768 && value <= 32767) return 16;
  if (value >= -2147483648 && value <= 2147483647) return 32;
  return 64;
}

function parseNumericLiteralValue(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const cleaned = raw.replace(/[uUlLfF]+$/g, "");
  if (/^0[xX][0-9a-fA-F]+$/.test(cleaned)) {
    return Number.parseInt(cleaned.slice(2), 16);
  }
  if (/^0[bB][01]+$/.test(cleaned)) {
    return Number.parseInt(cleaned.slice(2), 2);
  }
  return fallback;
}

function toIntegerSpec(t: MisraEssentialType): IntegerBitWidthSpec | null {
  if (t.category === "Signed") return { bits: t.bits, signed: true };
  if (t.category === "Unsigned") return { bits: t.bits, signed: false };
  if (t.category === "Character") return { bits: 8, signed: true };
  return null;
}

function intervalForType(t: MisraEssentialType): NumericalInterval {
  if (t.category === "Boolean") return new NumericalInterval(0, 1);
  if (t.category === "Signed" || t.category === "Unsigned" || t.category === "Character") {
    const spec = toIntegerSpec(t);
    if (spec) {
      const b = integerBoundsForSpec(spec);
      return new NumericalInterval(b.min, b.max);
    }
  }
  return NumericalInterval.TOP;
}

interface FuncSig {
  readonly returnType: MisraEssentialType | null;
  readonly params: readonly (MisraEssentialType | null)[];
}

interface EssentialEnv {
  readonly scopes: Map<string, MisraEssentialType>[];
  readonly funcs: Map<string, FuncSig>;
  readonly enumNames: ReadonlySet<string>;
  readonly enumerators: ReadonlyMap<string, string>;
  readonly charLiteralLocs: ReadonlySet<string>;
  readonly intervals: ReadonlyMap<string, { readonly min: number; readonly max: number }> | undefined;
  readonly diagnostics: MisraEssentialDiagnostic[];
  currentReturnType: MisraEssentialType | null;
}

function lookupVar(env: EssentialEnv, name: string): MisraEssentialType | null {
  for (let i = env.scopes.length - 1; i >= 0; i--) {
    const found = env.scopes[i]?.get(name);
    if (found) return found;
  }
  return null;
}

function declareVar(env: EssentialEnv, name: string, type: MisraEssentialType): void {
  const top = env.scopes[env.scopes.length - 1];
  if (top) {
    top.set(name, type);
  }
}

function emitDiag(
  env: EssentialEnv,
  code: MisraEssentialDiagnosticCode,
  rule: MisraEssentialRule,
  severity: "error" | "warning" | "info",
  message: string,
  line: number,
  col: number,
  extra?: {
    provablySafe?: boolean | undefined;
    interval?: { readonly min: number; readonly max: number } | undefined;
  },
): void {
  env.diagnostics.push({
    code,
    rule,
    severity,
    message,
    line,
    col,
    ...(extra?.provablySafe !== undefined ? { provablySafe: extra.provablySafe } : {}),
    ...(extra?.interval !== undefined ? { interval: extra.interval } : {}),
  });
}

interface ExprAnalysis {
  readonly type: MisraEssentialType | null;
  readonly isComposite: boolean;
  readonly interval: NumericalInterval | null;
}

function isSameEnum(a: MisraEssentialType, b: MisraEssentialType): boolean {
  if (a.category !== "Enum" || b.category !== "Enum") return false;
  if (a.enumName && b.enumName) return a.enumName === b.enumName;
  return true;
}

function isNonNegativeIntConstant(expr: ExprAnalysis): boolean {
  return Boolean(
    expr.type &&
    expr.type.isConstant &&
    (expr.type.category === "Signed" || expr.type.category === "Unsigned") &&
    expr.type.constantValue !== undefined &&
    expr.type.constantValue >= 0,
  );
}

function checkCastCompliance(
  targetType: MisraEssentialType,
  inner: ExprAnalysis,
  line: number,
  col: number,
  env: EssentialEnv,
): void {
  const srcType = inner.type;
  if (!srcType || targetType.isPointer || srcType.isPointer) return;

  // Rule 10.8: Composite expression shall not be cast to different essential category or wider essential type
  if (inner.isComposite) {
    const diffCategory =
      targetType.category !== srcType.category || (targetType.category === "Enum" && !isSameEnum(targetType, srcType));
    const widerSameCat = targetType.category === srcType.category && targetType.bits > srcType.bits;
    if (diffCategory || widerSameCat) {
      emitDiag(
        env,
        "MISRA_10_8",
        "10.8",
        "error",
        `Composite expression of essential type '${srcType.category}' (${srcType.bits}-bit) shall not be cast to '${targetType.category}' (${targetType.bits}-bit).`,
        line,
        col,
      );
      return;
    }
  }

  // Rule 10.5: Value of an expression should not be cast to an inappropriate essential type
  if (targetType.category === "Boolean" && srcType.category !== "Boolean") {
    emitDiag(
      env,
      "MISRA_10_5",
      "10.5",
      "error",
      `Expression of essential type '${srcType.category}' should not be cast to 'Boolean'.`,
      line,
      col,
    );
    return;
  }
  if (srcType.category === "Boolean" && targetType.category !== "Boolean") {
    emitDiag(
      env,
      "MISRA_10_5",
      "10.5",
      "error",
      `Expression of essential type 'Boolean' should not be cast to '${targetType.category}'.`,
      line,
      col,
    );
    return;
  }
  if (targetType.category === "Enum" && !isSameEnum(targetType, srcType)) {
    emitDiag(
      env,
      "MISRA_10_5",
      "10.5",
      "error",
      `Expression of essential type '${srcType.category}' should not be cast to 'Enum'${targetType.enumName ? ` '${targetType.enumName}'` : ""}.`,
      line,
      col,
    );
    return;
  }
  if (
    (targetType.category === "Floating" && (srcType.category === "Character" || srcType.category === "Enum")) ||
    ((targetType.category === "Character" || targetType.category === "Enum") && srcType.category === "Floating")
  ) {
    emitDiag(
      env,
      "MISRA_10_5",
      "10.5",
      "error",
      `Inappropriate cast from '${srcType.category}' to '${targetType.category}'.`,
      line,
      col,
    );
  }
}

function checkAssignmentCompliance(
  targetType: MisraEssentialType | null,
  rhs: ExprAnalysis,
  line: number,
  col: number,
  env: EssentialEnv,
  contextLabel: string,
): void {
  if (!targetType || !rhs.type) return;
  if (targetType.isPointer || rhs.type.isPointer) return;

  const srcType = rhs.type;

  // Rule 10.6: Composite expression assigned to wider essential type
  if (rhs.isComposite && targetType.category === srcType.category && targetType.bits > srcType.bits) {
    emitDiag(
      env,
      "MISRA_10_6",
      "10.6",
      "error",
      `Composite expression of essential type '${srcType.category}' (${srcType.bits}-bit) ${contextLabel} wider '${targetType.category}' (${targetType.bits}-bit) without operand cast.`,
      line,
      col,
    );
    return;
  }

  // Cross-category check (Rule 10.3)
  const sameCategory =
    targetType.category === srcType.category && (targetType.category !== "Enum" || isSameEnum(targetType, srcType));

  if (!sameCategory) {
    // MISRA C:2012 Rule 10.3 Exception: non-negative integer constant of signed type
    // may be assigned to unsigned object if representable in target width.
    if (
      targetType.category === "Unsigned" &&
      srcType.category === "Signed" &&
      srcType.isConstant &&
      srcType.constantValue !== undefined &&
      srcType.constantValue >= 0
    ) {
      const targetSpec = toIntegerSpec(targetType);
      if (targetSpec) {
        const bounds = integerBoundsForSpec(targetSpec);
        if (srcType.constantValue <= bounds.max) {
          return;
        }
      }
    }

    if (rhs.isComposite && targetType.bits > srcType.bits) {
      emitDiag(
        env,
        "MISRA_10_6",
        "10.6",
        "error",
        `Composite expression of essential type '${srcType.category}' (${srcType.bits}-bit) ${contextLabel} '${targetType.category}' (${targetType.bits}-bit).`,
        line,
        col,
      );
    }

    emitDiag(
      env,
      "MISRA_10_3",
      "10.3",
      "error",
      `Cross-category assignment from '${srcType.category}' (${srcType.bits}-bit) to '${targetType.category}' (${targetType.bits}-bit).`,
      line,
      col,
      {
        provablySafe: false,
        ...(rhs.interval && Number.isFinite(rhs.interval.low) && Number.isFinite(rhs.interval.high)
          ? { interval: { min: rhs.interval.low, max: rhs.interval.high } }
          : {}),
      },
    );
    return;
  }

  // Same-category narrowing check (Rule 10.3)
  if (targetType.bits < srcType.bits) {
    const targetSpec = toIntegerSpec(targetType);
    if (targetSpec && rhs.interval) {
      const overflow = checkIntegerOverflow(rhs.interval, targetSpec);
      const ivSummary = { min: rhs.interval.low, max: rhs.interval.high };
      if (!overflow.mayOverflow) {
        emitDiag(
          env,
          "MISRA_10_3",
          "10.3",
          "info",
          `Provably-safe narrowing assignment from '${srcType.category}' ${srcType.bits}-bit to ${targetType.bits}-bit: interval [${rhs.interval.low}, ${rhs.interval.high}] fits [${overflow.minAllowed}, ${overflow.maxAllowed}].`,
          line,
          col,
          { provablySafe: true, interval: ivSummary },
        );
      } else {
        emitDiag(
          env,
          "MISRA_10_3",
          "10.3",
          "error",
          `Risky narrowing assignment from '${srcType.category}' ${srcType.bits}-bit to ${targetType.bits}-bit: interval [${rhs.interval.low}, ${rhs.interval.high}] may overflow [${overflow.minAllowed}, ${overflow.maxAllowed}].`,
          line,
          col,
          { provablySafe: false, interval: ivSummary },
        );
      }
      return;
    }

    emitDiag(
      env,
      "MISRA_10_3",
      "10.3",
      "error",
      `Risky narrowing assignment from '${srcType.category}' ${srcType.bits}-bit to ${targetType.bits}-bit.`,
      line,
      col,
      { provablySafe: false },
    );
  }
}

function analyzeExpr(expr: CExpr, env: EssentialEnv): ExprAnalysis {
  const line = expr.line ?? 1;
  const col = expr.col ?? 1;

  switch (expr.kind) {
    case "boolean": {
      if (expr.isNull) {
        return {
          type: { category: "Unsigned", bits: 64, isPointer: true, isConstant: true },
          isComposite: false,
          interval: new NumericalInterval(0, 0),
        };
      }
      const val = expr.value ? 1 : 0;
      return {
        type: { category: "Boolean", bits: 8, isConstant: true, constantValue: val },
        isComposite: false,
        interval: new NumericalInterval(val, val),
      };
    }

    case "string":
      return {
        type: { category: "Character", bits: 8, isPointer: true, isConstant: true },
        isComposite: false,
        interval: null,
      };

    case "number": {
      const raw = expr.raw;
      const val = parseNumericLiteralValue(raw, expr.value);
      const isHexOrBin = Boolean(raw && /^0[xXbB]/.test(raw));
      const isFloat = Boolean(raw && !isHexOrBin && (/[.fF]/.test(raw) || /[eE]/.test(raw)));
      if (isFloat) {
        const bits: MisraBitWidth = raw && /[fF]$/.test(raw) ? 32 : 64;
        return {
          type: { category: "Floating", bits, isConstant: true, constantValue: val },
          isComposite: false,
          interval: new NumericalInterval(val, val),
        };
      }
      const isUnsigned = Boolean(raw && /[uU]/.test(raw));
      if (isUnsigned) {
        return {
          type: {
            category: "Unsigned",
            bits: smallestUnsignedBits(val, raw),
            isConstant: true,
            constantValue: val,
          },
          isComposite: false,
          interval: new NumericalInterval(val, val),
        };
      }
      return {
        type: {
          category: "Signed",
          bits: smallestSignedBits(val, raw),
          isConstant: true,
          constantValue: val,
        },
        isComposite: false,
        interval: new NumericalInterval(val, val),
      };
    }

    case "var": {
      if (expr.line !== undefined && expr.col !== undefined && env.charLiteralLocs.has(locKey(expr.line, expr.col))) {
        const code = expr.name.charCodeAt(0);
        return {
          type: { category: "Character", bits: 8, isConstant: true, constantValue: code },
          isComposite: false,
          interval: new NumericalInterval(code, code),
        };
      }
      if (expr.name === "NULL") {
        return {
          type: { category: "Unsigned", bits: 64, isPointer: true, isConstant: true },
          isComposite: false,
          interval: new NumericalInterval(0, 0),
        };
      }
      const enumName = env.enumerators.get(expr.name);
      if (enumName) {
        return {
          type: { category: "Enum", bits: 32, enumName, isConstant: true },
          isComposite: false,
          interval: null,
        };
      }
      const t = lookupVar(env, expr.name);
      const customIv = env.intervals?.get(expr.name);
      const iv = customIv ? new NumericalInterval(customIv.min, customIv.max) : t ? intervalForType(t) : null;
      return { type: t, isComposite: false, interval: iv };
    }

    case "port":
      return {
        type: { category: "Floating", bits: 64 },
        isComposite: false,
        interval: NumericalInterval.TOP,
      };

    case "special":
      if (expr.name === "FIRST_STEP") {
        return { type: { category: "Boolean", bits: 8 }, isComposite: false, interval: new NumericalInterval(0, 1) };
      }
      return { type: { category: "Floating", bits: 64 }, isComposite: false, interval: NumericalInterval.TOP };

    case "subscript": {
      analyzeExpr(expr.indexExpr, env);
      const base = lookupVar(env, expr.arrayName);
      if (!base) return { type: null, isComposite: false, interval: null };
      const elemType: MisraEssentialType = {
        category: base.category,
        bits: base.bits,
        ...(base.enumName ? { enumName: base.enumName } : {}),
      };
      return { type: elemType, isComposite: false, interval: intervalForType(elemType) };
    }

    case "deref": {
      const inner = analyzeExpr(expr.expr, env);
      if (inner.type?.isPointer) {
        return {
          type: { category: inner.type.category, bits: inner.type.bits },
          isComposite: false,
          interval: null,
        };
      }
      return { type: null, isComposite: false, interval: null };
    }

    case "addressof": {
      if (expr.target) analyzeExpr(expr.target, env);
      return {
        type: { category: "Unsigned", bits: 64, isPointer: true },
        isComposite: false,
        interval: null,
      };
    }

    case "member": {
      analyzeExpr(expr.object, env);
      return { type: null, isComposite: false, interval: null };
    }

    case "cast": {
      const inner = analyzeExpr(expr.expr, env);
      const isPtr = expr.targetType.includes("*");
      const targetType = classifyCType(expr.targetType, env.enumNames, isPtr);
      if (targetType) {
        checkCastCompliance(targetType, inner, line, col, env);
      }
      return { type: targetType, isComposite: false, interval: inner.interval };
    }

    case "math": {
      for (const arg of expr.args) {
        const argRes = analyzeExpr(arg, env);
        if (argRes.type && argRes.type.category !== "Floating") {
          emitDiag(
            env,
            "MISRA_10_3",
            "10.3",
            "error",
            `Math function '${expr.func}' expects 'Floating' argument, got '${argRes.type.category}'.`,
            arg.line ?? line,
            arg.col ?? col,
          );
        }
      }
      return { type: { category: "Floating", bits: 64 }, isComposite: false, interval: NumericalInterval.TOP };
    }

    case "call": {
      const sig = env.funcs.get(expr.callee);
      for (let i = 0; i < expr.args.length; i++) {
        const arg = expr.args[i];
        if (!arg) continue;
        const argRes = analyzeExpr(arg, env);
        const paramType = sig?.params[i];
        if (paramType) {
          checkAssignmentCompliance(
            paramType,
            argRes,
            arg.line ?? line,
            arg.col ?? col,
            env,
            `passed as argument ${i + 1} to '${expr.callee}' requiring`,
          );
        }
      }
      return { type: sig?.returnType ?? null, isComposite: false, interval: null };
    }

    case "unary": {
      // Negative/positive numeric literal e.g. `-10`
      if ((expr.op === "-" || expr.op === "+") && expr.expr.kind === "number") {
        const base = analyzeExpr(expr.expr, env);
        if (base.type && base.type.isConstant && base.type.constantValue !== undefined) {
          const signedVal = expr.op === "-" ? -base.type.constantValue : base.type.constantValue;
          if (base.type.category === "Floating") {
            return {
              type: {
                category: "Floating",
                bits: base.type.bits,
                isConstant: true,
                constantValue: signedVal,
              },
              isComposite: false,
              interval: new NumericalInterval(signedVal, signedVal),
            };
          }
          if (base.type.category === "Unsigned" && expr.op === "-") {
            emitDiag(
              env,
              "MISRA_10_1",
              "10.1",
              "error",
              "Unary minus '-' shall not be applied to an operand of essential type 'Unsigned'.",
              line,
              col,
            );
          }
          return {
            type: {
              category: base.type.category,
              bits: base.type.category === "Signed" ? smallestSignedBits(signedVal, expr.expr.raw) : base.type.bits,
              isConstant: true,
              constantValue: signedVal,
            },
            isComposite: false,
            interval: new NumericalInterval(signedVal, signedVal),
          };
        }
      }

      const operand = analyzeExpr(expr.expr, env);
      const opType = operand.type;

      if (expr.op === "!") {
        if (opType && !opType.isPointer && opType.category !== "Boolean") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Logical negation '!' applied to inappropriate essential type '${opType.category}'; expected 'Boolean'.`,
            line,
            col,
          );
        }
        return { type: { category: "Boolean", bits: 8 }, isComposite: false, interval: new NumericalInterval(0, 1) };
      }

      if (expr.op === "~") {
        if (opType && opType.category !== "Unsigned") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Bitwise complement '~' applied to inappropriate essential type '${opType.category}'; expected 'Unsigned'.`,
            line,
            col,
          );
        }
        return {
          type: opType,
          isComposite: !opType?.isConstant,
          interval: null,
        };
      }

      // Unary '-' or '+'
      if (opType) {
        if (opType.category === "Boolean" || opType.category === "Character" || opType.category === "Enum") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Unary '${expr.op}' applied to inappropriate essential type '${opType.category}'.`,
            line,
            col,
          );
        } else if (expr.op === "-" && opType.category === "Unsigned") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            "Unary minus '-' shall not be applied to an operand of essential type 'Unsigned'.",
            line,
            col,
          );
        }
      }
      const nextIv =
        operand.interval && expr.op === "-"
          ? new NumericalInterval(-operand.interval.high, -operand.interval.low)
          : operand.interval;
      return {
        type: opType,
        isComposite: !opType?.isConstant,
        interval: nextIv,
      };
    }

    case "ternary": {
      const cond = analyzeExpr(expr.cond, env);
      if (cond.type && !cond.type.isPointer && cond.type.category !== "Boolean") {
        emitDiag(
          env,
          "MISRA_10_1",
          "10.1",
          "error",
          `Ternary condition has inappropriate essential type '${cond.type.category}'; expected 'Boolean'.`,
          expr.cond.line ?? line,
          expr.cond.col ?? col,
        );
      }
      const thenRes = analyzeExpr(expr.thenExpr, env);
      const elseRes = analyzeExpr(expr.elseExpr, env);
      if (thenRes.type && elseRes.type && !thenRes.type.isPointer && !elseRes.type.isPointer) {
        if (
          thenRes.type.category !== elseRes.type.category ||
          (thenRes.type.category === "Enum" && !isSameEnum(thenRes.type, elseRes.type))
        ) {
          emitDiag(
            env,
            "MISRA_10_4",
            "10.4",
            "error",
            `Ternary branches mix incompatible essential type categories '${thenRes.type.category}' and '${elseRes.type.category}'.`,
            line,
            col,
          );
        } else if (thenRes.isComposite && elseRes.type.bits > thenRes.type.bits) {
          emitDiag(
            env,
            "MISRA_10_7",
            "10.7",
            "error",
            `Composite ternary branch (${thenRes.type.bits}-bit) paired with wider branch (${elseRes.type.bits}-bit).`,
            line,
            col,
          );
        } else if (elseRes.isComposite && thenRes.type.bits > elseRes.type.bits) {
          emitDiag(
            env,
            "MISRA_10_7",
            "10.7",
            "error",
            `Composite ternary branch (${elseRes.type.bits}-bit) paired with wider branch (${thenRes.type.bits}-bit).`,
            line,
            col,
          );
        }
      }
      const resType =
        thenRes.type && elseRes.type
          ? {
              category: thenRes.type.category,
              bits: Math.max(thenRes.type.bits, elseRes.type.bits) as MisraBitWidth,
              ...(thenRes.type.enumName ? { enumName: thenRes.type.enumName } : {}),
            }
          : (thenRes.type ?? elseRes.type);
      return {
        type: resType,
        isComposite: thenRes.isComposite || elseRes.isComposite,
        interval:
          thenRes.interval && elseRes.interval
            ? thenRes.interval.join(elseRes.interval)
            : (thenRes.interval ?? elseRes.interval),
      };
    }

    case "binary": {
      const left = analyzeExpr(expr.left, env);
      const right = analyzeExpr(expr.right, env);
      const lt = left.type;
      const rt = right.type;
      const op = expr.op;

      // Logical && / ||
      if (op === "&&" || op === "||") {
        if (lt && !lt.isPointer && lt.category !== "Boolean") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Logical operator '${op}' left operand has inappropriate essential type '${lt.category}'; expected 'Boolean'.`,
            line,
            col,
          );
        }
        if (rt && !rt.isPointer && rt.category !== "Boolean") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Logical operator '${op}' right operand has inappropriate essential type '${rt.category}'; expected 'Boolean'.`,
            line,
            col,
          );
        }
        return { type: { category: "Boolean", bits: 8 }, isComposite: false, interval: new NumericalInterval(0, 1) };
      }

      // Pointer arithmetic / comparison
      if (lt?.isPointer || rt?.isPointer) {
        if (op === "==" || op === "!=" || op === "<" || op === "<=" || op === ">" || op === ">=") {
          return { type: { category: "Boolean", bits: 8 }, isComposite: false, interval: new NumericalInterval(0, 1) };
        }
        if (op === "-" && lt?.isPointer && rt?.isPointer) {
          return { type: { category: "Signed", bits: 64 }, isComposite: true, interval: null };
        }
        return { type: lt?.isPointer ? lt : rt, isComposite: false, interval: null };
      }

      // Bitwise & | ^
      if (op === "&" || op === "|" || op === "^") {
        if (lt && lt.category !== "Unsigned") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Bitwise operator '${op}' applied to inappropriate essential type '${lt.category}'; expected 'Unsigned'.`,
            line,
            col,
          );
        }
        if (rt && rt.category !== "Unsigned") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Bitwise operator '${op}' applied to inappropriate essential type '${rt.category}'; expected 'Unsigned'.`,
            line,
            col,
          );
        }
        if (lt && rt && lt.category === rt.category) {
          if (left.isComposite && rt.bits > lt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${lt.bits}-bit) used with wider '${rt.category}' (${rt.bits}-bit) operand in '${op}'.`,
              line,
              col,
            );
          } else if (right.isComposite && lt.bits > rt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${rt.bits}-bit) used with wider '${lt.category}' (${lt.bits}-bit) operand in '${op}'.`,
              line,
              col,
            );
          }
        }
        const resType =
          lt && rt
            ? {
                category: lt.category,
                bits: Math.max(lt.bits, rt.bits) as MisraBitWidth,
              }
            : (lt ?? rt);
        const bothConst = Boolean(lt?.isConstant && rt?.isConstant);
        return { type: resType, isComposite: !bothConst, interval: null };
      }

      // Shift << >>
      if (op === "<<" || op === ">>") {
        if (lt && lt.category !== "Unsigned") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Shift operator '${op}' left operand has inappropriate essential type '${lt.category}'; expected 'Unsigned'.`,
            line,
            col,
          );
        }
        if (rt && rt.category !== "Unsigned" && !isNonNegativeIntConstant(right)) {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Shift operator '${op}' right operand has inappropriate essential type '${rt.category}'; expected 'Unsigned' or non-negative integer constant.`,
            line,
            col,
          );
        }
        const bothConst = Boolean(lt?.isConstant && rt?.isConstant);
        return { type: lt, isComposite: !bothConst, interval: null };
      }

      // Relational & Equality: <, <=, >, >=, ==, !=
      if (op === "<" || op === "<=" || op === ">" || op === ">=" || op === "==" || op === "!=") {
        const isRelational = op !== "==" && op !== "!=";
        if (isRelational) {
          if (lt && lt.category === "Boolean") {
            emitDiag(
              env,
              "MISRA_10_1",
              "10.1",
              "error",
              `Relational operator '${op}' cannot be applied to 'Boolean' operand.`,
              line,
              col,
            );
          }
          if (rt && rt.category === "Boolean") {
            emitDiag(
              env,
              "MISRA_10_1",
              "10.1",
              "error",
              `Relational operator '${op}' cannot be applied to 'Boolean' operand.`,
              line,
              col,
            );
          }
        }
        if (lt && rt) {
          const sameCat = lt.category === rt.category && (lt.category !== "Enum" || isSameEnum(lt, rt));
          if (!sameCat) {
            emitDiag(
              env,
              "MISRA_10_4",
              "10.4",
              "error",
              `Comparison '${op}' mixes essential type categories '${lt.category}' and '${rt.category}'.`,
              line,
              col,
            );
          } else if (left.isComposite && rt.bits > lt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${lt.bits}-bit) compared with wider '${rt.category}' (${rt.bits}-bit) operand.`,
              line,
              col,
            );
          } else if (right.isComposite && lt.bits > rt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${rt.bits}-bit) compared with wider '${lt.category}' (${lt.bits}-bit) operand.`,
              line,
              col,
            );
          }
        }
        return { type: { category: "Boolean", bits: 8 }, isComposite: false, interval: new NumericalInterval(0, 1) };
      }

      // Arithmetic: +, -, *, /, %
      if (lt) {
        if (lt.category === "Boolean" || lt.category === "Enum") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Arithmetic operator '${op}' cannot be applied to essential type '${lt.category}'.`,
            line,
            col,
          );
        } else if (op === "%" && lt.category === "Floating") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            "Modulo operator '%' cannot be applied to 'Floating' operand.",
            line,
            col,
          );
        } else if (lt.category === "Character" && (op === "*" || op === "/" || op === "%")) {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Arithmetic operator '${op}' cannot be applied to 'Character' operand.`,
            line,
            col,
          );
        }
      }
      if (rt) {
        if (rt.category === "Boolean" || rt.category === "Enum") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Arithmetic operator '${op}' cannot be applied to essential type '${rt.category}'.`,
            line,
            col,
          );
        } else if (op === "%" && rt.category === "Floating") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            "Modulo operator '%' cannot be applied to 'Floating' operand.",
            line,
            col,
          );
        } else if (rt.category === "Character" && (op === "*" || op === "/" || op === "%")) {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Arithmetic operator '${op}' cannot be applied to 'Character' operand.`,
            line,
            col,
          );
        }
      }

      if (lt && rt) {
        const sameCat = lt.category === rt.category && (lt.category !== "Enum" || isSameEnum(lt, rt));
        const oneIsInvalidForOp =
          lt.category === "Boolean" || rt.category === "Boolean" || lt.category === "Enum" || rt.category === "Enum";
        if (!sameCat && !oneIsInvalidForOp) {
          emitDiag(
            env,
            "MISRA_10_4",
            "10.4",
            "error",
            `Arithmetic operator '${op}' mixes essential type categories '${lt.category}' and '${rt.category}'.`,
            line,
            col,
          );
        } else if (sameCat) {
          if (left.isComposite && rt.bits > lt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${lt.bits}-bit) used in '${op}' with wider '${rt.category}' (${rt.bits}-bit) operand.`,
              line,
              col,
            );
          } else if (right.isComposite && lt.bits > rt.bits) {
            emitDiag(
              env,
              "MISRA_10_7",
              "10.7",
              "error",
              `Composite expression (${rt.bits}-bit) used in '${op}' with wider '${lt.category}' (${lt.bits}-bit) operand.`,
              line,
              col,
            );
          }
        }
      }

      let mergedIv: NumericalInterval | null = null;
      if (left.interval && right.interval) {
        if (op === "+") mergedIv = left.interval.add(right.interval);
        else if (op === "-") mergedIv = left.interval.sub(right.interval);
        else if (op === "*") mergedIv = left.interval.mul(right.interval);
        else if (op === "/") mergedIv = left.interval.div(right.interval).result;
      }

      const resType: MisraEssentialType | null =
        lt && rt
          ? {
              category: lt.category === "Floating" || rt.category === "Floating" ? "Floating" : lt.category,
              bits: Math.max(lt.bits, rt.bits) as MisraBitWidth,
            }
          : (lt ?? rt);
      const bothConst = Boolean(lt?.isConstant && rt?.isConstant);
      return { type: resType, isComposite: !bothConst, interval: mergedIv };
    }

    default:
      return { type: null, isComposite: false, interval: null };
  }
}

function walkStmt(stmt: CStmt, env: EssentialEnv): void {
  const line = stmt.line ?? 1;
  const col = stmt.col ?? 1;

  switch (stmt.kind) {
    case "decl": {
      const declType = classifyCType(stmt.varType, env.enumNames, stmt.isPointer);
      if (declType) {
        declareVar(env, stmt.name, declType);
      }
      if (stmt.init) {
        const rhs = analyzeExpr(stmt.init, env);
        checkAssignmentCompliance(declType, rhs, stmt.init.line ?? line, stmt.init.col ?? col, env, "assigned to");
      }
      if (stmt.initElements) {
        for (const el of stmt.initElements) {
          const rhs = analyzeExpr(el, env);
          checkAssignmentCompliance(declType, rhs, el.line ?? line, el.col ?? col, env, "in initializer for");
        }
      }
      break;
    }

    case "assign": {
      const rhs = analyzeExpr(stmt.expr, env);
      let lhsType: MisraEssentialType | null = null;
      if (stmt.target.type === "var") {
        lhsType = lookupVar(env, stmt.target.name);
      } else if (stmt.target.type === "subscript") {
        analyzeExpr(stmt.target.indexExpr, env);
        const arrType = lookupVar(env, stmt.target.arrayName);
        if (arrType) {
          lhsType = {
            category: arrType.category,
            bits: arrType.bits,
            ...(arrType.enumName ? { enumName: arrType.enumName } : {}),
          };
        }
      } else if (stmt.target.type === "deref") {
        const ptrType = lookupVar(env, stmt.target.pointerName);
        if (ptrType?.isPointer) {
          lhsType = { category: ptrType.category, bits: ptrType.bits };
        }
      } else if (stmt.target.type === "port") {
        lhsType = { category: "Floating", bits: 64 };
      }

      if (stmt.op !== "=" && lhsType && rhs.type && !lhsType.isPointer && !rhs.type.isPointer) {
        if (lhsType.category === "Boolean" || lhsType.category === "Enum") {
          emitDiag(
            env,
            "MISRA_10_1",
            "10.1",
            "error",
            `Compound assignment '${stmt.op}' cannot be applied to essential type '${lhsType.category}'.`,
            line,
            col,
          );
        } else if (lhsType.category !== rhs.type.category) {
          emitDiag(
            env,
            "MISRA_10_4",
            "10.4",
            "error",
            `Compound assignment '${stmt.op}' mixes essential type categories '${lhsType.category}' and '${rhs.type.category}'.`,
            line,
            col,
          );
        }
      }
      checkAssignmentCompliance(lhsType, rhs, line, col, env, "assigned to");
      break;
    }

    case "if": {
      analyzeExpr(stmt.condition, env);
      env.scopes.push(new Map());
      for (const s of stmt.thenBody) walkStmt(s, env);
      env.scopes.pop();
      if (stmt.elseBody) {
        env.scopes.push(new Map());
        for (const s of stmt.elseBody) walkStmt(s, env);
        env.scopes.pop();
      }
      break;
    }

    case "while": {
      analyzeExpr(stmt.condition, env);
      env.scopes.push(new Map());
      for (const s of stmt.body) walkStmt(s, env);
      env.scopes.pop();
      break;
    }

    case "for": {
      env.scopes.push(new Map());
      if (stmt.init) walkStmt(stmt.init, env);
      if (stmt.condition) {
        analyzeExpr(stmt.condition, env);
      }
      if (stmt.step) walkStmt(stmt.step, env);
      for (const s of stmt.body) walkStmt(s, env);
      env.scopes.pop();
      break;
    }

    case "switch": {
      analyzeExpr(stmt.expr, env);
      for (const c of stmt.cases) {
        for (const v of c.values) analyzeExpr(v, env);
        env.scopes.push(new Map());
        for (const s of c.body) walkStmt(s, env);
        env.scopes.pop();
      }
      break;
    }

    case "block": {
      env.scopes.push(new Map());
      for (const s of stmt.body) walkStmt(s, env);
      env.scopes.pop();
      break;
    }

    case "call": {
      analyzeExpr({ kind: "call", callee: stmt.callee, args: stmt.args, line: stmt.line, col: stmt.col }, env);
      break;
    }

    case "return": {
      if (stmt.expr) {
        const res = analyzeExpr(stmt.expr, env);
        checkAssignmentCompliance(
          env.currentReturnType,
          res,
          stmt.expr.line ?? line,
          stmt.expr.col ?? col,
          env,
          "returned from function expecting",
        );
      }
      break;
    }

    case "func": {
      const prevReturn = env.currentReturnType;
      env.currentReturnType = classifyCType(stmt.returnType, env.enumNames);
      env.scopes.push(new Map());
      for (const p of stmt.params) {
        const pt = classifyCType(p.type, env.enumNames, p.isPointer);
        if (pt) declareVar(env, p.name, pt);
      }
      for (const s of stmt.body) walkStmt(s, env);
      env.scopes.pop();
      env.currentReturnType = prevReturn;
      break;
    }

    case "break":
    case "continue":
      break;
  }
}

/**
 * Checks C source or `CStmt[]` AST against MISRA C Essential Type Rules (10.1, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8).
 */
export function checkMisraEssentialTypes(
  sourceOrAst: string | CStmt[],
  options: MisraEssentialTypeOptions = {},
): MisraEssentialDiagnostic[] {
  let stmts: CStmt[];
  let enumNames = new Set<string>();
  let enumerators = new Map<string, string>();
  let charLiteralLocs = new Set<string>();

  if (typeof sourceOrAst === "string") {
    const parsed = parseCMisraSource(sourceOrAst);
    stmts = parsed.stmts;
    enumNames = parsed.enumNames;
    enumerators = parsed.enumerators;
    charLiteralLocs = parsed.charLiteralLocs;
  } else {
    stmts = sourceOrAst;
  }

  const funcs = new Map<string, FuncSig>();
  for (const s of stmts) {
    if (s.kind === "func") {
      funcs.set(s.name, {
        returnType: classifyCType(s.returnType, enumNames),
        params: s.params.map((p) => classifyCType(p.type, enumNames, p.isPointer)),
      });
    }
  }

  const env: EssentialEnv = {
    scopes: [new Map()],
    funcs,
    enumNames,
    enumerators,
    charLiteralLocs,
    intervals: options.intervals,
    diagnostics: [],
    currentReturnType: null,
  };

  for (const s of stmts) {
    walkStmt(s, env);
  }

  return env.diagnostics;
}
