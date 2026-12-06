// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for Optical Lens Prescription formats:
 * Zemax (`.zmx`, `.len`) and CODE V (`.seq`).
 */

import { ZemaxErrorCode } from "../errors.js";
import type {
  ZemaxEquation,
  ZemaxFormat,
  ZemaxParameterDecl,
  ZemaxParseDiagnostic,
  ZemaxProgram,
  ZemaxSpan,
  ZemaxStatement,
  ZemaxStatementKind,
  ZemaxSurface,
  ZemaxWavelength,
} from "../types.js";

/**
 * Standard d-line (587.56 nm) refractive indices for common Schott, Ohara, Corning,
 * and infrared optical materials used in 1970s–1990s Zemax/CODE V catalogs.
 */
export const GLASS_REFRACTIVE_INDEX: ReadonlyMap<string, number> = new Map<string, number>([
  ["AIR", 1.0],
  ["VACUUM", 1.0],
  ["N-BK7", 1.5168],
  ["BK7", 1.5168],
  ["BK7_SCHOTT", 1.5168],
  ["UBK7", 1.5168],
  ["SF2", 1.64769],
  ["SF2_SCHOTT", 1.64769],
  ["N-SF2", 1.64769],
  ["SF5", 1.6727],
  ["SF5_SCHOTT", 1.6727],
  ["SF6", 1.80518],
  ["N-SF6", 1.80518],
  ["SF10", 1.72825],
  ["SF11", 1.78472],
  ["N-SF11", 1.78472],
  ["F2", 1.62004],
  ["F2_SCHOTT", 1.62004],
  ["N-F2", 1.62004],
  ["SK16", 1.62041],
  ["N-SK16", 1.62041],
  ["LAK9", 1.691],
  ["N-LAK22", 1.65113],
  ["LAK22", 1.65113],
  ["LAFN21", 1.788],
  ["SILICA", 1.45846],
  ["FUSED_SILICA", 1.45846],
  ["SIO2", 1.45846],
  ["CAF2", 1.43384],
  ["BAF10", 1.67003],
  ["N-BAF10", 1.67003],
  ["FK51", 1.48656],
  ["N-FK51A", 1.48656],
  ["ZNSE", 2.625],
  ["GE", 4.003],
  ["SI", 3.422],
]);

export interface GlassLookupResult {
  n: number;
  isMirror: boolean;
  known: boolean;
}

/**
 * Resolves an optical glass name to its d-line refractive index and mirror flag.
 */
export function lookupGlassRefractiveIndex(glassName?: string): GlassLookupResult {
  if (!glassName) {
    return { n: 1.0, isMirror: false, known: true };
  }
  const normalized = glassName.trim().toUpperCase();
  if (!normalized || normalized === "AIR" || normalized === "0") {
    return { n: 1.0, isMirror: false, known: true };
  }
  if (normalized === "MIRROR" || normalized === "REFL") {
    return { n: 1.0, isMirror: true, known: true };
  }
  const exact = GLASS_REFRACTIVE_INDEX.get(normalized);
  if (exact !== undefined) {
    return { n: exact, isMirror: false, known: true };
  }
  // Handle CODE V catalog suffix variants such as `BK7_SCHOTT` or `N-BK7_SCHOTT`
  const baseName = normalized.split("_")[0] ?? normalized;
  const baseMatch = GLASS_REFRACTIVE_INDEX.get(baseName);
  if (baseMatch !== undefined) {
    return { n: baseMatch, isMirror: false, known: true };
  }
  return { n: 1.5, isMirror: false, known: false };
}

function makeSpan(startOffset: number, endOffset: number, line: number, col: number): ZemaxSpan {
  return {
    startOffset,
    endOffset: Math.max(startOffset + 1, endOffset),
    line,
    col,
  };
}

function stripCommentOutsideQuotes(lineText: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "!" && !inSingle && !inDouble) {
      return lineText.slice(0, i);
    }
  }
  return lineText;
}

function splitSemicolonCommands(text: string): Array<{ text: string; relOffset: number }> {
  const parts: Array<{ text: string; relOffset: number }> = [];
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      parts.push({ text: text.slice(start, i), relOffset: start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), relOffset: start });
  return parts;
}

function tokenizeCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    while (i < n && /\s/.test(cmd[i] ?? "")) i++;
    if (i >= n) break;
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < n && cmd[j] !== quote) j++;
      if (j < n) j++;
      tokens.push(cmd.slice(i, j));
      i = j;
    } else {
      let j = i;
      while (j < n && !/\s/.test(cmd[j] ?? "")) j++;
      tokens.push(cmd.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

function unquote(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

function parseFiniteNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().replace(/[dD]/g, "e");
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) {
    return null;
  }
  const val = Number(normalized);
  return Number.isFinite(val) ? val : null;
}

function isInfinityToken(raw: string | undefined): boolean {
  if (!raw) return false;
  const u = raw.trim().toUpperCase();
  return u === "INFINITY" || u === "INF";
}

function mapStatementKind(keyword: string): ZemaxStatementKind {
  switch (keyword) {
    case "VERS":
    case "NAME":
    case "TITLE":
    case "UNIT":
    case "ENPD":
    case "WAVM":
    case "WL":
    case "LEN":
    case "SURF":
    case "TYPE":
    case "CURV":
    case "RDY":
    case "DISZ":
    case "THI":
    case "GLAS":
    case "GLA":
    case "DIAM":
    case "CONI":
    case "STOP":
    case "GO":
      return keyword;
    case "TIT":
      return "TITLE";
    case "DIM":
      return "UNIT";
    case "EPD":
      return "ENPD";
    case "S":
    case "SUR":
    case "SO":
    case "SI":
      return "SURF";
    case "CIR":
      return "DIAM";
    case "K":
    case "CON":
      return "CONI";
    case "STO":
      return "STOP";
    default:
      return "DIRECTIVE";
  }
}

/**
 * Parses a Zemax (`.zmx`, `.len`) or CODE V (`.seq`) lens prescription into a {@link ZemaxProgram}.
 */
export function parseZemax(text: string, uri: string = "lens.zmx"): ZemaxProgram {
  const wavelengths: ZemaxWavelength[] = [];
  const surfaces: ZemaxSurface[] = [];
  const parameters: ZemaxParameterDecl[] = [];
  const statements: ZemaxStatement[] = [];
  const equations: ZemaxEquation[] = [];
  const parseDiagnostics: ZemaxParseDiagnostic[] = [];

  let format: ZemaxFormat = uri.toLowerCase().endsWith(".seq") ? "codev" : "zemax";
  let title = uri.split(/[\\/]/).pop() ?? "Optical Prescription";
  let titleSpan: ZemaxSpan = makeSpan(0, Math.min(text.length, 1), 1, 1);
  let version: string | undefined;
  let unit: string | undefined;
  let enpd: number | undefined;
  let enpdSpan: ZemaxSpan | undefined;
  let hasGo = false;
  let currentSurface: ZemaxSurface | null = null;
  let nextAutoSurfaceIndex = 0;

  const lines = text.split(/\r?\n/);
  let lineOffset = 0;

  // Compute exact line start offsets for CRLF/LF preservation
  const lineOffsets: number[] = [];
  {
    let pos = 0;
    for (let i = 0; i < lines.length; i++) {
      lineOffsets.push(pos);
      const lineLen = lines[i]?.length ?? 0;
      pos += lineLen;
      if (text[pos] === "\r") pos++;
      if (text[pos] === "\n") pos++;
    }
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx] ?? "";
    lineOffset = lineOffsets[lineIdx] ?? 0;
    const lineNum = lineIdx + 1;
    const codePortion = stripCommentOutsideQuotes(rawLine);
    if (!codePortion.trim()) continue;

    const commands = splitSemicolonCommands(codePortion);
    for (const cmdPart of commands) {
      const trimmed = cmdPart.text.trim();
      if (!trimmed) continue;

      const leadingWs = cmdPart.text.search(/\S/);
      const startCol = cmdPart.relOffset + (leadingWs >= 0 ? leadingWs : 0) + 1;
      const startOffset = lineOffset + startCol - 1;
      const endOffset = startOffset + trimmed.length;
      const span = makeSpan(startOffset, endOffset, lineNum, startCol);

      const tokens = tokenizeCommand(trimmed);
      const kwRaw = tokens[0];
      if (!kwRaw) continue;
      const kw = kwRaw.toUpperCase();

      statements.push({
        kind: mapStatementKind(kw),
        keyword: kw,
        raw: trimmed,
        span,
      });

      const requireCurrentSurface = (): ZemaxSurface | null => {
        if (!currentSurface) {
          parseDiagnostics.push({
            code: ZemaxErrorCode.SURFACE_OUT_OF_CONTEXT.id,
            message: ZemaxErrorCode.SURFACE_OUT_OF_CONTEXT.message(kw),
            span,
            severity: ZemaxErrorCode.SURFACE_OUT_OF_CONTEXT.severity,
          });
          return null;
        }
        return currentSurface;
      };

      switch (kw) {
        case "VERS": {
          format = "zemax";
          const verTok = tokens[1];
          if (verTok) {
            version = tokens.slice(1).join(" ");
            const verNum = parseFiniteNumber(verTok);
            if (verNum !== null) {
              parameters.push({ name: "VERS", value: verNum, kind: "version", span });
            }
          }
          break;
        }

        case "NAME": {
          format = "zemax";
          const nameBody = trimmed.slice(kwRaw.length).trim();
          if (nameBody) {
            title = unquote(nameBody);
            titleSpan = span;
          }
          break;
        }

        case "TITLE":
        case "TIT": {
          format = "codev";
          const titleBody = trimmed.slice(kwRaw.length).trim();
          if (titleBody) {
            if (
              (titleBody.startsWith("'") && !titleBody.endsWith("'")) ||
              (titleBody.startsWith('"') && !titleBody.endsWith('"'))
            ) {
              parseDiagnostics.push({
                code: ZemaxErrorCode.SYNTAX_ERROR.id,
                message: ZemaxErrorCode.SYNTAX_ERROR.message("unterminated string literal in TITLE"),
                span,
                severity: ZemaxErrorCode.SYNTAX_ERROR.severity,
              });
            }
            title = unquote(titleBody);
            titleSpan = span;
          }
          break;
        }

        case "LEN": {
          format = "codev";
          break;
        }

        case "UNIT":
        case "DIM": {
          if (kw === "UNIT") format = "zemax";
          else format = "codev";
          const unitArg = tokens[1];
          if (unitArg) {
            unit = tokens.slice(1).join(" ");
          }
          break;
        }

        case "ENPD":
        case "EPD": {
          format = kw === "ENPD" ? "zemax" : "codev";
          const val = parseFiniteNumber(tokens[1]);
          if (val === null) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[1] ?? "missing value"),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
          } else {
            enpd = val;
            enpdSpan = span;
            parameters.push({ name: kw, value: val, unit: "mm", kind: "aperture", span });
          }
          break;
        }

        case "WAVM": {
          format = "zemax";
          const idxNum = parseFiniteNumber(tokens[1]);
          const wlNum = parseFiniteNumber(tokens[2]);
          const weightNum = tokens[3] !== undefined ? parseFiniteNumber(tokens[3]) : 1.0;
          if (idxNum === null || wlNum === null || weightNum === null) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, trimmed),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
          } else {
            const idx = Math.trunc(idxNum);
            wavelengths.push({
              index: idx,
              wavelengthUm: wlNum,
              rawValue: wlNum,
              unit: "um",
              weight: weightNum,
              span,
            });
            parameters.push({
              name: `WAVM_${idx}`,
              value: wlNum,
              unit: "um",
              kind: "wavelength",
              span,
            });
          }
          break;
        }

        case "WL": {
          format = "codev";
          if (tokens.length < 2) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, "missing wavelength value"),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
            break;
          }
          for (let k = 1; k < tokens.length; k++) {
            const rawVal = parseFiniteNumber(tokens[k]);
            if (rawVal === null) {
              parseDiagnostics.push({
                code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
                message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[k] ?? "invalid number"),
                span,
                severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
              });
            } else {
              // CODE V WL specifies wavelengths in nanometers (e.g., 587.6 nm -> 0.5876 um)
              const isNm = rawVal > 10.0;
              const wlUm = isNm ? rawVal / 1000.0 : rawVal;
              const idx = wavelengths.length + 1;
              wavelengths.push({
                index: idx,
                wavelengthUm: wlUm,
                rawValue: rawVal,
                unit: isNm ? "nm" : "um",
                weight: 1.0,
                span,
              });
              parameters.push({
                name: `WL_${idx}`,
                value: wlUm,
                unit: "um",
                kind: "wavelength",
                span,
              });
            }
          }
          break;
        }

        case "SURF":
        case "S":
        case "SUR":
        case "SO":
        case "SI": {
          format = kw === "SURF" ? "zemax" : "codev";
          let idx: number | null = null;
          if (kw === "SO") {
            idx = 0;
          } else if (kw === "SI") {
            idx = nextAutoSurfaceIndex;
          } else if (tokens[1] !== undefined) {
            const parsedIdx = parseFiniteNumber(tokens[1]);
            if (parsedIdx === null) {
              parseDiagnostics.push({
                code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
                message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[1]),
                span,
                severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
              });
            } else {
              idx = Math.trunc(parsedIdx);
            }
          } else {
            idx = nextAutoSurfaceIndex;
          }

          if (idx !== null) {
            nextAutoSurfaceIndex = idx + 1;
            const label = idx === 0 ? "OBJ" : `S${idx}`;
            const surf: ZemaxSurface = {
              index: idx,
              label,
              surfaceType: "STANDARD",
              curvature: 0.0,
              radius: null,
              thickness: 0.0,
              isInfiniteThickness: false,
              isStop: false,
              span,
            };
            surfaces.push(surf);
            currentSurface = surf;
          }
          break;
        }

        case "TYPE": {
          const surf = requireCurrentSurface();
          if (surf && tokens[1]) {
            surf.surfaceType = tokens[1].toUpperCase();
          }
          break;
        }

        case "CURV":
        case "CUY": {
          const surf = requireCurrentSurface();
          const curv = parseFiniteNumber(tokens[1]);
          if (curv === null) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[1] ?? "missing curvature"),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
          } else if (surf) {
            surf.curvature = curv;
            surf.radius = curv === 0 ? null : 1.0 / curv;
            surf.curvSpan = span;
            parameters.push({
              name: `S${surf.index}_curv`,
              value: curv,
              unit: "1/mm",
              kind: "surface_curv",
              span,
            });
          }
          break;
        }

        case "RDY": {
          format = "codev";
          const surf = requireCurrentSurface();
          const tok = tokens[1];
          if (isInfinityToken(tok)) {
            if (surf) {
              surf.curvature = 0.0;
              surf.radius = null;
              surf.curvSpan = span;
              parameters.push({
                name: `S${surf.index}_curv`,
                value: 0.0,
                unit: "1/mm",
                kind: "surface_curv",
                span,
              });
            }
          } else {
            const rdy = parseFiniteNumber(tok);
            if (rdy === null) {
              parseDiagnostics.push({
                code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
                message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tok ?? "missing radius"),
                span,
                severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
              });
            } else if (surf) {
              surf.radius = rdy === 0 ? null : rdy;
              surf.curvature = rdy === 0 ? 0.0 : 1.0 / rdy;
              surf.curvSpan = span;
              parameters.push({
                name: `S${surf.index}_curv`,
                value: surf.curvature,
                unit: "1/mm",
                kind: "surface_curv",
                span,
              });
            }
          }
          break;
        }

        case "DISZ":
        case "THI": {
          const surf = requireCurrentSurface();
          const tok = tokens[1];
          if (isInfinityToken(tok)) {
            if (surf) {
              surf.thickness = Infinity;
              surf.isInfiniteThickness = true;
              surf.thickSpan = span;
            }
          } else {
            const thick = parseFiniteNumber(tok);
            if (thick === null) {
              parseDiagnostics.push({
                code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
                message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tok ?? "missing thickness"),
                span,
                severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
              });
            } else if (surf) {
              surf.thickness = thick;
              surf.isInfiniteThickness = false;
              surf.thickSpan = span;
              parameters.push({
                name: `S${surf.index}_thick`,
                value: thick,
                unit: "mm",
                kind: "surface_thick",
                span,
              });
            }
          }
          break;
        }

        case "GLAS":
        case "GLA": {
          const surf = requireCurrentSurface();
          const glassName = tokens[1];
          if (surf && glassName) {
            surf.glass = glassName;
            surf.glassSpan = span;
          }
          break;
        }

        case "DIAM":
        case "CIR": {
          const surf = requireCurrentSurface();
          const diam = parseFiniteNumber(tokens[1]);
          if (diam === null) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[1] ?? "missing diameter"),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
          } else if (surf) {
            surf.semiDiameter = diam;
            surf.diamSpan = span;
            parameters.push({
              name: `S${surf.index}_diam`,
              value: diam,
              unit: "mm",
              kind: "surface_diam",
              span,
            });
          }
          break;
        }

        case "CONI":
        case "K":
        case "CON": {
          const surf = requireCurrentSurface();
          const conic = parseFiniteNumber(tokens[1]);
          if (conic === null) {
            parseDiagnostics.push({
              code: ZemaxErrorCode.INVALID_NUMERIC_DATA.id,
              message: ZemaxErrorCode.INVALID_NUMERIC_DATA.message(kw, tokens[1] ?? "missing conic constant"),
              span,
              severity: ZemaxErrorCode.INVALID_NUMERIC_DATA.severity,
            });
          } else if (surf) {
            surf.conic = conic;
            surf.coniSpan = span;
            parameters.push({
              name: `S${surf.index}_conic`,
              value: conic,
              kind: "surface_conic",
              span,
            });
          }
          break;
        }

        case "STOP":
        case "STO": {
          const surf = requireCurrentSurface();
          if (surf) {
            surf.isStop = true;
          }
          break;
        }

        case "GO": {
          format = "codev";
          hasGo = true;
          break;
        }

        default:
          break;
      }
    }
  }

  // Record paraxial equations summary
  for (const surf of surfaces) {
    if (surf.index === 0 && surf.isInfiniteThickness && surf.curvature === 0) continue;
    equations.push({
      lhs: `S${surf.index}_power`,
      rhsDescription: `(S${surf.index}_n - n_prev) * S${surf.index}_curv`,
      kind: "surface_power",
      span: surf.span,
    });
  }
  if (surfaces.length > 0) {
    const firstSpan = surfaces[0]!.span;
    equations.push(
      { lhs: "total_power", rhsDescription: "sum(S_i_power)", kind: "total_power", span: firstSpan },
      { lhs: "focal_length", rhsDescription: "1.0 / total_power", kind: "focal_length", span: firstSpan },
      { lhs: "f_number", rhsDescription: "focal_length / ENPD", kind: "f_number", span: firstSpan },
      { lhs: "airy_radius", rhsDescription: "1.22 * wavelength_um * f_number", kind: "airy_radius", span: firstSpan },
    );
  }

  return {
    uri,
    format,
    title,
    titleSpan,
    version,
    unit,
    enpd,
    enpdSpan,
    wavelengths,
    surfaces,
    hasGo,
    parameters,
    statements,
    equations,
    parseDiagnostics,
  };
}
