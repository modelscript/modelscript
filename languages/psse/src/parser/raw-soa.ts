// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-GC Struct-of-Arrays (SoA) Typed-Array Pipeline for Large PSS/E RAW Decks (70k–100k+ buses).
 *
 * Parses PSS/E RAW numeric records directly into contiguous `Int32Array` / `Float64Array` / `Uint8Array`
 * buffers via the native WASM CST line tokenizer (without allocating JS BusRecord / BranchRecord objects).
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { CaseIdentification, PsseCase } from "../types.js";

export interface PsseSoaTables {
  header: Pick<CaseIdentification, "ic" | "sbase" | "rev" | "basfrq">;
  nBuses: number;
  busId: Int32Array;
  busIde: Uint8Array;
  busArea: Int32Array;
  busZone: Int32Array;
  busBaseKv: Float64Array;
  busVm: Float64Array;
  busVaDeg: Float64Array;
  busIndexById: Map<number, number>;

  nLoads: number;
  loadBus: Int32Array;
  loadStatus: Uint8Array;
  loadPl: Float64Array;
  loadQl: Float64Array;
  loadIp: Float64Array;
  loadIq: Float64Array;
  loadYp: Float64Array;
  loadYq: Float64Array;

  nFixedShunts: number;
  shuntBus: Int32Array;
  shuntStatus: Uint8Array;
  shuntGl: Float64Array;
  shuntBl: Float64Array;

  nGenerators: number;
  genBus: Int32Array;
  genStat: Uint8Array;
  genPg: Float64Array;
  genQg: Float64Array;
  genQt: Float64Array;
  genQb: Float64Array;
  genVs: Float64Array;
  genMbase: Float64Array;
  genZx: Float64Array;

  nBranches: number;
  brFrom: Int32Array;
  brTo: Int32Array;
  brR: Float64Array;
  brX: Float64Array;
  brB: Float64Array;
  brRateA: Float64Array;
  brGi: Float64Array;
  brBi: Float64Array;
  brGj: Float64Array;
  brBj: Float64Array;
  brSt: Uint8Array;

  /** True if deck contains transformers, switched shunts, or extended v35 records outside SoA tables. */
  hasComplexRecords: boolean;
}

class GrowableInt32 {
  public buf: Int32Array;
  public len = 0;
  constructor(cap = 64) {
    this.buf = new Int32Array(cap);
  }
  push(v: number): void {
    if (this.len === this.buf.length) {
      const next = new Int32Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = v;
  }
  finish(): Int32Array {
    return this.buf.slice(0, this.len);
  }
}

class GrowableUint8 {
  public buf: Uint8Array;
  public len = 0;
  constructor(cap = 64) {
    this.buf = new Uint8Array(cap);
  }
  push(v: number): void {
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = v;
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class GrowableFloat64 {
  public buf: Float64Array;
  public len = 0;
  constructor(cap = 64) {
    this.buf = new Float64Array(cap);
  }
  push(v: number): void {
    if (this.len === this.buf.length) {
      const next = new Float64Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = v;
  }
  finish(): Float64Array {
    return this.buf.slice(0, this.len);
  }
}

function numField(s: string | undefined, def = 0): number {
  if (!s) return def;
  const normalized = s.includes("D") || s.includes("d") ? s.replace(/[dD]/g, "e") : s;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : def;
}

const INV_POW10 = [1, 1e-1, 1e-2, 1e-3, 1e-4, 1e-5, 1e-6, 1e-7, 1e-8, 1e-9, 1e-10, 1e-11, 1e-12, 1e-13, 1e-14, 1e-15];

function numSpan(src: string, start: number, end: number, def = 0): number {
  if (start >= end) return def;
  let i = start;
  let neg = false;
  const first = src.charCodeAt(i);
  if (first === 45) {
    neg = true;
    i++;
  } else if (first === 43) {
    i++;
  }
  if (i >= end) return def;

  let intPart = 0;
  let fracPart = 0;
  let fracDigits = 0;
  let seenDot = false;
  let digits = 0;

  while (i < end) {
    const c = src.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      digits++;
      if (!seenDot) {
        intPart = intPart * 10 + (c - 48);
      } else {
        fracPart = fracPart * 10 + (c - 48);
        fracDigits++;
      }
      i++;
    } else if (c === 46 && !seenDot) {
      seenDot = true;
      i++;
    } else {
      // Exponent (e/E/d/D) or non-standard token: fallback to full Number parser
      return numField(src.slice(start, end), def);
    }
  }
  if (digits === 0) return def;
  let val = intPart;
  if (fracDigits > 0) {
    val += fracDigits < INV_POW10.length ? fracPart * INV_POW10[fracDigits]! : fracPart * Math.pow(10, -fracDigits);
  }
  return neg ? -val : val;
}

interface ScannedRawLineMeta {
  row: number;
  lineStart: number;
  lineEnd: number;
  dataEnd: number;
  commentStart: number;
  fieldCount: number;
}

function scanRawLineFields(
  src: string,
  lineStart: number,
  lineEnd: number,
  fStart: Int32Array,
  fEnd: Int32Array,
  fQuoted: Uint8Array,
): { dataEnd: number; commentStart: number; fieldCount: number; hasNonWs: boolean } {
  let pos = lineStart;
  let hasComma = false;
  let hasNonWs = false;
  let dataEnd = lineEnd;
  let commentStart = -1;

  while (pos < lineEnd) {
    const ch = src.charCodeAt(pos);
    if (ch === 32 || ch === 9) {
      pos++;
      continue;
    }
    if (ch === 64 && pos + 1 < lineEnd && src.charCodeAt(pos + 1) === 33) {
      dataEnd = pos;
      commentStart = pos;
      break;
    }
    if (ch === 47) {
      dataEnd = pos;
      commentStart = pos;
      break;
    }
    hasNonWs = true;
    if (ch === 44) {
      hasComma = true;
      pos++;
      continue;
    }
    if (ch === 39 || ch === 34) {
      const q = ch;
      pos++;
      while (pos < lineEnd) {
        if (src.charCodeAt(pos) === q) {
          if (q === 39 && pos + 1 < lineEnd && src.charCodeAt(pos + 1) === 39) {
            pos += 2;
            continue;
          }
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    pos++;
  }

  if (!hasNonWs) {
    return { dataEnd, commentStart, fieldCount: 0, hasNonWs: false };
  }

  const maxFields = fStart.length;
  let count = 0;

  if (hasComma) {
    let slotStart = lineStart;
    pos = lineStart;
    while (pos <= dataEnd) {
      const atEnd = pos === dataEnd;
      let isComma = false;
      if (!atEnd) {
        const ch = src.charCodeAt(pos);
        if (ch === 39 || ch === 34) {
          const q = ch;
          pos++;
          while (pos < dataEnd) {
            if (src.charCodeAt(pos) === q) {
              if (q === 39 && pos + 1 < dataEnd && src.charCodeAt(pos + 1) === 39) {
                pos += 2;
                continue;
              }
              pos++;
              break;
            }
            pos++;
          }
          continue;
        }
        if (ch === 44) isComma = true;
      }
      if (atEnd || isComma) {
        let s = slotStart;
        let e = pos;
        while (s < e && (src.charCodeAt(s) === 32 || src.charCodeAt(s) === 9)) s++;
        while (e > s && (src.charCodeAt(e - 1) === 32 || src.charCodeAt(e - 1) === 9)) e--;
        let quoted = 0;
        if (e - s >= 2) {
          const c0 = src.charCodeAt(s);
          const c1 = src.charCodeAt(e - 1);
          if ((c0 === 39 && c1 === 39) || (c0 === 34 && c1 === 34)) {
            quoted = 1;
            s++;
            e--;
            while (s < e && (src.charCodeAt(s) === 32 || src.charCodeAt(s) === 9)) s++;
            while (e > s && (src.charCodeAt(e - 1) === 32 || src.charCodeAt(e - 1) === 9)) e--;
          }
        }
        if (count < maxFields) {
          fStart[count] = s;
          fEnd[count] = e;
          fQuoted[count] = quoted;
          count++;
        }
        slotStart = pos + 1;
      }
      pos++;
    }
    return { dataEnd, commentStart, fieldCount: count, hasNonWs: true };
  }

  // Space-delimited or single-token record
  pos = lineStart;
  while (pos < dataEnd) {
    while (pos < dataEnd && (src.charCodeAt(pos) === 32 || src.charCodeAt(pos) === 9)) pos++;
    if (pos >= dataEnd) break;
    const ch = src.charCodeAt(pos);
    if (ch === 39 || ch === 34) {
      const q = ch;
      let s = pos + 1;
      let p = s;
      while (p < dataEnd) {
        if (src.charCodeAt(p) === q) {
          if (q === 39 && p + 1 < dataEnd && src.charCodeAt(p + 1) === 39) {
            p += 2;
            continue;
          }
          break;
        }
        p++;
      }
      let e = p < dataEnd ? p : dataEnd;
      pos = p < dataEnd ? p + 1 : dataEnd;
      while (s < e && (src.charCodeAt(s) === 32 || src.charCodeAt(s) === 9)) s++;
      while (e > s && (src.charCodeAt(e - 1) === 32 || src.charCodeAt(e - 1) === 9)) e--;
      if (count < maxFields) {
        fStart[count] = s;
        fEnd[count] = e;
        fQuoted[count] = 1;
        count++;
      }
      continue;
    }
    const s = pos;
    while (pos < dataEnd && src.charCodeAt(pos) !== 32 && src.charCodeAt(pos) !== 9) pos++;
    if (count < maxFields) {
      fStart[count] = s;
      fEnd[count] = pos;
      fQuoted[count] = 0;
      count++;
    }
  }

  return { dataEnd, commentStart, fieldCount: count, hasNonWs: true };
}

function getRawTerminator(
  src: string,
  fStart: Int32Array,
  fEnd: Int32Array,
  fQuoted: Uint8Array,
  fieldCount: number,
): "end_section" | "end_file" | null {
  if (fieldCount === 0 || fQuoted[0] !== 0) return null;
  const s = fStart[0]!;
  const e = fEnd[0]!;
  if (e - s !== 1) return null;
  const c = src.charCodeAt(s);
  if (c === 48) return "end_section";
  if (c === 81 || c === 113) return "end_file";
  return null;
}

/**
 * Parses PSS/E RAW text directly into flat Struct-of-Arrays typed tables without
 * instantiating intermediate `BusRecord`/`BranchRecord`/`GeneratorRecord`/`LoadRecord` objects.
 */
export function parseRawToSoa(sourceText: string): PsseSoaTables {
  const len = sourceText.length;
  const fStart = new Int32Array(64);
  const fEnd = new Int32Array(64);
  const fQuoted = new Uint8Array(64);

  let row = 0;
  let lineStart = 0;

  const advanceNextNonComment = (): ScannedRawLineMeta | null => {
    while (lineStart <= len) {
      let nl = sourceText.indexOf("\n", lineStart);
      if (nl === -1) nl = len;
      let lineEnd = nl;
      if (lineEnd > lineStart && sourceText.charCodeAt(lineEnd - 1) === 13) lineEnd--;
      const scanned = scanRawLineFields(sourceText, lineStart, lineEnd, fStart, fEnd, fQuoted);
      const curRow = row++;
      const curStart = lineStart;
      lineStart = nl < len ? nl + 1 : len + 1;
      if (scanned.fieldCount > 0) {
        return {
          row: curRow,
          lineStart: curStart,
          lineEnd,
          dataEnd: scanned.dataEnd,
          commentStart: scanned.commentStart,
          fieldCount: scanned.fieldCount,
        };
      }
    }
    return null;
  };

  let pendingMeta: ScannedRawLineMeta | null = advanceNextNonComment();
  const isSectionBoundaryMeta = (m: ScannedRawLineMeta): boolean =>
    m.fieldCount === 1 && getRawTerminator(sourceText, fStart, fEnd, fQuoted, m.fieldCount) !== null;
  const isBusLineMeta = (m: ScannedRawLineMeta): boolean => {
    if (m.fieldCount < 7) return false;
    const maybeBus = numSpan(sourceText, fStart[0]!, fEnd[0]!, 0);
    const maybeIde = numSpan(sourceText, fStart[3]!, fEnd[3]!, 0);
    return Number.isInteger(maybeBus) && maybeBus > 0 && maybeIde >= 1 && maybeIde <= 4;
  };

  let headerIc = 0;
  let headerSbase = 100.0;
  let headerRev = 33;
  let headerBasfrq = 60.0;
  let hasHeader = false;
  let headerRow = -1;

  if (pendingMeta && !isSectionBoundaryMeta(pendingMeta) && !isBusLineMeta(pendingMeta)) {
    hasHeader = true;
    headerRow = pendingMeta.row;
    const fc = pendingMeta.fieldCount;
    headerIc = fc > 0 ? numSpan(sourceText, fStart[0]!, fEnd[0]!, 0) : 0;
    headerSbase = fc > 1 ? numSpan(sourceText, fStart[1]!, fEnd[1]!, 100.0) : 100.0;
    const hasRevField = fc > 2 && fEnd[2]! > fStart[2]!;
    if (hasRevField) {
      headerRev = numSpan(sourceText, fStart[2]!, fEnd[2]!, 33);
    } else if (fc <= 2) {
      const hCommentUpper =
        pendingMeta.commentStart >= 0
          ? sourceText.slice(pendingMeta.commentStart, pendingMeta.lineEnd).toUpperCase()
          : "";
      headerRev = /PSS\/E[- ]*26|\bREV\s*26\b|\bV26\b/.test(hCommentUpper) ? 26 : 29;
    } else {
      headerRev = 33;
    }
    headerBasfrq = fc > 5 ? numSpan(sourceText, fStart[5]!, fEnd[5]!, 60.0) : 60.0;
    pendingMeta = null;
  }

  const header = {
    ic: headerIc,
    sbase: headerSbase,
    rev: headerRev,
    basfrq: headerBasfrq,
  };

  // Skip up to 2 optional title lines within 2 rows of the header unless section/bus/metadata records start immediately
  if (hasHeader) {
    for (let t = 0; t < 2; t++) {
      let nl = sourceText.indexOf("\n", lineStart);
      if (lineStart > len) break;
      if (nl === -1) nl = len;
      let lineEnd = nl;
      if (lineEnd > lineStart && sourceText.charCodeAt(lineEnd - 1) === 13) lineEnd--;
      const scanned = scanRawLineFields(sourceText, lineStart, lineEnd, fStart, fEnd, fQuoted);
      const curRow = row;
      if (scanned.fieldCount === 0) {
        // Comment or blank line inside advance: check if '@!'
        let ws = lineStart;
        while (ws < lineEnd && (sourceText.charCodeAt(ws) === 32 || sourceText.charCodeAt(ws) === 9)) ws++;
        if (sourceText.startsWith("@!", ws)) break;
        row++;
        lineStart = nl < len ? nl + 1 : len + 1;
        t--; // advanceNextNonComment skips blank/comment lines relative to title search; keep exact alignment
        if (curRow > headerRow + 2) break;
        continue;
      }
      if (curRow > headerRow + 2) {
        pendingMeta = {
          row: curRow,
          lineStart,
          lineEnd,
          dataEnd: scanned.dataEnd,
          commentStart: scanned.commentStart,
          fieldCount: scanned.fieldCount,
        };
        row++;
        lineStart = nl < len ? nl + 1 : len + 1;
        break;
      }
      let ws = lineStart;
      while (ws < lineEnd && (sourceText.charCodeAt(ws) === 32 || sourceText.charCodeAt(ws) === 9)) ws++;
      const tmpMeta: ScannedRawLineMeta = {
        row: curRow,
        lineStart,
        lineEnd,
        dataEnd: scanned.dataEnd,
        commentStart: scanned.commentStart,
        fieldCount: scanned.fieldCount,
      };
      if (sourceText.startsWith("@!", ws) || isSectionBoundaryMeta(tmpMeta) || isBusLineMeta(tmpMeta)) {
        pendingMeta = tmpMeta;
        row++;
        lineStart = nl < len ? nl + 1 : len + 1;
        break;
      }
      row++;
      lineStart = nl < len ? nl + 1 : len + 1;
    }
  }

  const busId = new GrowableInt32(128);
  const busIde = new GrowableUint8(128);
  const busArea = new GrowableInt32(128);
  const busZone = new GrowableInt32(128);
  const busBaseKv = new GrowableFloat64(128);
  const busVm = new GrowableFloat64(128);
  const busVaDeg = new GrowableFloat64(128);
  const busIndexById = new Map<number, number>();

  const loadBus = new GrowableInt32(128);
  const loadStatus = new GrowableUint8(128);
  const loadPl = new GrowableFloat64(128);
  const loadQl = new GrowableFloat64(128);
  const loadIp = new GrowableFloat64(128);
  const loadIq = new GrowableFloat64(128);
  const loadYp = new GrowableFloat64(128);
  const loadYq = new GrowableFloat64(128);

  const shuntBus = new GrowableInt32(32);
  const shuntStatus = new GrowableUint8(32);
  const shuntGl = new GrowableFloat64(32);
  const shuntBl = new GrowableFloat64(32);

  const genBus = new GrowableInt32(64);
  const genStat = new GrowableUint8(64);
  const genPg = new GrowableFloat64(64);
  const genQg = new GrowableFloat64(64);
  const genQt = new GrowableFloat64(64);
  const genQb = new GrowableFloat64(64);
  const genVs = new GrowableFloat64(64);
  const genMbase = new GrowableFloat64(64);
  const genZx = new GrowableFloat64(64);

  const brFrom = new GrowableInt32(256);
  const brTo = new GrowableInt32(256);
  const brR = new GrowableFloat64(256);
  const brX = new GrowableFloat64(256);
  const brB = new GrowableFloat64(256);
  const brRateA = new GrowableFloat64(256);
  const brGi = new GrowableFloat64(256);
  const brBi = new GrowableFloat64(256);
  const brGj = new GrowableFloat64(256);
  const brBj = new GrowableFloat64(256);
  const brSt = new GrowableUint8(256);
  let hasComplexRecords = header.rev <= 30;

  let section = 0;
  let currentSectionCols = new Map<string, number>();
  let hasCustomCols = false;
  const col = (name: string, fallback: number): number =>
    hasCustomCols ? (currentSectionCols.get(name) ?? fallback) : fallback;
  const numCol = (fc: number, idx: number, def = 0): number =>
    idx >= 0 && idx < fc ? numSpan(sourceText, fStart[idx]!, fEnd[idx]!, def) : def;

  const processDataLine = (fc: number, lStart: number, lEnd: number, cStart: number): boolean => {
    const term = getRawTerminator(sourceText, fStart, fEnd, fQuoted, fc);
    if (term === "end_file") return false;
    if (term === "end_section") {
      if (hasCustomCols) {
        currentSectionCols.clear();
        hasCustomCols = false;
      }
      const upper = (cStart >= 0 ? sourceText.slice(cStart, lEnd) : sourceText.slice(lStart, lEnd)).toUpperCase();
      if (upper.includes("BEGIN LOAD")) section = 1;
      else if (upper.includes("BEGIN FIXED SHUNT")) section = 2;
      else if (upper.includes("BEGIN GENERATOR")) section = 3;
      else if (upper.includes("BEGIN SYSTEM SWITCHING DEVICE")) {
        section = 20;
        hasComplexRecords = true;
      } else if (upper.includes("BEGIN BRANCH") || upper.includes("BEGIN NON-TRANSFORMER")) section = 4;
      else if (upper.includes("BEGIN TRANSFORMER")) section = 5;
      else if (section === 1 && header.rev <= 30) section = 3;
      else if (section === 20) section = 5;
      else section++;
      return true;
    }

    if (section >= 5) {
      hasComplexRecords = true;
      return true;
    }

    if (section === 0) {
      const id = numCol(fc, col("I", 0), 0);
      if (id > 0) {
        const hasInlineGlBl =
          header.rev <= 30 && fc >= 10 && fc <= 11 && (!hasCustomCols || !currentSectionCols.has("NVHI"));
        busIndexById.set(id, busId.len);
        busId.push(id);
        busBaseKv.push(numCol(fc, col("BASKV", 2), 0));
        busIde.push(numCol(fc, col("IDE", 3), 1));
        busArea.push(numCol(fc, col("AREA", hasInlineGlBl ? 6 : 4), 1));
        busZone.push(numCol(fc, col("ZONE", hasInlineGlBl ? 7 : 5), 1));
        busVm.push(numCol(fc, col("VM", hasInlineGlBl ? 8 : 7), 1.0));
        busVaDeg.push(numCol(fc, col("VA", hasInlineGlBl ? 9 : 8), 0.0));
      }
    } else if (section === 1) {
      const id = numCol(fc, col("I", 0), 0);
      if (id > 0) {
        loadBus.push(id);
        loadStatus.push(numCol(fc, col("STATUS", 2), 1));
        loadPl.push(numCol(fc, col("PL", 5), 0));
        loadQl.push(numCol(fc, col("QL", 6), 0));
        loadIp.push(numCol(fc, col("IP", 7), 0));
        loadIq.push(numCol(fc, col("IQ", 8), 0));
        loadYp.push(numCol(fc, col("YP", 9), 0));
        loadYq.push(numCol(fc, col("YQ", 10), 0));
      }
    } else if (section === 2) {
      const id = numCol(fc, col("I", 0), 0);
      if (id > 0) {
        shuntBus.push(id);
        shuntStatus.push(numCol(fc, col("STATUS", 2), 1));
        shuntGl.push(numCol(fc, col("GL", 3), 0));
        shuntBl.push(numCol(fc, col("BL", 4), 0));
      }
    } else if (section === 3) {
      const id = numCol(fc, col("I", 0), 0);
      if (id > 0) {
        const off = (hasCustomCols && currentSectionCols.has("NREG")) || (header.rev >= 35 && fc >= 20) ? 1 : 0;
        genBus.push(id);
        genPg.push(numCol(fc, col("PG", 2), 0));
        genQg.push(numCol(fc, col("QG", 3), 0));
        genQt.push(numCol(fc, col("QT", 4), 9999));
        genQb.push(numCol(fc, col("QB", 5), -9999));
        genVs.push(numCol(fc, col("VS", 6), 1.0));
        genMbase.push(numCol(fc, col("MBASE", 8 + off), header.sbase));
        genZx.push(numCol(fc, col("ZX", 10 + off), 0.2));
        genStat.push(numCol(fc, col("STAT", 14 + off), 1));
      }
    } else if (section === 4) {
      if (header.rev >= 35 && fc > 18) {
        hasComplexRecords = true;
      }
      const isFullV35 = header.rev >= 35 && fc >= 26;
      const rateOff = isFullV35 ? 1 : 0;
      const off = isFullV35 ? 10 : 0;
      const i = numCol(fc, col("I", 0), 0);
      const j = numCol(fc, col("J", 1), 0);
      if (i > 0 && j !== 0) {
        brFrom.push(i);
        brTo.push(Math.abs(j));
        brR.push(numCol(fc, col("R", 3), 0));
        brX.push(numCol(fc, col("X", 4), 0.0001));
        brB.push(numCol(fc, col("B", 5), 0));
        brRateA.push(numCol(fc, col("RATE1", col("RATEA", 6 + rateOff)), 0));
        brGi.push(numCol(fc, col("GI", 9 + off), 0));
        brBi.push(numCol(fc, col("BI", 10 + off), 0));
        brGj.push(numCol(fc, col("GJ", 11 + off), 0));
        brBj.push(numCol(fc, col("BJ", 12 + off), 0));
        brSt.push(numCol(fc, col("STAT", col("ST", 13 + off)), 1));
      }
    }
    return true;
  };

  if (pendingMeta) {
    const keepGoing = processDataLine(
      pendingMeta.fieldCount,
      pendingMeta.lineStart,
      pendingMeta.lineEnd,
      pendingMeta.commentStart,
    );
    pendingMeta = null;
    if (!keepGoing) lineStart = len + 1;
  }

  while (lineStart <= len) {
    let nl = sourceText.indexOf("\n", lineStart);
    if (nl === -1) nl = len;
    let lineEnd = nl;
    if (lineEnd > lineStart && sourceText.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    const scanned = scanRawLineFields(sourceText, lineStart, lineEnd, fStart, fEnd, fQuoted);
    const curStart = lineStart;
    lineStart = nl < len ? nl + 1 : len + 1;

    if (scanned.fieldCount === 0) {
      // Check for @! column header metadata lines without allocating substrings on ordinary comments
      if (scanned.commentStart >= 0 && sourceText.startsWith("@!", scanned.commentStart)) {
        const body = sourceText.slice(scanned.commentStart + 2, lineEnd).trim();
        if (body.includes(",")) {
          const next = new Map<string, number>();
          const parts = body.split(",").map((p) =>
            p
              .replace(/^['"]|['"]$/g, "")
              .trim()
              .toUpperCase(),
          );
          if (parts.length >= 3) {
            for (let idx = 0; idx < parts.length; idx++) {
              const key = parts[idx]!;
              if (key.length > 0 && !next.has(key)) next.set(key, idx);
            }
            currentSectionCols = next;
            hasCustomCols = true;
          }
        }
      }
      continue;
    }

    if (!processDataLine(scanned.fieldCount, curStart, lineEnd, scanned.commentStart)) break;
  }

  return {
    header,
    nBuses: busId.len,
    busId: busId.finish(),
    busIde: busIde.finish(),
    busArea: busArea.finish(),
    busZone: busZone.finish(),
    busBaseKv: busBaseKv.finish(),
    busVm: busVm.finish(),
    busVaDeg: busVaDeg.finish(),
    busIndexById,
    nLoads: loadBus.len,
    loadBus: loadBus.finish(),
    loadStatus: loadStatus.finish(),
    loadPl: loadPl.finish(),
    loadQl: loadQl.finish(),
    loadIp: loadIp.finish(),
    loadIq: loadIq.finish(),
    loadYp: loadYp.finish(),
    loadYq: loadYq.finish(),
    nFixedShunts: shuntBus.len,
    shuntBus: shuntBus.finish(),
    shuntStatus: shuntStatus.finish(),
    shuntGl: shuntGl.finish(),
    shuntBl: shuntBl.finish(),
    nGenerators: genBus.len,
    genBus: genBus.finish(),
    genStat: genStat.finish(),
    genPg: genPg.finish(),
    genQg: genQg.finish(),
    genQt: genQt.finish(),
    genQb: genQb.finish(),
    genVs: genVs.finish(),
    genMbase: genMbase.finish(),
    genZx: genZx.finish(),
    nBranches: brFrom.len,
    brFrom: brFrom.finish(),
    brTo: brTo.finish(),
    brR: brR.finish(),
    brX: brX.finish(),
    brB: brB.finish(),
    brRateA: brRateA.finish(),
    brGi: brGi.finish(),
    brBi: brBi.finish(),
    brGj: brGj.finish(),
    brBj: brBj.finish(),
    brSt: brSt.finish(),
    hasComplexRecords,
  };
}

/**
 * Converts an existing `PsseCase` into flat typed Struct-of-Arrays buffers for SIMD/LU kernels.
 */
export function caseToSoaTables(c: PsseCase): PsseSoaTables {
  const nBuses = c.buses.size;
  const busId = new Int32Array(nBuses);
  const busIde = new Uint8Array(nBuses);
  const busArea = new Int32Array(nBuses);
  const busZone = new Int32Array(nBuses);
  const busBaseKv = new Float64Array(nBuses);
  const busVm = new Float64Array(nBuses);
  const busVaDeg = new Float64Array(nBuses);
  const busIndexById = new Map<number, number>();

  let bi = 0;
  for (const b of c.buses.values()) {
    busIndexById.set(b.i, bi);
    busId[bi] = b.i;
    busIde[bi] = b.ide;
    busArea[bi] = b.area;
    busZone[bi] = b.zone;
    busBaseKv[bi] = b.baseKv;
    busVm[bi] = b.vm;
    busVaDeg[bi] = b.va;
    bi++;
  }

  const nLoads = c.loads.length;
  const loadBus = new Int32Array(nLoads);
  const loadStatus = new Uint8Array(nLoads);
  const loadPl = new Float64Array(nLoads);
  const loadQl = new Float64Array(nLoads);
  const loadIp = new Float64Array(nLoads);
  const loadIq = new Float64Array(nLoads);
  const loadYp = new Float64Array(nLoads);
  const loadYq = new Float64Array(nLoads);
  for (let i = 0; i < nLoads; i++) {
    const l = c.loads[i]!;
    loadBus[i] = l.i;
    loadStatus[i] = l.status;
    loadPl[i] = l.pl;
    loadQl[i] = l.ql;
    loadIp[i] = l.ip ?? 0;
    loadIq[i] = l.iq ?? 0;
    loadYp[i] = l.yp ?? 0;
    loadYq[i] = l.yq ?? 0;
  }

  const nFixedShunts = c.fixedShunts.length;
  const shuntBus = new Int32Array(nFixedShunts);
  const shuntStatus = new Uint8Array(nFixedShunts);
  const shuntGl = new Float64Array(nFixedShunts);
  const shuntBl = new Float64Array(nFixedShunts);
  for (let i = 0; i < nFixedShunts; i++) {
    const s = c.fixedShunts[i]!;
    shuntBus[i] = s.i;
    shuntStatus[i] = s.status;
    shuntGl[i] = s.gl;
    shuntBl[i] = s.bl;
  }

  const nGenerators = c.generators.length;
  const genBus = new Int32Array(nGenerators);
  const genStat = new Uint8Array(nGenerators);
  const genPg = new Float64Array(nGenerators);
  const genQg = new Float64Array(nGenerators);
  const genQt = new Float64Array(nGenerators);
  const genQb = new Float64Array(nGenerators);
  const genVs = new Float64Array(nGenerators);
  const genMbase = new Float64Array(nGenerators);
  const genZx = new Float64Array(nGenerators);
  for (let i = 0; i < nGenerators; i++) {
    const g = c.generators[i]!;
    genBus[i] = g.i;
    genStat[i] = g.stat;
    genPg[i] = g.pg;
    genQg[i] = g.qg;
    genQt[i] = g.qt;
    genQb[i] = g.qb;
    genVs[i] = g.vs;
    genMbase[i] = g.mbase;
    genZx[i] = g.zx;
  }

  const nBranches = c.branches.length;
  const brFrom = new Int32Array(nBranches);
  const brTo = new Int32Array(nBranches);
  const brR = new Float64Array(nBranches);
  const brX = new Float64Array(nBranches);
  const brB = new Float64Array(nBranches);
  const brRateA = new Float64Array(nBranches);
  const brGi = new Float64Array(nBranches);
  const brBi = new Float64Array(nBranches);
  const brGj = new Float64Array(nBranches);
  const brBj = new Float64Array(nBranches);
  const brSt = new Uint8Array(nBranches);
  for (let i = 0; i < nBranches; i++) {
    const br = c.branches[i]!;
    brFrom[i] = br.i;
    brTo[i] = Math.abs(br.j);
    brR[i] = br.r;
    brX[i] = br.x;
    brB[i] = br.b;
    brRateA[i] = br.rateA;
    brGi[i] = br.gi;
    brBi[i] = br.bi;
    brGj[i] = br.gj;
    brBj[i] = br.bj;
    brSt[i] = br.st;
  }

  return {
    header: {
      ic: c.header.ic,
      sbase: c.header.sbase,
      rev: c.header.rev,
      basfrq: c.header.basfrq,
    },
    nBuses,
    busId,
    busIde,
    busArea,
    busZone,
    busBaseKv,
    busVm,
    busVaDeg,
    busIndexById,
    nLoads,
    loadBus,
    loadStatus,
    loadPl,
    loadQl,
    loadIp,
    loadIq,
    loadYp,
    loadYq,
    nFixedShunts,
    shuntBus,
    shuntStatus,
    shuntGl,
    shuntBl,
    nGenerators,
    genBus,
    genStat,
    genPg,
    genQg,
    genQt,
    genQb,
    genVs,
    genMbase,
    genZx,
    nBranches,
    brFrom,
    brTo,
    brR,
    brX,
    brB,
    brRateA,
    brGi,
    brBi,
    brGj,
    brBj,
    brSt,
    hasComplexRecords: c.transformers.length > 0 || c.switchedShunts.length > 0,
  };
}

/**
 * Contiguous SoA arena backed directly by `@modelscript/runtime` WebAssembly linear memory
 * (falling back seamlessly to detached typed arrays if the WASM module is not yet initialized).
 */
export interface WasmSoaArena {
  usingWasmMemory: boolean;
  basePtr: number;
  nBuses: number;
  nBranches: number;
  busVm: Float64Array;
  busVaDeg: Float64Array;
  busIde: Uint8Array;
  brR: Float64Array;
  brX: Float64Array;
  brB: Float64Array;
}

/**
 * Allocates and copies bus/branch SoA buffers into WASM linear memory so numerical kernels
 * can index contiguous `Float64Array`/`Uint8Array` views without JS heap object indirection.
 */
export function allocateWasmSoaArena(soa: PsseSoaTables): WasmSoaArena {
  const nBuses = soa.nBuses;
  const nBranches = soa.nBranches;
  const wasm = getDefaultWasmExports() as {
    memory?: WebAssembly.Memory;
    alloc?: (bytes: number) => number;
    __new?: (bytes: number, id: number) => number;
  } | null;

  const vmBytes = nBuses * 8;
  const vaBytes = nBuses * 8;
  const rBytes = nBranches * 8;
  const xBytes = nBranches * 8;
  const bBytes = nBranches * 8;
  const ideBytes = Math.max(8, (nBuses + 7) & ~7);
  const totalBytes = vmBytes + vaBytes + rBytes + xBytes + bBytes + ideBytes + 16;

  if (wasm?.memory && (typeof wasm.alloc === "function" || typeof wasm.__new === "function")) {
    const rawPtr = typeof wasm.__new === "function" ? wasm.__new(totalBytes, 0) : wasm.alloc!(totalBytes);
    if (rawPtr > 0) {
      const aligned = (rawPtr + 7) & ~7;
      const buf = wasm.memory.buffer;
      if (aligned + totalBytes <= buf.byteLength) {
        let off = aligned;
        const busVm = new Float64Array(buf, off, nBuses);
        off += vmBytes;
        const busVaDeg = new Float64Array(buf, off, nBuses);
        off += vaBytes;
        const brR = new Float64Array(buf, off, nBranches);
        off += rBytes;
        const brX = new Float64Array(buf, off, nBranches);
        off += xBytes;
        const brB = new Float64Array(buf, off, nBranches);
        off += bBytes;
        const busIde = new Uint8Array(buf, off, nBuses);

        busVm.set(soa.busVm);
        busVaDeg.set(soa.busVaDeg);
        brR.set(soa.brR);
        brX.set(soa.brX);
        brB.set(soa.brB);
        busIde.set(soa.busIde);

        return {
          usingWasmMemory: true,
          basePtr: aligned,
          nBuses,
          nBranches,
          busVm,
          busVaDeg,
          busIde,
          brR,
          brX,
          brB,
        };
      }
    }
  }

  return {
    usingWasmMemory: false,
    basePtr: 0,
    nBuses,
    nBranches,
    busVm: soa.busVm.slice(),
    busVaDeg: soa.busVaDeg.slice(),
    busIde: soa.busIde.slice(),
    brR: soa.brR.slice(),
    brX: soa.brX.slice(),
    brB: soa.brB.slice(),
  };
}
