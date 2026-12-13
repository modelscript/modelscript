// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";

export type A2lTokenKind = "directive" | "ident" | "number" | "string";

export interface A2lToken {
  kind: A2lTokenKind;
  text: string;
  startOffset: number;
  endOffset: number;
  numValue?: number | undefined;
}

export interface A2lCalibrationSymbol {
  kind: "Measurement" | "Characteristic";
  name: string;
  longIdentifier?: string | undefined;
  datatype?: string | undefined;
  isSigned: boolean;
  isFloat: boolean;
  lowerLimit?: number | undefined;
  upperLimit?: number | undefined;
  physUnit?: string | undefined;
  symbolLink?: string | undefined;
  ecuAddress?: number | undefined;
  conversion?: string | undefined;
  characteristicType?: string | undefined;
  startOffset: number;
  endOffset: number;
  nameStartOffset: number;
  nameEndOffset: number;
}

export interface ParsedA2lDocument {
  projectName?: string | undefined;
  moduleName?: string | undefined;
  measurements: A2lCalibrationSymbol[];
  characteristics: A2lCalibrationSymbol[];
  recordLayoutDatatypes: Map<string, string>;
  compuMethodUnits: Map<string, string>;
}

const KNOWN_DATATYPES = [
  "FLOAT64_IEEE",
  "FLOAT32_IEEE",
  "FLOAT16_IEEE",
  "A_UINT64",
  "A_INT64",
  "ULONG",
  "SLONG",
  "UWORD",
  "SWORD",
  "UBYTE",
  "SBYTE",
] as const;

function classifyDatatype(datatype: string | undefined, lowerLimit?: number): { isSigned: boolean; isFloat: boolean } {
  const up = datatype?.trim().toUpperCase() ?? "";
  if (up.startsWith("FLOAT")) {
    return { isFloat: true, isSigned: true };
  }
  if (up === "SBYTE" || up === "SWORD" || up === "SLONG" || up === "A_INT64") {
    return { isFloat: false, isSigned: true };
  }
  if (up === "UBYTE" || up === "UWORD" || up === "ULONG" || up === "A_UINT64") {
    return { isFloat: false, isSigned: false };
  }
  return {
    isFloat: false,
    isSigned: lowerLimit !== undefined && lowerLimit < 0,
  };
}

function inferDatatypeFromDeposit(deposit: string | undefined): string | undefined {
  if (!deposit) return undefined;
  const up = deposit.toUpperCase();
  for (const dt of KNOWN_DATATYPES) {
    if (up === dt || up.includes(dt)) return dt;
  }
  return undefined;
}

/**
 * Tokenizes an ASAP2 (`.a2l`) document preserving exact character offsets.
 */
export function tokenizeA2l(text: string): A2lToken[] {
  const tokens: A2lToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }

    // Directive (/begin, /end, /include, etc.)
    if (ch === "/" && i + 1 < len && /[A-Za-z_]/.test(text[i + 1]!)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_]/.test(text[i]!)) i++;
      tokens.push({ kind: "directive", text: text.slice(start, i), startOffset: start, endOffset: i });
      continue;
    }

    // Quoted string (supports \" and "" escapes)
    if (ch === '"') {
      const start = i;
      i++;
      let inner = "";
      while (i < len) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < len) {
          inner += text[i + 1];
          i += 2;
          continue;
        }
        if (c === '"') {
          if (text[i + 1] === '"') {
            inner += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        inner += c;
        i++;
      }
      tokens.push({ kind: "string", text: inner, startOffset: start, endOffset: i });
      continue;
    }

    // Number (hex or signed int/float)
    if (
      (ch >= "0" && ch <= "9") ||
      ((ch === "-" || ch === "+") &&
        i + 1 < len &&
        ((text[i + 1]! >= "0" && text[i + 1]! <= "9") || text[i + 1] === "."))
    ) {
      const start = i;
      if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F]/.test(text[i]!)) i++;
        const raw = text.slice(start, i);
        tokens.push({
          kind: "number",
          text: raw,
          startOffset: start,
          endOffset: i,
          numValue: Number.parseInt(raw, 16),
        });
        continue;
      }
      if (ch === "-" || ch === "+") i++;
      while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      if (text[i] === ".") {
        i++;
        while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      }
      if (text[i] === "e" || text[i] === "E") {
        i++;
        if (text[i] === "+" || text[i] === "-") i++;
        while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
      }
      const raw = text.slice(start, i);
      tokens.push({
        kind: "number",
        text: raw,
        startOffset: start,
        endOffset: i,
        numValue: Number.parseFloat(raw),
      });
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_.$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_.$]/.test(text[i]!)) i++;
      tokens.push({ kind: "ident", text: text.slice(start, i), startOffset: start, endOffset: i });
      continue;
    }

    i++;
  }

  return tokens;
}

interface RawA2lBlock {
  blockType: string;
  startOffset: number;
  endOffset: number;
  bodyTokens: A2lToken[];
}

function collectBlockBody(tokens: A2lToken[], beginIdx: number): { block: RawA2lBlock; nextIdx: number } | null {
  const beginTok = tokens[beginIdx];
  const typeTok = tokens[beginIdx + 1];
  if (!beginTok || !typeTok || beginTok.kind !== "directive" || beginTok.text !== "/begin") {
    return null;
  }

  const blockType = typeTok.text.toUpperCase();
  const bodyTokens: A2lToken[] = [];
  let depth = 1;
  let i = beginIdx + 2;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "directive" && tok.text === "/begin") {
      depth++;
      bodyTokens.push(tok);
      const next = tokens[i + 1];
      if (next) {
        bodyTokens.push(next);
        i += 2;
        continue;
      }
    } else if (tok.kind === "directive" && tok.text === "/end") {
      depth--;
      const endType = tokens[i + 1];
      if (depth === 0) {
        const endOffset = endType ? endType.endOffset : tok.endOffset;
        return {
          block: { blockType, startOffset: beginTok.startOffset, endOffset, bodyTokens },
          nextIdx: endType ? i + 2 : i + 1,
        };
      }
      bodyTokens.push(tok);
      if (endType) {
        bodyTokens.push(endType);
        i += 2;
        continue;
      }
    } else {
      bodyTokens.push(tok);
    }
    i++;
  }

  return {
    block: {
      blockType,
      startOffset: beginTok.startOffset,
      endOffset: tokens[tokens.length - 1]?.endOffset ?? typeTok.endOffset,
      bodyTokens,
    },
    nextIdx: tokens.length,
  };
}

/**
 * Parses an ASAP2 (`.a2l`) file into calibration measurements, characteristics, record layouts, and compu methods.
 */
export function parseA2lDocument(text: string): ParsedA2lDocument {
  const tokens = tokenizeA2l(text);
  const doc: ParsedA2lDocument = {
    measurements: [],
    characteristics: [],
    recordLayoutDatatypes: new Map<string, string>(),
    compuMethodUnits: new Map<string, string>(),
  };

  const rawMeasurements: Array<{
    name: string;
    longIdentifier?: string | undefined;
    datatype?: string | undefined;
    conversion?: string | undefined;
    lowerLimit?: number | undefined;
    upperLimit?: number | undefined;
    physUnit?: string | undefined;
    symbolLink?: string | undefined;
    ecuAddress?: number | undefined;
    startOffset: number;
    endOffset: number;
    nameStartOffset: number;
    nameEndOffset: number;
  }> = [];

  const rawCharacteristics: Array<{
    name: string;
    longIdentifier?: string | undefined;
    characteristicType?: string | undefined;
    deposit?: string | undefined;
    conversion?: string | undefined;
    lowerLimit?: number | undefined;
    upperLimit?: number | undefined;
    physUnit?: string | undefined;
    symbolLink?: string | undefined;
    ecuAddress?: number | undefined;
    startOffset: number;
    endOffset: number;
    nameStartOffset: number;
    nameEndOffset: number;
  }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "directive" || tok.text !== "/begin") continue;
    const typeTok = tokens[i + 1];
    if (!typeTok) continue;
    const bType = typeTok.text.toUpperCase();

    if (bType === "PROJECT") {
      const pName = tokens[i + 2];
      if (pName && pName.kind === "ident" && !doc.projectName) {
        doc.projectName = pName.text;
      }
      continue;
    }
    if (bType === "MODULE") {
      const mName = tokens[i + 2];
      if (mName && mName.kind === "ident" && !doc.moduleName) {
        doc.moduleName = mName.text;
      }
      continue;
    }

    if (
      bType !== "MEASUREMENT" &&
      bType !== "CHARACTERISTIC" &&
      bType !== "RECORD_LAYOUT" &&
      bType !== "COMPU_METHOD"
    ) {
      continue;
    }

    const collected = collectBlockBody(tokens, i);
    if (!collected) continue;
    const { block, nextIdx } = collected;
    i = nextIdx - 1;

    if (block.blockType === "RECORD_LAYOUT") {
      const layoutName = block.bodyTokens[0]?.text;
      if (layoutName) {
        for (let k = 1; k < block.bodyTokens.length; k++) {
          const bt = block.bodyTokens[k]!;
          if (bt.kind === "ident" && bt.text.toUpperCase() === "FNC_VALUES") {
            const dtTok = block.bodyTokens[k + 2];
            if (dtTok && dtTok.kind === "ident") {
              doc.recordLayoutDatatypes.set(layoutName, dtTok.text);
              break;
            }
          }
        }
      }
      continue;
    }

    if (block.blockType === "COMPU_METHOD") {
      // Name, LongIdentifier, ConversionType, Format, Unit
      const cmName = block.bodyTokens[0]?.text;
      const cmUnit = block.bodyTokens[4]?.kind === "string" ? block.bodyTokens[4]!.text.trim() : undefined;
      if (cmName && cmUnit) {
        doc.compuMethodUnits.set(cmName, cmUnit);
      }
      continue;
    }

    // Extract top-level positional tokens and keyword clauses inside MEASUREMENT / CHARACTERISTIC
    const positional: A2lToken[] = [];
    let ecuAddress: number | undefined;
    let physUnit: string | undefined;
    let symbolLink: string | undefined;
    let nestedDepth = 0;

    for (let k = 0; k < block.bodyTokens.length; k++) {
      const bt = block.bodyTokens[k]!;
      if (bt.kind === "directive" && bt.text === "/begin") {
        nestedDepth++;
        k++; // skip block type token
        continue;
      }
      if (bt.kind === "directive" && bt.text === "/end") {
        if (nestedDepth > 0) nestedDepth--;
        k++; // skip block type token
        continue;
      }
      if (nestedDepth > 0) continue;

      if (bt.kind === "ident") {
        const upper = bt.text.toUpperCase();
        if (upper === "ECU_ADDRESS") {
          const valTok = block.bodyTokens[k + 1];
          if (valTok?.numValue !== undefined) {
            ecuAddress = valTok.numValue;
            k++;
            continue;
          }
        }
        if (upper === "PHYS_UNIT") {
          const valTok = block.bodyTokens[k + 1];
          if (valTok) {
            physUnit = valTok.text.trim();
            k++;
            continue;
          }
        }
        if (upper === "SYMBOL_LINK") {
          const symTok = block.bodyTokens[k + 1];
          if (symTok) {
            symbolLink = symTok.text.trim();
            k++;
            // skip optional offset number after symbol name
            if (block.bodyTokens[k + 1]?.kind === "number") k++;
            continue;
          }
        }
        if (
          upper === "FORMAT" ||
          upper === "BIT_MASK" ||
          upper === "BYTE_ORDER" ||
          upper === "DISPLAY_IDENTIFIER" ||
          upper === "ECU_ADDRESS_EXTENSION" ||
          upper === "MATRIX_DIM" ||
          upper === "STEP_SIZE" ||
          upper === "NUMBER"
        ) {
          if (k + 1 < block.bodyTokens.length) k++;
          continue;
        }
        if (upper === "READ_ONLY" || upper === "DISCRETE" || upper === "VIRTUAL") {
          continue;
        }
      }

      positional.push(bt);
    }

    const nameTok = positional[0];
    if (!nameTok) continue;

    if (block.blockType === "MEASUREMENT") {
      // Name, LongIdentifier, Datatype, Conversion, Resolution, Accuracy, LowerLimit, UpperLimit
      rawMeasurements.push({
        name: nameTok.text,
        longIdentifier: positional[1]?.text,
        datatype: positional[2]?.text,
        conversion: positional[3]?.text,
        lowerLimit: positional[6]?.numValue,
        upperLimit: positional[7]?.numValue,
        physUnit,
        symbolLink,
        ecuAddress,
        startOffset: block.startOffset,
        endOffset: block.endOffset,
        nameStartOffset: nameTok.startOffset,
        nameEndOffset: nameTok.endOffset,
      });
    } else if (block.blockType === "CHARACTERISTIC") {
      // Name, LongIdentifier, Type, Address, Deposit, MaxDiff, Conversion, LowerLimit, UpperLimit
      rawCharacteristics.push({
        name: nameTok.text,
        longIdentifier: positional[1]?.text,
        characteristicType: positional[2]?.text,
        ecuAddress: ecuAddress ?? positional[3]?.numValue,
        deposit: positional[4]?.text,
        conversion: positional[6]?.text,
        lowerLimit: positional[7]?.numValue,
        upperLimit: positional[8]?.numValue,
        physUnit,
        symbolLink,
        startOffset: block.startOffset,
        endOffset: block.endOffset,
        nameStartOffset: nameTok.startOffset,
        nameEndOffset: nameTok.endOffset,
      });
    }
  }

  for (const m of rawMeasurements) {
    const { isSigned, isFloat } = classifyDatatype(m.datatype, m.lowerLimit);
    const resolvedUnit = m.physUnit || (m.conversion ? doc.compuMethodUnits.get(m.conversion) : undefined);
    doc.measurements.push({
      kind: "Measurement",
      name: m.name,
      longIdentifier: m.longIdentifier,
      datatype: m.datatype,
      isSigned,
      isFloat,
      lowerLimit: m.lowerLimit,
      upperLimit: m.upperLimit,
      physUnit: resolvedUnit,
      symbolLink: m.symbolLink,
      ecuAddress: m.ecuAddress,
      conversion: m.conversion,
      startOffset: m.startOffset,
      endOffset: m.endOffset,
      nameStartOffset: m.nameStartOffset,
      nameEndOffset: m.nameEndOffset,
    });
  }

  for (const c of rawCharacteristics) {
    const datatype =
      (c.deposit ? doc.recordLayoutDatatypes.get(c.deposit) : undefined) ??
      inferDatatypeFromDeposit(c.deposit) ??
      c.deposit;
    const { isSigned, isFloat } = classifyDatatype(datatype, c.lowerLimit);
    const resolvedUnit = c.physUnit || (c.conversion ? doc.compuMethodUnits.get(c.conversion) : undefined);
    doc.characteristics.push({
      kind: "Characteristic",
      name: c.name,
      longIdentifier: c.longIdentifier,
      datatype,
      isSigned,
      isFloat,
      lowerLimit: c.lowerLimit,
      upperLimit: c.upperLimit,
      physUnit: resolvedUnit,
      symbolLink: c.symbolLink,
      ecuAddress: c.ecuAddress,
      conversion: c.conversion,
      characteristicType: c.characteristicType,
      startOffset: c.startOffset,
      endOffset: c.endOffset,
      nameStartOffset: c.nameStartOffset,
      nameEndOffset: c.nameEndOffset,
    });
  }

  return doc;
}

/**
 * Predicate returning true if a document should be indexed by the A2L indexer.
 */
export function canIndexA2l(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".a2l")) return true;
  if (text) {
    return /\/begin\s+(?:PROJECT|MODULE|MEASUREMENT|CHARACTERISTIC)\b/.test(text);
  }
  return false;
}

/**
 * Indexes an ASAP2 (`.a2l`) calibration document into `UnifiedWorkspace` with exact byte offsets.
 */
export function indexA2lDocument(ctx: DslIndexFileContext): void {
  try {
    const doc = parseA2lDocument(ctx.text);
    const rootName =
      doc.moduleName ||
      doc.projectName ||
      ctx.uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.a2l$/i, "") ||
      "A2lModule";

    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: "a2l",
        ...(doc.projectName ? { projectName: doc.projectName } : {}),
        ...(doc.moduleName ? { moduleName: doc.moduleName } : {}),
      },
      { ruleName: "A2lModule", namePath: rootName },
    );

    for (const item of [...doc.measurements, ...doc.characteristics]) {
      const linkTargets = item.symbolLink ? [item.symbolLink, item.name] : [item.name];
      ctx.addSymbol(
        item.name,
        item.kind,
        rootId,
        item.startOffset,
        item.endOffset,
        {
          ...(item.datatype ? { datatype: item.datatype } : {}),
          isSigned: item.isSigned,
          isFloat: item.isFloat,
          ...(item.lowerLimit !== undefined ? { rangeMin: item.lowerLimit } : {}),
          ...(item.upperLimit !== undefined ? { rangeMax: item.upperLimit } : {}),
          ...(item.physUnit ? { unit: item.physUnit } : {}),
          ...(item.ecuAddress !== undefined ? { ecuAddress: item.ecuAddress } : {}),
          ...(item.symbolLink ? { symbolLink: item.symbolLink } : {}),
          ...(item.characteristicType ? { characteristicType: item.characteristicType } : {}),
          linkTargets,
          role: "calibration_symbol",
        },
        {
          ruleName: item.kind,
          namePath: `${rootName}.${item.name}`,
          nameStartOffset: item.nameStartOffset,
          nameEndOffset: item.nameEndOffset,
        },
      );
    }

    ctx.setParsedModel(doc);
  } catch {
    // Ignore parse failures during background workspace indexing
  }
}
