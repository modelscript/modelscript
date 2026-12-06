// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom HP-GL / HP-GL/2 (1977) Parser and Kinematic Analyzer.
 *
 * Parses two-letter HP-GL / HP-GL/2 plotter mnemonics, numeric and label
 * arguments, and simulates pen state, travel distances, and coordinate extents.
 */

import { HpglErrorCode } from "../errors.js";
import type {
  HpglBounds,
  HpglCommand,
  HpglCommandCategory,
  HpglDiagnosticItem,
  HpglInputWindow,
  HpglPoint,
  HpglProgram,
  HpglScalingWindow,
  HpglSegment,
  HpglSpan,
} from "../types.js";

export interface HpglCommandDoc {
  mnemonic: string;
  title: string;
  syntax: string;
  category: HpglCommandCategory;
  description: string;
}

const COMMAND_DOCS_LIST: readonly HpglCommandDoc[] = [
  {
    mnemonic: "IN",
    title: "Initialize",
    syntax: "IN;",
    category: "initialization",
    description: "Resets all plotter parameters, scaling, and pen state to power-up defaults.",
  },
  {
    mnemonic: "DF",
    title: "Default",
    syntax: "DF;",
    category: "initialization",
    description: "Returns plotter settings to default conditions without altering P1/P2.",
  },
  {
    mnemonic: "PG",
    title: "Page Advance",
    syntax: "PG [n];",
    category: "initialization",
    description: "Advances media to the next page (ejects plotted sheet).",
  },
  {
    mnemonic: "SP",
    title: "Select Pen",
    syntax: "SP [pen];",
    category: "pen-control",
    description: "Selects a pen from the carousel (SP0 parks the current pen).",
  },
  {
    mnemonic: "VS",
    title: "Velocity Select",
    syntax: "VS [speed [, pen]];",
    category: "pen-control",
    description: "Sets pen carriage velocity in cm/s (1 to 127 cm/s depending on plotter).",
  },
  {
    mnemonic: "PW",
    title: "Pen Width",
    syntax: "PW [width [, pen]];",
    category: "pen-control",
    description: "Sets HP-GL/2 logical pen line width in millimeters or relative units.",
  },
  {
    mnemonic: "PU",
    title: "Pen Up",
    syntax: "PU [x1,y1 [,x2,y2 ...]];",
    category: "motion",
    description: "Lifts the pen and optionally moves through one or more (X, Y) coordinate pairs.",
  },
  {
    mnemonic: "PD",
    title: "Pen Down",
    syntax: "PD [x1,y1 [,x2,y2 ...]];",
    category: "motion",
    description: "Lowers the pen and draws straight vector segments through (X, Y) coordinate pairs.",
  },
  {
    mnemonic: "PA",
    title: "Plot Absolute",
    syntax: "PA [x1,y1 [,x2,y2 ...]];",
    category: "motion",
    description: "Switches to absolute coordinate mode and optionally moves using current pen state.",
  },
  {
    mnemonic: "PR",
    title: "Plot Relative",
    syntax: "PR [dx1,dy1 [,dx2,dy2 ...]];",
    category: "motion",
    description: "Switches to relative (incremental) coordinate mode and optionally moves.",
  },
  {
    mnemonic: "CI",
    title: "Circle",
    syntax: "CI radius [, chordAngle];",
    category: "geometry",
    description: "Draws a circle of given radius centered at the current pen position.",
  },
  {
    mnemonic: "AA",
    title: "Arc Absolute",
    syntax: "AA xCenter, yCenter, sweepAngle [, chordAngle];",
    category: "geometry",
    description: "Draws a circular arc around absolute center (xCenter, yCenter) by sweepAngle degrees.",
  },
  {
    mnemonic: "AR",
    title: "Arc Relative",
    syntax: "AR dxCenter, dyCenter, sweepAngle [, chordAngle];",
    category: "geometry",
    description: "Draws a circular arc around relative center offset (dxCenter, dyCenter).",
  },
  {
    mnemonic: "EA",
    title: "Edge Rectangle Absolute",
    syntax: "EA x, y;",
    category: "geometry",
    description: "Outlines an axis-aligned rectangle from current pen position to absolute (x, y).",
  },
  {
    mnemonic: "ER",
    title: "Edge Rectangle Relative",
    syntax: "ER dx, dy;",
    category: "geometry",
    description: "Outlines an axis-aligned rectangle from current pen position by relative (dx, dy).",
  },
  {
    mnemonic: "RA",
    title: "Fill Rectangle Absolute",
    syntax: "RA x, y;",
    category: "geometry",
    description: "Fills an axis-aligned rectangle from current pen position to absolute (x, y).",
  },
  {
    mnemonic: "RR",
    title: "Fill Rectangle Relative",
    syntax: "RR dx, dy;",
    category: "geometry",
    description: "Fills an axis-aligned rectangle from current pen position by relative (dx, dy).",
  },
  {
    mnemonic: "EP",
    title: "Edge Polygon",
    syntax: "EP;",
    category: "geometry",
    description: "Outlines the polygon stored in the HP-GL/2 polygon buffer.",
  },
  {
    mnemonic: "FP",
    title: "Fill Polygon",
    syntax: "FP;",
    category: "geometry",
    description: "Fills the polygon stored in the HP-GL/2 polygon buffer.",
  },
  {
    mnemonic: "FT",
    title: "Fill Type",
    syntax: "FT [type [, spacing [, angle]]];",
    category: "geometry",
    description: "Selects hatching/fill pattern for polygon and rectangle fills.",
  },
  {
    mnemonic: "PM",
    title: "Polygon Mode",
    syntax: "PM [opcode];",
    category: "geometry",
    description: "Enters, closes, or exits HP-GL/2 polygon buffer definition mode.",
  },
  {
    mnemonic: "PT",
    title: "Pen Thickness",
    syntax: "PT [thickness];",
    category: "pen-control",
    description: "Specifies pen tip thickness in millimeters for solid area fill spacing.",
  },
  {
    mnemonic: "LB",
    title: "Label",
    syntax: "LB text;",
    category: "text",
    description: "Plots ASCII text starting at the current pen position until the label terminator.",
  },
  {
    mnemonic: "DT",
    title: "Define Label Terminator",
    syntax: "DT [terminator [, mode]];",
    category: "text",
    description: "Sets the terminator character for subsequent LB label commands.",
  },
  {
    mnemonic: "SI",
    title: "Absolute Character Size",
    syntax: "SI [widthCm, heightCm];",
    category: "text",
    description: "Sets absolute character cell width and height in centimeters.",
  },
  {
    mnemonic: "SR",
    title: "Relative Character Size",
    syntax: "SR [widthPct, heightPct];",
    category: "text",
    description: "Sets character size as percentages of the P1-P2 plotting area.",
  },
  {
    mnemonic: "SL",
    title: "Character Slant",
    syntax: "SL [tanAngle];",
    category: "text",
    description: "Sets character italic slant tangent angle.",
  },
  {
    mnemonic: "DI",
    title: "Absolute Direction",
    syntax: "DI [run, rise];",
    category: "text",
    description: "Sets absolute label baseline direction vector (run, rise).",
  },
  {
    mnemonic: "DR",
    title: "Relative Direction",
    syntax: "DR [run, rise];",
    category: "text",
    description: "Sets label direction relative to the P1-P2 window.",
  },
  {
    mnemonic: "LO",
    title: "Label Origin",
    syntax: "LO [position];",
    category: "text",
    description: "Sets label alignment anchor relative to the current pen position.",
  },
  {
    mnemonic: "CS",
    title: "Standard Character Set",
    syntax: "CS [set];",
    category: "text",
    description: "Selects the standard character set ID for LB text.",
  },
  {
    mnemonic: "CA",
    title: "Alternate Character Set",
    syntax: "CA [set];",
    category: "text",
    description: "Selects the alternate character set ID.",
  },
  {
    mnemonic: "SA",
    title: "Select Alternate Set",
    syntax: "SA;",
    category: "text",
    description: "Switches active font to the alternate character set.",
  },
  {
    mnemonic: "SS",
    title: "Select Standard Set",
    syntax: "SS;",
    category: "text",
    description: "Switches active font to the standard character set.",
  },
  {
    mnemonic: "IP",
    title: "Input P1 and P2",
    syntax: "IP [p1x, p1y, p2x, p2y];",
    category: "scaling",
    description: "Establishes physical scaling reference points P1 and P2 in plotter units.",
  },
  {
    mnemonic: "IW",
    title: "Input Window",
    syntax: "IW [xMin, yMin, xMax, yMax];",
    category: "scaling",
    description: "Sets the hard-clip rectangular plotting window.",
  },
  {
    mnemonic: "SC",
    title: "Scale",
    syntax: "SC [xMin, xMax, yMin, yMax [, type]];",
    category: "scaling",
    description: "Maps user-unit coordinates (xMin..xMax, yMin..yMax) onto the P1-P2 window.",
  },
  {
    mnemonic: "RO",
    title: "Rotate Coordinate System",
    syntax: "RO [angle];",
    category: "scaling",
    description: "Rotates the plotter coordinate system by 0, 90, 180, or 270 degrees.",
  },
  {
    mnemonic: "LT",
    title: "Line Type",
    syntax: "LT [pattern [, length [, mode]]];",
    category: "plotter-config",
    description: "Selects solid, dashed, or dotted line style and pattern repeat length.",
  },
  {
    mnemonic: "LA",
    title: "Line Attributes",
    syntax: "LA [kind, value ...];",
    category: "plotter-config",
    description: "Configures HP-GL/2 line cap, line join, and miter limit attributes.",
  },
  {
    mnemonic: "SM",
    title: "Symbol Mode",
    syntax: "SM [char];",
    category: "text",
    description: "Plots a marker symbol at every subsequent plotted point.",
  },
  {
    mnemonic: "CO",
    title: "Comment",
    syntax: 'CO "text";',
    category: "comment",
    description: "Embeds an ignored human-readable comment string in an HP-GL/2 stream.",
  },
  {
    mnemonic: "WU",
    title: "Pen Width Unit Selection",
    syntax: "WU [mode];",
    category: "pen-control",
    description: "Selects metric (mm) or relative (%) units for PW pen width.",
  },
  {
    mnemonic: "TR",
    title: "Transparency Mode",
    syntax: "TR [mode];",
    category: "plotter-config",
    description: "Enables or disables white-area transparency in HP-GL/2.",
  },
  {
    mnemonic: "NP",
    title: "Number of Pens",
    syntax: "NP [count];",
    category: "pen-control",
    description: "Declares palette size (number of logical pens) in HP-GL/2.",
  },
  {
    mnemonic: "PC",
    title: "Pen Color Assignment",
    syntax: "PC pen [, r, g, b];",
    category: "pen-control",
    description: "Assigns RGB color components to a logical HP-GL/2 pen.",
  },
  {
    mnemonic: "CR",
    title: "Set Color Range",
    syntax: "CR [blackR, whiteR, blackG, whiteG, blackB, whiteB];",
    category: "pen-control",
    description: "Sets min/max color component ranges for PC commands.",
  },
  {
    mnemonic: "MC",
    title: "Merge Control",
    syntax: "MC [mode [, opcode]];",
    category: "plotter-config",
    description: "Controls pixel logical merge operations for HP-GL/2 raster devices.",
  },
  {
    mnemonic: "EC",
    title: "Enable Cutter",
    syntax: "EC [mode];",
    category: "plotter-config",
    description: "Engages or disengages media cutter on roll-feed plotters.",
  },
  {
    mnemonic: "AF",
    title: "Advance Full Page",
    syntax: "AF;",
    category: "initialization",
    description: "Advances roll media by one full page frame.",
  },
  {
    mnemonic: "AH",
    title: "Advance Half Page",
    syntax: "AH;",
    category: "initialization",
    description: "Advances roll media by one half page frame.",
  },
  {
    mnemonic: "PS",
    title: "Plot Size",
    syntax: "PS [length [, width]];",
    category: "plotter-config",
    description: "Sets explicit hard-clip plot size on roll-feed plotters.",
  },
  {
    mnemonic: "QL",
    title: "Quality Level",
    syntax: "QL [level];",
    category: "plotter-config",
    description: "Sets HP-GL/2 print quality mode.",
  },
  {
    mnemonic: "PE",
    title: "Polyline Encoded",
    syntax: "PE [encodedData];",
    category: "motion",
    description: "Compact base-64/base-32 encoded polyline sequence in HP-GL/2.",
  },
  {
    mnemonic: "BP",
    title: "Begin Plot",
    syntax: "BP [kind, value ...];",
    category: "initialization",
    description: "Signals the start of an HP-GL/2 plot with optional picture parameters.",
  },
  {
    mnemonic: "RP",
    title: "Replot",
    syntax: "RP [copies];",
    category: "initialization",
    description: "Replots buffered vector instructions a given number of times.",
  },
  {
    mnemonic: "OP",
    title: "Output P1 and P2",
    syntax: "OP;",
    category: "scaling",
    description: "Requests current P1 and P2 plotter-unit coordinates.",
  },
  {
    mnemonic: "OE",
    title: "Output Error",
    syntax: "OE;",
    category: "plotter-config",
    description: "Requests the plotter status error code.",
  },
  {
    mnemonic: "OS",
    title: "Output Status",
    syntax: "OS;",
    category: "plotter-config",
    description: "Requests the plotter status byte.",
  },
  {
    mnemonic: "OA",
    title: "Output Actual Position",
    syntax: "OA;",
    category: "motion",
    description: "Requests actual current pen position and up/down status.",
  },
  {
    mnemonic: "OC",
    title: "Output Commanded Position",
    syntax: "OC;",
    category: "motion",
    description: "Requests last commanded pen position in user units.",
  },
  {
    mnemonic: "OD",
    title: "Output Digitized Point",
    syntax: "OD;",
    category: "motion",
    description: "Requests digitized point coordinates.",
  },
  {
    mnemonic: "OW",
    title: "Output Window",
    syntax: "OW;",
    category: "scaling",
    description: "Requests current IW window coordinates.",
  },
  {
    mnemonic: "MT",
    title: "Media Type",
    syntax: "MT [type];",
    category: "plotter-config",
    description: "Sets plotter media type.",
  },
];

export const HPGL_COMMAND_DOCS: ReadonlyMap<string, HpglCommandDoc> = new Map(
  COMMAND_DOCS_LIST.map((doc) => [doc.mnemonic, doc]),
);

export const KNOWN_HPGL_COMMANDS: ReadonlySet<string> = new Set(COMMAND_DOCS_LIST.map((doc) => doc.mnemonic));

function buildLineOffsets(text: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function offsetToLineCol(offset: number, lineOffsets: number[]): { line: number; col: number } {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineOffsets[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineOffsets[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    col: offset - lineStart + 1,
  };
}

function makeSpan(startOffset: number, endOffset: number, lineOffsets: number[]): HpglSpan {
  const start = offsetToLineCol(startOffset, lineOffsets);
  const end = offsetToLineCol(Math.max(startOffset, endOffset), lineOffsets);
  return {
    startOffset,
    endOffset,
    line: start.line,
    col: start.col,
    endLine: end.line,
    endCol: end.col,
  };
}

function deriveProgramName(uri: string): string {
  const normalized = uri.replace(/\\/g, "/");
  const lastSegment = normalized.split("/").pop() ?? "program.hpgl";
  const dotIdx = lastSegment.lastIndexOf(".");
  return dotIdx > 0 ? lastSegment.slice(0, dotIdx) : lastSegment;
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function expandBounds(bounds: HpglBounds, x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (!bounds.hasGeometry) {
    bounds.minX = x;
    bounds.maxX = x;
    bounds.minY = y;
    bounds.maxY = y;
    bounds.hasGeometry = true;
  } else {
    if (x < bounds.minX) bounds.minX = x;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (y > bounds.maxY) bounds.maxY = y;
  }
}

/**
 * Parses an HP-GL / HP-GL/2 command stream into a structured `HpglProgram` IR
 * with exact source spans, kinematic segments, pen travel distances, and coordinate extents.
 */
export function parseHpgl(text: string, uri: string = "sample.hpgl"): HpglProgram {
  const lineOffsets = buildLineOffsets(text);
  const len = text.length;
  const commands: HpglCommand[] = [];
  const parseDiagnostics: HpglDiagnosticItem[] = [];

  let i = 0;
  while (i < len) {
    const ch = text[i] ?? "";

    // Skip whitespace and stray semicolons / ETX
    if (isWhitespace(ch) || ch === ";" || ch === "\x03") {
      i++;
      continue;
    }

    // Skip line comments (// or #)
    if ((ch === "/" && text[i + 1] === "/") || ch === "#") {
      while (i < len && text[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Skip HP-GL device-control ESC sequences (e.g. ESC.Y / ESC.( / ESC.I...)
    if (ch === "\x1b") {
      i++;
      if (i < len && text[i] === ".") {
        i++;
        while (i < len && text[i] !== ":" && text[i] !== ";" && text[i] !== "\n") {
          i++;
        }
        if (i < len && (text[i] === ":" || text[i] === ";")) {
          i++;
        }
      }
      continue;
    }

    // Expect a two-letter HP-GL command mnemonic
    if (isAsciiLetter(ch) && i + 1 < len && isAsciiLetter(text[i + 1] ?? "")) {
      const cmdStart = i;
      const rawMnemonic = text.slice(i, i + 2);
      const mnemonic = rawMnemonic.toUpperCase();
      i += 2;

      const doc = HPGL_COMMAND_DOCS.get(mnemonic);
      const category: HpglCommandCategory = doc ? doc.category : "unknown";
      const args: number[] = [];
      const rawArgs: string[] = [];
      let labelText: string | undefined;
      let hasTerminator = false;

      if (mnemonic === "LB") {
        const labelStart = i;
        while (i < len && text[i] !== "\x03" && text[i] !== ";" && text[i] !== "\r" && text[i] !== "\n") {
          i++;
        }
        labelText = text.slice(labelStart, i);
        if (i < len && (text[i] === "\x03" || text[i] === ";")) {
          hasTerminator = true;
          i++;
        }
      } else if (mnemonic === "CO") {
        while (i < len && isWhitespace(text[i] ?? "")) i++;
        if (i < len && text[i] === '"') {
          i++;
          const strStart = i;
          while (i < len && text[i] !== '"') {
            i++;
          }
          labelText = text.slice(strStart, i);
          if (i < len && text[i] === '"') i++;
          while (i < len && isWhitespace(text[i] ?? "")) i++;
          if (i < len && text[i] === ";") {
            hasTerminator = true;
            i++;
          }
        } else {
          const commentStart = i;
          while (i < len && text[i] !== ";" && text[i] !== "\n") i++;
          labelText = text.slice(commentStart, i).trim();
          if (i < len && text[i] === ";") {
            hasTerminator = true;
            i++;
          }
        }
      } else if (mnemonic === "DT") {
        const dtStart = i;
        while (i < len && text[i] !== ";" && text[i] !== "\r" && text[i] !== "\n") {
          i++;
        }
        const dtRaw = text.slice(dtStart, i).trim();
        if (dtRaw.length > 0) {
          rawArgs.push(dtRaw);
          labelText = dtRaw;
        }
        if (i < len && text[i] === ";") {
          hasTerminator = true;
          i++;
        }
      } else {
        while (i < len) {
          const cur = text[i] ?? "";
          if (cur === ";") {
            hasTerminator = true;
            i++;
            break;
          }
          if (isWhitespace(cur) || cur === ",") {
            i++;
            continue;
          }
          if (cur === "\x03" || cur === "\x1b") {
            break;
          }
          if (cur === "/" && text[i + 1] === "/") {
            break;
          }
          // Stop if a new 2-letter command mnemonic starts (not a longer invalid word like `abc`)
          if (
            isAsciiLetter(cur) &&
            i + 1 < len &&
            isAsciiLetter(text[i + 1] ?? "") &&
            (i + 2 >= len || !isAsciiLetter(text[i + 2] ?? ""))
          ) {
            break;
          }

          if (cur === '"') {
            const tokStart = i;
            i++;
            while (i < len && text[i] !== '"' && text[i] !== "\n") {
              i++;
            }
            if (i < len && text[i] === '"') {
              i++;
              rawArgs.push(text.slice(tokStart, i));
            } else {
              const span = makeSpan(tokStart, i, lineOffsets);
              parseDiagnostics.push({
                code: HpglErrorCode.SYNTAX_ERROR.code,
                id: HpglErrorCode.SYNTAX_ERROR.id,
                rule: HpglErrorCode.SYNTAX_ERROR.rule,
                message: HpglErrorCode.SYNTAX_ERROR.message("unterminated string argument"),
                span,
              });
            }
            continue;
          }

          if (cur === "+" || cur === "-" || cur === "." || isDigit(cur)) {
            const tokStart = i;
            if (cur === "+" || cur === "-") i++;
            let hasDigits = false;
            while (i < len && isDigit(text[i] ?? "")) {
              hasDigits = true;
              i++;
            }
            if (i < len && text[i] === ".") {
              i++;
              while (i < len && isDigit(text[i] ?? "")) {
                hasDigits = true;
                i++;
              }
            }
            // Reject trailing alpha characters attached to a number
            while (i < len && isAsciiLetter(text[i] ?? "")) {
              hasDigits = false;
              i++;
            }
            const rawNum = text.slice(tokStart, i);
            rawArgs.push(rawNum);
            const parsed = hasDigits ? Number(rawNum) : Number.NaN;
            if (Number.isFinite(parsed)) {
              args.push(parsed);
            } else {
              parseDiagnostics.push({
                code: HpglErrorCode.MALFORMED_ARGUMENT.code,
                id: HpglErrorCode.MALFORMED_ARGUMENT.id,
                rule: HpglErrorCode.MALFORMED_ARGUMENT.rule,
                message: HpglErrorCode.MALFORMED_ARGUMENT.message(mnemonic, rawNum),
                span: makeSpan(tokStart, i, lineOffsets),
              });
            }
            continue;
          }

          // Unexpected token inside argument list (e.g. invalid word or punctuation)
          const badStart = i;
          while (i < len && !isWhitespace(text[i] ?? "") && text[i] !== "," && text[i] !== ";") {
            i++;
          }
          const badTok = text.slice(badStart, i);
          rawArgs.push(badTok);
          parseDiagnostics.push({
            code: HpglErrorCode.MALFORMED_ARGUMENT.code,
            id: HpglErrorCode.MALFORMED_ARGUMENT.id,
            rule: HpglErrorCode.MALFORMED_ARGUMENT.rule,
            message: HpglErrorCode.MALFORMED_ARGUMENT.message(mnemonic, badTok),
            span: makeSpan(badStart, i, lineOffsets),
          });
        }
      }

      commands.push({
        mnemonic,
        rawMnemonic,
        category,
        args,
        rawArgs,
        labelText,
        hasTerminator,
        span: makeSpan(cmdStart, i, lineOffsets),
      });
      continue;
    }

    // Unexpected stray character(s) outside any command
    const strayStart = i;
    while (
      i < len &&
      !isWhitespace(text[i] ?? "") &&
      text[i] !== ";" &&
      !(isAsciiLetter(text[i] ?? "") && i + 1 < len && isAsciiLetter(text[i + 1] ?? ""))
    ) {
      i++;
    }
    const strayText = text.slice(strayStart, i);
    parseDiagnostics.push({
      code: HpglErrorCode.SYNTAX_ERROR.code,
      id: HpglErrorCode.SYNTAX_ERROR.id,
      rule: HpglErrorCode.SYNTAX_ERROR.rule,
      message: HpglErrorCode.SYNTAX_ERROR.message(`unexpected token '${strayText}'`),
      span: makeSpan(strayStart, i, lineOffsets),
    });
  }

  // Kinematic & geometric evaluation across commands
  let penDown = false;
  let absoluteMode = true;
  let penNumber = 0;
  let pos: HpglPoint = { x: 0, y: 0 };
  let penUpDistance = 0;
  let penDownDistance = 0;
  let penSelectCount = 0;
  let circleCount = 0;
  let arcCount = 0;
  let labelCount = 0;
  let hasInitialize = false;
  let hasPageAdvance = false;
  let scaling: HpglScalingWindow | undefined;
  let inputWindow: HpglInputWindow | undefined;
  let velocity: number | undefined;
  const pensSet = new Set<number>();
  const segments: HpglSegment[] = [];
  const bounds: HpglBounds = {
    minX: 0,
    maxX: 0,
    minY: 0,
    maxY: 0,
    hasGeometry: false,
  };

  for (const cmd of commands) {
    switch (cmd.mnemonic) {
      case "IN": {
        hasInitialize = true;
        penDown = false;
        absoluteMode = true;
        pos = { x: 0, y: 0 };
        break;
      }
      case "DF": {
        penDown = false;
        absoluteMode = true;
        break;
      }
      case "PG":
      case "AF":
      case "AH": {
        hasPageAdvance = true;
        break;
      }
      case "SP": {
        penSelectCount++;
        penNumber = cmd.args[0] ?? 0;
        if (penNumber > 0) {
          pensSet.add(penNumber);
        }
        break;
      }
      case "VS": {
        if (cmd.args[0] !== undefined) {
          velocity = cmd.args[0];
        }
        break;
      }
      case "IP": {
        if (cmd.args.length >= 4) {
          inputWindow = {
            p1x: cmd.args[0]!,
            p1y: cmd.args[1]!,
            p2x: cmd.args[2]!,
            p2y: cmd.args[3]!,
            span: cmd.span,
          };
        }
        break;
      }
      case "SC": {
        if (cmd.args.length >= 4) {
          scaling = {
            xmin: cmd.args[0]!,
            xmax: cmd.args[1]!,
            ymin: cmd.args[2]!,
            ymax: cmd.args[3]!,
            span: cmd.span,
          };
        } else if (cmd.args.length === 0) {
          scaling = undefined;
        }
        break;
      }
      case "PU":
      case "PD":
      case "PA":
      case "PR": {
        if (cmd.mnemonic === "PU") {
          penDown = false;
        } else if (cmd.mnemonic === "PD") {
          penDown = true;
        } else if (cmd.mnemonic === "PA") {
          absoluteMode = true;
        } else {
          absoluteMode = false;
        }

        const pairCount = Math.floor(cmd.args.length / 2);
        for (let p = 0; p < pairCount; p++) {
          const ax = cmd.args[p * 2]!;
          const ay = cmd.args[p * 2 + 1]!;
          const next: HpglPoint = absoluteMode ? { x: ax, y: ay } : { x: pos.x + ax, y: pos.y + ay };
          expandBounds(bounds, pos.x, pos.y);
          expandBounds(bounds, next.x, next.y);
          const dx = next.x - pos.x;
          const dy = next.y - pos.y;
          const segLen = Math.hypot(dx, dy);
          if (penDown) {
            penDownDistance += segLen;
          } else {
            penUpDistance += segLen;
          }
          segments.push({
            from: { x: pos.x, y: pos.y },
            to: next,
            penDown,
            penNumber,
            length: segLen,
            command: cmd.mnemonic,
            span: cmd.span,
          });
          pos = next;
        }
        break;
      }
      case "CI": {
        circleCount++;
        const radius = Math.abs(cmd.args[0] ?? 0);
        const circumference = 2 * Math.PI * radius;
        penDownDistance += circumference;
        expandBounds(bounds, pos.x - radius, pos.y - radius);
        expandBounds(bounds, pos.x + radius, pos.y + radius);
        segments.push({
          from: { x: pos.x, y: pos.y },
          to: { x: pos.x, y: pos.y },
          penDown: true,
          penNumber,
          length: circumference,
          command: "CI",
          span: cmd.span,
        });
        break;
      }
      case "AA":
      case "AR": {
        arcCount++;
        if (cmd.args.length >= 3) {
          const cx = cmd.mnemonic === "AA" ? cmd.args[0]! : pos.x + cmd.args[0]!;
          const cy = cmd.mnemonic === "AA" ? cmd.args[1]! : pos.y + cmd.args[1]!;
          const sweepRad = (cmd.args[2]! * Math.PI) / 180;
          const rx = pos.x - cx;
          const ry = pos.y - cy;
          const radius = Math.hypot(rx, ry);
          const arcLen = radius * Math.abs(sweepRad);
          const cosA = Math.cos(sweepRad);
          const sinA = Math.sin(sweepRad);
          const next: HpglPoint = {
            x: cx + rx * cosA - ry * sinA,
            y: cy + rx * sinA + ry * cosA,
          };
          expandBounds(bounds, pos.x, pos.y);
          expandBounds(bounds, next.x, next.y);
          if (penDown) {
            penDownDistance += arcLen;
          } else {
            penUpDistance += arcLen;
          }
          segments.push({
            from: { x: pos.x, y: pos.y },
            to: next,
            penDown,
            penNumber,
            length: arcLen,
            command: cmd.mnemonic,
            span: cmd.span,
          });
          pos = next;
        }
        break;
      }
      case "LB": {
        labelCount++;
        expandBounds(bounds, pos.x, pos.y);
        break;
      }
      default:
        break;
    }
  }

  const pens = Array.from(pensSet).sort((a, b) => a - b);

  return {
    name: deriveProgramName(uri),
    uri,
    commands,
    segments,
    pens,
    scaling,
    inputWindow,
    velocity,
    hasInitialize,
    hasPageAdvance,
    stats: {
      commandCount: commands.length,
      penUpDistance,
      penDownDistance,
      totalTravelDistance: penUpDistance + penDownDistance,
      penSelectCount,
      pensUsed: pens,
      circleCount,
      arcCount,
      labelCount,
      bounds,
    },
    parseDiagnostics,
    span: makeSpan(0, len, lineOffsets),
  };
}
