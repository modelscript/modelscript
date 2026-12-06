// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for GAMESS (`.gms`) and MOPAC / Z-matrix (`.mop`, `.zmat`) decks.
 *
 * Extracts namelist groups (`$CONTRL`, `$SYSTEM`, `$BASIS`, `$DATA`, etc.),
 * key-value parameters, MOPAC keywords, Schoenflies symmetry specifications,
 * Cartesian / Z-matrix atomic geometries, and molecular summary quantities.
 */

import { computeSymmetryMultiplicity, lookupElement } from "../elements.js";
import { GamessErrorCode } from "../errors.js";
import type {
  GamessAtomCoord,
  GamessComment,
  GamessFormat,
  GamessMopacKeyword,
  GamessNamelistGroup,
  GamessParamAssignment,
  GamessParamValueType,
  GamessParseDiagnostic,
  GamessProgram,
  GamessSpan,
  GamessSymmetrySpec,
} from "../types.js";

interface RawLine {
  text: string;
  line: number; // 1-based
  startOffset: number;
  endOffset: number;
}

function splitLinesWithOffsets(source: string): RawLine[] {
  const lines: RawLine[] = [];
  let offset = 0;
  let lineNum = 1;
  while (offset <= source.length) {
    const nlIdx = source.indexOf("\n", offset);
    if (nlIdx === -1) {
      const raw = source.slice(offset);
      const cleaned = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      lines.push({
        text: cleaned,
        line: lineNum,
        startOffset: offset,
        endOffset: offset + cleaned.length,
      });
      break;
    }
    const raw = source.slice(offset, nlIdx);
    const cleaned = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    lines.push({
      text: cleaned,
      line: lineNum,
      startOffset: offset,
      endOffset: offset + cleaned.length,
    });
    offset = nlIdx + 1;
    lineNum++;
  }
  return lines;
}

function makeSpan(
  line: number,
  col: number,
  endLine: number,
  endCol: number,
  startOffset: number,
  endOffset: number,
): GamessSpan {
  return {
    startOffset,
    endOffset,
    line,
    col,
    endLine,
    endCol,
  };
}

function makeLineSpan(rawLine: RawLine, startCol0: number, length: number): GamessSpan {
  const col = startCol0 + 1;
  const endCol = col + Math.max(1, length);
  const startOffset = rawLine.startOffset + startCol0;
  const endOffset = startOffset + Math.max(1, length);
  return makeSpan(rawLine.line, col, rawLine.line, endCol, startOffset, endOffset);
}

function deriveDeckName(uri: string): string {
  const slash = Math.max(uri.lastIndexOf("/"), uri.lastIndexOf("\\"));
  const base = slash >= 0 ? uri.slice(slash + 1) : uri;
  const dot = base.lastIndexOf(".");
  const stripped = dot > 0 ? base.slice(0, dot) : base;
  return stripped || "gamess_deck";
}

function detectFormat(text: string, uri?: string): GamessFormat {
  if (
    /\$(?:CONTRL|SYSTEM|BASIS|DATA|SCF|STATPT|GUESS|ZMAT|DFT|MP2|FORCE|HESS|VEC|PCM|EFP|MCSCF|END)\b/i.test(text) ||
    /^\s*\$[A-Za-z_][A-Za-z0-9_]*\b/m.test(text)
  ) {
    return "gamess";
  }
  if (uri !== undefined) {
    const lowerUri = uri.toLowerCase();
    if (lowerUri.endsWith(".gms")) return "gamess";
    if (lowerUri.endsWith(".zmat")) return "zmat";
    if (lowerUri.endsWith(".mop")) return "mopac";
  }
  return "mopac";
}

function parseFortranNumber(raw: string): number | undefined {
  const normalized = raw.trim().replace(/[dD]/g, "e");
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) {
    return undefined;
  }
  const val = Number(normalized);
  return Number.isFinite(val) ? val : undefined;
}

function classifyParamValue(raw: string): {
  rawValue: string;
  valueType: GamessParamValueType;
  numericValue?: number | undefined;
  booleanValue?: boolean | undefined;
} {
  const trimmed = raw.trim();
  const upper = trimmed.toUpperCase();
  if (upper === ".TRUE." || upper === "TRUE") {
    return { rawValue: trimmed, valueType: "boolean", booleanValue: true };
  }
  if (upper === ".FALSE." || upper === "FALSE") {
    return { rawValue: trimmed, valueType: "boolean", booleanValue: false };
  }
  const num = parseFortranNumber(trimmed);
  if (num !== undefined) {
    const isInt = /^[+-]?\d+$/.test(trimmed);
    return {
      rawValue: trimmed,
      valueType: isInt ? "integer" : "number",
      numericValue: num,
    };
  }
  return { rawValue: trimmed, valueType: "string" };
}

function stripInlineComment(rawLine: RawLine, comments: GamessComment[], allowStarPrefix: boolean): string {
  const lineText = rawLine.text;
  const trimmedStart = lineText.trimStart();
  if (allowStarPrefix && trimmedStart.startsWith("*")) {
    const idx = lineText.indexOf("*");
    comments.push({
      text: lineText.slice(idx + 1).trim(),
      span: makeLineSpan(rawLine, idx, lineText.length - idx),
    });
    return "";
  }
  const bangIdx = lineText.indexOf("!");
  if (bangIdx !== -1) {
    comments.push({
      text: lineText.slice(bangIdx + 1).trim(),
      span: makeLineSpan(rawLine, bangIdx, lineText.length - bangIdx),
    });
    return lineText.slice(0, bangIdx);
  }
  return lineText;
}

function normalizeElementSymbol(rawSym: string): string {
  const cleaned = rawSym.replace(/[^A-Za-z]/g, "");
  if (!cleaned) return rawSym;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

function zmatToCartesian(
  atoms: GamessAtomCoord[],
  r: number,
  thetaDeg: number,
  phiDeg: number,
  na: number,
  nb: number,
  nc: number,
): [number, number, number] {
  const idx = atoms.length; // 0-based index of new atom
  if (idx === 0 || na <= 0 || na > idx) {
    return [0, 0, 0];
  }
  const atomA = atoms[na - 1];
  if (!atomA) return [0, 0, 0];

  if (idx === 1 || nb <= 0 || nb > idx || nb === na) {
    return [atomA.x + r, atomA.y, atomA.z];
  }
  const atomB = atoms[nb - 1];
  if (!atomB) return [atomA.x + r, atomA.y, atomA.z];

  const theta = (thetaDeg * Math.PI) / 180;
  const phi = (phiDeg * Math.PI) / 180;

  // Unit vector from B to A
  let bax = atomA.x - atomB.x;
  let bay = atomA.y - atomB.y;
  let baz = atomA.z - atomB.z;
  const baLen = Math.hypot(bax, bay, baz);
  if (baLen < 1e-12) {
    return [atomA.x + r * Math.cos(Math.PI - theta), atomA.y + r * Math.sin(Math.PI - theta), atomA.z];
  }
  bax /= baLen;
  bay /= baLen;
  baz /= baLen;

  if (idx === 2 || nc <= 0 || nc > idx || nc === na || nc === nb) {
    // Place in XY-like local plane using an arbitrary orthogonal axis
    let px = 0;
    let py = 1;
    let pz = 0;
    if (Math.abs(bax * px + bay * py + baz * pz) > 0.9) {
      px = 1;
      py = 0;
      pz = 0;
    }
    // n = normalize(ba x p)
    let nx = bay * pz - baz * py;
    let ny = baz * px - bax * pz;
    let nz = bax * py - bay * px;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;

    const ux = -bax * Math.cos(theta) + nx * Math.sin(theta);
    const uy = -bay * Math.cos(theta) + ny * Math.sin(theta);
    const uz = -baz * Math.cos(theta) + nz * Math.sin(theta);
    return [atomA.x + r * ux, atomA.y + r * uy, atomA.z + r * uz];
  }

  const atomC = atoms[nc - 1];
  if (!atomC) return [atomA.x + r, atomA.y, atomA.z];

  // NeRF placement
  const bcx = atomB.x - atomC.x;
  const bcy = atomB.y - atomC.y;
  const bcz = atomB.z - atomC.z;

  let nx = bcy * baz - bcz * bay;
  let ny = bcz * bax - bcx * baz;
  let nz = bcx * bay - bcy * bax;
  const nLen = Math.hypot(nx, ny, nz);
  if (nLen < 1e-12) {
    return [atomA.x + r * Math.cos(theta), atomA.y + r * Math.sin(theta), atomA.z];
  }
  nx /= nLen;
  ny /= nLen;
  nz /= nLen;

  const mx = ny * baz - nz * bay;
  const my = nz * bax - nx * baz;
  const mz = nx * bay - ny * bax;

  const sinT = Math.sin(theta);
  const cosT = Math.cos(theta);
  const dx = -bax * cosT + mx * sinT * Math.cos(phi) + nx * sinT * Math.sin(phi);
  const dy = -bay * cosT + my * sinT * Math.cos(phi) + ny * sinT * Math.sin(phi);
  const dz = -baz * cosT + mz * sinT * Math.cos(phi) + nz * sinT * Math.sin(phi);

  return [atomA.x + r * dx, atomA.y + r * dy, atomA.z + r * dz];
}

function parseGamessDeck(lines: RawLine[], uri: string, name: string, fullSpan: GamessSpan): GamessProgram {
  const groups: GamessNamelistGroup[] = [];
  const params: GamessParamAssignment[] = [];
  const atoms: GamessAtomCoord[] = [];
  const comments: GamessComment[] = [];
  const parseDiagnostics: GamessParseDiagnostic[] = [];
  let title = name;
  let symmetry: GamessSymmetrySpec | undefined;

  let currentGroup: GamessNamelistGroup | null = null;
  let dataStage: "title" | "symmetry" | "atoms" = "title";
  let expectBlankAfterSym = false;

  const closeGroup = (endSpan: GamessSpan): void => {
    if (!currentGroup) return;
    currentGroup.closed = true;
    currentGroup.span = makeSpan(
      currentGroup.span.line,
      currentGroup.span.col,
      endSpan.endLine,
      endSpan.endCol,
      currentGroup.span.startOffset,
      endSpan.endOffset,
    );
    groups.push(currentGroup);
    currentGroup = null;
  };

  const createGroup = (rawLine: RawLine, groupMatch: RegExpExecArray): GamessNamelistGroup => {
    const gName = `$${(groupMatch[1] ?? "").toUpperCase()}`;
    const startCol = Math.max(0, rawLine.text.indexOf("$"));
    const gSpan = makeLineSpan(rawLine, startCol, gName.length);
    const isData = gName === "$DATA";
    if (isData) {
      dataStage = "title";
      expectBlankAfterSym = false;
    }
    return {
      name: gName,
      params: [],
      isDataBlock: isData,
      closed: false,
      span: gSpan,
    };
  };

  for (const rawLine of lines) {
    const code = stripInlineComment(rawLine, comments, false);
    const trimmed = code.trim();

    if (!currentGroup) {
      if (!trimmed) continue;
      if (/^\$END\b/i.test(trimmed)) {
        const idx = rawLine.text.search(/\$END\b/i);
        parseDiagnostics.push({
          code: GamessErrorCode.SYNTAX_ERROR.code,
          id: GamessErrorCode.SYNTAX_ERROR.id,
          rule: GamessErrorCode.SYNTAX_ERROR.rule,
          message: GamessErrorCode.SYNTAX_ERROR.message("Unexpected '$END' outside of any namelist group"),
          span: makeLineSpan(rawLine, Math.max(0, idx), 4),
        });
        continue;
      }

      const groupMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)\b(.*)$/i.exec(trimmed);
      if (groupMatch) {
        currentGroup = createGroup(rawLine, groupMatch);
        const rest = groupMatch[2] ?? "";
        if (rest.trim()) {
          parseNamelistBody(rawLine, rest, currentGroup, params, parseDiagnostics, closeGroup);
        }
      }
      continue;
    }

    const nextGroupMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)\b(.*)$/i.exec(trimmed);
    if (nextGroupMatch && (nextGroupMatch[1] ?? "").toUpperCase() !== "END") {
      parseDiagnostics.push({
        code: GamessErrorCode.UNCLOSED_GROUP.code,
        id: GamessErrorCode.UNCLOSED_GROUP.id,
        rule: GamessErrorCode.UNCLOSED_GROUP.rule,
        message: GamessErrorCode.UNCLOSED_GROUP.message(currentGroup.name),
        span: currentGroup.span,
      });
      groups.push(currentGroup);
      currentGroup = createGroup(rawLine, nextGroupMatch);
      const rest = nextGroupMatch[2] ?? "";
      if (rest.trim()) {
        parseNamelistBody(rawLine, rest, currentGroup, params, parseDiagnostics, closeGroup);
      }
      continue;
    }

    if (currentGroup.isDataBlock) {
      if (/^\$END\b/i.test(trimmed)) {
        const idx = Math.max(0, rawLine.text.search(/\$END\b/i));
        closeGroup(makeLineSpan(rawLine, idx, 4));
        continue;
      }

      if (dataStage === "title") {
        if (!trimmed) continue;
        title = trimmed;
        dataStage = "symmetry";
        continue;
      }

      if (dataStage === "symmetry") {
        if (!trimmed) continue;
        const symTokens = trimmed.split(/\s+/);
        const symGroup = (symTokens[0] ?? "C1").toUpperCase();
        const orderVal = symTokens[1] !== undefined ? parseFortranNumber(symTokens[1]) : undefined;
        const startCol = Math.max(0, rawLine.text.indexOf(symTokens[0] ?? ""));
        symmetry = {
          group: symGroup,
          order: orderVal,
          span: makeLineSpan(rawLine, startCol, trimmed.length),
        };
        dataStage = "atoms";
        expectBlankAfterSym = symGroup !== "C1";
        continue;
      }

      // dataStage === "atoms"
      if (!trimmed) {
        if (expectBlankAfterSym) {
          expectBlankAfterSym = false;
        }
        continue;
      }
      expectBlankAfterSym = false;

      // Check inline $END at end of atom line
      let atomLineText = trimmed;
      let hasInlineEnd = false;
      const inlineEndMatch = /\s+\$END\b/i.exec(trimmed);
      if (inlineEndMatch) {
        atomLineText = trimmed.slice(0, inlineEndMatch.index).trim();
        hasInlineEnd = true;
      }

      if (atomLineText) {
        const tokens = atomLineText.split(/\s+/);
        if (tokens.length < 5) {
          parseDiagnostics.push({
            code: GamessErrorCode.SYNTAX_ERROR.code,
            id: GamessErrorCode.SYNTAX_ERROR.id,
            rule: GamessErrorCode.SYNTAX_ERROR.rule,
            message: GamessErrorCode.SYNTAX_ERROR.message(
              `Expected '<Element> <Charge> <X> <Y> <Z>' in $DATA, got '${atomLineText}'`,
            ),
            span: makeLineSpan(rawLine, Math.max(0, rawLine.text.indexOf(atomLineText)), atomLineText.length),
          });
        } else {
          const rawSym = tokens[0] ?? "";
          const normSym = normalizeElementSymbol(rawSym);
          const qVal = parseFortranNumber(tokens[1] ?? "");
          const xVal = parseFortranNumber(tokens[2] ?? "");
          const yVal = parseFortranNumber(tokens[3] ?? "");
          const zVal = parseFortranNumber(tokens[4] ?? "");
          if (qVal === undefined || xVal === undefined || yVal === undefined || zVal === undefined) {
            parseDiagnostics.push({
              code: GamessErrorCode.SYNTAX_ERROR.code,
              id: GamessErrorCode.SYNTAX_ERROR.id,
              rule: GamessErrorCode.SYNTAX_ERROR.rule,
              message: GamessErrorCode.SYNTAX_ERROR.message(
                `Invalid numeric coordinates on atom line '${atomLineText}'`,
              ),
              span: makeLineSpan(rawLine, Math.max(0, rawLine.text.indexOf(atomLineText)), atomLineText.length),
            });
          } else {
            const elem = lookupElement(normSym);
            const atomicNumber = elem ? elem.atomicNumber : 0;
            const atomicMass = elem ? elem.atomicMass : 0;
            const symMult = computeSymmetryMultiplicity(symmetry?.group, symmetry?.order, xVal, yVal, zVal);
            atoms.push({
              index: atoms.length + 1,
              symbol: elem ? elem.symbol : normSym,
              atomicNumber,
              nuclearCharge: qVal,
              atomicMass,
              symmetryMultiplicity: symMult,
              coordKind: "cartesian",
              x: xVal,
              y: yVal,
              z: zVal,
              span: makeLineSpan(rawLine, Math.max(0, rawLine.text.indexOf(rawSym)), atomLineText.length),
            });
          }
        }
      }

      if (hasInlineEnd) {
        const endIdx = Math.max(0, rawLine.text.search(/\$END\b/i));
        closeGroup(makeLineSpan(rawLine, endIdx, 4));
      }
      continue;
    }

    // Standard namelist group body
    parseNamelistBody(rawLine, code, currentGroup, params, parseDiagnostics, closeGroup);
  }

  if (currentGroup) {
    parseDiagnostics.push({
      code: GamessErrorCode.UNCLOSED_GROUP.code,
      id: GamessErrorCode.UNCLOSED_GROUP.id,
      rule: GamessErrorCode.UNCLOSED_GROUP.rule,
      message: GamessErrorCode.UNCLOSED_GROUP.message(currentGroup.name),
      span: currentGroup.span,
    });
    groups.push(currentGroup);
  }

  let charge = 0;
  let multiplicity = 1;
  for (const p of params) {
    if (p.group === "$CONTRL") {
      if (p.name === "ICHARG" && p.numericValue !== undefined) {
        charge = Math.trunc(p.numericValue);
      } else if (p.name === "MULT" && p.numericValue !== undefined) {
        multiplicity = Math.trunc(p.numericValue);
      }
    }
  }

  let effectiveAtomCount = 0;
  let totalNuclearCharge = 0;
  let molecularMass = 0;
  for (const atom of atoms) {
    effectiveAtomCount += atom.symmetryMultiplicity;
    totalNuclearCharge += atom.atomicNumber * atom.symmetryMultiplicity;
    molecularMass += atom.atomicMass * atom.symmetryMultiplicity;
  }

  return {
    name,
    uri,
    format: "gamess",
    title,
    groups,
    mopacKeywords: [],
    params,
    symmetry,
    atoms,
    comments,
    parseDiagnostics,
    uniqueAtomCount: atoms.length,
    effectiveAtomCount,
    totalNuclearCharge,
    charge,
    multiplicity,
    electronCount: totalNuclearCharge - charge,
    molecularMass,
    span: fullSpan,
  };
}

function parseNamelistBody(
  rawLine: RawLine,
  segment: string,
  group: GamessNamelistGroup,
  allParams: GamessParamAssignment[],
  parseDiagnostics: GamessParseDiagnostic[],
  closeGroup: (endSpan: GamessSpan) => void,
): void {
  const endMatch = /\$END\b/i.exec(segment);
  const bodyPart = endMatch ? segment.slice(0, endMatch.index) : segment;

  const tokenRe = /[^\s,]+/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(bodyPart)) !== null) {
    const tok = m[0];
    if (!tok) continue;
    const eqIdx = tok.indexOf("=");
    if (eqIdx <= 0 || eqIdx === tok.length - 1) {
      const col0 = Math.max(0, rawLine.text.indexOf(tok));
      parseDiagnostics.push({
        code: GamessErrorCode.SYNTAX_ERROR.code,
        id: GamessErrorCode.SYNTAX_ERROR.id,
        rule: GamessErrorCode.SYNTAX_ERROR.rule,
        message: GamessErrorCode.SYNTAX_ERROR.message(
          `Expected 'KEY=VALUE' assignment inside ${group.name}, got '${tok}'`,
        ),
        span: makeLineSpan(rawLine, col0, tok.length),
      });
      continue;
    }

    const key = tok.slice(0, eqIdx).trim().toUpperCase();
    const rawVal = tok.slice(eqIdx + 1).trim();
    const classified = classifyParamValue(rawVal);
    const col0 = Math.max(0, rawLine.text.indexOf(tok));
    const assignment: GamessParamAssignment = {
      name: key,
      rawValue: classified.rawValue,
      numericValue: classified.numericValue,
      booleanValue: classified.booleanValue,
      valueType: classified.valueType,
      group: group.name,
      span: makeLineSpan(rawLine, col0, tok.length),
    };
    group.params.push(assignment);
    allParams.push(assignment);
  }

  if (endMatch) {
    const endCol0 = Math.max(0, rawLine.text.search(/\$END\b/i));
    closeGroup(makeLineSpan(rawLine, endCol0, 4));
  }
}

function parseMopacDeck(
  lines: RawLine[],
  uri: string,
  name: string,
  format: GamessFormat,
  fullSpan: GamessSpan,
): GamessProgram {
  const mopacKeywords: GamessMopacKeyword[] = [];
  const params: GamessParamAssignment[] = [];
  const atoms: GamessAtomCoord[] = [];
  const comments: GamessComment[] = [];
  const parseDiagnostics: GamessParseDiagnostic[] = [];

  let title = name;
  let stage: "keywords" | "title" | "comment_card" | "geometry" = "keywords";

  for (const rawLine of lines) {
    const code = stripInlineComment(rawLine, comments, true);
    const trimmed = code.trim();

    if (stage === "keywords") {
      if (!trimmed) continue;
      const kwRe = /\S+/g;
      let m: RegExpExecArray | null;
      let hasPlus = false;
      while ((m = kwRe.exec(rawLine.text)) !== null) {
        const tok = m[0];
        if (!tok || tok.startsWith("!") || tok.startsWith("*")) break;
        if (tok === "+") {
          hasPlus = true;
          continue;
        }
        const eqIdx = tok.indexOf("=");
        const span = makeLineSpan(rawLine, m.index, tok.length);
        if (eqIdx > 0 && eqIdx < tok.length - 1) {
          const kName = tok.slice(0, eqIdx).toUpperCase();
          const kRaw = tok.slice(eqIdx + 1);
          const classified = classifyParamValue(kRaw);
          mopacKeywords.push({
            name: kName,
            rawValue: classified.rawValue,
            numericValue: classified.numericValue,
            span,
          });
          params.push({
            name: kName,
            rawValue: classified.rawValue,
            numericValue: classified.numericValue,
            booleanValue: classified.booleanValue,
            valueType: classified.valueType,
            group: "MOPAC",
            span,
          });
        } else {
          mopacKeywords.push({
            name: tok.toUpperCase(),
            span,
          });
        }
      }
      if (!hasPlus) {
        stage = "title";
      }
      continue;
    }

    if (stage === "title") {
      if (trimmed) {
        title = trimmed;
      }
      stage = "comment_card";
      continue;
    }

    if (stage === "comment_card") {
      stage = "geometry";
      continue;
    }

    // stage === "geometry"
    if (!trimmed) continue;
    if (trimmed === "0") break;

    const tokens = trimmed.split(/\s+/);
    const rawSym = tokens[0] ?? "";
    const normSym = normalizeElementSymbol(rawSym);
    const startCol = Math.max(0, rawLine.text.indexOf(rawSym));
    const lineSpan = makeLineSpan(rawLine, startCol, trimmed.length);

    if (tokens.length === 4) {
      // Cartesian: Sym X Y Z
      const xVal = parseFortranNumber(tokens[1] ?? "");
      const yVal = parseFortranNumber(tokens[2] ?? "");
      const zVal = parseFortranNumber(tokens[3] ?? "");
      if (xVal === undefined || yVal === undefined || zVal === undefined) {
        parseDiagnostics.push({
          code: GamessErrorCode.SYNTAX_ERROR.code,
          id: GamessErrorCode.SYNTAX_ERROR.id,
          rule: GamessErrorCode.SYNTAX_ERROR.rule,
          message: GamessErrorCode.SYNTAX_ERROR.message(`Invalid Cartesian atom coordinates '${trimmed}'`),
          span: lineSpan,
        });
        continue;
      }
      const elem = lookupElement(normSym);
      atoms.push({
        index: atoms.length + 1,
        symbol: elem ? elem.symbol : normSym,
        atomicNumber: elem ? elem.atomicNumber : 0,
        atomicMass: elem ? elem.atomicMass : 0,
        symmetryMultiplicity: 1,
        coordKind: "cartesian",
        x: xVal,
        y: yVal,
        z: zVal,
        span: lineSpan,
      });
      continue;
    }

    if (tokens.length >= 7) {
      // Z-matrix: Sym r optA theta optB phi optC [na nb nc]
      const rVal = parseFortranNumber(tokens[1] ?? "");
      const optA = parseFortranNumber(tokens[2] ?? "");
      const thetaVal = parseFortranNumber(tokens[3] ?? "");
      const optB = parseFortranNumber(tokens[4] ?? "");
      const phiVal = parseFortranNumber(tokens[5] ?? "");
      const optC = parseFortranNumber(tokens[6] ?? "");

      if (
        rVal === undefined ||
        optA === undefined ||
        thetaVal === undefined ||
        optB === undefined ||
        phiVal === undefined ||
        optC === undefined
      ) {
        parseDiagnostics.push({
          code: GamessErrorCode.SYNTAX_ERROR.code,
          id: GamessErrorCode.SYNTAX_ERROR.id,
          rule: GamessErrorCode.SYNTAX_ERROR.rule,
          message: GamessErrorCode.SYNTAX_ERROR.message(`Invalid Z-matrix geometry record '${trimmed}'`),
          span: lineSpan,
        });
        continue;
      }

      let connectivity: [number, number, number] | undefined;
      let na = 0;
      let nb = 0;
      let nc = 0;
      if (tokens.length >= 10) {
        const naNum = parseFortranNumber(tokens[7] ?? "");
        const nbNum = parseFortranNumber(tokens[8] ?? "");
        const ncNum = parseFortranNumber(tokens[9] ?? "");
        if (naNum === undefined || nbNum === undefined || ncNum === undefined) {
          parseDiagnostics.push({
            code: GamessErrorCode.SYNTAX_ERROR.code,
            id: GamessErrorCode.SYNTAX_ERROR.id,
            rule: GamessErrorCode.SYNTAX_ERROR.rule,
            message: GamessErrorCode.SYNTAX_ERROR.message(`Invalid Z-matrix connectivity indices in '${trimmed}'`),
            span: lineSpan,
          });
          continue;
        }
        na = Math.trunc(naNum);
        nb = Math.trunc(nbNum);
        nc = Math.trunc(ncNum);
        connectivity = [na, nb, nc];
      }

      const [x, y, z] = zmatToCartesian(atoms, rVal, thetaVal, phiVal, na, nb, nc);
      const elem = lookupElement(normSym);
      atoms.push({
        index: atoms.length + 1,
        symbol: elem ? elem.symbol : normSym,
        atomicNumber: elem ? elem.atomicNumber : 0,
        atomicMass: elem ? elem.atomicMass : 0,
        symmetryMultiplicity: 1,
        coordKind: "zmatrix",
        x,
        y,
        z,
        bondLength: rVal,
        bondAngle: thetaVal,
        dihedral: phiVal,
        optFlags: [Math.trunc(optA), Math.trunc(optB), Math.trunc(optC)],
        connectivity,
        span: lineSpan,
      });
      continue;
    }

    parseDiagnostics.push({
      code: GamessErrorCode.SYNTAX_ERROR.code,
      id: GamessErrorCode.SYNTAX_ERROR.id,
      rule: GamessErrorCode.SYNTAX_ERROR.rule,
      message: GamessErrorCode.SYNTAX_ERROR.message(`Malformed geometry line '${trimmed}'`),
      span: lineSpan,
    });
  }

  let charge = 0;
  let multiplicity = 1;
  for (const kw of mopacKeywords) {
    if (kw.name === "CHARGE" && kw.numericValue !== undefined) {
      charge = Math.trunc(kw.numericValue);
    } else if (kw.name === "SINGLET") {
      multiplicity = 1;
    } else if (kw.name === "DOUBLET") {
      multiplicity = 2;
    } else if (kw.name === "TRIPLET") {
      multiplicity = 3;
    } else if (kw.name === "QUARTET") {
      multiplicity = 4;
    } else if (kw.name === "QUINTET") {
      multiplicity = 5;
    } else if (kw.name === "SEXTET") {
      multiplicity = 6;
    }
  }

  let totalNuclearCharge = 0;
  let molecularMass = 0;
  for (const atom of atoms) {
    totalNuclearCharge += atom.atomicNumber;
    molecularMass += atom.atomicMass;
  }

  return {
    name,
    uri,
    format,
    title,
    groups: [],
    mopacKeywords,
    params,
    symmetry: undefined,
    atoms,
    comments,
    parseDiagnostics,
    uniqueAtomCount: atoms.length,
    effectiveAtomCount: atoms.length,
    totalNuclearCharge,
    charge,
    multiplicity,
    electronCount: totalNuclearCharge - charge,
    molecularMass,
    span: fullSpan,
  };
}

/**
 * Parses a GAMESS (`.gms`) or MOPAC / Z-matrix (`.mop`, `.zmat`) input deck
 * into a structured `GamessProgram` IR.
 */
export function parseGamess(text: string, uri?: string): GamessProgram {
  const effectiveUri = uri ?? "sample.gms";
  const lines = splitLinesWithOffsets(text);
  const lastLine = lines[lines.length - 1];
  const fullSpan = makeSpan(
    1,
    1,
    lastLine ? lastLine.line : 1,
    lastLine ? lastLine.text.length + 1 : 1,
    0,
    text.length,
  );
  const name = deriveDeckName(effectiveUri);
  const format = detectFormat(text, uri);

  if (format === "gamess") {
    return parseGamessDeck(lines, effectiveUri, name, fullSpan);
  }
  return parseMopacDeck(lines, effectiveUri, name, format, fullSpan);
}
