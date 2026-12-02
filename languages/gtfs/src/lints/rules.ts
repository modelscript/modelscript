// SPDX-License-Identifier: AGPL-3.0-or-later

import { GtfsErrorCode } from "../errors.js";
import { solveTractionProfiles, timeStringToSeconds } from "../solver/index.js";
import type { GtfsFeed } from "../types.js";

export interface GtfsDiagnostic {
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

interface GtfsSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findGtfsSpan(lines: string[] | null, line1Based: number, ...tokens: string[]): GtfsSpan {
  const safeLine = Math.max(1, line1Based);
  if (!lines || safeLine > lines.length) {
    const tok = tokens.find((t) => t.length > 0);
    return {
      line: safeLine,
      column: 1,
      endLine: safeLine,
      endColumn: tok ? 1 + tok.length : 2,
    };
  }
  const raw = lines[safeLine - 1] ?? "";
  for (const tok of tokens) {
    if (!tok) continue;
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?<!\\S)${escaped}(?!\\S)|${escaped}`).exec(raw);
    if (m && m.index !== undefined && m[0].length > 0) {
      const col = m.index + 1;
      return { line: safeLine, column: col, endLine: safeLine, endColumn: col + m[0].length };
    }
  }
  const trimmed = raw.trim();
  const lead = raw.search(/\S/);
  if (lead >= 0 && trimmed.length > 0) {
    const col = lead + 1;
    return { line: safeLine, column: col, endLine: safeLine, endColumn: col + trimmed.length };
  }
  return { line: safeLine, column: 1, endLine: safeLine, endColumn: Math.max(2, raw.trimEnd().length + 1) };
}

export function lintGtfs(feed: GtfsFeed): GtfsDiagnostic[] {
  const diags: GtfsDiagnostic[] = [];
  const { stops, routes, trips, stopTimes } = feed;
  const lines = feed.rawText !== undefined ? feed.rawText.split(/\r?\n/) : null;

  const stopSet = new Set(stops.map((s) => s.stop_id));
  const routeSet = new Set(routes.map((r) => r.route_id));

  // 1. Validate route references in trips
  for (const t of trips) {
    if (routes.length > 0 && !routeSet.has(t.route_id)) {
      diags.push({
        code: GtfsErrorCode.ROUTE_NOT_FOUND.code,
        rule: GtfsErrorCode.ROUTE_NOT_FOUND.rule,
        severity: GtfsErrorCode.ROUTE_NOT_FOUND.severity,
        message: GtfsErrorCode.ROUTE_NOT_FOUND.message(t.route_id, t.trip_id),
        ...findGtfsSpan(lines, t.line ?? 1, t.route_id),
      });
    }
  }

  // 2. Validate stop references and chronological time ordering in stopTimes
  const tripStopMap = new Map<string, typeof stopTimes>();
  for (const st of stopTimes) {
    if (stops.length > 0 && !stopSet.has(st.stop_id)) {
      diags.push({
        code: GtfsErrorCode.STOP_NOT_FOUND.code,
        rule: GtfsErrorCode.STOP_NOT_FOUND.rule,
        severity: GtfsErrorCode.STOP_NOT_FOUND.severity,
        message: GtfsErrorCode.STOP_NOT_FOUND.message(st.stop_id, st.trip_id),
        ...findGtfsSpan(lines, st.line ?? 1, st.stop_id),
      });
    }

    const list = tripStopMap.get(st.trip_id) ?? [];
    list.push(st);
    tripStopMap.set(st.trip_id, list);
  }

  // 3. Time reversal checks
  for (const [tripId, list] of tripStopMap.entries()) {
    list.sort((a, b) => a.stop_sequence - b.stop_sequence);
    for (let k = 0; k < list.length - 1; k++) {
      const st1 = list[k]!;
      const st2 = list[k + 1]!;
      const tDep = timeStringToSeconds(st1.departure_time);
      const tArr = timeStringToSeconds(st2.arrival_time);
      if (tArr < tDep) {
        diags.push({
          code: GtfsErrorCode.TIME_REVERSAL.code,
          rule: GtfsErrorCode.TIME_REVERSAL.rule,
          severity: GtfsErrorCode.TIME_REVERSAL.severity,
          message: GtfsErrorCode.TIME_REVERSAL.message(tripId, st2.stop_sequence),
          ...findGtfsSpan(lines, st2.line ?? 1, st2.arrival_time),
        });
      }
    }
  }

  // 4. Kinematic & battery depletion checks via traction solver
  const tripLineMap = new Map<string, number>();
  for (const t of trips) {
    if (t.line !== undefined && !tripLineMap.has(t.trip_id)) tripLineMap.set(t.trip_id, t.line);
  }
  for (const st of stopTimes) {
    if (st.line !== undefined && !tripLineMap.has(st.trip_id)) tripLineMap.set(st.trip_id, st.line);
  }

  const profiles = solveTractionProfiles(feed);
  for (const p of profiles) {
    const tripLine = tripLineMap.get(p.tripId) ?? 1;
    if (p.peakSpeedKmh > 120.0) {
      diags.push({
        code: GtfsErrorCode.EXCESSIVE_TRANSIT_SPEED.code,
        rule: GtfsErrorCode.EXCESSIVE_TRANSIT_SPEED.rule,
        severity: GtfsErrorCode.EXCESSIVE_TRANSIT_SPEED.severity,
        message: GtfsErrorCode.EXCESSIVE_TRANSIT_SPEED.message(p.tripId, p.peakSpeedKmh),
        ...findGtfsSpan(lines, tripLine, p.tripId),
      });
    }

    if (p.finalSoc < 10.0) {
      diags.push({
        code: GtfsErrorCode.BATTERY_DEPLETION.code,
        rule: GtfsErrorCode.BATTERY_DEPLETION.rule,
        severity: GtfsErrorCode.BATTERY_DEPLETION.severity,
        message: GtfsErrorCode.BATTERY_DEPLETION.message(p.tripId, p.finalSoc),
        ...findGtfsSpan(lines, tripLine, p.tripId),
      });
    }
  }

  return diags;
}
