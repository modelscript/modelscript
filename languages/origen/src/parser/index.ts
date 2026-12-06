// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom deck parser for ORNL ORIGEN / ORIGEN2 (1973, Oak Ridge National Laboratory).
 *
 * Parses card decks containing `TIT`, `BAS`, `LIB`, `PHO`, `INP`, `IRP`, `DEC`,
 * `OUT`, `OPTL`, `END` cards and six/seven-digit ZAI (`ZZAAAM`) nuclide inventory cards.
 */

import { OrigenErrorCode } from "../errors.js";
import type {
  OrigenCardKind,
  OrigenDecCard,
  OrigenIrpCard,
  OrigenNuclideDecl,
  OrigenProgram,
  OrigenSpan,
} from "../types.js";

const ELEMENT_SYMBOLS: readonly string[] = [
  "n",
  "H",
  "He",
  "Li",
  "Be",
  "B",
  "C",
  "N",
  "O",
  "F",
  "Ne",
  "Na",
  "Mg",
  "Al",
  "Si",
  "P",
  "S",
  "Cl",
  "Ar",
  "K",
  "Ca",
  "Sc",
  "Ti",
  "V",
  "Cr",
  "Mn",
  "Fe",
  "Co",
  "Ni",
  "Cu",
  "Zn",
  "Ga",
  "Ge",
  "As",
  "Se",
  "Br",
  "Kr",
  "Rb",
  "Sr",
  "Y",
  "Zr",
  "Nb",
  "Mo",
  "Tc",
  "Ru",
  "Rh",
  "Pd",
  "Ag",
  "Cd",
  "In",
  "Sn",
  "Sb",
  "Te",
  "I",
  "Xe",
  "Cs",
  "Ba",
  "La",
  "Ce",
  "Pr",
  "Nd",
  "Pm",
  "Sm",
  "Eu",
  "Gd",
  "Tb",
  "Dy",
  "Ho",
  "Er",
  "Tm",
  "Yb",
  "Lu",
  "Hf",
  "Ta",
  "W",
  "Re",
  "Os",
  "Ir",
  "Pt",
  "Au",
  "Hg",
  "Tl",
  "Pb",
  "Bi",
  "Po",
  "At",
  "Rn",
  "Fr",
  "Ra",
  "Ac",
  "Th",
  "Pa",
  "U",
  "Np",
  "Pu",
  "Am",
  "Cm",
  "Bk",
  "Cf",
  "Es",
  "Fm",
  "Md",
  "No",
  "Lr",
  "Rf",
  "Db",
  "Sg",
  "Bh",
  "Hs",
  "Mt",
  "Ds",
  "Rg",
  "Cn",
  "Nh",
  "Fl",
  "Mc",
  "Lv",
  "Ts",
  "Og",
];

/**
 * Representative nuclear half-lives in days for common ORIGEN actinide,
 * activation, and fission-product nuclides (`ZZAAAM`).
 */
export const KNOWN_NUCLIDE_HALF_LIFE_DAYS: Record<number, number> = {
  10010: Infinity, // H-1 (stable)
  10030: 4499.9, // H-3 (12.32 y)
  60120: Infinity, // C-12 (stable)
  60140: 2.092e6, // C-14 (5730 y)
  80160: Infinity, // O-16 (stable)
  270600: 1925.28, // Co-60 (5.271 y)
  380900: 10516.0, // Sr-90 (28.79 y)
  400950: 64.032, // Zr-95
  441060: 371.8, // Ru-106
  531310: 8.0207, // I-131
  541350: 0.3808, // Xe-135 (9.14 h)
  551340: 754.3, // Cs-134 (2.065 y)
  551370: 10983.0, // Cs-137 (30.07 y)
  581440: 284.91, // Ce-144
  611470: 958.2, // Pm-147 (2.623 y)
  621490: Infinity, // Sm-149 (stable)
  902320: 5.132e12, // Th-232 (1.405e10 y)
  922330: 5.815e7, // U-233 (1.592e5 y)
  922340: 8.967e7, // U-234 (2.455e5 y)
  922350: 2.5706e11, // U-235 (7.038e8 y)
  922360: 8.554e9, // U-236 (2.342e7 y)
  922380: 1.6319e12, // U-238 (4.468e9 y)
  932370: 7.831e8, // Np-237 (2.144e6 y)
  932390: 2.356, // Np-239 (2.356 d)
  942380: 32047.0, // Pu-238 (87.74 y)
  942390: 8.806e6, // Pu-239 (24110 y)
  942400: 2.396e6, // Pu-240 (6561 y)
  942410: 5241.0, // Pu-241 (14.35 y)
  942420: 1.364e8, // Pu-242 (3.733e5 y)
  952410: 1.579e5, // Am-241 (432.2 y)
  962440: 6611.0, // Cm-244 (18.10 y)
};

export interface DecodedZaiInfo {
  z: number;
  a: number;
  m: number;
  name: string;
  symbol: string;
  halfLifeDays: number;
  decayConstant: number;
}

const SIGNED_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?$/;
const CARD_KEYWORDS = new Set<OrigenCardKind>(["TIT", "BAS", "LIB", "PHO", "INP", "IRP", "DEC", "OUT", "OPTL", "END"]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine: number = line,
  endCol: number = col + Math.max(0, endOffset - startOffset),
): OrigenSpan {
  return { startOffset, endOffset, line, col, endLine, endCol };
}

function parseNumberLiteral(raw: string): number {
  return Number(raw.trim().replace(/[dD]/g, "e"));
}

/**
 * Decodes an ORIGEN six- or seven-digit ZAI (`ZZAAAM`) nuclide identifier.
 */
export function decodeZai(zai: number): DecodedZaiInfo {
  const intZai = Math.trunc(zai);
  const z = Math.floor(intZai / 10000);
  const a = Math.floor((intZai % 10000) / 10);
  const m = Math.abs(intZai % 10);
  const elem = ELEMENT_SYMBOLS[z] ?? `E${z}`;
  const suffix = m > 0 ? `m${m === 1 ? "" : String(m)}` : "";
  const name = `${elem}-${a}${suffix}`;
  const symbol = `N_${intZai}`;
  const knownHalfLife = KNOWN_NUCLIDE_HALF_LIFE_DAYS[intZai];
  const halfLifeDays = knownHalfLife !== undefined ? knownHalfLife : Infinity;
  const decayConstant = Number.isFinite(halfLifeDays) && halfLifeDays > 0 ? Math.LN2 / halfLifeDays : 0.0;
  return { z, a, m, name, symbol, halfLifeDays, decayConstant };
}

interface LineToken {
  text: string;
  startColOffset: number;
  endColOffset: number;
}

function tokenizeLine(rawLine: string): LineToken[] {
  const tokens: LineToken[] = [];
  let i = 0;
  const n = rawLine.length;
  while (i < n) {
    while (i < n && (rawLine[i] === " " || rawLine[i] === "\t" || rawLine[i] === ",")) {
      i++;
    }
    if (i >= n) break;
    const start = i;
    while (i < n && rawLine[i] !== " " && rawLine[i] !== "\t" && rawLine[i] !== ",") {
      i++;
    }
    tokens.push({
      text: rawLine.slice(start, i),
      startColOffset: start,
      endColOffset: i,
    });
  }
  return tokens;
}

/**
 * Parses an ORNL ORIGEN / ORIGEN2 card deck into a structured `OrigenProgram`.
 */
export function parseOrigen(text: string, uri: string = "deck.ori"): OrigenProgram {
  const program: OrigenProgram = {
    uri,
    title: "ORIGEN Deck",
    cards: [],
    nuclides: [],
    irradiationSteps: [],
    decaySteps: [],
    equations: [],
    hasEnd: false,
    hasOut: false,
    comments: [],
    parseDiagnostics: [],
  };

  let offset = 0;
  let lineNum = 1;
  const rawLines = text.split("\n");

  const pushSyntaxError = (detail: string, span: OrigenSpan): void => {
    program.parseDiagnostics.push({
      code: OrigenErrorCode.SYNTAX_ERROR.id,
      numericCode: OrigenErrorCode.SYNTAX_ERROR.code,
      rule: OrigenErrorCode.SYNTAX_ERROR.rule,
      severity: OrigenErrorCode.SYNTAX_ERROR.severity,
      message: OrigenErrorCode.SYNTAX_ERROR.message(detail),
      span,
    });
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawWithCr = rawLines[idx] ?? "";
    const lineLenWithNewline = rawWithCr.length + (idx < rawLines.length - 1 ? 1 : 0);
    const rawLine = rawWithCr.endsWith("\r") ? rawWithCr.slice(0, -1) : rawWithCr;
    const trimmed = rawLine.trim();
    const firstNonSpace = rawLine.search(/\S/);

    if (trimmed.length === 0) {
      offset += lineLenWithNewline;
      lineNum++;
      continue;
    }

    const lineSpan = makeSpan(
      offset + Math.max(0, firstNonSpace),
      offset + rawLine.length,
      lineNum,
      Math.max(1, firstNonSpace + 1),
      lineNum,
      rawLine.length + 1,
    );

    if (trimmed.startsWith("*") || trimmed.startsWith("!") || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      program.comments.push({ text: trimmed, span: lineSpan });
      offset += lineLenWithNewline;
      lineNum++;
      continue;
    }

    const tokens = tokenizeLine(rawLine);
    const firstTok = tokens[0];
    if (!firstTok) {
      offset += lineLenWithNewline;
      lineNum++;
      continue;
    }

    const upperKeyword = firstTok.text.toUpperCase();
    if (CARD_KEYWORDS.has(upperKeyword as OrigenCardKind)) {
      const cardKind = upperKeyword as OrigenCardKind;

      if (cardKind === "TIT") {
        const titleText = rawLine.slice(firstTok.endColOffset).trim();
        if (titleText.length > 0) {
          program.title = titleText;
        }
        program.cards.push({ kind: "TIT", text: titleText, span: lineSpan });
      } else if (cardKind === "BAS") {
        const basisText = rawLine.slice(firstTok.endColOffset).trim();
        program.basis = basisText;
        program.cards.push({ kind: "BAS", text: basisText, span: lineSpan });
      } else {
        const values: number[] = [];
        let hasBadArg = false;
        for (let tIdx = 1; tIdx < tokens.length; tIdx++) {
          const argTok = tokens[tIdx]!;
          if (!SIGNED_NUMBER_RE.test(argTok.text)) {
            const argSpan = makeSpan(
              offset + argTok.startColOffset,
              offset + argTok.endColOffset,
              lineNum,
              argTok.startColOffset + 1,
              lineNum,
              argTok.endColOffset + 1,
            );
            pushSyntaxError(`expected numeric field on ${cardKind} card, found '${argTok.text}'`, argSpan);
            hasBadArg = true;
            break;
          }
          values.push(parseNumberLiteral(argTok.text));
        }

        if (!hasBadArg) {
          if (cardKind === "IRP") {
            const irp: OrigenIrpCard = {
              kind: "IRP",
              time: values[0] ?? 0,
              powerOrFlux: values[1] ?? 0,
              inVector: values[2] ?? 1,
              outVector: values[3] ?? 2,
              timeUnit: values[4] ?? 4,
              option: values[5] ?? 0,
              values,
              span: lineSpan,
            };
            program.cards.push(irp);
            program.irradiationSteps.push(irp);
          } else if (cardKind === "DEC") {
            const dec: OrigenDecCard = {
              kind: "DEC",
              time: values[0] ?? 0,
              inVector: values[1] ?? 1,
              outVector: values[2] ?? 2,
              timeUnit: values[3] ?? 4,
              option: values[4] ?? 0,
              values,
              span: lineSpan,
            };
            program.cards.push(dec);
            program.decaySteps.push(dec);
          } else {
            if (cardKind === "END") program.hasEnd = true;
            if (cardKind === "OUT") program.hasOut = true;
            program.cards.push({ kind: cardKind, values, span: lineSpan });
          }
        }
      }

      offset += lineLenWithNewline;
      lineNum++;
      continue;
    }

    if (SIGNED_NUMBER_RE.test(firstTok.text)) {
      const zaiVal = parseNumberLiteral(firstTok.text);

      // ORIGEN2 allows single `0` or `-1` terminator lines after nuclide input vectors.
      if (tokens.length === 1 && (zaiVal === 0 || zaiVal === -1)) {
        offset += lineLenWithNewline;
        lineNum++;
        continue;
      }

      if (tokens.length < 2) {
        pushSyntaxError(`nuclide card '${firstTok.text}' is missing mass/concentration value`, lineSpan);
        offset += lineLenWithNewline;
        lineNum++;
        continue;
      }

      const numericArgs: number[] = [];
      let badToken: LineToken | undefined;
      for (let tIdx = 1; tIdx < tokens.length; tIdx++) {
        const argTok = tokens[tIdx]!;
        if (!SIGNED_NUMBER_RE.test(argTok.text)) {
          badToken = argTok;
          break;
        }
        numericArgs.push(parseNumberLiteral(argTok.text));
      }

      if (badToken) {
        const argSpan = makeSpan(
          offset + badToken.startColOffset,
          offset + badToken.endColOffset,
          lineNum,
          badToken.startColOffset + 1,
          lineNum,
          badToken.endColOffset + 1,
        );
        pushSyntaxError(`expected numeric value on nuclide card, found '${badToken.text}'`, argSpan);
        offset += lineLenWithNewline;
        lineNum++;
        continue;
      }

      const zaiSpan = makeSpan(
        offset + firstTok.startColOffset,
        offset + firstTok.endColOffset,
        lineNum,
        firstTok.startColOffset + 1,
        lineNum,
        firstTok.endColOffset + 1,
      );
      const amount = numericArgs[0] ?? 0;
      const decoded = decodeZai(zaiVal);

      const nuclideDecl: OrigenNuclideDecl = {
        zai: zaiVal,
        zaiText: firstTok.text,
        name: decoded.name,
        symbol: decoded.symbol,
        z: decoded.z,
        a: decoded.a,
        m: decoded.m,
        amount,
        extraValues: numericArgs.slice(1),
        span: lineSpan,
        zaiSpan,
      };
      program.nuclides.push(nuclideDecl);

      program.equations.push({
        nuclideSymbol: decoded.symbol,
        zai: zaiVal,
        halfLifeDays: decoded.halfLifeDays,
        decayConstant: decoded.decayConstant,
        initialAmount: amount,
        span: lineSpan,
      });

      offset += lineLenWithNewline;
      lineNum++;
      continue;
    }

    pushSyntaxError(`unrecognized ORIGEN deck card '${firstTok.text}'`, lineSpan);
    offset += lineLenWithNewline;
    lineNum++;
  }

  return program;
}
