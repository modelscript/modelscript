// SPDX-License-Identifier: AGPL-3.0-or-later

import { HecRasErrorCode } from "../errors.js";
import type { HecRasFlow, HecRasGeometry } from "../types.js";

export interface HecRasDiagnostic {
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
}

interface HecRasSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findHecRasSpan(
  lines: string[] | null,
  sectionLine: number,
  keyPattern?: RegExp,
  valueToken?: string,
): HecRasSpan {
  const safeLine = Math.max(1, sectionLine);
  if (!lines || lines.length === 0) {
    return { line: safeLine, column: 1, endLine: safeLine, endColumn: 2 };
  }

  let targetIdx = Math.min(safeLine - 1, lines.length - 1);
  if (keyPattern) {
    for (let i = targetIdx; i < Math.min(lines.length, targetIdx + 80); i++) {
      const text = lines[i] ?? "";
      if (i > targetIdx && /^Type RM Length/i.test(text.trimStart())) break;
      if (keyPattern.test(text)) {
        targetIdx = i;
        break;
      }
    }
  }

  const rawLine = lines[targetIdx] ?? "";
  if (valueToken) {
    const idx = rawLine.indexOf(valueToken);
    if (idx >= 0) {
      return {
        line: targetIdx + 1,
        column: idx + 1,
        endLine: targetIdx + 1,
        endColumn: idx + valueToken.length + 1,
      };
    }
  }

  const trimmedEnd = rawLine.trimEnd();
  if (trimmedEnd.length === 0) {
    return { line: targetIdx + 1, column: 1, endLine: targetIdx + 1, endColumn: 2 };
  }
  const firstNonWs = trimmedEnd.search(/\S/);
  const startCol = firstNonWs >= 0 ? firstNonWs + 1 : 1;
  return {
    line: targetIdx + 1,
    column: startCol,
    endLine: targetIdx + 1,
    endColumn: Math.max(startCol + 1, trimmedEnd.length + 1),
  };
}

export function lintHecRas(geom: HecRasGeometry, flow?: HecRasFlow): HecRasDiagnostic[] {
  const diags: HecRasDiagnostic[] = [];
  const rawLines = geom.rawText ? geom.rawText.split(/\r?\n/) : null;

  // Group cross-sections by reach
  const reachesMap = new Map<string, typeof geom.crossSections>();
  for (const cs of geom.crossSections) {
    const key = `${cs.river},${cs.reach}`;
    const list = reachesMap.get(key) ?? [];
    list.push(cs);
    reachesMap.set(key, list);

    // Rule 1: Station offset monotonicity
    const pts = cs.stationElevations;
    for (let i = 0; i < pts.length - 1; i++) {
      if (pts[i + 1]!.station <= pts[i]!.station) {
        const span = findHecRasSpan(rawLines, cs.line, /^#Sta\/Elev\s*=/i);
        diags.push({
          code: HecRasErrorCode.STATION_INVERSION.code,
          rule: HecRasErrorCode.STATION_INVERSION.rule,
          severity: HecRasErrorCode.STATION_INVERSION.severity,
          message: HecRasErrorCode.STATION_INVERSION.message(cs.station, pts[i]!.station, pts[i + 1]!.station),
          ...span,
        });
        break;
      }
    }

    // Rule 2: Manning bounds
    const mannings = [cs.manning.leftOverbank, cs.manning.channel, cs.manning.rightOverbank];
    for (const n of mannings) {
      if (n < 0.01 || n > 0.2) {
        const span = findHecRasSpan(rawLines, cs.line, /^(?:#Mann|Mann)\s*=/i);
        diags.push({
          code: HecRasErrorCode.MANNING_OUT_OF_BOUNDS.code,
          rule: HecRasErrorCode.MANNING_OUT_OF_BOUNDS.rule,
          severity: HecRasErrorCode.MANNING_OUT_OF_BOUNDS.severity,
          message: HecRasErrorCode.MANNING_OUT_OF_BOUNDS.message(cs.station, n),
          ...span,
        });
        break;
      }
    }

    // Rule 3: Bank stations within cross-section range
    if (pts.length >= 2) {
      const minSta = pts[0]!.station;
      const maxSta = pts[pts.length - 1]!.station;
      if (cs.bankStations.left < minSta || cs.bankStations.left > maxSta) {
        const span = findHecRasSpan(rawLines, cs.line, /^Bank Sta\s*=/i, String(cs.bankStations.left));
        diags.push({
          code: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.code,
          rule: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.rule,
          severity: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.severity,
          message: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.message(cs.station, cs.bankStations.left, minSta, maxSta),
          ...span,
        });
      }
      if (cs.bankStations.right < minSta || cs.bankStations.right > maxSta) {
        const span = findHecRasSpan(rawLines, cs.line, /^Bank Sta\s*=/i, String(cs.bankStations.right));
        diags.push({
          code: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.code,
          rule: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.rule,
          severity: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.severity,
          message: HecRasErrorCode.BANK_STATION_OUT_OF_BOUNDS.message(
            cs.station,
            cs.bankStations.right,
            minSta,
            maxSta,
          ),
          ...span,
        });
      }
    }
  }

  // Reach connectivity and slopes
  for (const [key, sections] of reachesMap.entries()) {
    const [river = "River1", reach = "Reach1"] = key.split(",");

    if (sections.length < 2) {
      const span = findHecRasSpan(rawLines, sections[0]?.line ?? 1);
      diags.push({
        code: HecRasErrorCode.DISCONNECTED_REACH.code,
        rule: HecRasErrorCode.DISCONNECTED_REACH.rule,
        severity: HecRasErrorCode.DISCONNECTED_REACH.severity,
        message: HecRasErrorCode.DISCONNECTED_REACH.message(river, reach),
        ...span,
      });
      continue;
    }

    // Sort upstream to downstream (highest station to lowest station)
    const sorted = [...sections].sort((a, b) => b.station - a.station);
    for (let i = 0; i < sorted.length - 1; i++) {
      const us = sorted[i]!;
      const ds = sorted[i + 1]!;
      const usBed = us.stationElevations.reduce((min, p) => Math.min(min, p.elevation), Infinity);
      const dsBed = ds.stationElevations.reduce((min, p) => Math.min(min, p.elevation), Infinity);

      if (dsBed > usBed) {
        const span = findHecRasSpan(rawLines, us.line);
        diags.push({
          code: HecRasErrorCode.ADVERSE_SLOPE.code,
          rule: HecRasErrorCode.ADVERSE_SLOPE.rule,
          severity: HecRasErrorCode.ADVERSE_SLOPE.severity,
          message: HecRasErrorCode.ADVERSE_SLOPE.message(us.station, ds.station, usBed, dsBed),
          ...span,
        });
      }
    }

    // Flow downstream boundary condition check (reaches draining into a junction use internal coupling)
    const feedsJunction =
      geom.junctions?.some((j) =>
        j.upstreamReaches.some(
          (u) => u.river.toLowerCase() === river.toLowerCase() && u.reach.toLowerCase() === reach.toLowerCase(),
        ),
      ) ?? false;

    if (flow && !feedsJunction) {
      const hasDsBc = flow.boundaryConditions.some(
        (bc) =>
          bc.river.toLowerCase() === river.toLowerCase() &&
          bc.reach.toLowerCase() === reach.toLowerCase() &&
          (bc.type === "Normal Depth" ||
            bc.type === "Known WS" ||
            bc.type === "Rating Curve" ||
            bc.type === "Critical Depth"),
      );
      if (!hasDsBc) {
        const span = findHecRasSpan(rawLines, sections[sections.length - 1]!.line);
        diags.push({
          code: HecRasErrorCode.MISSING_DOWNSTREAM_BOUNDARY.code,
          rule: HecRasErrorCode.MISSING_DOWNSTREAM_BOUNDARY.rule,
          severity: HecRasErrorCode.MISSING_DOWNSTREAM_BOUNDARY.severity,
          message: HecRasErrorCode.MISSING_DOWNSTREAM_BOUNDARY.message(river, reach),
          ...span,
        });
      }
    }
  }

  return diags;
}
