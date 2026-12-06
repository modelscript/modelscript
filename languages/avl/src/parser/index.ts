// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for Athena Vortex Lattice (AVL) & XFOIL input decks
 * (`.avl`, `.mass`, `.run`, `.airfoil`).
 */

import { AvlErrorCode } from "../errors.js";
import type {
  AvlAirfoilPoint,
  AvlBody,
  AvlCdClPolar,
  AvlControlSurface,
  AvlEquation,
  AvlFileKind,
  AvlHeader,
  AvlMassItem,
  AvlParameterDecl,
  AvlParseDiagnostic,
  AvlProgram,
  AvlRunCase,
  AvlRunParam,
  AvlSection,
  AvlSpan,
  AvlStatement,
  AvlSurface,
} from "../types.js";

interface SourceLine {
  lineNumber: number;
  raw: string;
  code: string;
  tokens: string[];
  startOffset: number;
  endOffset: number;
  col: number;
}

function stripComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if ((ch === "!" || ch === "#") && !inSingle && !inDouble) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function tokenizeLine(code: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let end = i + 1;
      while (end < code.length && code[end] !== quote) {
        end++;
      }
      tokens.push(code.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    let end = i;
    while (end < code.length && !/\s/.test(code[end] ?? "")) {
      end++;
    }
    tokens.push(code.slice(i, end));
    i = end;
  }
  return tokens;
}

function scanLines(text: string): SourceLine[] {
  const result: SourceLine[] = [];
  let offset = 0;
  let lineNum = 1;
  const parts = text.split("\n");
  for (let idx = 0; idx < parts.length; idx++) {
    const rawWithCr = parts[idx] ?? "";
    const raw = rawWithCr.endsWith("\r") ? rawWithCr.slice(0, -1) : rawWithCr;
    const code = stripComment(raw).trim();
    if (code.length > 0) {
      const leadingWs = Math.max(0, raw.search(/\S/));
      const startOffset = offset + leadingWs;
      const endOffset = startOffset + code.length;
      result.push({
        lineNumber: lineNum,
        raw,
        code,
        tokens: tokenizeLine(code),
        startOffset,
        endOffset,
        col: leadingWs + 1,
      });
    }
    offset += rawWithCr.length + 1;
    lineNum++;
  }
  return result;
}

function makeSpan(line: SourceLine): AvlSpan {
  return {
    startOffset: line.startOffset,
    endOffset: line.endOffset,
    line: line.lineNumber,
    col: line.col,
  };
}

function defaultSpan(): AvlSpan {
  return { startOffset: 0, endOffset: 0, line: 1, col: 1 };
}

function parseFiniteNumber(token: string | undefined): number | null {
  if (token === undefined) return null;
  const normalized = token.replace(/[dD]/g, "e");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) {
    return null;
  }
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

function detectFileKind(text: string, uri: string, lines: SourceLine[]): AvlFileKind {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".airfoil")) return "airfoil";
  if (lower.endsWith(".mass")) return "mass";
  if (lower.endsWith(".run")) return "run";
  if (lower.endsWith(".avl")) return "avl";

  if (/\bRun\s+case\b/i.test(text) || (/->/.test(text) && /=/.test(text))) {
    return "run";
  }
  if (/\b(?:Lunit|Munit|Tunit)\b/i.test(text) && !/\bSURFACE\b/i.test(text)) {
    return "mass";
  }
  const hasAvlDirective = lines.some((line, idx) => {
    const kw = normalizeKeyword(line.tokens[0]);
    if (!kw) return false;
    if (idx === 0) {
      return (kw === "SURFACE" || kw === "BODY") && line.tokens.length === 1;
    }
    return (
      kw === "SURFACE" ||
      kw === "SECTION" ||
      kw === "BODY" ||
      kw === "YDUPLICATE" ||
      kw === "NACA" ||
      kw === "AFILE" ||
      kw === "CONTROL" ||
      kw === "CDCL"
    );
  });
  if (!hasAvlDirective && lines.length >= 2) {
    let pairLines = 0;
    for (let i = 1; i < Math.min(lines.length, 8); i++) {
      const line = lines[i];
      if (
        line &&
        line.tokens.length === 2 &&
        parseFiniteNumber(line.tokens[0]) !== null &&
        parseFiniteNumber(line.tokens[1]) !== null
      ) {
        pairLines++;
      }
    }
    if (pairLines >= 1) {
      return "airfoil";
    }
  }
  return "avl";
}

function normalizeKeyword(token: string | undefined): string {
  if (!token) return "";
  const up = token.toUpperCase();
  if (up === "SURF" || up === "SURFACE") return "SURFACE";
  if (up === "SECT" || up === "SECTION") return "SECTION";
  if (up === "YDUP" || up === "YDUPLICATE") return "YDUPLICATE";
  if (up === "NACA") return "NACA";
  if (up === "AFIL" || up === "AFILE") return "AFILE";
  if (up === "AIRF" || up === "AIRFOIL") return "AIRFOIL";
  if (up === "CONT" || up === "CONTROL") return "CONTROL";
  if (up === "CDCL") return "CDCL";
  if (up === "CLAF") return "CLAF";
  if (up === "ANGL" || up === "ANGLE") return "ANGLE";
  if (up === "SCAL" || up === "SCALE") return "SCALE";
  if (up === "TRAN" || up === "TRANSLATE") return "TRANSLATE";
  if (up === "COMP" || up === "COMPONENT" || up === "INDEX") return "COMPONENT";
  if (up === "NOWA" || up === "NOWAKE") return "NOWAKE";
  if (up === "NOAL" || up === "NOALBE") return "NOALBE";
  if (up === "NOLO" || up === "NOLOAD") return "NOLOAD";
  if (up === "DESI" || up === "DESIGN") return "DESIGN";
  if (up === "BODY") return "BODY";
  if (up === "BFIL" || up === "BFILE") return "BFILE";
  return "";
}

function parseCdClLine(line: SourceLine, diagnostics: AvlParseDiagnostic[]): AvlCdClPolar | undefined {
  if (line.tokens.length < 6) {
    diagnostics.push({
      code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
      message: AvlErrorCode.INVALID_NUMERIC_DATA.message("CDCL", "expected 6 values (CL1 CD1 CL2 CD2 CL3 CD3)"),
      span: makeSpan(line),
      severity: "error",
    });
    return undefined;
  }
  const vals: number[] = [];
  for (let i = 0; i < 6; i++) {
    const v = parseFiniteNumber(line.tokens[i]);
    if (v === null) {
      diagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message("CDCL", `non-numeric entry '${line.tokens[i] ?? ""}'`),
        span: makeSpan(line),
        severity: "error",
      });
      return undefined;
    }
    vals.push(v);
  }
  return {
    cl1: vals[0] ?? 0,
    cd1: vals[1] ?? 0,
    cl2: vals[2] ?? 0,
    cd2: vals[3] ?? 0,
    cl3: vals[4] ?? 0,
    cd3: vals[5] ?? 0,
    span: makeSpan(line),
  };
}

function parseAirfoilFile(uri: string, lines: SourceLine[]): AvlProgram {
  const first = lines[0];
  const title = first ? first.code : "Unnamed Airfoil";
  const titleSpan = first ? makeSpan(first) : defaultSpan();
  const airfoilPoints: AvlAirfoilPoint[] = [];
  const statements: AvlStatement[] = [];
  const parameters: AvlParameterDecl[] = [];
  const parseDiagnostics: AvlParseDiagnostic[] = [];

  if (lines.length === 0) {
    parseDiagnostics.push({
      code: AvlErrorCode.SYNTAX_ERROR.id,
      message: AvlErrorCode.SYNTAX_ERROR.message("empty airfoil coordinate file"),
      span: defaultSpan(),
      severity: "error",
    });
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const x = parseFiniteNumber(line.tokens[0]);
    const y = parseFiniteNumber(line.tokens[1]);
    if (line.tokens.length < 2 || x === null || y === null) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
          "airfoil coordinate",
          `expected 'x y' pair, got '${line.code}'`,
        ),
        span: makeSpan(line),
        severity: "error",
      });
      continue;
    }
    const span = makeSpan(line);
    airfoilPoints.push({ x, y, span });
    statements.push({ kind: "AIRFOIL_POINT", span });
  }

  if (airfoilPoints.length > 0) {
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const pt of airfoilPoints) {
      if (pt.y < yMin) yMin = pt.y;
      if (pt.y > yMax) yMax = pt.y;
    }
    parameters.push(
      { name: "airfoil_points", value: airfoilPoints.length, kind: "section", span: titleSpan },
      { name: "airfoil_thickness_approx", value: Math.max(0, yMax - yMin), kind: "section", span: titleSpan },
    );
  }

  return {
    uri,
    kind: "airfoil",
    title,
    header: { title, titleSpan },
    surfaces: [],
    bodies: [],
    massItems: [],
    massUnits: {},
    runCases: [],
    airfoilPoints,
    parameters,
    statements,
    equations: [
      {
        lhs: "CL",
        rhsDescription: "2 * pi * alpha",
        kind: "lift_coefficient",
        span: titleSpan,
      },
    ],
    parseDiagnostics,
  };
}

function parseMassFile(uri: string, lines: SourceLine[]): AvlProgram {
  const massUnits: Record<string, number> = {};
  const massItems: AvlMassItem[] = [];
  const parameters: AvlParameterDecl[] = [];
  const statements: AvlStatement[] = [];
  const parseDiagnostics: AvlParseDiagnostic[] = [];
  const titleSpan = lines[0] ? makeSpan(lines[0]) : defaultSpan();

  for (const line of lines) {
    const eqMatch = line.code.match(
      /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?)/,
    );
    if (eqMatch) {
      const key = eqMatch[1] ?? "";
      const val = parseFiniteNumber(eqMatch[2]);
      if (key && val !== null) {
        massUnits[key] = val;
        parameters.push({ name: key, value: val, kind: "mass", span: makeSpan(line) });
      }
      continue;
    }

    if (line.tokens.length >= 7) {
      const nums: number[] = [];
      let valid = true;
      for (let i = 0; i < 7; i++) {
        const v = parseFiniteNumber(line.tokens[i]);
        if (v === null) {
          valid = false;
          break;
        }
        nums.push(v);
      }
      if (valid) {
        const span = makeSpan(line);
        const ixy = parseFiniteNumber(line.tokens[7]) ?? undefined;
        const ixz = parseFiniteNumber(line.tokens[8]) ?? undefined;
        const iyz = parseFiniteNumber(line.tokens[9]) ?? undefined;
        massItems.push({
          mass: nums[0] ?? 0,
          x: nums[1] ?? 0,
          y: nums[2] ?? 0,
          z: nums[3] ?? 0,
          ixx: nums[4] ?? 0,
          iyy: nums[5] ?? 0,
          izz: nums[6] ?? 0,
          ixy,
          ixz,
          iyz,
          span,
        });
        statements.push({ kind: "MASS", span });
        continue;
      }
    }

    parseDiagnostics.push({
      code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
      message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
        "mass entry",
        `expected 'mass x y z Ixx Iyy Izz', got '${line.code}'`,
      ),
      span: makeSpan(line),
      severity: "error",
    });
  }

  let totalMass = 0;
  for (const item of massItems) totalMass += item.mass;
  parameters.push({ name: "total_mass", value: totalMass, kind: "mass", span: titleSpan });

  const massTitle = uri.split(/[\\/]/).pop() || "Mass Distribution";

  return {
    uri,
    kind: "mass",
    title: massTitle,
    header: { title: massTitle, titleSpan },
    surfaces: [],
    bodies: [],
    massItems,
    massUnits,
    runCases: [],
    airfoilPoints: [],
    parameters,
    statements,
    equations: [],
    parseDiagnostics,
  };
}

function parseRunFile(uri: string, lines: SourceLine[]): AvlProgram {
  const runCases: AvlRunCase[] = [];
  const parameters: AvlParameterDecl[] = [];
  const statements: AvlStatement[] = [];
  const parseDiagnostics: AvlParseDiagnostic[] = [];
  let currentCase: AvlRunCase | null = null;
  const titleSpan = lines[0] ? makeSpan(lines[0]) : defaultSpan();

  for (const line of lines) {
    const caseMatch = line.code.match(/^Run\s+case\s+(\d+)\s*:\s*(.*)$/i);
    if (caseMatch) {
      const index = Number(caseMatch[1] ?? runCases.length + 1);
      const name = (caseMatch[2] ?? "").trim() || `Run Case ${index}`;
      const span = makeSpan(line);
      currentCase = { index, name, params: [], span };
      runCases.push(currentCase);
      statements.push({ kind: "RUN_CASE", name, span });
      continue;
    }

    const constraintMatch = line.code.match(
      /^([A-Za-z_][A-Za-z0-9_.\s-]*?)(?:->\s*([A-Za-z_][A-Za-z0-9_.\s-]*?))?\s*=\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?)/,
    );
    if (constraintMatch) {
      const name = (constraintMatch[1] ?? "").trim();
      const target = constraintMatch[2]?.trim();
      const val = parseFiniteNumber(constraintMatch[3]);
      if (name && val !== null) {
        if (!currentCase) {
          currentCase = { index: 1, name: "Default Run Case", params: [], span: makeSpan(line) };
          runCases.push(currentCase);
        }
        const param: AvlRunParam = { name, target, value: val, span: makeSpan(line) };
        currentCase.params.push(param);
        parameters.push({ name, value: val, kind: "run", span: makeSpan(line) });
        continue;
      }
    }

    if (line.code.includes("=") || line.code.includes("->")) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message("run case parameter", `invalid assignment '${line.code}'`),
        span: makeSpan(line),
        severity: "error",
      });
    }
  }

  return {
    uri,
    kind: "run",
    title: runCases[0]?.name ?? "AVL Run Cases",
    header: { title: runCases[0]?.name ?? "AVL Run Cases", titleSpan },
    surfaces: [],
    bodies: [],
    massItems: [],
    massUnits: {},
    runCases,
    airfoilPoints: [],
    parameters,
    statements,
    equations: [],
    parseDiagnostics,
  };
}

/**
 * Parses an Athena Vortex Lattice / XFOIL document into a structured {@link AvlProgram}.
 */
export function parseAvl(text: string, uri: string = ""): AvlProgram {
  const lines = scanLines(text);
  const kind = detectFileKind(text, uri, lines);
  const effectiveUri = uri || `aircraft.${kind}`;

  if (kind === "airfoil") return parseAirfoilFile(effectiveUri, lines);
  if (kind === "mass") return parseMassFile(effectiveUri, lines);
  if (kind === "run") return parseRunFile(effectiveUri, lines);

  const parseDiagnostics: AvlParseDiagnostic[] = [];
  const surfaces: AvlSurface[] = [];
  const bodies: AvlBody[] = [];
  const parameters: AvlParameterDecl[] = [];
  const statements: AvlStatement[] = [];
  const equations: AvlEquation[] = [];

  // Find first section/surface/body keyword to bound header lines.
  let firstBlockIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const kw = normalizeKeyword(lines[i]?.tokens[0]);
    if (kw === "SURFACE" || kw === "BODY") {
      firstBlockIdx = i;
      break;
    }
  }

  const headerLines = lines.slice(0, firstBlockIdx);
  const titleLine = headerLines[0];
  const title = titleLine ? titleLine.code : "Untitled AVL Configuration";
  const header: AvlHeader = {
    title,
    titleSpan: titleLine ? makeSpan(titleLine) : defaultSpan(),
  };

  if (headerLines.length === 0) {
    parseDiagnostics.push({
      code: AvlErrorCode.SYNTAX_ERROR.id,
      message: AvlErrorCode.SYNTAX_ERROR.message("empty AVL geometry file"),
      span: defaultSpan(),
      severity: "error",
    });
  }

  // Line 2: Mach
  const machLine = headerLines[1];
  if (machLine) {
    const machVal = parseFiniteNumber(machLine.tokens[0]);
    if (machVal === null) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
          "Mach header",
          `expected numeric Mach, got '${machLine.code}'`,
        ),
        span: makeSpan(machLine),
        severity: "error",
      });
    } else {
      header.mach = machVal;
      header.machSpan = makeSpan(machLine);
      parameters.push({ name: "Mach", value: machVal, kind: "flight", span: header.machSpan });
    }
  }

  // Line 3: IYsym IZsym Zsym
  const symLine = headerLines[2];
  if (symLine) {
    const iY = parseFiniteNumber(symLine.tokens[0]);
    const iZ = parseFiniteNumber(symLine.tokens[1]);
    const zS = parseFiniteNumber(symLine.tokens[2]);
    if (iY === null || iZ === null || zS === null) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
          "symmetry header",
          `expected 'IYsym IZsym Zsym', got '${symLine.code}'`,
        ),
        span: makeSpan(symLine),
        severity: "error",
      });
    } else {
      header.iYsym = Math.trunc(iY);
      header.iZsym = Math.trunc(iZ);
      header.zSym = zS;
      header.symSpan = makeSpan(symLine);
    }
  }

  // Line 4: Sref Cref Bref
  const refLine = headerLines[3];
  if (refLine) {
    const sRef = parseFiniteNumber(refLine.tokens[0]);
    const cRef = parseFiniteNumber(refLine.tokens[1]);
    const bRef = parseFiniteNumber(refLine.tokens[2]);
    if (sRef === null || cRef === null || bRef === null) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
          "reference geometry",
          `expected 'Sref Cref Bref', got '${refLine.code}'`,
        ),
        span: makeSpan(refLine),
        severity: "error",
      });
    } else {
      const span = makeSpan(refLine);
      header.sRef = sRef;
      header.cRef = cRef;
      header.bRef = bRef;
      header.refSpan = span;
      parameters.push(
        { name: "Sref", value: sRef, kind: "reference", span },
        { name: "Cref", value: cRef, kind: "reference", span },
        { name: "Bref", value: bRef, kind: "reference", span },
      );
    }
  }

  // Line 5: Xref Yref Zref
  const momLine = headerLines[4];
  if (momLine) {
    const xRef = parseFiniteNumber(momLine.tokens[0]);
    const yRef = parseFiniteNumber(momLine.tokens[1]);
    const zRef = parseFiniteNumber(momLine.tokens[2]);
    if (xRef === null || yRef === null || zRef === null) {
      parseDiagnostics.push({
        code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
        message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
          "moment reference center",
          `expected 'Xref Yref Zref', got '${momLine.code}'`,
        ),
        span: makeSpan(momLine),
        severity: "error",
      });
    } else {
      const span = makeSpan(momLine);
      header.xRef = xRef;
      header.yRef = yRef;
      header.zRef = zRef;
      header.momentSpan = span;
      parameters.push(
        { name: "Xref", value: xRef, kind: "reference", span },
        { name: "Yref", value: yRef, kind: "reference", span },
        { name: "Zref", value: zRef, kind: "reference", span },
      );
    }
  }

  // Optional Line 6: CDp
  const cdpLine = headerLines[5];
  if (cdpLine) {
    const cdp = parseFiniteNumber(cdpLine.tokens[0]);
    if (cdp !== null) {
      const span = makeSpan(cdpLine);
      header.cdp = cdp;
      header.cdpSpan = span;
      parameters.push({ name: "CDp", value: cdp, kind: "flight", span });
    }
  }

  let currentSurface: AvlSurface | null = null;
  let currentSection: AvlSection | null = null;
  let currentBody: AvlBody | null = null;

  let i = firstBlockIdx;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i++;
      continue;
    }
    const kw = normalizeKeyword(line.tokens[0]);

    if (kw === "SURFACE") {
      currentSection = null;
      currentBody = null;
      const surfSpan = makeSpan(line);
      const nameLine = lines[i + 1];
      const gridLine = lines[i + 2];
      const surfName = nameLine ? nameLine.code : `Surface_${surfaces.length + 1}`;
      if (!nameLine || !gridLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.SYNTAX_ERROR.id,
          message: AvlErrorCode.SYNTAX_ERROR.message("SURFACE block missing name or vortex-lattice spacing line"),
          span: surfSpan,
          severity: "error",
        });
        break;
      }
      const nChord = parseFiniteNumber(gridLine.tokens[0]);
      const cSpace = parseFiniteNumber(gridLine.tokens[1]);
      if (nChord === null || cSpace === null) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
            "SURFACE lattice",
            `expected 'Nchordwise Cspace [Nspanwise Sspace]', got '${gridLine.code}'`,
          ),
          span: makeSpan(gridLine),
          severity: "error",
        });
      }
      const nSpan = parseFiniteNumber(gridLine.tokens[2]) ?? undefined;
      const sSpace = parseFiniteNumber(gridLine.tokens[3]) ?? undefined;

      currentSurface = {
        name: surfName,
        nChordwise: nChord ?? 8,
        cSpace: cSpace ?? 1.0,
        nSpanwise: nSpan,
        sSpace,
        noWake: false,
        noAlbe: false,
        noLoad: false,
        sections: [],
        span: surfSpan,
      };
      surfaces.push(currentSurface);
      statements.push({ kind: "SURFACE", name: surfName, span: surfSpan });
      i += 3;
      continue;
    }

    if (kw === "BODY") {
      currentSurface = null;
      currentSection = null;
      const bodySpan = makeSpan(line);
      const nameLine = lines[i + 1];
      const gridLine = lines[i + 2];
      const bodyName = nameLine ? nameLine.code : `Body_${bodies.length + 1}`;
      const nBody = gridLine ? (parseFiniteNumber(gridLine.tokens[0]) ?? 10) : 10;
      const bSpace = gridLine ? (parseFiniteNumber(gridLine.tokens[1]) ?? 1.0) : 1.0;
      currentBody = { name: bodyName, nBody, bSpace, span: bodySpan };
      bodies.push(currentBody);
      statements.push({ kind: "BODY", name: bodyName, span: bodySpan });
      i += nameLine && gridLine ? 3 : 1;
      continue;
    }

    if (kw === "YDUPLICATE") {
      const valLine = lines[i + 1];
      const yDup = valLine ? parseFiniteNumber(valLine.tokens[0]) : null;
      if (yDup === null || !valLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message("YDUPLICATE", "expected Y symmetry coordinate"),
          span: makeSpan(line),
          severity: "error",
        });
        i += valLine ? 2 : 1;
        continue;
      }
      if (currentSurface) currentSurface.yDuplicate = yDup;
      if (currentBody) currentBody.yDuplicate = yDup;
      statements.push({ kind: "YDUPLICATE", span: makeSpan(line) });
      i += 2;
      continue;
    }

    if (kw === "COMPONENT" || kw === "ANGLE" || kw === "CLAF") {
      const valLine = lines[i + 1];
      const val = valLine ? parseFiniteNumber(valLine.tokens[0]) : null;
      if (val === null || !valLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message(kw, `expected numeric argument after ${kw}`),
          span: makeSpan(line),
          severity: "error",
        });
        i += valLine ? 2 : 1;
        continue;
      }
      if (kw === "COMPONENT" && currentSurface) currentSurface.component = Math.trunc(val);
      if (kw === "ANGLE" && currentSurface) currentSurface.angle = val;
      if (kw === "CLAF" && currentSection) {
        currentSection.claf = val;
        statements.push({ kind: "CLAF", span: makeSpan(line) });
      }
      i += 2;
      continue;
    }

    if (kw === "SCALE" || kw === "TRANSLATE") {
      const valLine = lines[i + 1];
      const x = valLine ? parseFiniteNumber(valLine.tokens[0]) : null;
      const y = valLine ? parseFiniteNumber(valLine.tokens[1]) : null;
      const z = valLine ? parseFiniteNumber(valLine.tokens[2]) : null;
      if (x === null || y === null || z === null || !valLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message(kw, `expected 3 numeric components after ${kw}`),
          span: makeSpan(line),
          severity: "error",
        });
        i += valLine ? 2 : 1;
        continue;
      }
      if (currentSurface) {
        if (kw === "SCALE") currentSurface.scale = [x, y, z];
        else currentSurface.translate = [x, y, z];
      }
      i += 2;
      continue;
    }

    if (kw === "NOWAKE") {
      if (currentSurface) currentSurface.noWake = true;
      i++;
      continue;
    }
    if (kw === "NOALBE") {
      if (currentSurface) currentSurface.noAlbe = true;
      i++;
      continue;
    }
    if (kw === "NOLOAD") {
      if (currentSurface) currentSurface.noLoad = true;
      i++;
      continue;
    }

    if (kw === "CDCL") {
      const valLine = lines[i + 1];
      if (!valLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.SYNTAX_ERROR.id,
          message: AvlErrorCode.SYNTAX_ERROR.message("CDCL missing polar data line"),
          span: makeSpan(line),
          severity: "error",
        });
        i++;
        continue;
      }
      const polar = parseCdClLine(valLine, parseDiagnostics);
      if (polar) {
        if (currentSection) currentSection.cdcl = polar;
        else if (currentSurface) currentSurface.cdcl = polar;
        statements.push({ kind: "CDCL", span: makeSpan(line) });
      }
      i += 2;
      continue;
    }

    if (kw === "SECTION") {
      const secSpan = makeSpan(line);
      const dataLine = lines[i + 1];
      if (!dataLine) {
        parseDiagnostics.push({
          code: AvlErrorCode.SYNTAX_ERROR.id,
          message: AvlErrorCode.SYNTAX_ERROR.message("SECTION missing coordinate line 'Xle Yle Zle Chord Ainc'"),
          span: secSpan,
          severity: "error",
        });
        break;
      }
      const xLe = parseFiniteNumber(dataLine.tokens[0]);
      const yLe = parseFiniteNumber(dataLine.tokens[1]);
      const zLe = parseFiniteNumber(dataLine.tokens[2]);
      const chord = parseFiniteNumber(dataLine.tokens[3]);
      const aInc = parseFiniteNumber(dataLine.tokens[4]);

      if (xLe === null || yLe === null || zLe === null || chord === null || aInc === null) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
            "SECTION",
            `expected 'Xle Yle Zle Chord Ainc', got '${dataLine.code}'`,
          ),
          span: makeSpan(dataLine),
          severity: "error",
        });
      }

      const nSpanwise = parseFiniteNumber(dataLine.tokens[5]) ?? undefined;
      const sSpace = parseFiniteNumber(dataLine.tokens[6]) ?? undefined;

      const secIdx = currentSurface ? currentSurface.sections.length + 1 : 1;
      currentSection = {
        index: secIdx,
        xLe: xLe ?? 0,
        yLe: yLe ?? 0,
        zLe: zLe ?? 0,
        chord: chord ?? 1,
        aInc: aInc ?? 0,
        nSpanwise,
        sSpace,
        controls: [],
        span: secSpan,
      };
      if (currentSurface) {
        currentSurface.sections.push(currentSection);
      } else {
        parseDiagnostics.push({
          code: AvlErrorCode.SYNTAX_ERROR.id,
          message: AvlErrorCode.SYNTAX_ERROR.message("SECTION declared outside of any SURFACE block"),
          span: secSpan,
          severity: "error",
        });
      }
      statements.push({ kind: "SECTION", name: `Section_${secIdx}`, span: secSpan });
      i += 2;
      continue;
    }

    if (kw === "NACA") {
      const valLine = lines[i + 1];
      const designation = valLine ? (valLine.tokens[0] ?? valLine.code) : "";
      if (currentSection) {
        currentSection.airfoil = { kind: "NACA", value: designation, span: makeSpan(line) };
      }
      statements.push({ kind: "NACA", name: designation, span: makeSpan(line) });
      i += valLine ? 2 : 1;
      continue;
    }

    if (kw === "AFILE") {
      const valLine = lines[i + 1];
      const nextKw = normalizeKeyword(valLine?.tokens[0]);
      const filePath = valLine && !nextKw ? (valLine.tokens[0] ?? "") : "";
      if (currentSection) {
        currentSection.airfoil = { kind: "AFILE", value: filePath, span: makeSpan(line) };
      }
      statements.push({ kind: "AFILE", name: filePath, span: makeSpan(line) });
      i += valLine && !nextKw ? 2 : 1;
      continue;
    }

    if (kw === "BFILE") {
      const valLine = lines[i + 1];
      if (currentBody && valLine) {
        currentBody.bfile = valLine.tokens[0] ?? valLine.code;
      }
      i += valLine ? 2 : 1;
      continue;
    }

    if (kw === "AIRFOIL") {
      const inlinePoints: AvlAirfoilPoint[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const ptLine = lines[j];
        if (!ptLine || normalizeKeyword(ptLine.tokens[0]) !== "") break;
        const x = parseFiniteNumber(ptLine.tokens[0]);
        const y = parseFiniteNumber(ptLine.tokens[1]);
        if (x === null || y === null) break;
        inlinePoints.push({ x, y, span: makeSpan(ptLine) });
        j++;
      }
      if (currentSection) {
        currentSection.airfoil = {
          kind: "AIRFOIL",
          value: `${inlinePoints.length} points`,
          inlinePoints,
          span: makeSpan(line),
        };
      }
      statements.push({ kind: "AIRFOIL", span: makeSpan(line) });
      i = j;
      continue;
    }

    if (kw === "CONTROL") {
      const valLine = lines[i + 1];
      if (!valLine || valLine.tokens.length < 7) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message("CONTROL", "expected 'name gain Xhinge XYZhvec SgnDup'"),
          span: makeSpan(valLine ?? line),
          severity: "error",
        });
        i += valLine ? 2 : 1;
        continue;
      }
      const ctrlName = valLine.tokens[0] ?? "control";
      const gain = parseFiniteNumber(valLine.tokens[1]);
      const xHinge = parseFiniteNumber(valLine.tokens[2]);
      const hx = parseFiniteNumber(valLine.tokens[3]);
      const hy = parseFiniteNumber(valLine.tokens[4]);
      const hz = parseFiniteNumber(valLine.tokens[5]);
      const sgnDup = parseFiniteNumber(valLine.tokens[6]);
      if (gain === null || xHinge === null || hx === null || hy === null || hz === null || sgnDup === null) {
        parseDiagnostics.push({
          code: AvlErrorCode.INVALID_NUMERIC_DATA.id,
          message: AvlErrorCode.INVALID_NUMERIC_DATA.message(
            "CONTROL",
            `invalid numeric control parameters in '${valLine.code}'`,
          ),
          span: makeSpan(valLine),
          severity: "error",
        });
        i += 2;
        continue;
      }
      const ctrl: AvlControlSurface = {
        name: ctrlName,
        gain,
        xHinge,
        hingeVec: [hx, hy, hz],
        sgnDup,
        span: makeSpan(line),
      };
      if (currentSection) {
        currentSection.controls.push(ctrl);
      }
      parameters.push(
        { name: `${ctrlName}_gain`, value: gain, kind: "control", span: makeSpan(valLine) },
        { name: `${ctrlName}_xhinge`, value: xHinge, kind: "control", span: makeSpan(valLine) },
      );
      statements.push({ kind: "CONTROL", name: ctrlName, span: makeSpan(line) });
      i += 2;
      continue;
    }

    if (kw === "DESIGN") {
      const valLine = lines[i + 1];
      if (valLine && currentSection) {
        const dName = valLine.tokens[0] ?? "design";
        const weight = parseFiniteNumber(valLine.tokens[1]) ?? 1.0;
        currentSection.design = { name: dName, weight };
      }
      i += valLine ? 2 : 1;
      continue;
    }

    i++;
  }

  // Derive canonical aerodynamic DAE equations for the configuration.
  const eqSpan = header.refSpan ?? header.titleSpan;
  if (header.sRef !== undefined && header.bRef !== undefined) {
    equations.push({
      lhs: "AR",
      rhsDescription: "Bref^2 / Sref",
      kind: "aspect_ratio",
      span: eqSpan,
    });
  }
  if (header.mach !== undefined) {
    equations.push({
      lhs: "beta_PG^2",
      rhsDescription: "1 - Mach^2",
      kind: "prandtl_glauert",
      span: header.machSpan ?? eqSpan,
    });
  }
  equations.push(
    {
      lhs: "CL",
      rhsDescription: "CL_alpha * alpha",
      kind: "lift_coefficient",
      span: eqSpan,
    },
    {
      lhs: "CD",
      rhsDescription: "CD0 + CL^2 / (pi * AR * e_oswald)",
      kind: "drag_polar",
      span: eqSpan,
    },
  );

  return {
    uri: effectiveUri,
    kind,
    title,
    header,
    surfaces,
    bodies,
    massItems: [],
    massUnits: {},
    runCases: [],
    airfoilPoints: [],
    parameters,
    statements,
    equations,
    parseDiagnostics,
  };
}
