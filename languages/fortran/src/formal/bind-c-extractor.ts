// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Automatic Extractor for Fortran `BIND(C)` / `BIND(C, NAME="...")` Procedures.
 *
 * Parses `SUBROUTINE` and `FUNCTION` declarations (top-level, inside `MODULE`, or
 * inside `INTERFACE` / `ABSTRACT INTERFACE` blocks) carrying `BIND(C)` or
 * `BIND(C, NAME="...")` and produces `@modelscript/formal` {@link BindCRoutineSpec}
 * records for cross-language C <-> Fortran FFI verification (`verifyBindCBoundary`).
 */

import type { BindCParamSpec, BindCRoutineSpec } from "@modelscript/formal";

export type { BindCParamSpec, BindCRoutineSpec };

interface LogicalLine {
  readonly text: string;
  readonly line: number;
}

interface ParamAccumulator {
  fortranType?: string | undefined;
  isValue: boolean;
  isPointer: boolean;
  rank?: number | undefined;
  charLen?: number | "*" | undefined;
}

interface ActiveBindCRoutine {
  readonly fortranName: string;
  readonly bindCName: string;
  readonly isFunction: boolean;
  readonly returnVarUpper?: string | undefined;
  returnType?: string | undefined;
  readonly paramOrder: string[];
  readonly paramSpecs: Map<string, ParamAccumulator>;
  readonly allDecls: Map<string, ParamAccumulator>;
  readonly line: number;
  inBodyStmts: boolean;
}

function stripInlineComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "!") {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function mergeFortranLines(source: string): LogicalLine[] {
  const rawLines = source.split(/\r?\n/);
  const isFixedForm = rawLines.some((l) => /^[cC*]\s/.test(l) || (l.length >= 6 && /^ {5}[^\s0]/.test(l)));
  const out: LogicalLine[] = [];
  let pending = "";
  let pendingLine = 1;
  let inCont = false;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    let line = rawLines[idx] ?? "";
    if (isFixedForm && /^[cC*]/.test(line)) continue;
    line = stripInlineComment(line);
    if (!line.trim()) {
      if (!inCont) continue;
    }

    if (isFixedForm && line.length >= 6 && /^ {5}[^\s0]/.test(line)) {
      const cont = line.slice(6).trim();
      if (out.length > 0 && !inCont) {
        const prev = out.pop()!;
        pending = `${prev.text} ${cont}`.trim();
        pendingLine = prev.line;
      } else {
        pending = `${pending} ${cont}`.trim();
      }
      out.push({ text: pending, line: pendingLine });
      pending = "";
      inCont = false;
      continue;
    }

    const trimmedEnd = line.trimEnd();
    const hasCont = trimmedEnd.endsWith("&");
    let seg = hasCont ? trimmedEnd.slice(0, -1).trimEnd() : trimmedEnd;
    if (inCont && seg.trimStart().startsWith("&")) {
      seg = seg.trimStart().slice(1);
    }
    if (!inCont) {
      pendingLine = lineNo;
      pending = seg.trim();
    } else {
      pending = `${pending} ${seg.trim()}`.trim();
    }
    if (hasCont) {
      inCont = true;
    } else {
      if (pending) out.push({ text: pending, line: pendingLine });
      pending = "";
      inCont = false;
    }
  }
  if (pending) out.push({ text: pending, line: pendingLine });
  return out;
}

function splitTopLevelCommas(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function findBalancedCloseParen(text: string, openIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findTopLevelDoubleColon(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length - 1; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === ":" && text[i + 1] === ":") return i;
  }
  return -1;
}

function parseBindCSpec(suffixText: string, fortranName: string): { isBindC: boolean; bindCName: string } {
  const bindRe = /\bBIND\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = bindRe.exec(suffixText)) !== null) {
    const openIdx = suffixText.indexOf("(", m.index);
    const closeIdx = openIdx !== -1 ? findBalancedCloseParen(suffixText, openIdx) : -1;
    if (closeIdx === -1) continue;
    const inner = suffixText.slice(openIdx + 1, closeIdx).trim();
    const parts = splitTopLevelCommas(inner);
    if (parts.length === 0) continue;
    if (parts[0]!.trim().toUpperCase() !== "C") continue;

    let bindCName = fortranName.toLowerCase();
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!.trim();
      const nameM = /^NAME\s*=\s*(.+)$/i.exec(part);
      if (nameM?.[1]) {
        const rawQuoted = nameM[1].trim();
        if (
          (rawQuoted.startsWith('"') && rawQuoted.endsWith('"')) ||
          (rawQuoted.startsWith("'") && rawQuoted.endsWith("'"))
        ) {
          bindCName = rawQuoted.slice(1, -1);
        } else {
          bindCName = rawQuoted;
        }
      }
    }
    return { isBindC: true, bindCName };
  }
  return { isBindC: false, bindCName: fortranName.toLowerCase() };
}

function normalizeFortranTypeSpec(rawType: string): {
  fortranType: string;
  charLen?: number | "*" | undefined;
} {
  const collapsed = rawType.replace(/\s+/g, " ").trim();
  const upper = collapsed.toUpperCase();

  // TYPE(C_PTR) / TYPE(C_FUNPTR) / TYPE(...)
  const typeM = /^(TYPE|CLASS)\s*\(\s*([^)]+)\s*\)$/i.exec(collapsed);
  if (typeM?.[1] && typeM[2]) {
    return { fortranType: `${typeM[1].toUpperCase()}(${typeM[2].trim().toUpperCase()})` };
  }

  // DOUBLE PRECISION
  if (/^DOUBLE\s+PRECISION$/i.test(collapsed)) {
    return { fortranType: "DOUBLE PRECISION" };
  }
  if (/^DOUBLE\s+COMPLEX$/i.test(collapsed)) {
    return { fortranType: "DOUBLE COMPLEX" };
  }

  // CHARACTER*(N), CHARACTER*(*), CHARACTER(LEN=..., KIND=...), CHARACTER(C_CHAR)
  if (upper.startsWith("CHARACTER")) {
    let charLen: number | "*" | undefined;
    const starM = /^CHARACTER\s*\*\s*(?:\(\s*(\*|\d+)\s*\)|(\d+))/i.exec(collapsed);
    if (starM) {
      const rawLen = starM[1] ?? starM[2];
      charLen = rawLen === "*" ? "*" : Number.parseInt(rawLen!, 10);
      return {
        fortranType: `CHARACTER(LEN=${charLen})`,
        charLen,
      };
    }

    const openIdx = collapsed.indexOf("(");
    if (openIdx !== -1) {
      const closeIdx = findBalancedCloseParen(collapsed, openIdx);
      if (closeIdx !== -1) {
        const inner = collapsed.slice(openIdx + 1, closeIdx).trim();
        const parts = splitTopLevelCommas(inner);
        let kindName: string | undefined;
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i]!.trim();
          const lenM = /^LEN\s*=\s*(\*|\d+)$/i.exec(p);
          const kindM = /^KIND\s*=\s*([A-Za-z_][A-Za-z0-9_]*|\d+)$/i.exec(p);
          if (lenM?.[1]) {
            charLen = lenM[1] === "*" ? "*" : Number.parseInt(lenM[1], 10);
          } else if (kindM?.[1]) {
            kindName = kindM[1].toUpperCase();
          } else if (/^\*$/.test(p)) {
            charLen = "*";
          } else if (/^\d+$/.test(p) && i === 0) {
            charLen = Number.parseInt(p, 10);
          } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(p)) {
            kindName = p.toUpperCase();
          }
        }
        if (kindName) {
          const fmt = charLen !== undefined ? `CHARACTER(LEN=${charLen}, KIND=${kindName})` : `CHARACTER(${kindName})`;
          return { fortranType: fmt, ...(charLen !== undefined ? { charLen } : {}) };
        }
        if (charLen !== undefined) {
          return { fortranType: `CHARACTER(LEN=${charLen})`, charLen };
        }
      }
    }
    return { fortranType: "CHARACTER" };
  }

  // INTEGER / REAL / LOGICAL / COMPLEX with optional (KIND=...) or *N
  const primStarM = /^(INTEGER|REAL|LOGICAL|COMPLEX)\s*\*\s*(\d+)$/i.exec(collapsed);
  if (primStarM?.[1] && primStarM[2]) {
    return { fortranType: `${primStarM[1].toUpperCase()}(${primStarM[2]})` };
  }

  const primParenM = /^(INTEGER|REAL|LOGICAL|COMPLEX)\s*\(\s*(.+)\s*\)$/i.exec(collapsed);
  if (primParenM?.[1] && primParenM[2]) {
    let inner = primParenM[2].trim().toUpperCase();
    const kindEqM = /^KIND\s*=\s*(.+)$/i.exec(inner);
    if (kindEqM?.[1]) inner = kindEqM[1].trim();
    return { fortranType: `${primParenM[1].toUpperCase()}(${inner})` };
  }

  return { fortranType: upper };
}

function parseProcedureHeader(lineText: string): {
  kind: "SUBROUTINE" | "FUNCTION";
  fortranName: string;
  params: string[];
  returnVarUpper?: string | undefined;
  returnType?: string | undefined;
  isBindC: boolean;
  bindCName: string;
} | null {
  if (/^END\b/i.test(lineText.trim())) return null;

  // Locate top-level keyword SUBROUTINE or FUNCTION outside parentheses/quotes
  const tokens: Array<{ word: string; start: number; end: number }> = [];
  let depth = 0;
  let quote: string | null = null;
  let i = 0;
  while (i < lineText.length) {
    const ch = lineText[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
    } else if (ch === "(") {
      depth++;
      i++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < lineText.length && /[A-Za-z0-9_]/.test(lineText[i] ?? "")) i++;
      tokens.push({ word: lineText.slice(start, i), start, end: i });
    } else {
      i++;
    }
  }

  const kwIdx = tokens.findIndex((tok) => {
    const up = tok.word.toUpperCase();
    return up === "SUBROUTINE" || up === "FUNCTION";
  });
  if (kwIdx === -1) return null;

  const kwTok = tokens[kwIdx]!;
  const kind = kwTok.word.toUpperCase() as "SUBROUTINE" | "FUNCTION";

  // Ensure prefix before SUBROUTINE/FUNCTION only consists of procedure prefixes / type spec
  const prefixText = lineText.slice(0, kwTok.start).trim();
  if (prefixText) {
    const cleanedPrefix = prefixText.replace(/\b(?:PURE|ELEMENTAL|RECURSIVE|IMPURE|MODULE)\b/gi, "").trim();
    if (
      cleanedPrefix &&
      !/^(?:INTEGER|REAL|DOUBLE\s+PRECISION|DOUBLE\s+COMPLEX|LOGICAL|COMPLEX|CHARACTER|TYPE|CLASS)\b/i.test(
        cleanedPrefix,
      )
    ) {
      return null;
    }
  }

  const afterKw = lineText.slice(kwTok.end).trim();
  const nameM = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(afterKw);
  if (!nameM?.[1]) return null;
  const fortranName = nameM[1];
  let rest = (nameM[2] ?? "").trim();

  const params: string[] = [];
  if (rest.startsWith("(")) {
    const closeIdx = findBalancedCloseParen(rest, 0);
    if (closeIdx === -1) return null;
    const paramText = rest.slice(1, closeIdx).trim();
    if (paramText) {
      for (const p of paramText.split(",")) {
        const pid = p.trim();
        if (pid) params.push(pid);
      }
    }
    rest = rest.slice(closeIdx + 1).trim();
  }

  const { isBindC, bindCName } = parseBindCSpec(rest, fortranName);
  if (!isBindC) return null;

  let returnVarUpper: string | undefined;
  let returnType: string | undefined;
  if (kind === "FUNCTION") {
    const resM = /\bRESULT\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/i.exec(rest);
    returnVarUpper = resM?.[1]?.toUpperCase() ?? fortranName.toUpperCase();

    if (prefixText) {
      const cleanedPrefix = prefixText.replace(/\b(?:PURE|ELEMENTAL|RECURSIVE|IMPURE|MODULE)\b/gi, "").trim();
      if (cleanedPrefix) {
        returnType = normalizeFortranTypeSpec(cleanedPrefix).fortranType;
      }
    }
  }

  return {
    kind,
    fortranName,
    params,
    returnVarUpper,
    returnType,
    isBindC,
    bindCName,
  };
}

function getOrInitAccum(map: Map<string, ParamAccumulator>, upper: string): ParamAccumulator {
  let acc = map.get(upper);
  if (!acc) {
    acc = { isValue: false, isPointer: false };
    map.set(upper, acc);
  }
  return acc;
}

function parseDeclaratorItem(item: string): {
  name: string;
  rank?: number | undefined;
  charLen?: number | "*" | undefined;
} | null {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(item);
  if (!m?.[1]) return null;
  const name = m[1];
  let rest = (m[2] ?? "").trim();
  let charLen: number | "*" | undefined;
  let rank: number | undefined;

  // Optional `*N` or `*(*)`
  const starM = /^\*\s*(?:\(\s*(\*|\d+)\s*\)|(\d+))(.*)$/.exec(rest);
  if (starM) {
    const rawLen = starM[1] ?? starM[2];
    charLen = rawLen === "*" ? "*" : Number.parseInt(rawLen!, 10);
    rest = (starM[3] ?? "").trim();
  }

  if (rest.startsWith("(")) {
    const closeIdx = findBalancedCloseParen(rest, 0);
    if (closeIdx !== -1) {
      const dimText = rest.slice(1, closeIdx).trim();
      if (dimText) {
        rank = splitTopLevelCommas(dimText).length;
      }
    }
  }

  return {
    name,
    ...(rank !== undefined ? { rank } : {}),
    ...(charLen !== undefined ? { charLen } : {}),
  };
}

function applyDeclarationLine(lineText: string, routine: ActiveBindCRoutine): void {
  const trimmed = lineText.trim();
  if (!trimmed) return;

  // Standalone attribute statements: `VALUE :: x, y` / `POINTER :: p` / `DIMENSION :: a(10, 20)`
  const standaloneM = /^(VALUE|POINTER|DIMENSION)\b(.*)$/i.exec(trimmed);
  if (standaloneM?.[1] && standaloneM[2] !== undefined) {
    const kw = standaloneM[1].toUpperCase();
    let rest = standaloneM[2].trim();
    if (rest.startsWith("::")) rest = rest.slice(2).trim();
    if (rest) {
      for (const item of splitTopLevelCommas(rest)) {
        const parsed = parseDeclaratorItem(item);
        if (!parsed) continue;
        const acc = getOrInitAccum(routine.allDecls, parsed.name.toUpperCase());
        if (kw === "VALUE") acc.isValue = true;
        else if (kw === "POINTER") acc.isPointer = true;
        else if (kw === "DIMENSION" && parsed.rank !== undefined) acc.rank = parsed.rank;
      }
      return;
    }
  }

  // Type declaration with `::` or without `::`
  const typeMatch =
    /^((?:INTEGER|REAL|DOUBLE\s+PRECISION|DOUBLE\s+COMPLEX|LOGICAL|COMPLEX|CHARACTER)\s*(?:\*\s*(?:\(\s*\*?\s*\)|\d+)|\([^)]*\))?|(?:TYPE|CLASS)\s*\(\s*[^)]+\s*\))(.*)$/i.exec(
      trimmed,
    );
  if (!typeMatch?.[1]) return;

  const rawType = typeMatch[1];
  const rest = (typeMatch[2] ?? "").trim();
  const { fortranType, charLen: typeCharLen } = normalizeFortranTypeSpec(rawType);

  let attrText = "";
  let declBody = rest;
  const dcolIdx = findTopLevelDoubleColon(rest);
  if (dcolIdx !== -1) {
    attrText = rest.slice(0, dcolIdx).trim();
    declBody = rest.slice(dcolIdx + 2).trim();
  } else if (declBody.startsWith(",")) {
    // Malformed or empty declarators; skip
    return;
  }

  const isValue = /\bVALUE\b/i.test(attrText);
  const isPointer = /\bPOINTER\b/i.test(attrText);
  let attrRank: number | undefined;
  const dimAttrM = /\bDIMENSION\s*\(/i.exec(attrText);
  if (dimAttrM) {
    const openIdx = attrText.indexOf("(", dimAttrM.index);
    const closeIdx = openIdx !== -1 ? findBalancedCloseParen(attrText, openIdx) : -1;
    if (closeIdx !== -1) {
      const inner = attrText.slice(openIdx + 1, closeIdx).trim();
      if (inner) attrRank = splitTopLevelCommas(inner).length;
    }
  }

  for (const item of splitTopLevelCommas(declBody)) {
    const parsed = parseDeclaratorItem(item);
    if (!parsed) continue;
    const upper = parsed.name.toUpperCase();
    const acc = getOrInitAccum(routine.allDecls, upper);
    acc.fortranType = fortranType;
    if (isValue) acc.isValue = true;
    if (isPointer) acc.isPointer = true;
    if (parsed.rank !== undefined) acc.rank = parsed.rank;
    else if (attrRank !== undefined && acc.rank === undefined) acc.rank = attrRank;
    if (parsed.charLen !== undefined) acc.charLen = parsed.charLen;
    else if (typeCharLen !== undefined && acc.charLen === undefined) acc.charLen = typeCharLen;
  }
}

function finalizeRoutine(routine: ActiveBindCRoutine, uri?: string): BindCRoutineSpec {
  const params: BindCParamSpec[] = routine.paramOrder.map((paramName) => {
    const acc = routine.allDecls.get(paramName.toUpperCase());
    return {
      name: paramName,
      fortranType: acc?.fortranType ?? "UNKNOWN",
      isValue: acc?.isValue ?? false,
      ...(acc?.isPointer ? { isPointer: true } : {}),
      ...(acc?.rank !== undefined && acc.rank > 0 ? { rank: acc.rank } : {}),
      ...(acc?.charLen !== undefined ? { charLen: acc.charLen } : {}),
    };
  });

  let returnType = routine.returnType;
  if (routine.isFunction && !returnType && routine.returnVarUpper) {
    returnType = routine.allDecls.get(routine.returnVarUpper)?.fortranType;
  }

  return {
    fortranName: routine.fortranName,
    bindCName: routine.bindCName,
    isFunction: routine.isFunction,
    ...(routine.isFunction && returnType ? { returnType } : {}),
    params,
    line: routine.line,
    ...(uri !== undefined ? { uri } : {}),
  };
}

/**
 * Extracts Fortran `BIND(C)` and `BIND(C, NAME="...")` subroutine and function
 * specifications (top-level, inside `MODULE`, or inside `INTERFACE` blocks) into
 * `@modelscript/formal` {@link BindCRoutineSpec} objects.
 */
export function extractFortranBindCRoutines(source: string, uri?: string): BindCRoutineSpec[] {
  const lines = mergeFortranLines(source);
  const routines: BindCRoutineSpec[] = [];
  const frameStack: Array<ActiveBindCRoutine | "nonBind"> = [];

  for (const entry of lines) {
    const t = entry.text.trim();
    if (!t) continue;

    if (/^END\s*(?:SUBROUTINE|FUNCTION)\b/i.test(t) || (/^END\s*$/i.test(t) && frameStack.length === 1)) {
      const top = frameStack.pop();
      if (top && top !== "nonBind") {
        routines.push(finalizeRoutine(top, uri));
      }
      continue;
    }

    if (/^CONTAINS\b/i.test(t)) {
      const top = frameStack[frameStack.length - 1];
      if (top && top !== "nonBind") top.inBodyStmts = true;
      continue;
    }

    const hdr = parseProcedureHeader(t);
    if (hdr) {
      frameStack.push({
        fortranName: hdr.fortranName,
        bindCName: hdr.bindCName,
        isFunction: hdr.kind === "FUNCTION",
        returnVarUpper: hdr.returnVarUpper,
        returnType: hdr.returnType,
        paramOrder: hdr.params,
        paramSpecs: new Map(),
        allDecls: new Map(),
        line: entry.line,
        inBodyStmts: false,
      });
      continue;
    }

    if (
      !/^END\b/i.test(t) &&
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|IMPURE|MODULE|INTEGER|REAL|DOUBLE\s+PRECISION|DOUBLE\s+COMPLEX|LOGICAL|COMPLEX|CHARACTER|TYPE\s*\([^)]*\)|CLASS\s*\([^)]*\))\s+)*(?:SUBROUTINE|FUNCTION)\s+[A-Za-z_]/i.test(
        t,
      )
    ) {
      frameStack.push("nonBind");
      continue;
    }

    const active = frameStack[frameStack.length - 1];
    if (active && active !== "nonBind" && !active.inBodyStmts) {
      if (/^(?:INTERFACE|ABSTRACT\s+INTERFACE|END\s*INTERFACE|IMPORT|USE|IMPLICIT|PUBLIC|PRIVATE)\b/i.test(t)) {
        continue;
      }
      applyDeclarationLine(t, active);
    }
  }

  for (const frame of frameStack) {
    if (frame !== "nonBind") {
      routines.push(finalizeRoutine(frame, uri));
    }
  }

  return routines;
}
