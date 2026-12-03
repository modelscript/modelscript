// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearSyntaxErrors,
  createLinearCstView,
  getLinearCharSpan,
  getLinearNodeText,
  rawOffsetToRow,
  rawToCharOffset,
  readLinearFlags,
  visitVisibleChildren,
  type LinearCstView,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { CifCommand, CifParseError, CifPoint, CifSourceSpan, CifTransform } from "../types.js";

type CifWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

const AST_FLAG_HAS_ERROR = 128;

/** Resolves the filesystem path or URL to `@modelscript/cif/parser.wasm`. */
export function getCifWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "cif");
}

/** Instantiates the native `cif` WebAssembly GLR parser asynchronously. */
export async function createCifWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCifWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("cif", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated CIF WebAssembly GLR parser. */
export function setCifWasmParser(parser: CifWasmParser | null | undefined): void {
  registerPreloadedWasmParser("cif", parser as never);
}

/** Returns the cached or pre-loaded CIF WebAssembly GLR parser. */
export function getCifWasmParser(): CifWasmParser {
  return getOrLoadLanguageWasmParser("cif", import.meta.url, createWasmParserSync);
}

function spanFromLinear(view: LinearCstView, ptr: number, rawOffset: number): CifSourceSpan {
  const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
  const row = rawOffsetToRow(view, rawOffset);
  const lineStartChar = rawToCharOffset(view, view.lineStarts[row] ?? 0);
  return {
    line: row + 1,
    column: Math.max(1, startOffset - lineStartChar + 1),
    startOffset,
    endOffset,
  };
}

function collectSignedInts(view: LinearCstView, ptr: number, rawOffset: number): number[] {
  const ints: number[] = [];
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, typeName) => {
    if (typeName === "SignedInt") {
      const val = Number.parseInt(getLinearNodeText(view, cp, coff), 10);
      if (!Number.isNaN(val)) ints.push(val);
    }
    return true;
  });
  return ints;
}

function collectPoints(view: LinearCstView, ptr: number, rawOffset: number): CifPoint[] {
  const points: CifPoint[] = [];
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, typeName) => {
    if (typeName === "Point") {
      const coords = collectSignedInts(view, cp, coff);
      if (coords.length >= 2) {
        points.push({ x: coords[0]!, y: coords[1]! });
      }
    }
    return true;
  });
  if (points.length > 0) return points;

  // Fallback for grammars without Point wrapper nodes (e.g., pairwise SignedInts)
  const ints = collectSignedInts(view, ptr, rawOffset);
  for (let i = 0; i + 1 < ints.length; i += 2) {
    points.push({ x: ints[i]!, y: ints[i + 1]! });
  }
  return points;
}

function collectTransforms(view: LinearCstView, ptr: number, rawOffset: number): CifTransform[] {
  const transforms: CifTransform[] = [];
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, typeName) => {
    if (typeName !== "Transform") return true;
    const text = getLinearNodeText(view, cp, coff).trimStart();
    if (text.startsWith("MX")) {
      transforms.push({ kind: "MX" });
    } else if (text.startsWith("MY")) {
      transforms.push({ kind: "MY" });
    } else if (text.startsWith("T")) {
      const coords = collectSignedInts(view, cp, coff);
      if (coords.length >= 2) {
        transforms.push({ kind: "T", x: coords[0]!, y: coords[1]! });
      }
    } else if (text.startsWith("R")) {
      const coords = collectSignedInts(view, cp, coff);
      if (coords.length >= 2) {
        transforms.push({ kind: "R", x: coords[0]!, y: coords[1]! });
      }
    }
    return true;
  });
  return transforms;
}

function lowerCommandNode(
  view: LinearCstView,
  cmdPtr: number,
  cmdRawOffset: number,
  parseErrors: CifParseError[],
): { command?: CifCommand; isEnd?: boolean } {
  const cmdFlags = readLinearFlags(view.mem32, cmdPtr);
  const span = spanFromLinear(view, cmdPtr, cmdRawOffset);

  if (cmdFlags & AST_FLAG_HAS_ERROR) {
    // Let outer error collector record syntax errors cleanly
    return {};
  }

  let innerPtr = 0;
  let innerOff = 0;
  let innerType = "";
  visitVisibleChildren(view, cmdPtr, cmdRawOffset, (cp, coff, typeName) => {
    if (!innerPtr && typeName !== "ERROR") {
      innerPtr = cp;
      innerOff = coff;
      innerType = typeName;
      return false;
    }
    return true;
  });

  if (!innerPtr) return {};

  const innerSpan = spanFromLinear(view, innerPtr, innerOff);
  switch (innerType) {
    case "CommentCommand": {
      let body = getLinearNodeText(view, innerPtr, innerOff).trim();
      if (body.endsWith(";")) body = body.slice(0, -1).trim();
      if (body.startsWith("(") && body.endsWith(")")) {
        body = body.slice(1, -1).trim();
      }
      return { command: { kind: "Comment", text: body, ...innerSpan } };
    }
    case "EndCommand":
      return { command: { kind: "E", ...innerSpan }, isEnd: true };
    case "DefFinishCommand":
      return { command: { kind: "DF", ...innerSpan } };
    case "DefDeleteCommand": {
      const ints = collectSignedInts(view, innerPtr, innerOff);
      if (ints.length < 1) {
        parseErrors.push({ message: "DD command missing symbol integer ID", ...innerSpan });
        return {};
      }
      return { command: { kind: "DD", symbolId: ints[0]!, ...innerSpan } };
    }
    case "DefStartCommand": {
      const ints = collectSignedInts(view, innerPtr, innerOff);
      if (ints.length < 1) {
        parseErrors.push({ message: "DS command missing symbol integer ID", ...innerSpan });
        return {};
      }
      return {
        command: {
          kind: "DS",
          symbolId: ints[0]!,
          a: ints[1] ?? 1,
          b: ints[2] ?? 1,
          ...innerSpan,
        },
      };
    }
    case "LayerCommand": {
      let layer = "";
      visitVisibleChildren(view, innerPtr, innerOff, (cp, coff, typeName) => {
        if (typeName === "Identifier") {
          layer = getLinearNodeText(view, cp, coff);
          return false;
        }
        return true;
      });
      if (!layer) {
        parseErrors.push({ message: "L command missing layer identifier", ...innerSpan });
        return {};
      }
      return { command: { kind: "L", layer, ...innerSpan } };
    }
    case "BoxCommand": {
      const ints = collectSignedInts(view, innerPtr, innerOff);
      if (ints.length < 4) {
        parseErrors.push({
          message: `B command expects at least 4 integers (length, width, cx, cy), got ${ints.length}`,
          ...innerSpan,
        });
        return {};
      }
      const box: CifCommand = {
        kind: "B",
        length: ints[0]!,
        width: ints[1]!,
        center: { x: ints[2]!, y: ints[3]! },
        ...(ints.length >= 6 ? { direction: { x: ints[4]!, y: ints[5]! } } : {}),
        ...innerSpan,
      };
      return { command: box };
    }
    case "PolygonCommand": {
      const points = collectPoints(view, innerPtr, innerOff);
      if (points.length < 1) {
        parseErrors.push({ message: "P command requires at least 1 coordinate point", ...innerSpan });
        return {};
      }
      return { command: { kind: "P", points, ...innerSpan } };
    }
    case "RoundflashCommand": {
      const ints = collectSignedInts(view, innerPtr, innerOff);
      if (ints.length < 3) {
        parseErrors.push({
          message: `R command expects 3 integers (diameter, cx, cy), got ${ints.length}`,
          ...innerSpan,
        });
        return {};
      }
      return {
        command: {
          kind: "R",
          diameter: ints[0]!,
          center: { x: ints[1]!, y: ints[2]! },
          ...innerSpan,
        },
      };
    }
    case "WireCommand": {
      let width = 0;
      const points: CifPoint[] = [];
      visitVisibleChildren(view, innerPtr, innerOff, (cp, coff, typeName) => {
        if (typeName === "SignedInt") {
          width = Number.parseInt(getLinearNodeText(view, cp, coff), 10);
        } else if (typeName === "Point") {
          const coords = collectSignedInts(view, cp, coff);
          if (coords.length >= 2) {
            points.push({ x: coords[0]!, y: coords[1]! });
          }
        }
        return true;
      });
      if (points.length < 1) {
        parseErrors.push({ message: "W command requires width and at least 1 point", ...innerSpan });
        return {};
      }
      return { command: { kind: "W", width, points, ...innerSpan } };
    }
    case "CallCommand": {
      let symbolId: number | undefined;
      visitVisibleChildren(view, innerPtr, innerOff, (cp, coff, typeName) => {
        if (typeName === "SignedInt" && symbolId === undefined) {
          symbolId = Number.parseInt(getLinearNodeText(view, cp, coff), 10);
          return false;
        }
        return true;
      });
      if (symbolId === undefined || Number.isNaN(symbolId)) {
        parseErrors.push({ message: "C command missing target symbol integer ID", ...innerSpan });
        return {};
      }
      const transforms = collectTransforms(view, innerPtr, innerOff);
      return { command: { kind: "C", symbolId, transforms, ...innerSpan } };
    }
    case "UserExtensionCommand": {
      let raw = getLinearNodeText(view, innerPtr, innerOff).trim();
      if (raw.endsWith(";")) raw = raw.slice(0, -1).trim();
      const firstDigit = raw[0] ?? "0";
      const digit = Number.parseInt(firstDigit, 10);
      const text = raw.slice(1).trim();
      return {
        command: {
          kind: "User",
          digit: Number.isNaN(digit) ? 0 : digit,
          text,
          ...innerSpan,
        },
      };
    }
    default:
      parseErrors.push({ message: `Unrecognized CIF node '${innerType}'`, ...span });
      return {};
  }
}

export interface CifWasmExtraction {
  commands: CifCommand[];
  hasEndCommand: boolean;
  parseErrors: CifParseError[];
}

function offsetToLineColFromView(view: LinearCstView, charOffset: number): { line: number; column: number } {
  const lineStarts = view.lineStarts;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const midChar = rawToCharOffset(view, lineStarts[mid] ?? 0);
    if (midChar <= charOffset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const lineStartChar = rawToCharOffset(view, lineStarts[lo] ?? 0);
  return { line: lo + 1, column: Math.max(1, charOffset - lineStartChar + 1) };
}

function pushSplitSyntaxError(
  view: LinearCstView,
  parseErrors: CifParseError[],
  message: string,
  startOffset: number,
  endOffset: number,
): void {
  const errText = view.sourceCode.slice(startOffset, endOffset);
  const semiIdx = errText.indexOf(";");
  if (semiIdx >= 0) {
    const afterSemi = errText.slice(semiIdx + 1);
    const nonWsRel = afterSemi.search(/\S/);
    if (nonWsRel >= 0) {
      const firstEnd = startOffset + semiIdx + 1;
      const firstPos = offsetToLineColFromView(view, startOffset);
      parseErrors.push({
        message,
        line: firstPos.line,
        column: firstPos.column,
        startOffset,
        endOffset: firstEnd,
      });
      pushSplitSyntaxError(
        view,
        parseErrors,
        `Unexpected syntax near '${afterSemi.slice(nonWsRel).trim()}'`,
        startOffset + semiIdx + 1 + nonWsRel,
        endOffset,
      );
      return;
    }
  }
  const pos = offsetToLineColFromView(view, startOffset);
  parseErrors.push({
    message,
    line: pos.line,
    column: pos.column,
    startOffset,
    endOffset,
  });
}

/**
 * Parses a CIF 2.0 source string strictly via `parser.wasm` and zero-allocation linear CST.
 */
export function parseCifViaWasm(source: string): CifWasmExtraction {
  const parser = getCifWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) {
    return { commands: [], hasEndCommand: false, parseErrors: [] };
  }

  const commands: CifCommand[] = [];
  const parseErrors: CifParseError[] = [];
  let hasEndCommand = false;

  visitVisibleChildren(view, view.rootPtr, 0, (cp, coff, typeName) => {
    if (typeName === "Command") {
      const res = lowerCommandNode(view, cp, coff, parseErrors);
      if (res.command) {
        commands.push(res.command);
      }
      if (res.isEnd) {
        hasEndCommand = true;
      }
    }
    return true;
  });

  const syntaxErrors = collectLinearSyntaxErrors(tree, 50);
  if (syntaxErrors.length > 0) {
    for (const err of syntaxErrors) {
      pushSplitSyntaxError(view, parseErrors, err.message, err.startOffset, err.endOffset);
    }
  } else if (readLinearFlags(view.mem32, view.rootPtr) & AST_FLAG_HAS_ERROR) {
    parseErrors.push({
      message: "CIF syntax error",
      line: 1,
      column: 1,
      startOffset: 0,
      endOffset: Math.min(source.length, 1),
    });
  }

  return { commands, hasEndCommand, parseErrors };
}
