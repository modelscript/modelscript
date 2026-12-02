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
import { renderRinexSkyplotSvg } from "../diagram/index.js";
import { lintRinex } from "../lints/index.js";
import { formatRinexTimestamp, parseRinex } from "../parser/index.js";
import { computeAzEl, computeSatelliteEcef, ecefToGeodetic } from "../solver/index.js";
import type { RinexDocument, SatelliteGeometryInfo } from "../types.js";

type RinexTabId = "skyplot" | "satellites" | "records" | "lints";

function buildDisplaySatellites(doc: RinexDocument, companionNav?: RinexDocument | null): SatelliteGeometryInfo[] {
  const rxPos = doc.header.approxPositionXyz ?? { x: 4075580.0, y: 931853.0, z: 4801568.0 };

  const ephemSource =
    doc.fileType === "N" && doc.ephemerides.length > 0
      ? doc.ephemerides
      : companionNav && companionNav.ephemerides.length > 0
        ? companionNav.ephemerides
        : null;

  if (doc.fileType === "N" && ephemSource) {
    return ephemSource.map((ephem) => {
      const sv = computeSatelliteEcef(ephem, ephem.toe);
      const { azimuthDeg, elevationDeg } = computeAzEl(rxPos, sv.position);
      const rho = Math.hypot(sv.position.x - rxPos.x, sv.position.y - rxPos.y, sv.position.z - rxPos.z);
      return {
        prn: ephem.prn,
        azimuthDeg,
        elevationDeg,
        pseudorangeM: rho,
        computedRangeM: rho,
        residualM: sv.relativisticCorrectionSec * 299792458.0,
        satPos: sv.position,
      };
    });
  }

  const firstEpoch = doc.epochs[0];
  if (!firstEpoch) return [];

  const ephemByPrn = new Map((ephemSource ?? []).map((e) => [e.prn.toUpperCase(), e]));

  return firstEpoch.satellites.map((sat, idx) => {
    const pr =
      sat.observations["C1"]?.value ?? sat.observations["P1"]?.value ?? sat.observations["P2"]?.value ?? 22_000_000;
    const ephem = ephemByPrn.get(sat.prn.toUpperCase());
    if (ephem) {
      const sv = computeSatelliteEcef(ephem, ephem.toe);
      const { azimuthDeg, elevationDeg } = computeAzEl(rxPos, sv.position);
      const rho = Math.hypot(sv.position.x - rxPos.x, sv.position.y - rxPos.y, sv.position.z - rxPos.z);
      return {
        prn: sat.prn,
        azimuthDeg,
        elevationDeg,
        pseudorangeM: pr,
        computedRangeM: rho,
        residualM: pr - rho,
        satPos: sv.position,
      };
    }
    const az = (((sat.prnNumber * 37 + idx * 29) % 360) + 360) % 360;
    const el = 15 + ((sat.prnNumber * 13 + idx * 17) % 68);
    return {
      prn: sat.prn,
      azimuthDeg: az,
      elevationDeg: el,
      pseudorangeM: pr,
      computedRangeM: pr,
      residualM: (idx % 2 === 0 ? 1 : -1) * ((sat.prnNumber % 7) * 0.12),
      satPos: { x: 0, y: 0, z: 0 },
    };
  });
}

export const RinexPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  projectFiles,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<RinexTabId>("skyplot");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        doc: null as RinexDocument | null,
        satellites: [] as SatelliteGeometryInfo[],
        lints: [] as ReturnType<typeof lintRinex>,
        hasExactEphemeris: false,
        error: undefined as string | undefined,
      };
    }
    try {
      const doc = parseRinex(code);
      const lints = lintRinex(doc);
      let companionNav: RinexDocument | null = null;
      if (doc.fileType !== "N" && projectFiles) {
        const navEntry = Object.entries(projectFiles).find(([name]) => /\.(nav|\d\dn)$/i.test(name));
        if (navEntry && navEntry[1].trim()) {
          try {
            companionNav = parseRinex(navEntry[1]);
          } catch {
            companionNav = null;
          }
        }
      }
      const satellites = buildDisplaySatellites(doc, companionNav);
      const hasExactEphemeris = Boolean(doc.fileType === "N" || companionNav);
      return { doc, satellites, lints, hasExactEphemeris, error: undefined };
    } catch (err) {
      return {
        doc: null,
        satellites: [],
        lints: [],
        hasExactEphemeris: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code, projectFiles]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.doc?.header.markerName ||
    (computed.doc?.fileType === "N" ? "RINEX v2 Navigation Ephemeris" : "RINEX v2 GNSS Observation");

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderRinexSkyplotSvg(computed.satellites, {
        title,
        darkMode: colorMode !== "light",
      });
    } catch {
      return "";
    }
  }, [computed.doc, computed.satellites, title, colorMode]);

  const satelliteColumns = useMemo<PanelDataGridColumn<SatelliteGeometryInfo>[]>(
    () => [
      { key: "prn", label: "PRN", mono: true, sortValue: (s) => s.prn, render: (s) => <strong>{s.prn}</strong> },
      {
        key: "azimuthDeg",
        label: "Azimuth (°)",
        align: "right",
        mono: true,
        sortValue: (s) => s.azimuthDeg,
        render: (s) => s.azimuthDeg.toFixed(1),
      },
      {
        key: "elevationDeg",
        label: "Elevation (°)",
        align: "right",
        mono: true,
        sortValue: (s) => s.elevationDeg,
        render: (s) => s.elevationDeg.toFixed(1),
      },
      {
        key: "pseudorangeM",
        label: "Pseudorange (m)",
        align: "right",
        mono: true,
        sortValue: (s) => s.pseudorangeM,
        render: (s) => s.pseudorangeM.toFixed(3),
      },
      {
        key: "residualM",
        label: "Residual (m)",
        align: "right",
        mono: true,
        sortValue: (s) => s.residualM,
        render: (s) => s.residualM.toFixed(4),
      },
    ],
    [],
  );

  type EphemRow = RinexDocument["ephemerides"][number];
  const ephemColumns = useMemo<PanelDataGridColumn<EphemRow>[]>(
    () => [
      { key: "prn", label: "PRN", mono: true, sortValue: (ep) => ep.prn, render: (ep) => <strong>{ep.prn}</strong> },
      {
        key: "toc",
        label: "Toc",
        mono: true,
        sortValue: (ep) => formatRinexTimestamp(ep.toc),
        render: (ep) => formatRinexTimestamp(ep.toc),
      },
      {
        key: "sqrtA",
        label: "sqrt(A)",
        align: "right",
        mono: true,
        sortValue: (ep) => ep.sqrtA,
        render: (ep) => ep.sqrtA.toFixed(4),
      },
      {
        key: "e",
        label: "Eccentricity",
        align: "right",
        mono: true,
        sortValue: (ep) => ep.e,
        render: (ep) => ep.e.toExponential(4),
      },
      {
        key: "svHealth",
        label: "Health",
        align: "right",
        mono: true,
        sortValue: (ep) => ep.svHealth,
        render: (ep) => ep.svHealth,
      },
    ],
    [],
  );

  type EpochRow = RinexDocument["epochs"][number];
  const epochColumns = useMemo<PanelDataGridColumn<EpochRow>[]>(
    () => [
      {
        key: "timestamp",
        label: "Epoch",
        mono: true,
        sortValue: (ep) => formatRinexTimestamp(ep.timestamp),
        render: (ep) => <strong>{formatRinexTimestamp(ep.timestamp)}</strong>,
      },
      {
        key: "epochFlag",
        label: "Flag",
        align: "right",
        mono: true,
        sortValue: (ep) => ep.epochFlag,
        render: (ep) => ep.epochFlag,
      },
      {
        key: "svCount",
        label: "SVs",
        align: "right",
        mono: true,
        sortValue: (ep) => ep.satellites.length,
        render: (ep) => ep.satellites.length,
      },
      {
        key: "prns",
        label: "PRNs",
        mono: true,
        sortValue: (ep) => ep.satellites.map((s) => s.prn).join(" "),
        render: (ep) => <span style={{ color: "var(--ms-text-2)" }}>{ep.satellites.map((s) => s.prn).join(" ")}</span>,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const doc = computed.doc;
    const ver = doc && Number.isFinite(doc.header.version) ? `v${doc.header.version.toFixed(2)}` : "—";
    const satCount = computed.satellites.length;
    const recordCount = doc ? (doc.fileType === "N" ? doc.ephemerides.length : doc.epochs.length) : 0;
    const approxGeo = doc?.header.approxPositionXyz ? ecefToGeodetic(doc.header.approxPositionXyz) : undefined;
    const diagCount = computed.lints.length;

    return [
      { label: "RINEX", value: `${ver} ${doc?.fileType ?? ""}`.trim(), tone: "info" },
      { label: "Satellites", value: satCount, tone: satCount >= 4 ? "success" : "warning" },
      { label: doc?.fileType === "N" ? "Ephemerides" : "Epochs", value: recordCount },
      ...(approxGeo
        ? [{ label: "Approx Lat/Lon", value: `${approxGeo.latDeg.toFixed(2)}°, ${approxGeo.lonDeg.toFixed(2)}°` }]
        : []),
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.doc, computed.satellites, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="RINEX v2 GNSS / GPS"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "RINEX v2", tone: "info" }}
        actions={
          <>
            {activeTab === "skyplot" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.("rinex-skyplot.svg", svg, "image/svg+xml")} disabled={!svg}>
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "rinex", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<RinexTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "skyplot", label: "Skyplot & Residuals" },
          { id: "satellites", label: "Satellites", count: computed.satellites.length },
          {
            id: "records",
            label: computed.doc?.fileType === "N" ? "Ephemerides" : "Epochs",
            count: computed.doc
              ? computed.doc.fileType === "N"
                ? computed.doc.ephemerides.length
                : computed.doc.epochs.length
              : 0,
          },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "skyplot" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {computed.doc && !computed.hasExactEphemeris && computed.satellites.length > 0 && (
            <div
              role="status"
              style={{
                padding: "6px 12px",
                fontSize: "11px",
                color: "var(--ms-status-warn-fg, #d97706)",
                background: "var(--ms-status-warn-bg, rgba(245,158,11,0.12))",
                borderBottom: "1px solid var(--ms-status-warn-border, rgba(245,158,11,0.3))",
                flexShrink: 0,
              }}
            >
              Estimated satellite geometry — add a companion <code>.nav</code> ephemeris file for exact Az/El &amp;
              pseudorange residuals.
            </div>
          )}
          <PanelSvgStage
            svg={svg}
            onRevealLine={host.onRevealLine}
            emptyMessage={computed.error ?? "Load a RINEX v2 (.obs / .nav / .rnx) file to render the GNSS skyplot."}
          />
        </div>
      )}

      {activeTab === "satellites" && (
        <PanelDataGrid
          rows={computed.satellites}
          columns={satelliteColumns}
          rowKey={(s, idx) => `${s.prn}-${idx}`}
          searchPlaceholder="Filter satellites by PRN…"
          emptyMessage={computed.error ?? "No GNSS satellites parsed."}
        />
      )}

      {activeTab === "records" &&
        (computed.doc?.fileType === "N" ? (
          <PanelDataGrid
            rows={computed.doc.ephemerides}
            columns={ephemColumns}
            rowKey={(ep, idx) => `${ep.prn}-${ep.line}-${idx}`}
            onRowClick={host.onRevealLine ? (ep) => host.onRevealLine?.(ep.line, ep.prn) : undefined}
            searchPlaceholder="Filter navigation ephemerides by PRN or Toc…"
            emptyMessage={computed.error ?? "No RINEX navigation ephemerides parsed."}
          />
        ) : (
          <PanelDataGrid
            rows={computed.doc?.epochs ?? []}
            columns={epochColumns}
            rowKey={(ep, idx) => `${ep.line}-${idx}`}
            onRowClick={host.onRevealLine ? (ep) => host.onRevealLine?.(ep.line) : undefined}
            searchPlaceholder="Filter observation epochs by timestamp or PRN…"
            emptyMessage={computed.error ?? "No RINEX observation epochs parsed."}
          />
        ))}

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
            <div style={{ color: "var(--ms-text-2)" }}>No RINEX lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => (
              <div
                key={`${d.code}-${idx}`}
                onClick={d.line && host.onRevealLine ? () => host.onRevealLine?.(d.line, d.code) : undefined}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  cursor: d.line && host.onRevealLine ? "pointer" : "default",
                }}
              >
                <span style={{ fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginRight: "6px" }}>
                  [{d.code}]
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

export default RinexPanel;
