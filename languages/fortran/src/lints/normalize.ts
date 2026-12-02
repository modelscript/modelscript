// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure character-loop Fortran source normalizer with ZERO regular expressions.
 *
 * Handles:
 *  - Free-form `&` line continuations (both code and string continuations),
 *    maintaining a 1:1 offset map back to the original source buffer.
 *  - Fixed-form F77/F90 mode (`fixedForm?: boolean` with auto-detection):
 *    - Column-1 `C` / `c` / `*` comment lines (blanked while preserving offsets).
 *    - Column-6 non-blank / non-`'0'` continuation lines joined onto the
 *      previous logical line while maintaining exact 1:1 `origMap` offsets.
 *    - Column 73+ sequence field truncation (blanked to spaces).
 *  - PSCAD / preprocessor directives (`#STORAGE`, `#LOCAL`, `#IF`, etc.),
 *    extracting `#STORAGE` capacities and `#LOCAL` variable declarations via
 *    character loops and blanking directive lines to spaces.
 */

export interface NormalizeFortranOptions {
  fixedForm?: boolean | undefined;
}

export interface NormalizedSpanLocation {
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface NormalizedFortran {
  readonly source: string;
  readonly code: string;
  readonly origMap: readonly number[];
  readonly lineStarts: readonly number[];
  readonly isFixedForm: boolean;
  readonly numRealStates: number;
  readonly numIntStates: number;
  readonly localReals: readonly string[];
  readonly localInts: readonly string[];
  mapOffset(normOffset: number): number;
  positionAt(origOffset: number): { line: number; column: number };
  mapSpan(normStart: number, normEnd: number): NormalizedSpanLocation;
}

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function matchAsciiKeyword(src: string, pos: number, end: number, upperKw: string): boolean {
  if (pos + upperKw.length > end) return false;
  for (let i = 0; i < upperKw.length; i++) {
    let ch = src.charCodeAt(pos + i);
    if (ch >= 97 && ch <= 122) ch -= 32;
    if (ch !== upperKw.charCodeAt(i)) return false;
  }
  if (pos + upperKw.length < end && isIdentPart(src.charCodeAt(pos + upperKw.length))) {
    return false;
  }
  return true;
}

function computeLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function getLineBounds(
  source: string,
  lineStarts: readonly number[],
  lineIdx: number,
): { lineStart: number; lineEnd: number; rawEnd: number } {
  const lineStart = lineStarts[lineIdx]!;
  const rawEnd = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! : source.length;
  let lineEnd = rawEnd;
  if (lineEnd > lineStart && source.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && source.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return { lineStart, lineEnd, rawEnd };
}

function positionAtFromStarts(
  source: string,
  lineStarts: readonly number[],
  origOffset: number,
): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(origOffset, source.length));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid]!;
    if (start <= clamped) {
      if (mid + 1 >= lineStarts.length || lineStarts[mid + 1]! > clamped) {
        return { line: mid + 1, column: clamped - start + 1 };
      }
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { line: 1, column: clamped + 1 };
}

function isFixedFormCommentLine(source: string, start: number, end: number): boolean {
  const len = end - start;
  if (len <= 0) return false;
  const c0 = source.charCodeAt(start);
  // '*' in column 1 is always a fixed-form comment
  if (c0 === 42) return true;
  if (c0 === 67 || c0 === 99) {
    if (len === 1) return true;
    const c1 = source.charCodeAt(start + 1);
    if (c1 === 42) return true; // C* or c*
    if (c1 === 32 || c1 === 9) {
      // Distinguish fixed-form `C comment` from free-form `c = 1.0` at column 1
      let p = start + 1;
      while (p < end && isSpaceOrTab(source.charCodeAt(p))) p++;
      if (p < end && source.charCodeAt(p) === 61) {
        // '=' after 'c ' -> free-form assignment unless '===' banner comment
        if (p + 1 < end && source.charCodeAt(p + 1) === 61) return true;
        return false;
      }
      return true;
    }
  }
  return false;
}

function hasCol1To5Spaces(source: string, start: number, end: number): boolean {
  if (end - start < 6) return false;
  for (let i = 0; i < 5; i++) {
    if (source.charCodeAt(start + i) !== 32) return false;
  }
  return true;
}

function isFixedCol6Marker(code: number): boolean {
  return code !== 32 && code !== 9 && code !== 48 && code !== 33;
}

function isUnambiguousAutoDetectCol6Continuation(
  source: string,
  start: number,
  end: number,
  prevLooksLikeContinuedFixedLine: boolean,
): boolean {
  const effectiveEnd = Math.min(end, start + 72);
  if (!hasCol1To5Spaces(source, start, effectiveEnd)) return false;
  const c5 = source.charCodeAt(start + 5);
  if (!isFixedCol6Marker(c5)) return false;

  // Classic symbol continuation markers in col 6: &, +, *, $, :, /, -, =, >
  if (
    c5 === 38 ||
    c5 === 43 ||
    c5 === 42 ||
    c5 === 36 ||
    c5 === 58 ||
    c5 === 47 ||
    c5 === 45 ||
    c5 === 61 ||
    c5 === 62
  ) {
    return true;
  }

  // '.' in col 6 (not followed by a letter like '.not.' / '.true.')
  if (c5 === 46) {
    return start + 6 >= effectiveEnd || !isIdentStart(source.charCodeAt(start + 6));
  }

  // Digit '1'..'9' or letter in col 6 only when previous line looks like an incomplete fixed-form line
  if (prevLooksLikeContinuedFixedLine) {
    if (c5 >= 49 && c5 <= 57) {
      return start + 6 >= effectiveEnd || source.charCodeAt(start + 6) === 32;
    }
    if (isIdentStart(c5)) {
      return start + 6 < effectiveEnd && source.charCodeAt(start + 6) === 32;
    }
  }

  return false;
}

function scanLastCodeCharOnLine(
  source: string,
  start: number,
  end: number,
): { lastCodeChar: number; startsAtCol7OrLabeled: boolean } {
  let quote = 0;
  let lastNonWs = -1;
  for (let p = start; p < end; p++) {
    const ch = source.charCodeAt(p);
    if (quote === 39 || quote === 34) {
      if (ch === quote) {
        if (p + 1 < end && source.charCodeAt(p + 1) === quote) {
          lastNonWs = p + 1;
          p++;
          continue;
        }
        quote = 0;
      }
      lastNonWs = p;
    } else if (ch === 39 || ch === 34) {
      quote = ch;
      lastNonWs = p;
    } else if (ch === 33) {
      break;
    } else if (!isSpaceOrTab(ch)) {
      lastNonWs = p;
    }
  }

  let leadingSpaces = 0;
  while (start + leadingSpaces < end && source.charCodeAt(start + leadingSpaces) === 32) {
    leadingSpaces++;
  }
  let startsAtCol7OrLabeled = leadingSpaces >= 6;
  if (!startsAtCol7OrLabeled && end - start >= 7) {
    // Check for numeric label in cols 1-5 and space in col 6
    let hasDigit = false;
    let onlyLabelAndSpace = true;
    for (let i = 0; i < 5; i++) {
      const ch = source.charCodeAt(start + i);
      if (isDigit(ch)) hasDigit = true;
      else if (ch !== 32) {
        onlyLabelAndSpace = false;
        break;
      }
    }
    if (onlyLabelAndSpace && hasDigit && source.charCodeAt(start + 5) === 32) {
      startsAtCol7OrLabeled = true;
    }
  }

  const lastCodeChar = lastNonWs >= start ? source.charCodeAt(lastNonWs) : 0;
  return { lastCodeChar, startsAtCol7OrLabeled };
}

function detectFixedForm(source: string, lineStarts: readonly number[]): boolean {
  let prevEndsWithAmp = false;
  let prevLooksContinuedFixed = false;

  for (let i = 0; i < lineStarts.length; i++) {
    const { lineStart, lineEnd } = getLineBounds(source, lineStarts, i);
    let firstNonWs = lineStart;
    while (firstNonWs < lineEnd && isSpaceOrTab(source.charCodeAt(firstNonWs))) {
      firstNonWs++;
    }
    if (firstNonWs >= lineEnd) continue;
    const firstCh = source.charCodeAt(firstNonWs);
    if (firstCh === 35 || firstCh === 33) continue; // '#' directive or '!' comment

    if (isFixedFormCommentLine(source, lineStart, lineEnd)) {
      return true;
    }

    if (
      !prevEndsWithAmp &&
      isUnambiguousAutoDetectCol6Continuation(source, lineStart, lineEnd, prevLooksContinuedFixed)
    ) {
      return true;
    }

    const { lastCodeChar, startsAtCol7OrLabeled } = scanLastCodeCharOnLine(source, lineStart, lineEnd);
    prevEndsWithAmp = lastCodeChar === 38;
    const endsWithContOp =
      lastCodeChar === 44 || // ','
      lastCodeChar === 40 || // '('
      lastCodeChar === 43 || // '+'
      lastCodeChar === 45 || // '-'
      lastCodeChar === 42 || // '*'
      lastCodeChar === 47 || // '/'
      lastCodeChar === 61; // '='
    prevLooksContinuedFixed = !prevEndsWithAmp && startsAtCol7OrLabeled && endsWithContOp;
  }

  return false;
}

function parseStorageDirective(source: string, pos: number, end: number): { real?: number; integer?: number } {
  const res: { real?: number; integer?: number } = {};
  let i = pos;
  while (i < end) {
    while (i < end && !isIdentStart(source.charCodeAt(i))) i++;
    if (i >= end) break;
    const wordStart = i;
    while (i < end && isIdentPart(source.charCodeAt(i))) i++;
    const word = source.slice(wordStart, i).toUpperCase();
    let j = i;
    while (j < end && isSpaceOrTab(source.charCodeAt(j))) j++;
    if (j < end && source.charCodeAt(j) === 58) {
      j++;
      while (j < end && isSpaceOrTab(source.charCodeAt(j))) j++;
      const numStart = j;
      while (j < end && isDigit(source.charCodeAt(j))) j++;
      if (j > numStart) {
        const val = parseInt(source.slice(numStart, j), 10);
        if (word === "REAL") res.real = val;
        else if (word === "INTEGER") res.integer = val;
        i = j;
      }
    }
  }
  return res;
}

function parseLocalDirective(source: string, pos: number, end: number, outReals: string[], outInts: string[]): void {
  let i = pos;
  while (i < end && isSpaceOrTab(source.charCodeAt(i))) i++;
  let target: string[] | null = null;
  if (matchAsciiKeyword(source, i, end, "REAL")) {
    target = outReals;
    i += 4;
  } else if (matchAsciiKeyword(source, i, end, "INTEGER")) {
    target = outInts;
    i += 7;
  }
  if (!target) return;
  while (i < end) {
    while (i < end && !isIdentStart(source.charCodeAt(i))) i++;
    if (i >= end) break;
    const idStart = i;
    while (i < end && isIdentPart(source.charCodeAt(i))) i++;
    target.push(source.slice(idStart, i));
  }
}

interface FixedLineMeta {
  lineStart: number;
  lineEnd: number;
  rawEnd: number;
  effectiveEnd: number;
  firstNonWs: number;
  isDirective: boolean;
  isSkipLine: boolean;
  isContinuation: boolean;
}

/**
 * Normalizes Fortran source using pure character loops with zero regexes.
 */
export function normalizeFortranSource(source: string, options?: NormalizeFortranOptions): NormalizedFortran {
  const lineStarts = computeLineStarts(source);
  const isFixedForm = options?.fixedForm !== undefined ? options.fixedForm : detectFixedForm(source, lineStarts);

  const outChars: string[] = [];
  const origMap: number[] = [];

  let numRealStates = 0;
  let numIntStates = 0;
  const localReals: string[] = [];
  const localInts: string[] = [];

  const pushChar = (ch: string, origOffset: number): void => {
    outChars.push(ch);
    origMap.push(origOffset);
  };

  if (isFixedForm) {
    const metas: FixedLineMeta[] = [];
    for (let i = 0; i < lineStarts.length; i++) {
      const { lineStart, lineEnd, rawEnd } = getLineBounds(source, lineStarts, i);
      let firstNonWsFull = lineStart;
      while (firstNonWsFull < lineEnd && isSpaceOrTab(source.charCodeAt(firstNonWsFull))) {
        firstNonWsFull++;
      }
      const isDirective = firstNonWsFull < lineEnd && source.charCodeAt(firstNonWsFull) === 35; // '#'
      const isFixedComment = !isDirective && isFixedFormCommentLine(source, lineStart, lineEnd);
      const effectiveEnd = isDirective ? lineEnd : Math.min(lineEnd, lineStart + 72);

      let firstNonWs = lineStart;
      while (firstNonWs < effectiveEnd && isSpaceOrTab(source.charCodeAt(firstNonWs))) {
        firstNonWs++;
      }

      const isBangComment =
        !isDirective && !isFixedComment && firstNonWs < effectiveEnd && source.charCodeAt(firstNonWs) === 33;
      const isBlank = !isDirective && !isFixedComment && !isBangComment && firstNonWs >= effectiveEnd;
      const isSkipLine = isDirective || isFixedComment || isBangComment || isBlank;
      const isContinuation =
        !isSkipLine &&
        hasCol1To5Spaces(source, lineStart, effectiveEnd) &&
        isFixedCol6Marker(source.charCodeAt(lineStart + 5));

      metas.push({
        lineStart,
        lineEnd,
        rawEnd,
        effectiveEnd,
        firstNonWs: isDirective ? firstNonWsFull : firstNonWs,
        isDirective,
        isSkipLine,
        isContinuation,
      });
    }

    const hasNextContinuation = (idx: number): boolean => {
      for (let j = idx + 1; j < metas.length; j++) {
        const m = metas[j]!;
        if (m.isSkipLine) continue;
        return m.isContinuation;
      }
      return false;
    };

    let inContinuation = false;
    let contQuote = 0;

    for (let i = 0; i < metas.length; i++) {
      const m = metas[i]!;
      if (m.isDirective) {
        if (matchAsciiKeyword(source, m.firstNonWs + 1, m.lineEnd, "STORAGE")) {
          const parsed = parseStorageDirective(source, m.firstNonWs + 8, m.lineEnd);
          if (parsed.real !== undefined) numRealStates = Math.max(numRealStates, parsed.real);
          if (parsed.integer !== undefined) numIntStates = Math.max(numIntStates, parsed.integer);
        } else if (matchAsciiKeyword(source, m.firstNonWs + 1, m.lineEnd, "LOCAL")) {
          parseLocalDirective(source, m.firstNonWs + 6, m.lineEnd, localReals, localInts);
        }
        if (!inContinuation) {
          for (let p = m.lineStart; p < m.lineEnd; p++) pushChar(" ", p);
          for (let p = m.lineEnd; p < m.rawEnd; p++) pushChar(source[p]!, p);
        }
        continue;
      }

      if (m.isSkipLine) {
        if (!inContinuation) {
          for (let p = m.lineStart; p < m.lineEnd; p++) pushChar(" ", p);
          for (let p = m.lineEnd; p < m.rawEnd; p++) pushChar(source[p]!, p);
        }
        continue;
      }

      const isContHere = m.isContinuation && inContinuation;
      const bodyStart = isContHere ? m.lineStart + 6 : m.lineStart;
      const hasCol6Zero =
        !isContHere &&
        hasCol1To5Spaces(source, m.lineStart, m.effectiveEnd) &&
        source.charCodeAt(m.lineStart + 5) === 48; // '0'

      let commentStart = -1;
      let scanQuote = isContHere ? contQuote : 0;

      for (let p = bodyStart; p < m.effectiveEnd; p++) {
        const ch = source.charCodeAt(p);
        if (scanQuote === 39 || scanQuote === 34) {
          if (ch === scanQuote) {
            if (p + 1 < m.effectiveEnd && source.charCodeAt(p + 1) === scanQuote) {
              p++;
              continue;
            }
            scanQuote = 0;
          }
        } else if (ch === 39 || ch === 34) {
          scanQuote = ch;
        } else if (ch === 33) {
          commentStart = p;
          break;
        }
      }

      const codeEnd = commentStart !== -1 ? commentStart : m.effectiveEnd;
      const willContinue = hasNextContinuation(i);

      for (let p = bodyStart; p < codeEnd; p++) {
        if (hasCol6Zero && p === m.lineStart + 5) {
          pushChar(" ", p);
        } else {
          pushChar(source[p]!, p);
        }
      }

      if (willContinue) {
        inContinuation = true;
        contQuote = scanQuote;
      } else {
        for (let p = codeEnd; p < m.effectiveEnd; p++) pushChar(source[p]!, p);
        // Blank col 73+ sequence field to spaces while preserving exact offsets
        for (let p = m.effectiveEnd; p < m.lineEnd; p++) pushChar(" ", p);
        for (let p = m.lineEnd; p < m.rawEnd; p++) pushChar(source[p]!, p);
        inContinuation = false;
        contQuote = 0;
      }
    }
  } else {
    // Free-form normalization loop
    let inContinuation = false;
    let contQuote = 0; // 0 = none, 39 = single ', 34 = double "

    for (let lineIdx = 0; lineIdx < lineStarts.length; lineIdx++) {
      const { lineStart, lineEnd, rawEnd } = getLineBounds(source, lineStarts, lineIdx);

      let firstNonWs = lineStart;
      while (firstNonWs < lineEnd && isSpaceOrTab(source.charCodeAt(firstNonWs))) {
        firstNonWs++;
      }

      const isDirective = firstNonWs < lineEnd && source.charCodeAt(firstNonWs) === 35; // '#'

      if (isDirective) {
        if (matchAsciiKeyword(source, firstNonWs + 1, lineEnd, "STORAGE")) {
          const parsed = parseStorageDirective(source, firstNonWs + 8, lineEnd);
          if (parsed.real !== undefined) numRealStates = Math.max(numRealStates, parsed.real);
          if (parsed.integer !== undefined) numIntStates = Math.max(numIntStates, parsed.integer);
        } else if (matchAsciiKeyword(source, firstNonWs + 1, lineEnd, "LOCAL")) {
          parseLocalDirective(source, firstNonWs + 6, lineEnd, localReals, localInts);
        }
        for (let p = lineStart; p < lineEnd; p++) pushChar(" ", p);
        if (inContinuation) {
          for (let p = lineEnd; p < rawEnd; p++) pushChar(" ", p);
        } else {
          for (let p = lineEnd; p < rawEnd; p++) pushChar(source[p]!, p);
        }
        continue;
      }

      // Full-line '!' comment during a continuation
      if (inContinuation && firstNonWs < lineEnd && source.charCodeAt(firstNonWs) === 33) {
        if (contQuote === 0) {
          for (let p = lineStart; p < rawEnd; p++) pushChar(" ", p);
        }
        continue;
      }

      // Determine start of effective code on this line (handling leading '&' when continuing)
      let bodyStart = lineStart;
      const activeQuote = inContinuation ? contQuote : 0;

      if (inContinuation) {
        if (firstNonWs < lineEnd && source.charCodeAt(firstNonWs) === 38) {
          if (activeQuote !== 0) {
            bodyStart = firstNonWs + 1;
          } else {
            for (let p = lineStart; p <= firstNonWs; p++) pushChar(" ", p);
            bodyStart = firstNonWs + 1;
          }
        }
      }

      let commentStart = -1;
      let lastNonWs = -1;
      let lastNonWsQuote = 0;
      let scanQuote = activeQuote;

      for (let p = bodyStart; p < lineEnd; p++) {
        const ch = source.charCodeAt(p);
        if (scanQuote === 39) {
          if (ch === 39) {
            if (p + 1 < lineEnd && source.charCodeAt(p + 1) === 39) {
              lastNonWs = p + 1;
              lastNonWsQuote = scanQuote;
              p++;
              continue;
            }
            scanQuote = 0;
          }
          lastNonWs = p;
          lastNonWsQuote = scanQuote;
        } else if (scanQuote === 34) {
          if (ch === 34) {
            if (p + 1 < lineEnd && source.charCodeAt(p + 1) === 34) {
              lastNonWs = p + 1;
              lastNonWsQuote = scanQuote;
              p++;
              continue;
            }
            scanQuote = 0;
          }
          lastNonWs = p;
          lastNonWsQuote = scanQuote;
        } else {
          if (ch === 39 || ch === 34) {
            scanQuote = ch;
            lastNonWs = p;
            lastNonWsQuote = scanQuote;
          } else if (ch === 33) {
            commentStart = p;
            break;
          } else if (!isSpaceOrTab(ch)) {
            lastNonWs = p;
            lastNonWsQuote = 0;
          }
        }
      }

      const hasTrailingAmp =
        lastNonWs >= bodyStart && source.charCodeAt(lastNonWs) === 38 && (lastNonWsQuote === 0 || commentStart === -1);

      if (hasTrailingAmp) {
        for (let p = bodyStart; p < lastNonWs; p++) {
          pushChar(source[p]!, p);
        }
        if (lastNonWsQuote === 0) {
          pushChar(" ", lastNonWs);
        }
        inContinuation = true;
        contQuote = lastNonWsQuote;
      } else {
        for (let p = bodyStart; p < rawEnd; p++) {
          pushChar(source[p]!, p);
        }
        inContinuation = false;
        contQuote = 0;
      }
    }
  }

  origMap.push(source.length);
  const code = outChars.join("");

  const mapOffset = (normOffset: number): number => {
    if (normOffset <= 0) return origMap[0] ?? 0;
    if (normOffset >= origMap.length) return source.length;
    return origMap[normOffset] ?? source.length;
  };

  const positionAt = (origOffset: number): { line: number; column: number } =>
    positionAtFromStarts(source, lineStarts, origOffset);

  const mapSpan = (normStart: number, normEnd: number): NormalizedSpanLocation => {
    const startOffset = mapOffset(normStart);
    const endOffset = normEnd > normStart ? mapOffset(normEnd - 1) + 1 : startOffset;
    const sPos = positionAt(startOffset);
    const ePos = positionAt(Math.max(startOffset, endOffset));
    return {
      startOffset,
      endOffset: Math.max(startOffset, endOffset),
      line: sPos.line,
      column: sPos.column,
      endLine: ePos.line,
      endColumn: ePos.column,
    };
  };

  return {
    source,
    code,
    origMap,
    lineStarts,
    isFixedForm,
    numRealStates,
    numIntStates,
    localReals,
    localInts,
    mapOffset,
    positionAt,
    mapSpan,
  };
}
