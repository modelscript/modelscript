// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { renderNmea0183SkyplotSvg, renderNmea0183Svg, renderNmea0183TrackSvg } from "../diagram/index.js";
import { lintNmea0183 } from "../lints/index.js";
import { parseNmea0183 } from "../parser/index.js";
import { nmea0183ToCsv, nmea0183ToGpx } from "../projections/index.js";
import { solveNmeaTrack } from "../solver/index.js";

type NmeaTabId = "overview" | "track" | "skyplot" | "sentences" | "satellites" | "lints";

export const Nmea0183Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<NmeaTabId>("overview");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        doc: null,
        track: null,
        lints: [] as ReturnType<typeof lintNmea0183>,
        error: undefined as string | undefined,
      };
    }
    try {
      const doc = parseNmea0183(code);
      const track = solveNmeaTrack(doc);
      const lints = lintNmea0183(doc);
      return { doc, track, lints, error: undefined };
    } catch (err) {
      return {
        doc: null,
        track: null,
        lints: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "NMEA 0183 GPS & Marine Telemetry";

  const overviewSvg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderNmea0183Svg(computed.doc);
    } catch {
      return "";
    }
  }, [computed.doc]);

  const trackSvg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderNmea0183TrackSvg(computed.doc);
    } catch {
      return "";
    }
  }, [computed.doc]);

  const skyplotSvg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderNmea0183SkyplotSvg(computed.doc);
    } catch {
      return "";
    }
  }, [computed.doc]);

  const sentences = computed.doc?.sentences ?? [];
  const satellites = computed.doc?.satellites ?? [];

  type SentenceRow = (typeof sentences)[number];
  const sentenceColumns = useMemo<PanelDataGridColumn<SentenceRow>[]>(
    () => [
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortValue: (s) => s.line,
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.line}</span>,
      },
      {
        key: "address",
        label: "Address",
        mono: true,
        sortValue: (s) => `${s.delimiter}${s.address}`,
        render: (s) => <strong>{`${s.delimiter}${s.address}`}</strong>,
      },
      {
        key: "checksum",
        label: "Checksum",
        mono: true,
        sortValue: (s) => (s.checksumProvided ? `*${s.checksumProvided}` : "missing"),
        render: (s) => (
          <span
            style={{
              color: s.checksumValid ? "var(--ms-status-pass-fg, #059669)" : "var(--ms-status-fail-fg, #e11d48)",
            }}
          >
            {s.checksumProvided ? `*${s.checksumProvided}` : "missing"}
          </span>
        ),
      },
      {
        key: "fields",
        label: "Fields",
        mono: true,
        sortValue: (s) => s.fields.join(", "),
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.fields.join(", ")}</span>,
      },
    ],
    [],
  );

  type SatelliteRow = (typeof satellites)[number];
  const satelliteColumns = useMemo<PanelDataGridColumn<SatelliteRow>[]>(
    () => [
      {
        key: "talker",
        label: "Talker",
        mono: true,
        sortValue: (sat) => sat.talker,
        render: (sat) => <strong>{sat.talker}</strong>,
      },
      {
        key: "prn",
        label: "PRN",
        align: "right",
        mono: true,
        sortValue: (sat) => sat.prn,
        render: (sat) => sat.prn,
      },
      {
        key: "elevationDeg",
        label: "Elevation (°)",
        align: "right",
        mono: true,
        sortValue: (sat) => sat.elevationDeg ?? -1,
        render: (sat) => sat.elevationDeg ?? "—",
      },
      {
        key: "azimuthDeg",
        label: "Azimuth (°)",
        align: "right",
        mono: true,
        sortValue: (sat) => sat.azimuthDeg ?? -1,
        render: (sat) => sat.azimuthDeg ?? "—",
      },
      {
        key: "snrDbHz",
        label: "SNR (dB-Hz)",
        align: "right",
        mono: true,
        sortValue: (sat) => sat.snrDbHz ?? -1,
        render: (sat) => sat.snrDbHz ?? "—",
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const fixCount = computed.track?.epochs.length ?? 0;
    const distM = computed.track?.totalDistanceVincentyM ?? 0;
    const satCount = computed.doc?.satellites.length ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Fixes", value: fixCount, tone: fixCount > 0 ? "info" : "neutral" },
      { label: "Distance", value: distM >= 1000 ? `${(distM / 1000).toFixed(2)} km` : `${distM.toFixed(1)} m` },
      { label: "Satellites", value: satCount, tone: satCount >= 4 ? "success" : "neutral" },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.doc, computed.track, computed.lints]);

  const activeSvg = activeTab === "track" ? trackSvg : activeTab === "skyplot" ? skyplotSvg : overviewSvg;

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="NMEA 0183 Marine & GNSS"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "NMEA 0183", tone: "info" }}
        actions={
          <>
            {(activeTab === "overview" || activeTab === "track" || activeTab === "skyplot") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`nmea0183-${activeTab}.svg`, activeSvg, "image/svg+xml")}
                disabled={!activeSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {host.exportFile && computed.doc && (
              <>
                <PanelButton
                  onClick={() =>
                    host.exportFile?.("track.gpx", nmea0183ToGpx(computed.doc!, title), "application/gpx+xml")
                  }
                >
                  Export GPX
                </PanelButton>
                <PanelButton onClick={() => host.exportFile?.("track.csv", nmea0183ToCsv(computed.doc!), "text/csv")}>
                  Export CSV
                </PanelButton>
              </>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "nmea0183", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<NmeaTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "overview", label: "Track & Skyplot" },
          { id: "track", label: "2D Track", count: computed.track?.epochs.length ?? 0 },
          { id: "skyplot", label: "Skyplot", count: computed.doc?.satellites.length ?? 0 },
          { id: "sentences", label: "Sentences", count: computed.doc?.sentences.length ?? 0 },
          { id: "satellites", label: "Satellites", count: computed.doc?.satellites.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {(activeTab === "overview" || activeTab === "track" || activeTab === "skyplot") && (
        <PanelSvgStage
          svg={activeSvg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an NMEA 0183 (.nmea / .gps) log to render the track and skyplot."}
        />
      )}

      {activeTab === "sentences" && (
        <PanelDataGrid
          rows={sentences}
          columns={sentenceColumns}
          rowKey={(s) => `${s.line}-${s.index}`}
          onRowClick={host.onRevealLine ? (s) => host.onRevealLine?.(s.line, s.address) : undefined}
          searchPlaceholder="Filter NMEA sentences by address or fields…"
          emptyMessage={computed.error ?? "No NMEA 0183 sentences parsed."}
        />
      )}

      {activeTab === "satellites" && (
        <PanelDataGrid
          rows={satellites}
          columns={satelliteColumns}
          rowKey={(sat, idx) => `${sat.talker}-${sat.prn}-${idx}`}
          onRowClick={host.onRevealLine ? (sat) => host.onRevealLine?.(sat.line, String(sat.prn)) : undefined}
          searchPlaceholder="Filter satellites by talker or PRN…"
          emptyMessage={computed.error ?? "No GNSS satellites parsed."}
        />
      )}

      {activeTab === "lints" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No NMEA 0183 telemetry diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => (
              <div
                key={`${d.code}-${d.line}-${idx}`}
                onClick={() => host.onRevealLine?.(d.line)}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  cursor: host.onRevealLine ? "pointer" : "default",
                }}
              >
                <span style={{ fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginRight: "6px" }}>
                  [{d.code}] L{d.line}
                </span>
                <span>{d.message}</span>
              </div>
            ))
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default Nmea0183Panel;
