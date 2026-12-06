// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for MIT ICES STRUDL / GT STRUDL (1965) structural analysis decks.
 *
 * Supports STRUDL headers, UNITS, TYPE, JOINT COORDINATES / RELEASES,
 * MEMBER INCIDENCES / PROPERTIES, CONSTANTS, LOADING (JOINT LOADS / MEMBER LOADS),
 * STIFFNESS ANALYSIS, LIST / PRINT, FINISH, and `$` comments.
 */

import type {
  StrudlAnalysisCommand,
  StrudlComment,
  StrudlConstant,
  StrudlJoint,
  StrudlJointRelease,
  StrudlLoading,
  StrudlMember,
  StrudlMemberProperty,
  StrudlParseDiagnostic,
  StrudlProgram,
  StrudlSpan,
  StrudlTypeSpec,
  StrudlUnits,
} from "../types.js";

type ActiveSection =
  | "NONE"
  | "JOINT_COORDINATES"
  | "JOINT_RELEASES"
  | "MEMBER_INCIDENCES"
  | "MEMBER_PROPERTIES"
  | "CONSTANTS"
  | "JOINT_LOADS"
  | "MEMBER_LOADS";

interface LineToken {
  text: string;
  quoted: boolean;
  startCol: number;
  endCol: number;
}

const FORCE_UNITS = new Set(["KIPS", "KIP", "LBS", "LB", "POUNDS", "TONS", "KN", "N", "NEWTONS", "MN"]);
const LENGTH_UNITS = new Set(["FEET", "FOOT", "FT", "INCHES", "INCH", "IN", "METERS", "METER", "M", "CM", "MM"]);
const ANGLE_UNITS = new Set(["RADIANS", "RAD", "DEGREES", "DEG"]);
const TEMP_UNITS = new Set(["FAHRENHEIT", "F", "CELSIUS", "C", "KELVIN", "K"]);
const TIME_UNITS = new Set(["SECONDS", "SEC", "S", "MINUTES", "MIN", "HOURS", "HR"]);

function makeSpan(line: number, col: number, endCol: number, lineStartOffset: number): StrudlSpan {
  const safeCol = Math.max(1, col);
  const safeEndCol = Math.max(safeCol, endCol);
  return {
    line,
    col: safeCol,
    endLine: line,
    endCol: safeEndCol,
    startOffset: lineStartOffset + (safeCol - 1),
    endOffset: lineStartOffset + (safeEndCol - 1),
  };
}

function splitCommentFromLine(rawLine: string): { codePart: string; commentPart: string | null; commentCol: number } {
  let inQuotes = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
    if (ch === "'") {
      inQuotes = !inQuotes;
    } else if (ch === "$" && !inQuotes) {
      return {
        codePart: rawLine.slice(0, i),
        commentPart: rawLine.slice(i),
        commentCol: i + 1,
      };
    }
  }
  return { codePart: rawLine, commentPart: null, commentCol: -1 };
}

function tokenizeLine(
  codePart: string,
  lineNum: number,
  lineStartOffset: number,
  parseDiagnostics: StrudlParseDiagnostic[],
): LineToken[] {
  const tokens: LineToken[] = [];
  let i = 0;
  const n = codePart.length;

  while (i < n) {
    while (i < n && (codePart[i] === " " || codePart[i] === "\t" || codePart[i] === ",")) {
      i++;
    }
    if (i >= n) break;

    const startIdx = i;
    if (codePart[i] === "'") {
      i++;
      const contentStart = i;
      while (i < n && codePart[i] !== "'") {
        i++;
      }
      if (i >= n) {
        parseDiagnostics.push({
          code: "STR1001",
          message: "Syntax error in STRUDL deck: Unterminated single-quoted string literal.",
          span: makeSpan(lineNum, startIdx + 1, n + 1, lineStartOffset),
        });
        tokens.push({
          text: codePart.slice(contentStart),
          quoted: true,
          startCol: startIdx + 1,
          endCol: n + 1,
        });
        break;
      }
      const content = codePart.slice(contentStart, i);
      i++; // consume closing quote
      tokens.push({
        text: content,
        quoted: true,
        startCol: startIdx + 1,
        endCol: i + 1,
      });
    } else {
      while (i < n && codePart[i] !== " " && codePart[i] !== "\t" && codePart[i] !== "," && codePart[i] !== "'") {
        i++;
      }
      tokens.push({
        text: codePart.slice(startIdx, i),
        quoted: false,
        startCol: startIdx + 1,
        endCol: i + 1,
      });
    }
  }

  return tokens;
}

function parseStrudlNumber(raw: string): number | null {
  const normalized = raw.replace(/[dD]/g, "e");
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) {
    return null;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

function normalizeAxis(raw: string): "X" | "Y" | "Z" | null {
  const up = raw.toUpperCase();
  if (up === "X" || up === "Y" || up === "Z") return up;
  return null;
}

/**
 * Parses a MIT ICES STRUDL / GT STRUDL source deck into a typed `StrudlProgram` IR.
 */
export function parseStrudl(text: string, uri: string = "sample.strudl"): StrudlProgram {
  const joints: StrudlJoint[] = [];
  const jointReleases: StrudlJointRelease[] = [];
  const members: StrudlMember[] = [];
  const memberProperties: StrudlMemberProperty[] = [];
  const constants: StrudlConstant[] = [];
  const loadings: StrudlLoading[] = [];
  const commands: StrudlAnalysisCommand[] = [];
  const comments: StrudlComment[] = [];
  const parseDiagnostics: StrudlParseDiagnostic[] = [];

  let projectId = "STRUDL_MODEL";
  let title = "STRUDL Structural Model";
  let units: StrudlUnits | undefined = undefined;
  let structureType: StrudlTypeSpec | undefined = undefined;
  let hasStiffnessAnalysis = false;
  let hasFinish = false;
  let activeSection: ActiveSection = "NONE";
  let currentLoading: StrudlLoading | null = null;

  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const lineNum = idx + 1;
    const lineStartOffset = offset;
    // Advance offset for next line (handle CRLF vs LF accurately against original text)
    const afterLine = offset + rawLine.length;
    if (afterLine < text.length) {
      if (text[afterLine] === "\r" && text[afterLine + 1] === "\n") {
        offset = afterLine + 2;
      } else {
        offset = afterLine + 1;
      }
    } else {
      offset = afterLine;
    }

    const { codePart, commentPart, commentCol } = splitCommentFromLine(rawLine);
    if (commentPart !== null) {
      comments.push({
        text: commentPart.trim(),
        span: makeSpan(lineNum, commentCol, commentCol + commentPart.length, lineStartOffset),
      });
    }

    const tokens = tokenizeLine(codePart, lineNum, lineStartOffset, parseDiagnostics);
    if (tokens.length === 0) {
      continue;
    }

    const first = tokens[0]!;
    const second = tokens[1];
    const kw0 = first.quoted ? "" : first.text.toUpperCase();
    const kw1 = second && !second.quoted ? second.text.toUpperCase() : "";
    const lineSpan = makeSpan(lineNum, first.startCol, tokens[tokens.length - 1]!.endCol, lineStartOffset);

    // 1. Header & Section Directives
    if (kw0 === "STRUDL") {
      activeSection = "NONE";
      if (tokens[1]) {
        projectId = tokens[1].text;
      }
      if (tokens[2]) {
        title = tokens[2].text;
      } else if (tokens[1]) {
        title = tokens[1].text;
      }
      continue;
    }

    if (kw0 === "UNITS" || kw0 === "UNIT") {
      activeSection = "NONE";
      const parsedUnits: StrudlUnits = {
        raw: tokens.slice(1).map((t) => t.text.toUpperCase()),
        span: lineSpan,
      };
      for (const tok of tokens.slice(1)) {
        const up = tok.text.toUpperCase();
        if (FORCE_UNITS.has(up)) parsedUnits.force = up;
        else if (LENGTH_UNITS.has(up)) parsedUnits.length = up;
        else if (ANGLE_UNITS.has(up)) parsedUnits.angle = up;
        else if (TEMP_UNITS.has(up)) parsedUnits.temperature = up;
        else if (TIME_UNITS.has(up)) parsedUnits.time = up;
      }
      units = parsedUnits;
      continue;
    }

    if (kw0 === "TYPE") {
      activeSection = "NONE";
      const geometry = tokens
        .slice(1)
        .map((t) => t.text.toUpperCase())
        .join(" ");
      if (geometry.length === 0) {
        parseDiagnostics.push({
          code: "STR1001",
          message:
            "Syntax error in STRUDL deck: TYPE statement requires a structural idealization (e.g., PLANE FRAME).",
          span: lineSpan,
        });
      } else {
        structureType = { geometry, span: lineSpan };
      }
      continue;
    }

    if (kw0 === "JOINT" && (kw1 === "COORDINATES" || kw1 === "COORDINATE")) {
      activeSection = "JOINT_COORDINATES";
      continue;
    }

    if (kw0 === "JOINT" && (kw1 === "RELEASES" || kw1 === "RELEASE")) {
      activeSection = "JOINT_RELEASES";
      continue;
    }

    if (kw0 === "MEMBER" && (kw1 === "INCIDENCES" || kw1 === "INCIDENCE")) {
      activeSection = "MEMBER_INCIDENCES";
      continue;
    }

    if (kw0 === "MEMBER" && (kw1 === "PROPERTIES" || kw1 === "PROPERTY")) {
      activeSection = "MEMBER_PROPERTIES";
      continue;
    }

    if (kw0 === "CONSTANTS" || kw0 === "CONSTANT") {
      activeSection = "CONSTANTS";
      continue;
    }

    if (kw0 === "LOADING" || kw0 === "LOAD") {
      activeSection = "NONE";
      const loadId = tokens[1] ? tokens[1].text : String(loadings.length + 1);
      const loadTitle = tokens[2] ? tokens[2].text : undefined;
      currentLoading = {
        id: loadId,
        ...(loadTitle !== undefined ? { title: loadTitle } : {}),
        jointLoads: [],
        memberLoads: [],
        span: lineSpan,
      };
      loadings.push(currentLoading);
      continue;
    }

    if (kw0 === "JOINT" && (kw1 === "LOADS" || kw1 === "LOAD")) {
      activeSection = "JOINT_LOADS";
      if (!currentLoading) {
        currentLoading = {
          id: String(loadings.length + 1),
          jointLoads: [],
          memberLoads: [],
          span: lineSpan,
        };
        loadings.push(currentLoading);
      }
      continue;
    }

    if (kw0 === "MEMBER" && (kw1 === "LOADS" || kw1 === "LOAD")) {
      activeSection = "MEMBER_LOADS";
      if (!currentLoading) {
        currentLoading = {
          id: String(loadings.length + 1),
          jointLoads: [],
          memberLoads: [],
          span: lineSpan,
        };
        loadings.push(currentLoading);
      }
      continue;
    }

    if (kw0 === "STIFFNESS" && kw1 === "ANALYSIS") {
      activeSection = "NONE";
      hasStiffnessAnalysis = true;
      commands.push({
        kind: "STIFFNESS ANALYSIS",
        args: tokens.slice(2).map((t) => t.text),
        span: lineSpan,
      });
      continue;
    }

    if (kw0 === "LIST" || kw0 === "PRINT") {
      activeSection = "NONE";
      commands.push({
        kind: kw0 === "LIST" ? "LIST" : "PRINT",
        args: tokens.slice(1).map((t) => t.text.toUpperCase()),
        span: lineSpan,
      });
      continue;
    }

    if (kw0 === "FINISH") {
      activeSection = "NONE";
      hasFinish = true;
      commands.push({
        kind: "FINISH",
        args: [],
        span: lineSpan,
      });
      continue;
    }

    // 2. Section-Specific Data Rows
    if (activeSection === "JOINT_COORDINATES") {
      const jointId = first.text;
      const upperTokens = tokens.map((t) => t.text.toUpperCase());
      const isSupport = upperTokens.includes("SUPPORT") || upperTokens.includes("S");

      // Support either positional (`id x y [z] [SUPPORT]`) or labeled (`id X x Y y [Z z] [SUPPORT]`)
      const nums: number[] = [];
      let badCoord = false;
      for (let tIdx = 1; tIdx < tokens.length; tIdx++) {
        const tok = tokens[tIdx]!;
        const up = tok.text.toUpperCase();
        if (up === "SUPPORT" || up === "S" || up === "X" || up === "Y" || up === "Z") {
          continue;
        }
        const parsed = parseStrudlNumber(tok.text);
        if (parsed === null) {
          badCoord = true;
          break;
        }
        nums.push(parsed);
      }

      if (badCoord || nums.length < 2) {
        parseDiagnostics.push({
          code: "STR1001",
          message: `Syntax error in STRUDL deck: Invalid JOINT COORDINATES entry for joint '${jointId}'.`,
          span: lineSpan,
        });
        continue;
      }

      joints.push({
        id: jointId,
        x: nums[0]!,
        y: nums[1]!,
        z: nums[2] ?? 0.0,
        isSupport,
        span: lineSpan,
      });
      continue;
    }

    if (activeSection === "JOINT_RELEASES") {
      const jointId = first.text;
      const releases = tokens.slice(1).map((t) => t.text.toUpperCase());
      if (releases.length === 0) {
        parseDiagnostics.push({
          code: "STR1001",
          message: `Syntax error in STRUDL deck: JOINT RELEASES entry for '${jointId}' must specify release components.`,
          span: lineSpan,
        });
        continue;
      }
      jointReleases.push({
        jointId,
        releases,
        span: lineSpan,
      });
      continue;
    }

    if (activeSection === "MEMBER_INCIDENCES") {
      if (tokens.length < 3) {
        parseDiagnostics.push({
          code: "STR1001",
          message: `Syntax error in STRUDL deck: MEMBER INCIDENCES entry requires member ID, start joint, and end joint.`,
          span: lineSpan,
        });
        continue;
      }
      members.push({
        id: tokens[0]!.text,
        startJoint: tokens[1]!.text,
        endJoint: tokens[2]!.text,
        span: lineSpan,
      });
      continue;
    }

    if (activeSection === "MEMBER_PROPERTIES") {
      const memberIds: string[] = [];
      let propStartIdx = 0;
      for (let tIdx = 0; tIdx < tokens.length; tIdx++) {
        const up = tokens[tIdx]!.text.toUpperCase();
        if (up === "PRISMATIC" || up === "TABLE" || up === "VARIABLE" || up === "AX" || up === "IZ" || up === "IY") {
          propStartIdx = tIdx;
          break;
        }
        if (up !== "TO") {
          memberIds.push(tokens[tIdx]!.text);
        }
        propStartIdx = tIdx + 1;
      }

      let sectionType: string | undefined = undefined;
      const properties: Record<string, number> = {};
      const rest = tokens.slice(propStartIdx);
      for (let rIdx = 0; rIdx < rest.length; rIdx++) {
        const up = rest[rIdx]!.text.toUpperCase();
        if (up === "PRISMATIC" || up === "TABLE" || up === "VARIABLE") {
          sectionType = up;
          continue;
        }
        if (rIdx + 1 < rest.length) {
          const val = parseStrudlNumber(rest[rIdx + 1]!.text);
          if (val !== null) {
            properties[up] = val;
            rIdx++;
          }
        }
      }

      memberProperties.push({
        memberIds,
        ...(sectionType !== undefined ? { sectionType } : {}),
        properties,
        rawTokens: tokens.map((t) => t.text),
        span: lineSpan,
      });
      continue;
    }

    if (activeSection === "CONSTANTS") {
      if (tokens.length < 2) {
        parseDiagnostics.push({
          code: "STR1001",
          message: "Syntax error in STRUDL deck: CONSTANTS entry requires a constant name and numeric value.",
          span: lineSpan,
        });
        continue;
      }
      const constName = first.text.toUpperCase();
      const val = parseStrudlNumber(tokens[1]!.text);
      if (val === null) {
        parseDiagnostics.push({
          code: "STR1001",
          message: `Syntax error in STRUDL deck: Constant '${constName}' value '${tokens[1]!.text}' is not a valid number.`,
          span: lineSpan,
        });
        continue;
      }
      const target =
        tokens.length > 2
          ? tokens
              .slice(2)
              .map((t) => t.text.toUpperCase())
              .join(" ")
          : "ALL";
      constants.push({
        name: constName,
        value: val,
        target,
        span: lineSpan,
      });
      continue;
    }

    if (activeSection === "JOINT_LOADS" && currentLoading) {
      // Expected forms: `2 FORCE X 10.0` or `2 FORCE X 10.0 Y -5.0` or `2 MOMENT Z 12.0`
      const jointId = first.text;
      let i = 1;
      let currentKind: "FORCE" | "MOMENT" | "DISPLACEMENT" = "FORCE";
      let parsedAny = false;

      while (i < tokens.length) {
        const tokUp = tokens[i]!.text.toUpperCase();
        if (tokUp === "FORCE" || tokUp === "FORCES") {
          currentKind = "FORCE";
          i++;
          continue;
        }
        if (tokUp === "MOMENT" || tokUp === "MOMENTS") {
          currentKind = "MOMENT";
          i++;
          continue;
        }
        if (tokUp === "DISPLACEMENT" || tokUp === "DISPLACEMENTS") {
          currentKind = "DISPLACEMENT";
          i++;
          continue;
        }
        const axis = normalizeAxis(tokUp);
        if (axis !== null && i + 1 < tokens.length) {
          const val = parseStrudlNumber(tokens[i + 1]!.text);
          if (val !== null) {
            currentLoading.jointLoads.push({
              jointId,
              kind: currentKind,
              axis,
              value: val,
              span: lineSpan,
            });
            parsedAny = true;
            i += 2;
            continue;
          }
        }
        i++;
      }

      if (!parsedAny) {
        parseDiagnostics.push({
          code: "STR1001",
          message: `Syntax error in STRUDL deck: Invalid JOINT LOADS entry for joint '${jointId}'.`,
          span: lineSpan,
        });
      }
      continue;
    }

    if (activeSection === "MEMBER_LOADS" && currentLoading) {
      currentLoading.memberLoads.push({
        memberId: first.text,
        raw: codePart.trim(),
        span: lineSpan,
      });
      continue;
    }

    // Unrecognized top-level command
    parseDiagnostics.push({
      code: "STR1001",
      message: `Syntax error in STRUDL deck: Unrecognized statement '${first.text}'.`,
      span: lineSpan,
    });
  }

  return {
    uri,
    projectId,
    title,
    units,
    structureType,
    joints,
    jointReleases,
    members,
    memberProperties,
    constants,
    loadings,
    commands,
    hasStiffnessAnalysis,
    hasFinish,
    comments,
    parseDiagnostics,
  };
}
