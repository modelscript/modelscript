// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/hec-ras/wasm-parser";
import { cstLineText, groupAllCstTokensByLine } from "@modelscript/runtime";
import type {
  BoundaryCondition,
  BoundaryType,
  HecRasCrossSection,
  HecRasFlow,
  HecRasGeometry,
  HecRasInlineStructure,
  HecRasJunction,
  HecRasReach,
  StationElevation,
} from "../types.js";

function getHecRasWasmParser() {
  return getOrLoadLanguageWasmParser("hec-ras", import.meta.url, createWasmParserSync);
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : undefined;
}

/**
 * Parses a numeric data line that may be whitespace/comma-separated or packed
 * into fixed-width columns (HEC-RAS standard 8-char or 16-char fields).
 */
function parseNumericLine(rawLine: string, fixedWidth = 8): number[] {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length > 0) {
    const parsed = tokens.map(Number);
    if (parsed.every(Number.isFinite)) {
      return parsed;
    }
  }
  const vals: number[] = [];
  for (let pos = 0; pos < rawLine.length; pos += fixedWidth) {
    const chunk = rawLine.slice(pos, pos + fixedWidth).trim();
    if (!chunk) continue;
    const v = Number(chunk);
    if (Number.isFinite(v)) vals.push(v);
  }
  return vals;
}

function resolveManningValues(
  entries: { station: number; n: number }[],
  leftBank: number,
  rightBank: number,
  hasBankSta: boolean,
): { leftOverbank: number; channel: number; rightOverbank: number } | null {
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    const n = entries[0]!.n;
    return { leftOverbank: n, channel: n, rightOverbank: n };
  }
  if (!hasBankSta) {
    return {
      leftOverbank: entries[0]!.n,
      channel: entries[1]!.n,
      rightOverbank: (entries[2] ?? entries[entries.length - 1])!.n,
    };
  }
  const leftOverbank = entries[0]!.n;
  let channelEntry = entries[Math.min(1, entries.length - 1)]!;
  let rightEntry = entries[entries.length - 1]!;
  for (const e of entries) {
    if (e.station <= leftBank) channelEntry = e;
    if (e.station <= rightBank) rightEntry = e;
  }
  return {
    leftOverbank,
    channel: channelEntry.n,
    rightOverbank: rightEntry.n,
  };
}

function isGeometryNodeHeader(line: string): boolean {
  return line.startsWith("Type RM CEM CS=") || /^Type RM Length L Ch R\s*=/i.test(line);
}

function isGeometryBlockBoundary(line: string): boolean {
  return (
    isGeometryNodeHeader(line) ||
    line.startsWith("River Reach=") ||
    line.startsWith("Junct Name=") ||
    line.startsWith("Chan Stop Cuts=") ||
    line.startsWith("Use User Specified Reach Order=") ||
    line.startsWith("User Specified Reach Order=") ||
    line.startsWith("GIS Ratio Cuts") ||
    line.startsWith("Storage Area=") ||
    line.startsWith("2D Flow Area=") ||
    line.startsWith("Connection=")
  );
}

function mapSteadyBcCode(code: number | undefined): BoundaryType | undefined {
  switch (code) {
    case 1:
      return "Known WS";
    case 2:
      return "Critical Depth";
    case 3:
      return "Normal Depth";
    case 4:
      return "Rating Curve";
    default:
      return undefined;
  }
}

function isFlowBlockBoundary(line: string): boolean {
  return (
    line.startsWith("Boundary for River Reach & Node=") ||
    line.startsWith("Boundary for River Rch & Prof#=") ||
    line.startsWith("River Rch & RM=") ||
    line.startsWith("Flow Title=") ||
    line.startsWith("Number of Profiles=") ||
    line.startsWith("Profile Names=")
  );
}

export function parseGeometry(text: string): HecRasGeometry {
  const cstTree = getHecRasWasmParser().parse(text);
  const cstLines = groupAllCstTokensByLine(cstTree?.rootNode);
  const lines = cstLines.map(({ tokens }) => cstLineText(text, tokens));
  const reaches: HecRasReach[] = [];
  const junctions: HecRasJunction[] = [];
  const crossSections: HecRasCrossSection[] = [];
  const inlineStructures: HecRasInlineStructure[] = [];

  let title: string | undefined;
  let version: string | undefined;

  let currentRiver = "River1";
  let currentReach = "Reach1";

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const line = rawLine.trim();
    const lineNum = (cstLines[i]?.row ?? i) + 1;
    if (!line) continue;

    if (line.startsWith("Geom Title=")) {
      title = line.substring("Geom Title=".length).trim();
      continue;
    }
    if (line.startsWith("Program Version=")) {
      version = line.substring("Program Version=".length).trim();
      continue;
    }

    if (line.startsWith("Junct Name=")) {
      const name = line.substring("Junct Name=".length).trim();
      const upstreamReaches: { river: string; reach: string }[] = [];
      const downstreamReaches: { river: string; reach: string }[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!.trim();
        if (isGeometryBlockBoundary(sub)) break;
        if (sub.startsWith("Up River,Reach=")) {
          const parts = sub.substring("Up River,Reach=".length).split(",");
          upstreamReaches.push({
            river: parts[0]?.trim() || "River1",
            reach: parts[1]?.trim() || "Reach1",
          });
        } else if (sub.startsWith("Dn River,Reach=")) {
          const parts = sub.substring("Dn River,Reach=".length).split(",");
          downstreamReaches.push({
            river: parts[0]?.trim() || "River1",
            reach: parts[1]?.trim() || "Reach1",
          });
        }
        j++;
      }
      junctions.push({ name, upstreamReaches, downstreamReaches, line: lineNum });
      i = j - 1;
      continue;
    }

    if (line.startsWith("River Reach=")) {
      const parts = line.substring("River Reach=".length).split(",");
      currentRiver = parts[0]?.trim() || "River1";
      currentReach = parts[1]?.trim() || "Reach1";

      const coords: { x: number; y: number }[] = [];
      let j = i + 1;
      let reachLineCount = 0;
      if (j < lines.length && lines[j]!.trim().startsWith("Reach XY=")) {
        const count = parseInt(lines[j]!.trim().substring("Reach XY=".length), 10) || 0;
        j++;
        while (j < lines.length && coords.length < count) {
          const l = lines[j]!.trim();
          if (l.includes("=") || l.startsWith("Type RM")) break;
          const xy = parseNumericLine(lines[j]!, 16);
          for (let k = 0; k < xy.length - 1; k += 2) {
            coords.push({ x: xy[k]!, y: xy[k + 1]! });
          }
          j++;
        }
        reachLineCount = j - (i + 1);
      }

      reaches.push({
        river: currentRiver,
        reach: currentReach,
        coords,
        line: lineNum,
      });
      i += reachLineCount;
      continue;
    }

    // Cross-Section, Bridge, Culvert, or Inline Structure header
    if (isGeometryNodeHeader(line)) {
      const isUsaceHeader = !line.startsWith("Type RM CEM CS=");
      const eqIdx = line.indexOf("=");
      const csParts = line.substring(eqIdx + 1).split(",");
      const typeCode = parseInt(csParts[0]?.trim() || "1", 10);
      const station = parseFloat(csParts[1]?.trim() || "0");
      const startLine = lineNum;

      let desc: string | undefined;
      const stationElevations: StationElevation[] = [];
      const mannEntries: { station: number; n: number }[] = [];
      let leftOverbankLen = 100;
      let channelLen = 100;
      let rightOverbankLen = 100;
      if (isUsaceHeader) {
        const hdrLeft = parseOptionalNumber(csParts[2]);
        const hdrCh = parseOptionalNumber(csParts[3]);
        const hdrRight = parseOptionalNumber(csParts[4]);
        if (hdrLeft !== undefined) leftOverbankLen = hdrLeft;
        if (hdrCh !== undefined) channelLen = hdrCh;
        if (hdrRight !== undefined) rightOverbankLen = hdrRight;
      }

      let nLeft = 0.04;
      let nChannel = 0.035;
      let nRight = 0.04;
      let leftBank = 0;
      let rightBank = 0;
      let hasBankSta = false;
      let contrCoeff = 0.1;
      let expCoeff = 0.3;

      let hasInlineMarker = false;
      let weirCrest = 0;
      let weirLen = 0;
      let weirCoef = 1.44; // standard SI weir discharge coefficient

      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!.trim();
        if (isGeometryBlockBoundary(sub)) {
          break;
        }

        if (sub.startsWith("DESCRIPTION=")) {
          desc = sub.substring("DESCRIPTION=".length).trim();
        } else if (sub.startsWith("BEGIN DESCRIPTION:")) {
          const descLines: string[] = [];
          j++;
          while (j < lines.length) {
            const dl = lines[j]!.trim();
            if (dl.startsWith("END DESCRIPTION:") || isGeometryBlockBoundary(dl)) {
              break;
            }
            if (dl) descLines.push(dl);
            j++;
          }
          if (descLines.length > 0) {
            desc = descLines.join("\n");
          }
          if (j < lines.length && lines[j]!.trim().startsWith("END DESCRIPTION:")) {
            j++;
          }
          continue;
        } else if (sub.includes("Inline Structure")) {
          hasInlineMarker = true;
        } else if (sub.startsWith("Weir Data=")) {
          hasInlineMarker = true;
          const parts = parseNumericLine(sub.substring("Weir Data=".length));
          if (parts.length >= 2) {
            weirCrest = parts[0]!;
            weirLen = parts[1]!;
            if (parts[2]) weirCoef = parts[2];
          }
        } else if (sub.startsWith("Station Elevation Data=") || sub.startsWith("#Sta/Elev=")) {
          const valPart = sub.substring(sub.indexOf("=") + 1);
          const count = parseInt(valPart, 10) || 0;
          j++;
          while (j < lines.length && stationElevations.length < count) {
            const l = lines[j]!.trim();
            if (l.includes("=") || l.startsWith("#") || l.startsWith("BEGIN ") || isGeometryBlockBoundary(l)) break;
            const vals = parseNumericLine(lines[j]!, 8);
            for (let k = 0; k < vals.length - 1 && stationElevations.length < count; k += 2) {
              stationElevations.push({ station: vals[k]!, elevation: vals[k + 1]! });
            }
            j++;
          }
          continue; // j already incremented
        } else if (sub.startsWith("#Mann=")) {
          const valPart = sub.substring("#Mann=".length);
          const count = parseInt(valPart.split(",")[0]?.trim() || "0", 10) || 0;
          j++;
          while (j < lines.length && mannEntries.length < count) {
            const l = lines[j]!.trim();
            if (l.includes("=") || l.startsWith("#") || l.startsWith("BEGIN ") || isGeometryBlockBoundary(l)) break;
            const vals = parseNumericLine(lines[j]!, 8);
            for (let k = 0; k + 1 < vals.length && mannEntries.length < count; k += 3) {
              mannEntries.push({ station: vals[k]!, n: vals[k + 1]! });
            }
            j++;
          }
          continue; // j already incremented
        } else if (
          sub.startsWith("Cross Section Reach Lengths and Manning Values=") ||
          sub.startsWith("Reach Lengths=")
        ) {
          j++;
          if (j < lines.length) {
            const vals = parseNumericLine(lines[j]!);
            if (vals.length >= 3) {
              leftOverbankLen = vals[0]!;
              channelLen = vals[1]!;
              rightOverbankLen = vals[2]!;
            }
            if (vals.length >= 7) {
              nLeft = vals[4]!;
              nChannel = vals[5]!;
              nRight = vals[6]!;
            }
          }
        } else if (sub.startsWith("Bank Sta=")) {
          const b = parseNumericLine(sub.substring("Bank Sta=".length));
          if (b.length >= 2) {
            leftBank = b[0]!;
            rightBank = b[1]!;
            hasBankSta = true;
          }
        } else if (sub.startsWith("Exp/Cntr=")) {
          const c = parseNumericLine(sub.substring("Exp/Cntr=".length));
          if (c.length >= 2) {
            expCoeff = c[0]!;
            contrCoeff = c[1]!;
          }
        } else if (sub.startsWith("Exp/Contr=") || sub.startsWith("Contraction and Expansion=")) {
          const c = parseNumericLine(sub.substring(sub.indexOf("=") + 1));
          if (c.length >= 2) {
            contrCoeff = c[0]!;
            expCoeff = c[1]!;
          }
        }
        j++;
      }

      const isInline = isUsaceHeader ? typeCode === 5 || hasInlineMarker : typeCode === 2 || hasInlineMarker;
      const isCrossSection = isUsaceHeader ? typeCode === 1 && !hasInlineMarker : !isInline;

      if (isInline) {
        inlineStructures.push({
          river: currentRiver,
          reach: currentReach,
          station,
          weirCrestElevation: weirCrest || (stationElevations[0]?.elevation ?? 100),
          weirLength: weirLen || rightBank - leftBank || 50,
          dischargeCoefficient: weirCoef,
          line: startLine,
        });
      } else if (isCrossSection) {
        const resolvedMann = resolveManningValues(mannEntries, leftBank, rightBank, hasBankSta);
        if (resolvedMann) {
          nLeft = resolvedMann.leftOverbank;
          nChannel = resolvedMann.channel;
          nRight = resolvedMann.rightOverbank;
        }

        if (!hasBankSta && leftBank === 0 && rightBank === 0 && stationElevations.length >= 2) {
          leftBank = stationElevations[0]!.station;
          rightBank = stationElevations[stationElevations.length - 1]!.station;
        }

        crossSections.push({
          river: currentRiver,
          reach: currentReach,
          station,
          description: desc,
          stationElevations,
          reachLengths: {
            leftOverbank: leftOverbankLen,
            channel: channelLen,
            rightOverbank: rightOverbankLen,
          },
          manning: {
            leftOverbank: nLeft,
            channel: nChannel,
            rightOverbank: nRight,
          },
          bankStations: {
            left: leftBank,
            right: rightBank,
          },
          contractionCoefficient: contrCoeff,
          expansionCoefficient: expCoeff,
          line: startLine,
        });
      }

      i = j - 1;
    }
  }

  return {
    title,
    version,
    reaches,
    ...(junctions.length > 0 ? { junctions } : {}),
    crossSections,
    inlineStructures,
    rawText: text,
  };
}

export function parseFlow(text: string): HecRasFlow {
  const lines = text.split(/\r?\n/);
  const boundaryConditions: BoundaryCondition[] = [];
  let title: string | undefined;
  let numberOfProfiles: number | undefined;
  let profileNames: string[] | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    if (line.startsWith("Flow Title=")) {
      title = line.substring("Flow Title=".length).trim();
      continue;
    }
    if (line.startsWith("Number of Profiles=")) {
      const n = parseInt(line.substring("Number of Profiles=".length).trim(), 10);
      if (Number.isFinite(n) && n > 0) numberOfProfiles = n;
      continue;
    }
    if (line.startsWith("Profile Names=")) {
      profileNames = line
        .substring("Profile Names=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      continue;
    }

    if (line.startsWith("River Rch & RM=")) {
      const parts = line.substring("River Rch & RM=".length).split(",");
      const river = parts[0]?.trim() || "River1";
      const reach = parts[1]?.trim() || "Reach1";
      const station = parseFloat(parts[2]?.trim() || "0");
      const startLine = i + 1;

      const flows: number[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!.trim();
        if (!sub) {
          j++;
          continue;
        }
        if (sub.includes("=") || isFlowBlockBoundary(sub)) break;
        const vals = parseNumericLine(lines[j]!, 8);
        flows.push(...vals);
        j++;
      }

      if (flows.length > 0) {
        boundaryConditions.push({
          river,
          reach,
          station,
          type: "Flow Hydrograph",
          hydrograph: flows.map((q, idx) => ({ timeHours: idx, flowOrStage: q })),
          line: startLine,
        });
      }

      i = j - 1;
      continue;
    }

    if (line.startsWith("Boundary for River Rch & Prof#=")) {
      const parts = line.substring("Boundary for River Rch & Prof#=".length).split(",");
      const river = parts[0]?.trim() || "River1";
      const reach = parts[1]?.trim() || "Reach1";
      const profileNumber = parseFloat(parts[2]?.trim() || "1");
      const startLine = i + 1;

      let upType: number | undefined;
      let dnType: number | undefined;
      let upSlope: number | undefined;
      let dnSlope: number | undefined;
      let upKnownWs: number | undefined;
      let dnKnownWs: number | undefined;
      let normalS: number | undefined;
      let knownWs: number | undefined;
      let hasRatingCurve = false;

      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!.trim();
        if (isFlowBlockBoundary(sub)) break;

        if (sub.startsWith("Up Type=")) {
          upType = parseInt(sub.substring("Up Type=".length).trim(), 10);
        } else if (sub.startsWith("Dn Type=")) {
          dnType = parseInt(sub.substring("Dn Type=".length).trim(), 10);
        } else if (sub.startsWith("Up Slope=")) {
          upSlope = parseOptionalNumber(sub.substring("Up Slope=".length));
        } else if (sub.startsWith("Dn Slope=")) {
          dnSlope = parseOptionalNumber(sub.substring("Dn Slope=".length));
        } else if (sub.startsWith("Up Known WS=")) {
          upKnownWs = parseOptionalNumber(sub.substring("Up Known WS=".length));
        } else if (sub.startsWith("Dn Known WS=")) {
          dnKnownWs = parseOptionalNumber(sub.substring("Dn Known WS=".length));
        } else if (sub.startsWith("Normal S=") || sub.startsWith("Friction Slope=")) {
          normalS = parseOptionalNumber(sub.substring(sub.indexOf("=") + 1));
        } else if (sub.startsWith("Known WS=")) {
          knownWs = parseOptionalNumber(sub.substring("Known WS=".length));
        } else if (
          sub.startsWith("Dn Rating Curve=") ||
          sub.startsWith("Up Rating Curve=") ||
          sub.startsWith("Rating Curve=") ||
          sub.startsWith("#Rating Curve=")
        ) {
          hasRatingCurve = true;
        }
        j++;
      }

      let resolvedType: BoundaryType | undefined;
      let frictionSlope: number | undefined;
      let knownStage: number | undefined;

      const mappedDn = mapSteadyBcCode(dnType);
      const mappedUp = mapSteadyBcCode(upType);

      if (mappedDn) {
        resolvedType = mappedDn;
        if (mappedDn === "Normal Depth") {
          frictionSlope = dnSlope ?? normalS ?? 0.001;
        } else if (mappedDn === "Known WS") {
          knownStage = dnKnownWs ?? knownWs;
        }
      } else if (knownWs !== undefined || dnKnownWs !== undefined) {
        resolvedType = "Known WS";
        knownStage = dnKnownWs ?? knownWs;
      } else if (normalS !== undefined || dnSlope !== undefined) {
        resolvedType = "Normal Depth";
        frictionSlope = dnSlope ?? normalS;
      } else if (hasRatingCurve) {
        resolvedType = "Rating Curve";
      } else if (mappedUp) {
        resolvedType = mappedUp;
        if (mappedUp === "Normal Depth") {
          frictionSlope = upSlope ?? 0.001;
        } else if (mappedUp === "Known WS") {
          knownStage = upKnownWs;
        }
      }

      if (resolvedType) {
        boundaryConditions.push({
          river,
          reach,
          station: Number.isFinite(profileNumber) ? profileNumber : 1,
          type: resolvedType,
          frictionSlope,
          knownStage,
          line: startLine,
        });
      }

      i = j - 1;
      continue;
    }

    if (line.startsWith("Boundary for River Reach & Node=")) {
      const parts = line.substring("Boundary for River Reach & Node=".length).split(",");
      const river = parts[0]?.trim() || "River1";
      const reach = parts[1]?.trim() || "Reach1";
      const station = parseFloat(parts[2]?.trim() || "0");
      const startLine = i + 1;

      let bType: BoundaryType = "Normal Depth";
      let frictionSlope = 0.001;
      let knownStage: number | undefined;
      const hydrograph: { timeHours: number; flowOrStage: number }[] = [];

      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j]!.trim();
        if (isFlowBlockBoundary(sub)) break;

        if (sub.startsWith("Boundary Type=")) {
          const t = sub.substring("Boundary Type=".length).trim();
          if (
            t === "Flow Hydrograph" ||
            t === "Stage Hydrograph" ||
            t === "Normal Depth" ||
            t === "Critical Depth" ||
            t === "Rating Curve" ||
            t === "Known WS"
          ) {
            bType = t;
          }
        } else if (sub.startsWith("Friction Slope=") || sub.startsWith("Normal S=")) {
          frictionSlope = parseFloat(sub.substring(sub.indexOf("=") + 1).trim()) || 0.001;
        } else if (sub.startsWith("Known WS=")) {
          knownStage = parseFloat(sub.substring("Known WS=".length).trim());
        } else if (sub.startsWith("Hydrograph Data=")) {
          j++;
          while (j < lines.length) {
            const l = lines[j]!.trim();
            if (l.includes("=")) break;
            const vals = parseNumericLine(lines[j]!);
            for (let k = 0; k < vals.length - 1; k += 2) {
              hydrograph.push({ timeHours: vals[k]!, flowOrStage: vals[k + 1]! });
            }
            j++;
          }
          continue;
        }
        j++;
      }

      boundaryConditions.push({
        river,
        reach,
        station,
        type: bType,
        frictionSlope,
        knownStage,
        hydrograph: hydrograph.length > 0 ? hydrograph : undefined,
        line: startLine,
      });

      i = j - 1;
    }
  }

  return {
    title,
    ...(numberOfProfiles !== undefined ? { numberOfProfiles } : {}),
    ...(profileNames && profileNames.length > 0 ? { profileNames } : {}),
    boundaryConditions,
  };
}

export function parseHecRas(text: string): { geometry?: HecRasGeometry | undefined; flow?: HecRasFlow | undefined } {
  const isGeom =
    text.includes("Type RM CEM CS=") ||
    text.includes("Type RM Length L Ch R") ||
    text.includes("#Sta/Elev=") ||
    text.includes("River Reach=") ||
    text.includes("Junct Name=") ||
    text.includes("Station Elevation Data=") ||
    text.includes("Geom Title=");
  const isFlow =
    text.includes("Boundary for River Reach & Node=") ||
    text.includes("Boundary for River Rch & Prof#=") ||
    text.includes("River Rch & RM=") ||
    text.includes("Flow Title=") ||
    text.includes("Boundary Type=") ||
    text.includes("Number of Profiles=");

  return {
    geometry: isGeom ? parseGeometry(text) : undefined,
    flow: isFlow ? parseFlow(text) : undefined,
  };
}
