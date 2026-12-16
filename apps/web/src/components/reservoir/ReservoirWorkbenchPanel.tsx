// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useMemo, useState } from "react";

export interface ReservoirWorkbenchProfilePoint {
  timeDays: number;
  p10OilRate: number;
  p50OilRate: number;
  p90OilRate: number;
  p50WaterCut?: number;
  p50Pressure?: number;
}

export interface ReservoirWorkbenchTornadoItem {
  parameter: string;
  lowOutcomeOil: number;
  baseOutcomeOil: number;
  highOutcomeOil: number;
  swingOil: number;
  rankCorrelation: number;
}

export interface ReservoirWorkbenchChanItem {
  wellName: string;
  latestWor: number;
  worDerivativeSlope: number;
  flowRegime: "matrix-coning" | "fracture-channeling" | "normal-depletion";
}

export interface ReservoirWorkbenchReserves {
  fieldTitle: string;
  standard: "SPE-PRMS" | "SEC";
  stoiipBbl: number;
  proved1PBbl: number;
  provedPlusProbable2PBbl: number;
  provedProbablePossible3PBbl: number;
  provedNpvUsd: number;
  twoPNpvUsd: number;
  threePNpvUsd: number;
  provenanceHashPrefix?: string;
}

export interface ReservoirWorkbenchProps {
  fieldTitle?: string;
  profile?: ReservoirWorkbenchProfilePoint[];
  tornado?: ReservoirWorkbenchTornadoItem[];
  chanDiagnostics?: ReservoirWorkbenchChanItem[];
  reserves?: ReservoirWorkbenchReserves;
  fdpMarkdown?: string;
  rmpMarkdown?: string;
}

type WorkbenchTab = "forecast" | "surveillance" | "reserves" | "reports";

const DEFAULT_PROFILE: ReservoirWorkbenchProfilePoint[] = [
  { timeDays: 90, p10OilRate: 3400, p50OilRate: 2800, p90OilRate: 2250, p50WaterCut: 0.04, p50Pressure: 3680 },
  { timeDays: 180, p10OilRate: 3150, p50OilRate: 2520, p90OilRate: 1960, p50WaterCut: 0.12, p50Pressure: 3490 },
  { timeDays: 365, p10OilRate: 2780, p50OilRate: 2150, p90OilRate: 1540, p50WaterCut: 0.24, p50Pressure: 3180 },
  { timeDays: 730, p10OilRate: 2240, p50OilRate: 1680, p90OilRate: 1120, p50WaterCut: 0.41, p50Pressure: 2810 },
];

const DEFAULT_TORNADO: ReservoirWorkbenchTornadoItem[] = [
  {
    parameter: "permX (mD)",
    lowOutcomeOil: 1_120_000,
    baseOutcomeOil: 1_540_000,
    highOutcomeOil: 2_010_000,
    swingOil: 890_000,
    rankCorrelation: 0.84,
  },
  {
    parameter: "sigma (1/ft²)",
    lowOutcomeOil: 1_290_000,
    baseOutcomeOil: 1_540_000,
    highOutcomeOil: 1_780_000,
    swingOil: 490_000,
    rankCorrelation: 0.61,
  },
  {
    parameter: "poro (frac)",
    lowOutcomeOil: 1_360_000,
    baseOutcomeOil: 1_540_000,
    highOutcomeOil: 1_720_000,
    swingOil: 360_000,
    rankCorrelation: 0.49,
  },
];

export const ReservoirWorkbenchPanel: React.FC<ReservoirWorkbenchProps> = ({
  fieldTitle = "North Sea Fractured Carbonate",
  profile = DEFAULT_PROFILE,
  tornado = DEFAULT_TORNADO,
  chanDiagnostics = [
    { wellName: "PROD-1", latestWor: 0.42, worDerivativeSlope: 0.88, flowRegime: "fracture-channeling" },
    { wellName: "PROD-2", latestWor: 0.14, worDerivativeSlope: 0.18, flowRegime: "normal-depletion" },
  ],
  reserves = {
    fieldTitle: "North Sea Fractured Carbonate",
    standard: "SPE-PRMS",
    stoiipBbl: 48_500_000,
    proved1PBbl: 8_240_000,
    provedPlusProbable2PBbl: 12_910_000,
    provedProbablePossible3PBbl: 17_450_000,
    provedNpvUsd: 98_400_000,
    twoPNpvUsd: 164_200_000,
    threePNpvUsd: 231_900_000,
    provenanceHashPrefix: "ed25519:verified",
  },
  fdpMarkdown = "## Field Development Plan\n- 2 DFN-perpendicular horizontal infills\n- ESP lift onset Year 3",
  rmpMarkdown = "## Annual RMP\n- Q1: PLT on PROD-1 (fracture breakthrough)\n- Q2: PTA buildup on PROD-2",
}) => {
  const [tab, setTab] = useState<WorkbenchTab>("forecast");

  const maxRate = useMemo(
    () => Math.max(1, ...profile.map((p) => Math.max(p.p10OilRate, p.p50OilRate, p.p90OilRate))),
    [profile],
  );
  const maxSwing = useMemo(() => Math.max(1, ...tornado.map((t) => t.swingOil)), [tornado]);

  return (
    <div
      style={{
        fontFamily: "Inter, system-ui, sans-serif",
        padding: 16,
        borderRadius: 10,
        border: "1px solid #334155",
        background: "#0f172a",
        color: "#e2e8f0",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 12, textTransform: "uppercase", letterSpacing: 1, color: "#38bdf8" }}>
            Reservoir Engineering Workbench
          </div>
          <h3 style={{ margin: "2px 0 0", fontSize: 16 }}>{fieldTitle}</h3>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(["forecast", "surveillance", "reserves", "reports"] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid #475569",
                background: tab === t ? "#0284c7" : "#1e293b",
                color: "#f8fafc",
                cursor: "pointer",
                fontSize: 12,
                textTransform: "capitalize",
              }}
            >
              {t}
            </button>
          ))}
        </div>
      </div>

      {tab === "forecast" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
              Probabilistic Oil Rate (P10 / P50 / P90 bbl/d)
            </div>
            <div style={{ display: "grid", gap: 6 }}>
              {profile.map((pt) => (
                <div
                  key={pt.timeDays}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "72px 1fr 180px",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <span style={{ color: "#94a3b8" }}>Day {pt.timeDays}</span>
                  <div
                    style={{
                      position: "relative",
                      height: 14,
                      background: "#1e293b",
                      borderRadius: 4,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: `${(pt.p10OilRate / maxRate) * 100}%`,
                        height: "100%",
                        background: "rgba(56, 189, 248, 0.35)",
                      }}
                    />
                    <div
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: `${(pt.p50OilRate / maxRate) * 100}%`,
                        height: "100%",
                        background: "rgba(16, 185, 129, 0.7)",
                      }}
                    />
                    <div
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: `${(pt.p90OilRate / maxRate) * 100}%`,
                        height: "100%",
                        background: "#f59e0b",
                      }}
                    />
                  </div>
                  <span style={{ fontFamily: "monospace", color: "#cbd5e1" }}>
                    {Math.round(pt.p90OilRate)} / {Math.round(pt.p50OilRate)} / {Math.round(pt.p10OilRate)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Tornado Sensitivity Ranking</div>
            <div style={{ display: "grid", gap: 6 }}>
              {tornado.map((item) => (
                <div
                  key={item.parameter}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "140px 1fr 100px",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <span>{item.parameter}</span>
                  <div style={{ height: 12, background: "#1e293b", borderRadius: 4, overflow: "hidden" }}>
                    <div
                      style={{ width: `${(item.swingOil / maxSwing) * 100}%`, height: "100%", background: "#a855f7" }}
                    />
                  </div>
                  <span style={{ fontFamily: "monospace", textAlign: "right" }}>
                    rho={item.rankCorrelation.toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "surveillance" && (
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "1px solid #334155", color: "#94a3b8" }}>
              <th style={{ padding: 6 }}>Well</th>
              <th style={{ padding: 6 }}>Latest WOR</th>
              <th style={{ padding: 6 }}>Chan Slope</th>
              <th style={{ padding: 6 }}>Flow Regime</th>
            </tr>
          </thead>
          <tbody>
            {chanDiagnostics.map((c) => (
              <tr key={c.wellName} style={{ borderBottom: "1px solid #1e293b" }}>
                <td style={{ padding: 6, fontWeight: 600 }}>{c.wellName}</td>
                <td style={{ padding: 6, fontFamily: "monospace" }}>{c.latestWor.toFixed(3)}</td>
                <td style={{ padding: 6, fontFamily: "monospace" }}>{c.worDerivativeSlope.toFixed(2)}</td>
                <td style={{ padding: 6, color: c.flowRegime === "fracture-channeling" ? "#f87171" : "#34d399" }}>
                  {c.flowRegime}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "reserves" && (
        <div style={{ display: "grid", gap: 8, fontSize: 13 }}>
          <div style={{ color: "#94a3b8" }}>
            Standard: <strong>{reserves.standard}</strong> · STOIIP:{" "}
            <strong>{reserves.stoiipBbl.toLocaleString()} bbl</strong>
            {reserves.provenanceHashPrefix ? ` · Provenance: ${reserves.provenanceHashPrefix}` : ""}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
            {[
              { label: "1P (Proved)", vol: reserves.proved1PBbl, npv: reserves.provedNpvUsd },
              { label: "2P (Proved+Probable)", vol: reserves.provedPlusProbable2PBbl, npv: reserves.twoPNpvUsd },
              {
                label: "3P (Proved+Probable+Poss.)",
                vol: reserves.provedProbablePossible3PBbl,
                npv: reserves.threePNpvUsd,
              },
            ].map((r) => (
              <div
                key={r.label}
                style={{ padding: 10, borderRadius: 8, background: "#1e293b", border: "1px solid #334155" }}
              >
                <div style={{ fontSize: 11, color: "#94a3b8" }}>{r.label}</div>
                <div style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>{(r.vol / 1e6).toFixed(2)} MMbbl</div>
                <div style={{ fontSize: 12, color: "#34d399", marginTop: 2 }}>NPV: ${(r.npv / 1e6).toFixed(1)}M</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "reports" && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <pre
            style={{
              margin: 0,
              padding: 10,
              borderRadius: 6,
              background: "#1e293b",
              fontSize: 11,
              whiteSpace: "pre-wrap",
            }}
          >
            {fdpMarkdown}
          </pre>
          <pre
            style={{
              margin: 0,
              padding: 10,
              borderRadius: 6,
              background: "#1e293b",
              fontSize: 11,
              whiteSpace: "pre-wrap",
            }}
          >
            {rmpMarkdown}
          </pre>
        </div>
      )}
    </div>
  );
};
