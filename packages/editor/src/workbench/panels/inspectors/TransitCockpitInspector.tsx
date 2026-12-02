// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useMemo, useState } from "react";
import { InspectorTabs } from "./InspectorTabs.js";

const CsvViewer = React.lazy(() => import("../../../internal/CsvViewer").then((m) => ({ default: m.CsvViewer })));

export interface TransitCockpitInspectorProps {
  code: string;
  lines: string[];
  colorMode: "dark" | "light";
  projectFiles?: Record<string, string> | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

interface TransitStop {
  id: string;
  name: string;
  distanceKm: number;
}

interface TransitTrip {
  id: string;
  routeId: string;
  vehicleId: string;
  depTimeH: number;
  arrTimeH: number;
  startDistKm: number;
  endDistKm: number;
  batteryStartSoc: number;
  batteryEndSoc: number;
  energyKwh: number;
  line: number;
}

const BASELINE_STOPS: TransitStop[] = [
  { id: "DEPOT", name: "Central Metro Depot", distanceKm: 0.0 },
  { id: "STA_1", name: "Civic Center / Market", distanceKm: 3.8 },
  { id: "STA_2", name: "Innovation District", distanceKm: 8.2 },
  { id: "STA_3", name: "University Campus", distanceKm: 14.5 },
  { id: "TERM", name: "Regional Airport Terminal", distanceKm: 22.0 },
];

type GtfsTableKind = "stops" | "routes" | "trips" | "stop_times";

interface ParsedCsvRow {
  values: Record<string, string>;
  line: number;
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function parseCsvTable(text: string): { headers: string[]; rows: ParsedCsvRow[] } {
  const rawLines = text.split(/\r?\n/);
  let headers: string[] = [];
  const rows: ParsedCsvRow[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.replace(/^\uFEFF/, "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cols = splitCsvLine(trimmed);
    if (headers.length === 0) {
      headers = cols.map((h) => h.toLowerCase());
      continue;
    }
    const values: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c]!;
      if (key) values[key] = cols[c] ?? "";
    }
    rows.push({ values, line: i + 1 });
  }
  return { headers, rows };
}

function classifyGtfsHeaders(headers: string[]): GtfsTableKind | null {
  const set = new Set(headers);
  if (
    set.has("stop_id") &&
    (set.has("stop_lat") || set.has("stop_lon") || set.has("stop_name")) &&
    !set.has("trip_id")
  ) {
    return "stops";
  }
  if (
    set.has("route_id") &&
    (set.has("route_short_name") || set.has("route_long_name") || set.has("route_type")) &&
    !set.has("trip_id")
  ) {
    return "routes";
  }
  if (set.has("trip_id") && (set.has("arrival_time") || set.has("departure_time") || set.has("stop_sequence"))) {
    return "stop_times";
  }
  if (set.has("trip_id") && set.has("route_id")) {
    return "trips";
  }
  return null;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const earthRadiusKm = 6371.0;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseGtfsTimeH(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!m) return null;
  const h = Number.parseInt(m[1]!, 10);
  const min = Number.parseInt(m[2]!, 10);
  const sec = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec)) return null;
  return h + min / 60 + sec / 3600;
}

export const TransitCockpitInspector: React.FC<TransitCockpitInspectorProps> = ({
  code,
  lines,
  colorMode,
  projectFiles,
  onRevealLine,
}) => {
  const [subTab, setSubTab] = useState<"marey" | "charging" | "fleet" | "table">("marey");
  const [selectedTripId, setSelectedTripId] = useState<string | null>(null);

  const isDark = colorMode === "dark";
  const borderCol = "var(--color-border-default, rgba(148, 163, 184, 0.18))";
  const cardBg = "var(--bgColor-muted, var(--ms-bg-elv))";
  const textPrimary = "var(--color-fg-default, #c9d1d9)";
  const textMuted = "var(--color-fg-muted, #8b949e)";
  const statusPassFg = isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)";
  const statusFailFg = isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)";
  const statusWarnFg = isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)";

  // Parse multi-file GTFS feeds (stops.txt, routes.txt, trips.txt, stop_times.txt) from projectFiles & code
  const { stops, trips, hasRealStops, hasRealRoutes, hasRealTrips, hasRealStopTimes, activeTables } = useMemo(() => {
    const tables: Partial<Record<GtfsTableKind, { headers: string[]; rows: ParsedCsvRow[]; fromCode: boolean }>> = {};

    const loadFromFile = (name: GtfsTableKind, text: string, fromCode: boolean) => {
      const parsed = parseCsvTable(text);
      if (parsed.headers.length > 0 && parsed.rows.length > 0) {
        tables[name] = { ...parsed, fromCode };
      }
    };

    if (projectFiles) {
      for (const [filePath, content] of Object.entries(projectFiles)) {
        if (typeof content !== "string") continue;
        const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
        if (base === "stops.txt") loadFromFile("stops", content, false);
        else if (base === "routes.txt") loadFromFile("routes", content, false);
        else if (base === "trips.txt") loadFromFile("trips", content, false);
        else if (base === "stop_times.txt") loadFromFile("stop_times", content, false);
      }
    }

    // Also classify active editor buffer `code` (takes priority over stale projectFiles entry)
    const codeParsed = parseCsvTable(code);
    const codeKind = classifyGtfsHeaders(codeParsed.headers);
    if (codeKind && codeParsed.rows.length > 0) {
      tables[codeKind] = { ...codeParsed, fromCode: true };
    }

    // 1. Parse routes.txt
    const routeNameById = new Map<string, string>();
    const routesTable = tables.routes;
    if (routesTable) {
      for (const r of routesTable.rows) {
        const rid = r.values["route_id"];
        if (!rid) continue;
        const label = r.values["route_short_name"] || r.values["route_long_name"] || rid;
        routeNameById.set(rid, label);
      }
    }
    const realRoutes = routeNameById.size > 0;

    // 2. Parse trips.txt
    const tripMetaById = new Map<string, { routeId: string; line: number; order: number }>();
    const tripsTable = tables.trips;
    if (tripsTable) {
      tripsTable.rows.forEach((r, idx) => {
        const tid = r.values["trip_id"];
        if (!tid) return;
        const rawRoute = r.values["route_id"] ?? "";
        const routeLabel = routeNameById.get(rawRoute) ?? (rawRoute || "Route-38R");
        tripMetaById.set(tid, {
          routeId: routeLabel,
          line: tripsTable.fromCode ? r.line : 1,
          order: idx,
        });
      });
    }
    const realTrips = tripMetaById.size > 0;

    // 3. Parse stop_times.txt grouped by trip_id
    interface StopTimeEntry {
      tripId: string;
      stopId: string;
      seq: number;
      depTimeH: number | null;
      arrTimeH: number | null;
      line: number;
    }
    const stopTimesByTrip = new Map<string, StopTimeEntry[]>();
    const stopTimesTable = tables.stop_times;
    let realStopTimes = false;
    if (stopTimesTable) {
      stopTimesTable.rows.forEach((r, idx) => {
        const tid = r.values["trip_id"];
        const sid = r.values["stop_id"] ?? "";
        if (!tid) return;
        const seqVal = Number(r.values["stop_sequence"]);
        const depTimeH = parseGtfsTimeH(r.values["departure_time"] || r.values["arrival_time"]);
        const arrTimeH = parseGtfsTimeH(r.values["arrival_time"] || r.values["departure_time"]);
        if (depTimeH !== null || arrTimeH !== null) {
          realStopTimes = true;
        }
        const arr = stopTimesByTrip.get(tid) ?? [];
        arr.push({
          tripId: tid,
          stopId: sid,
          seq: Number.isFinite(seqVal) ? seqVal : idx,
          depTimeH,
          arrTimeH,
          line: stopTimesTable.fromCode ? r.line : 1,
        });
        stopTimesByTrip.set(tid, arr);
      });
      for (const arr of stopTimesByTrip.values()) {
        arr.sort((a, b) => a.seq - b.seq);
      }
    }

    // 4. Parse stops.txt and compute cumulative Haversine distance along corridor
    const rawStopsById = new Map<string, { id: string; name: string; lat: number; lon: number; hasCoords: boolean }>();
    const stopsOrderInFile: string[] = [];
    const stopsTable = tables.stops;
    let hasGeoCoords = false;
    if (stopsTable) {
      for (const r of stopsTable.rows) {
        const sid = r.values["stop_id"];
        if (!sid) continue;
        const name = r.values["stop_name"] || sid;
        const lat = Number.parseFloat(r.values["stop_lat"] ?? "");
        const lon = Number.parseFloat(r.values["stop_lon"] ?? "");
        const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
        if (hasCoords) hasGeoCoords = true;
        if (!rawStopsById.has(sid)) stopsOrderInFile.push(sid);
        rawStopsById.set(sid, { id: sid, name, lat, lon, hasCoords });
      }
    }

    let orderedStopIds: string[] = [];
    if (rawStopsById.size > 0) {
      // Derive corridor stop order from the longest trip in stop_times.txt if available
      let longestTripStops: StopTimeEntry[] = [];
      for (const stList of stopTimesByTrip.values()) {
        if (stList.length > longestTripStops.length) {
          longestTripStops = stList;
        }
      }
      const seen = new Set<string>();
      for (const st of longestTripStops) {
        if (rawStopsById.has(st.stopId) && !seen.has(st.stopId)) {
          seen.add(st.stopId);
          orderedStopIds.push(st.stopId);
        }
      }
      for (const sid of stopsOrderInFile) {
        if (!seen.has(sid)) {
          seen.add(sid);
          orderedStopIds.push(sid);
        }
      }
    }

    let parsedStops: TransitStop[] = [];
    let realStops = false;
    if (orderedStopIds.length > 0) {
      let cumDistKm = 0;
      let prevStop: { lat: number; lon: number; hasCoords: boolean } | null = null;
      parsedStops = orderedStopIds.map((sid, idx) => {
        const st = rawStopsById.get(sid)!;
        if (idx > 0 && prevStop) {
          if (st.hasCoords && prevStop.hasCoords) {
            cumDistKm += haversineKm(prevStop.lat, prevStop.lon, st.lat, st.lon);
          } else {
            cumDistKm += 4.0;
          }
        }
        prevStop = st;
        return {
          id: st.id,
          name: st.name,
          distanceKm: Number(cumDistKm.toFixed(2)),
        };
      });
      realStops = parsedStops.length >= 2 && hasGeoCoords;
    } else {
      parsedStops = BASELINE_STOPS;
    }

    const stopDistById = new Map<string, number>();
    for (const st of parsedStops) {
      stopDistById.set(st.id, st.distanceKm);
    }
    const corridorMaxKm = parsedStops[parsedStops.length - 1]?.distanceKm ?? 22.0;

    // 5. Assemble TransitTrip list from stop_times.txt -> trips.txt -> line regex fallback
    const parsedTrips: TransitTrip[] = [];
    if (stopTimesByTrip.size > 0) {
      let idx = 0;
      for (const [tid, stList] of stopTimesByTrip.entries()) {
        const first = stList[0]!;
        const last = stList[stList.length - 1]!;
        const fallbackDep = 6.0 + idx * 0.75;
        const depTimeH = first.depTimeH ?? first.arrTimeH ?? fallbackDep;
        const arrTimeH = last.arrTimeH ?? last.depTimeH ?? depTimeH + 0.85;
        const startDistKm = stopDistById.get(first.stopId) ?? 0;
        const endDistKm = stopDistById.get(last.stopId) ?? corridorMaxKm;
        const tripDistKm = Math.abs(endDistKm - startDistKm);
        const energyKwh = realStops && tripDistKm > 0 ? Number((tripDistKm * 1.75).toFixed(1)) : 38.5;
        const meta = tripMetaById.get(tid);
        const startSoc = Math.max(0.25, 0.95 - ((idx * 0.04) % 0.4));
        const socDrop = Math.min(0.45, energyKwh / 225);
        parsedTrips.push({
          id: tid,
          routeId: meta?.routeId ?? "Route-38R",
          vehicleId: `BEB-${101 + idx}`,
          depTimeH,
          arrTimeH: arrTimeH >= depTimeH ? arrTimeH : depTimeH + 0.5,
          startDistKm,
          endDistKm: endDistKm !== startDistKm ? endDistKm : corridorMaxKm,
          batteryStartSoc: startSoc,
          batteryEndSoc: Math.max(0.1, startSoc - socDrop),
          energyKwh,
          line: stopTimesTable?.fromCode ? first.line : (meta?.line ?? first.line),
        });
        idx++;
      }
    } else if (tripMetaById.size > 0) {
      let idx = 0;
      for (const [tid, meta] of tripMetaById.entries()) {
        const dep = 6.0 + idx * 0.75;
        const arr = dep + 0.85;
        parsedTrips.push({
          id: tid,
          routeId: meta.routeId,
          vehicleId: `BEB-${101 + idx}`,
          depTimeH: dep,
          arrTimeH: arr,
          startDistKm: 0,
          endDistKm: corridorMaxKm,
          batteryStartSoc: 0.95 - ((idx * 0.04) % 0.4),
          batteryEndSoc: 0.78 - ((idx * 0.04) % 0.4),
          energyKwh: 38.5,
          line: meta.line,
        });
        idx++;
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]!.trim();
        const tripMatch = /(?:trip_id|TRIP)\s*[:=,]?\s*["']?([A-Za-z0-9_-]+)["']?/i.exec(l);
        if (tripMatch) {
          const idx = parsedTrips.length;
          const dep = 6.0 + idx * 0.75;
          const arr = dep + 0.85;
          parsedTrips.push({
            id: tripMatch[1]!,
            routeId: "Route-38R",
            vehicleId: `BEB-${101 + idx}`,
            depTimeH: dep,
            arrTimeH: arr,
            startDistKm: 0,
            endDistKm: corridorMaxKm,
            batteryStartSoc: 0.95 - ((idx * 0.04) % 0.4),
            batteryEndSoc: 0.78 - ((idx * 0.04) % 0.4),
            energyKwh: 38.5,
            line: i + 1,
          });
        }
      }
    }

    const activeList: string[] = [];
    if (realStops) activeList.push("stops.txt");
    if (realRoutes) activeList.push("routes.txt");
    if (realTrips) activeList.push("trips.txt");
    if (realStopTimes) activeList.push("stop_times.txt");

    return {
      stops: parsedStops,
      trips: parsedTrips,
      hasRealStops: realStops,
      hasRealRoutes: realRoutes,
      hasRealTrips: realTrips,
      hasRealStopTimes: realStopTimes,
      activeTables: activeList,
    };
  }, [code, lines, projectFiles]);

  // Hourly depot load profile derived from parsed trip energy demand (returns all zeros when no trips are present)
  const hourlyDepotKw = useMemo(() => {
    const profile = new Array<number>(24).fill(0);
    for (const trip of trips) {
      const chargeHour = Math.max(0, Math.min(23, Math.floor(trip.arrTimeH)));
      profile[chargeHour] = (profile[chargeHour] ?? 0) + trip.energyKwh;
    }
    return profile;
  }, [trips]);

  const totalDailyKwh = trips.reduce((acc, t) => acc + t.energyKwh, 0);
  const peakDepotKw = hourlyDepotKw.length > 0 ? Math.max(...hourlyDepotKw) : 0;

  // Marey SVG dimensions
  const svgW = 680;
  const svgH = 240;
  const mPadL = 120;
  const mPadR = 25;
  const mPadT = 20;
  const mPadB = 30;

  const minTimeH = trips.length > 0 ? Math.min(5.0, Math.floor(Math.min(...trips.map((t) => t.depTimeH)))) : 5.0;
  const maxTimeH = trips.length > 0 ? Math.max(20.0, Math.ceil(Math.max(...trips.map((t) => t.arrTimeH)))) : 20.0;
  const maxDistKm = Math.max(stops[stops.length - 1]?.distanceKm ?? 22.0, 0.1);

  const toTimeSvgX = (tH: number) => {
    const ratio = (tH - minTimeH) / Math.max(1e-3, maxTimeH - minTimeH);
    return mPadL + ratio * (svgW - mPadL - mPadR);
  };

  const toDistSvgY = (distKm: number) => {
    const ratio = distKm / maxDistKm;
    return mPadT + ratio * (svgH - mPadT - mPadB);
  };

  const hasAnyRealGtfs = activeTables.length > 0;
  const missingGtfsParts: string[] = [];
  if (!hasRealStops) missingGtfsParts.push("corridor stops");
  if (!hasRealStopTimes) missingGtfsParts.push("departure/arrival times");
  if (!hasRealRoutes) missingGtfsParts.push("route names");
  if (!hasRealTrips) missingGtfsParts.push("trip metadata");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, color: textPrimary, fontSize: 13 }}>
      {/* Header & Sub-navigation */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          paddingBottom: 10,
          borderBottom: `1px solid ${borderCol}`,
        }}
      >
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, color: "var(--fgColor-accent, var(--ms-brand))" }}>
            Transit Electrification & Fleet Charging Cockpit
          </div>
          <div style={{ fontSize: 12, color: textMuted }}>
            Marey Stringline Schedules, Battery Electric Bus (BEB) SOC & Smart Charging
          </div>
        </div>

        <InspectorTabs
          ariaLabel="Transit cockpit views"
          value={subTab}
          onChange={(id) => setSubTab(id as "marey" | "charging" | "fleet" | "table")}
          tabs={[
            { id: "marey", label: `Marey Stringline (${trips.length} Trips)` },
            { id: "charging", label: "Depot Grid & Load Profile" },
            { id: "fleet", label: "Battery SOC Schedule" },
            { id: "table", label: "Feed Table" },
          ]}
        />
      </div>

      <div
        role="status"
        style={{
          padding: "7px 11px",
          borderRadius: 6,
          border: hasAnyRealGtfs
            ? "1px solid var(--ms-status-pass-border, rgba(5,150,105,0.3))"
            : "1px solid var(--ms-status-info-border, rgba(8,145,178,0.3))",
          backgroundColor: hasAnyRealGtfs
            ? "var(--ms-status-pass-bg, rgba(5,150,105,0.08))"
            : "var(--ms-status-info-bg, rgba(8,145,178,0.08))",
          color: textMuted,
          fontSize: 12,
        }}
      >
        {hasAnyRealGtfs ? (
          <>
            Active GTFS feed tables: <strong>{activeTables.join(", ")}</strong>
            {hasRealStops ? " (Haversine corridor distances)" : ""}.{" "}
            {missingGtfsParts.length > 0
              ? `Baseline fallbacks used for missing ${missingGtfsParts.join(", ")}, BEB energy rate, and 1500 kW depot transformer headroom.`
              : "BEB energy rate (1.75 kWh/km) and 1500 kW depot transformer headroom reflect electrification assumptions."}
          </>
        ) : (
          <>
            Baseline estimates active: corridor stops, departure/arrival times, BEB trip energy (38.5 kWh/run), and 1500
            kW depot transformer headroom reflect estimated baseline electrification assumptions unless GTFS tables (
            <code>stops.txt</code>, <code>routes.txt</code>, <code>trips.txt</code>, <code>stop_times.txt</code>) are
            provided.
          </>
        )}
      </div>

      {subTab === "table" && (
        <div style={{ height: 460, borderRadius: 8, overflow: "hidden", border: `1px solid ${borderCol}` }}>
          <React.Suspense fallback={null}>
            <CsvViewer
              viewConfig={{ code, format: "csv", initialMode: "table", title: "gtfs_feed.txt" }}
              dialect="gtfs"
              isFullScreen
              onRevealLine={onRevealLine}
            />
          </React.Suspense>
        </div>
      )}

      {/* KPI Ribbon */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 10 }}>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Fleet Scheduled Trips</div>
          <div style={{ fontSize: 16, fontWeight: 700, fontFamily: "monospace" }}>{trips.length} runs</div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Total Fleet Energy</div>
          <div
            style={{
              fontSize: 16,
              fontWeight: 700,
              fontFamily: "monospace",
              color: "var(--fgColor-accent, var(--ms-brand))",
            }}
          >
            {totalDailyKwh.toFixed(1)} kWh
          </div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Peak Depot Demand</div>
          <div
            style={{
              fontSize: 16,
              fontWeight: 700,
              fontFamily: "monospace",
              color: peakDepotKw > 1000 ? statusWarnFg : statusPassFg,
            }}
          >
            {peakDepotKw.toFixed(0)} kW
          </div>
        </div>
        <div
          style={{ padding: "8px 12px", borderRadius: 6, backgroundColor: cardBg, border: `1px solid ${borderCol}` }}
        >
          <div style={{ fontSize: 12, color: textMuted }}>Transformer Headroom</div>
          <div style={{ fontSize: 16, fontWeight: 700, fontFamily: "monospace", color: statusPassFg }}>
            {(1500 - peakDepotKw).toFixed(0)} kW
          </div>
        </div>
      </div>

      {/* ── View 1: Marey Stringline Diagram ── */}
      {subTab === "marey" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              Marey Time-Distance Trajectories (Departure Time → Arrival Distance)
            </div>
            <div style={{ fontSize: 12, color: textMuted }}>
              Click any trajectory line to jump to GTFS stop_times definition
            </div>
          </div>

          {trips.length === 0 ? (
            <div style={{ padding: "24px 12px", textAlign: "center", fontSize: 12, color: textMuted }}>
              No GTFS <code>trip_id</code> / <code>TRIP</code> entries parsed in this document. Switch to Feed Table or
              add trip records to view Marey trajectories.
            </div>
          ) : (
            <svg width="100%" height={svgH} viewBox={`0 0 ${svgW} ${svgH}`} style={{ overflow: "visible" }}>
              {/* Station Horizontal Guide Lines */}
              {stops.map((st) => {
                const y = toDistSvgY(st.distanceKm);
                return (
                  <g key={st.id}>
                    <line
                      x1={mPadL}
                      y1={y}
                      x2={svgW - mPadR}
                      y2={y}
                      stroke={isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)"}
                      strokeDasharray="2 2"
                    />
                    <text x={mPadL - 8} y={y + 3} fill={textMuted} fontSize={10} textAnchor="end">
                      {st.name} ({st.distanceKm}km)
                    </text>
                  </g>
                );
              })}

              {/* Time Vertical Grid Lines */}
              {[5, 7, 9, 11, 13, 15, 17, 19].map((hour) => {
                const x = toTimeSvgX(hour);
                return (
                  <g key={hour}>
                    <line
                      x1={x}
                      y1={mPadT}
                      x2={x}
                      y2={svgH - mPadB}
                      stroke={isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)"}
                      strokeDasharray="3 3"
                    />
                    <text
                      x={x}
                      y={svgH - mPadB + 14}
                      fill={textMuted}
                      fontSize={10}
                      textAnchor="middle"
                      fontFamily="monospace"
                    >
                      {String(hour).padStart(2, "0")}:00
                    </text>
                  </g>
                );
              })}

              {/* Trajectory Stringlines */}
              {trips.map((t) => {
                const x1 = toTimeSvgX(t.depTimeH);
                const y1 = toDistSvgY(t.startDistKm);
                const x2 = toTimeSvgX(t.arrTimeH);
                const y2 = toDistSvgY(t.endDistKm);
                const isSelected = selectedTripId === t.id;

                return (
                  <g
                    key={t.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setSelectedTripId(t.id);
                      onRevealLine?.(t.line, `Trip ${t.id}`);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedTripId(t.id);
                        onRevealLine?.(t.line, `Trip ${t.id}`);
                      }
                    }}
                    style={{ cursor: "pointer" }}
                  >
                    <line
                      x1={x1}
                      y1={y1}
                      x2={x2}
                      y2={y2}
                      stroke={isSelected ? statusWarnFg : "var(--fgColor-accent, var(--ms-brand))"}
                      strokeWidth={isSelected ? 3 : 1.8}
                      opacity={isSelected ? 1.0 : 0.8}
                    />
                    <circle cx={x1} cy={y1} r={3} fill="var(--fgColor-accent, var(--ms-brand))" />
                    <circle cx={x2} cy={y2} r={3} fill={statusPassFg} />
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      )}

      {/* ── View 2: Depot Grid Load & Power ── */}
      {subTab === "charging" && (
        <div style={{ padding: 14, borderRadius: 8, border: `1px solid ${borderCol}`, backgroundColor: cardBg }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              24-Hour Depot Fleet Charging Power Profile & Transformer Limit
            </div>
            <div style={{ display: "flex", gap: 14, fontSize: 12 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 12,
                    height: 2,
                    backgroundColor: statusFailFg,
                    borderTop: `2px dashed ${statusFailFg}`,
                  }}
                />{" "}
                1500 kW Capacity Limit
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 10,
                    height: 10,
                    backgroundColor: "var(--fgColor-accent, var(--ms-brand))",
                    borderRadius: 2,
                  }}
                />{" "}
                Aggregated EVSE Load
              </span>
            </div>
          </div>

          {/* Load Curve SVG */}
          <svg width="100%" height={180} viewBox="0 0 600 180" style={{ overflow: "visible" }}>
            {/* Limit Line at 1500 kW */}
            <line x1={40} y1={25} x2={580} y2={25} stroke={statusFailFg} strokeWidth={1.5} strokeDasharray="4 4" />
            <text x={585} y={29} fill={statusFailFg} fontSize={10} fontFamily="monospace">
              1500 kW
            </text>

            {/* Bars for 24h load */}
            {hourlyDepotKw.map((kw, h) => {
              const x = 45 + h * 22;
              const barH = (kw / 1600) * 125;
              const y = 150 - barH;
              return (
                <g key={h}>
                  <rect x={x} y={y} width={16} height={barH} rx={2} fill="#388bfd" opacity={0.75} />
                  {h % 3 === 0 && (
                    <text x={x + 8} y={165} fill={textMuted} fontSize={9} textAnchor="middle" fontFamily="monospace">
                      {String(h).padStart(2, "0")}h
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}

      {/* ── View 3: Fleet Battery Schedule ── */}
      {subTab === "fleet" && (
        <div style={{ borderRadius: 8, border: `1px solid ${borderCol}`, overflowX: "auto", backgroundColor: cardBg }}>
          {trips.length === 0 ? (
            <div style={{ padding: "24px 12px", textAlign: "center", fontSize: 12, color: textMuted }}>
              No GTFS trips parsed for battery SOC scheduling.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr
                  style={{
                    borderBottom: `1px solid ${borderCol}`,
                    backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.04)",
                    textAlign: "left",
                  }}
                >
                  <th style={{ padding: "8px 12px" }}>Trip ID</th>
                  <th style={{ padding: "8px 12px" }}>Route</th>
                  <th style={{ padding: "8px 12px" }}>Vehicle ID</th>
                  <th style={{ padding: "8px 12px" }}>Schedule (Dep-Arr)</th>
                  <th style={{ padding: "8px 12px" }}>Energy Consumption</th>
                  <th style={{ padding: "8px 12px" }}>SOC Departure</th>
                  <th style={{ padding: "8px 12px" }}>SOC Arrival</th>
                </tr>
              </thead>
              <tbody>
                {trips.map((t) => (
                  <tr
                    key={t.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onRevealLine?.(t.line, `Trip ${t.id}`)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onRevealLine?.(t.line, `Trip ${t.id}`);
                      }
                    }}
                    style={{
                      borderBottom: `1px solid ${borderCol}`,
                      cursor: "pointer",
                      backgroundColor: selectedTripId === t.id ? "var(--ms-brand-soft)" : "transparent",
                    }}
                  >
                    <td style={{ padding: "8px 12px", fontFamily: "monospace", fontWeight: 600 }}>{t.id}</td>
                    <td style={{ padding: "8px 12px" }}>{t.routeId}</td>
                    <td
                      style={{
                        padding: "8px 12px",
                        fontFamily: "monospace",
                        color: "var(--fgColor-accent, var(--ms-brand))",
                      }}
                    >
                      {t.vehicleId}
                    </td>
                    <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>
                      {Math.floor(t.depTimeH)}:{String(Math.round((t.depTimeH % 1) * 60)).padStart(2, "0")} →{" "}
                      {Math.floor(t.arrTimeH)}:{String(Math.round((t.arrTimeH % 1) * 60)).padStart(2, "0")}
                    </td>
                    <td style={{ padding: "8px 12px", fontFamily: "monospace" }}>{t.energyKwh.toFixed(1)} kWh</td>
                    <td style={{ padding: "8px 12px", fontFamily: "monospace", color: statusPassFg }}>
                      {Math.round(t.batteryStartSoc * 100)}%
                    </td>
                    <td
                      style={{
                        padding: "8px 12px",
                        fontFamily: "monospace",
                        color: t.batteryEndSoc < 0.3 ? statusFailFg : statusPassFg,
                      }}
                    >
                      {Math.round(t.batteryEndSoc * 100)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};
