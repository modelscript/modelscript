// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createOmexBundle,
  parseOmexManifestXml,
  parsePetabProblem,
  validateOmexBundle,
  validatePetabProblem,
} from "@modelscript/exchange";
import {
  estimateJobackProperties,
  runDynamicFba,
  solvePHFlash,
  solvePSFlash,
  solvePTFlash,
  solveVLLEFlash,
  type DfbaConfig,
  type DfbaResult,
  type FlashComponent,
  type JobackPropertiesResult,
  type PTFlashOptions,
  type ThermalFlashComponent,
  type ThermalFlashOptions,
  type VLLEFlashOptions,
} from "@modelscript/simulate";
import React, { useMemo, useState } from "react";

interface StyleTheme {
  isDark: boolean;
  borderCol: string;
  cardBg: string;
  textPrimary: string;
  textMuted: string;
  statusPassFg: string;
  statusFailFg: string;
}

function getInputStyle(t: StyleTheme): React.CSSProperties {
  return {
    padding: "5px 8px",
    borderRadius: 6,
    border: `1px solid ${t.borderCol}`,
    backgroundColor: t.isDark ? "rgba(15, 23, 42, 0.7)" : "#ffffff",
    color: t.textPrimary,
    fontSize: 12,
    fontFamily: "monospace",
    width: "100%",
    boxSizing: "border-box",
  };
}

function getBtnStyle(t: StyleTheme, active = false): React.CSSProperties {
  return {
    padding: "5px 10px",
    borderRadius: 6,
    border: `1px solid ${active ? "var(--fgColor-accent, var(--ms-brand, #0969da))" : t.borderCol}`,
    backgroundColor: active
      ? t.isDark
        ? "rgba(56, 189, 248, 0.18)"
        : "rgba(9, 105, 218, 0.1)"
      : t.isDark
        ? "rgba(255,255,255,0.05)"
        : "rgba(0,0,0,0.04)",
    color: t.textPrimary,
    fontSize: 12,
    fontWeight: active ? 600 : 500,
    cursor: "pointer",
  };
}

// ── 1. PT / PH / PS / VLLE Flash Tab ─────────────────────────────────────────

type FlashMode = "PT" | "PH" | "PS" | "VLLE";
type FlashModel = "PR" | "SRK" | "NRTL" | "Wilson" | "ideal" | "UNIQUAC" | "UNIFAC";

interface FlashPreset {
  label: string;
  mode: FlashMode;
  model: FlashModel;
  T: number;
  P: number;
  H_target: number;
  S_target: number;
  feedZ: number[];
  components: ThermalFlashComponent[];
  extraOptions?: Record<string, unknown>;
}

const FLASH_PRESETS: Record<FlashMode, FlashPreset> = {
  PT: {
    label: "nC5 / nC6 Isothermal (PR)",
    mode: "PT",
    model: "PR",
    T: 350,
    P: 220_000,
    H_target: -12_000,
    S_target: 0,
    feedZ: [0.5, 0.5],
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
  },
  PH: {
    label: "nC5 / nC6 Isenthalpic PH",
    mode: "PH",
    model: "PR",
    T: 350,
    P: 220_000,
    H_target: -12_000,
    S_target: 0,
    feedZ: [0.5, 0.5],
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
    extraOptions: { TMin: 200, TMax: 600 },
  },
  PS: {
    label: "nC5 / nC6 Isentropic PS",
    mode: "PS",
    model: "PR",
    T: 350,
    P: 220_000,
    H_target: -12_000,
    S_target: 0,
    feedZ: [0.5, 0.5],
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
    extraOptions: { TMin: 200, TMax: 600 },
  },
  VLLE: {
    label: "Organic / Water VLLE (NRTL)",
    mode: "VLLE",
    model: "NRTL",
    T: 340,
    P: 500_000,
    H_target: 0,
    S_target: 0,
    feedZ: [0.5, 0.5],
    components: [
      { name: "Organic", Psat: 1.4e5 },
      { name: "Water", Psat: 0.8e5 },
    ],
    extraOptions: {
      tau: [
        [0, 2.6],
        [2.6, 0],
      ],
      alpha: [
        [0, 0.2],
        [0.2, 0],
      ],
    },
  },
};

export const BiochemFlashTab: React.FC<{ theme: StyleTheme }> = ({ theme }) => {
  const [mode, setMode] = useState<FlashMode>("PT");
  const [model, setModel] = useState<FlashModel>("PR");
  const [T, setT] = useState("350");
  const [P, setP] = useState("220000");
  const [targetVal, setTargetVal] = useState("-12000");
  const [feedZText, setFeedZText] = useState("[0.5, 0.5]");
  const [componentsText, setComponentsText] = useState(() => JSON.stringify(FLASH_PRESETS.PT.components, null, 2));
  const [extraOpts, setExtraOpts] = useState<Record<string, unknown>>({});

  const applyPreset = (m: FlashMode) => {
    const p = FLASH_PRESETS[m];
    setMode(m);
    setModel(p.model);
    setT(String(p.T));
    setP(String(p.P));
    setTargetVal(m === "PS" ? String(p.S_target) : String(p.H_target));
    setFeedZText(JSON.stringify(p.feedZ));
    setComponentsText(JSON.stringify(p.components, null, 2));
    setExtraOpts(p.extraOptions ?? {});
  };

  const solved = useMemo(() => {
    try {
      const components = JSON.parse(componentsText) as ThermalFlashComponent[];
      const feedZ = JSON.parse(feedZText) as number[];
      const pNum = Number(P);
      const tNum = Number(T);
      const targetNum = Number(targetVal);
      if (!Array.isArray(components) || components.length === 0) {
        return { error: "Components must be a non-empty JSON array." };
      }
      if (!Array.isArray(feedZ) || feedZ.length !== components.length) {
        return { error: "Feed mole fractions must match components length." };
      }
      if (!Number.isFinite(pNum) || pNum <= 0) {
        return { error: "Pressure P (Pa) must be > 0." };
      }
      const opts = { ...extraOpts, model };
      if (mode === "PT") {
        if (!Number.isFinite(tNum) || tNum <= 0) return { error: "Temperature T (K) must be > 0." };
        const res = solvePTFlash(components as readonly FlashComponent[], feedZ, tNum, pNum, opts as PTFlashOptions);
        return { kind: "PT" as const, components, res };
      }
      if (mode === "PH" || mode === "PS") {
        if (!Number.isFinite(targetNum)) return { error: `Target ${mode === "PH" ? "H" : "S"} must be finite.` };
        const res =
          mode === "PH"
            ? solvePHFlash(components, feedZ, targetNum, pNum, opts as ThermalFlashOptions)
            : solvePSFlash(components, feedZ, targetNum, pNum, opts as ThermalFlashOptions);
        return { kind: mode, components, res };
      }
      if (!Number.isFinite(tNum) || tNum <= 0) return { error: "Temperature T (K) must be > 0." };
      const res = solveVLLEFlash(components as readonly FlashComponent[], feedZ, tNum, pNum, opts as VLLEFlashOptions);
      return { kind: "VLLE" as const, components, res };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [mode, model, T, P, targetVal, feedZText, componentsText, extraOpts]);

  const inputStyle = getInputStyle(theme);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div
        style={{ padding: 12, borderRadius: 8, border: `1px solid ${theme.borderCol}`, backgroundColor: theme.cardBg }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
          {(["PT", "PH", "PS", "VLLE"] as const).map((m) => (
            <button key={m} type="button" style={getBtnStyle(theme, mode === m)} onClick={() => applyPreset(m)}>
              {FLASH_PRESETS[m].label}
            </button>
          ))}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 8 }}>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            EOS / Activity Model
            <select value={model} onChange={(e) => setModel(e.target.value as FlashModel)} style={inputStyle}>
              {(["PR", "SRK", "NRTL", "Wilson", "ideal", "UNIQUAC", "UNIFAC"] as const).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Pressure P (Pa)
            <input type="number" value={P} onChange={(e) => setP(e.target.value)} style={inputStyle} />
          </label>
          {mode === "PT" || mode === "VLLE" ? (
            <label style={{ fontSize: 11, color: theme.textMuted }}>
              Temperature T (K)
              <input type="number" value={T} onChange={(e) => setT(e.target.value)} style={inputStyle} />
            </label>
          ) : (
            <label style={{ fontSize: 11, color: theme.textMuted }}>
              {mode === "PH" ? "Target H (J/mol)" : "Target S (J/mol·K)"}
              <input
                type="number"
                value={targetVal}
                onChange={(e) => setTargetVal(e.target.value)}
                style={inputStyle}
              />
            </label>
          )}
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Feed z
            <input type="text" value={feedZText} onChange={(e) => setFeedZText(e.target.value)} style={inputStyle} />
          </label>
        </div>
        <details style={{ marginTop: 8 }}>
          <summary style={{ fontSize: 11, color: theme.textMuted, cursor: "pointer" }}>
            Component Parameters JSON
          </summary>
          <textarea
            rows={4}
            value={componentsText}
            onChange={(e) => setComponentsText(e.target.value)}
            style={{ ...inputStyle, marginTop: 6 }}
          />
        </details>
      </div>

      {"error" in solved ? (
        <div
          style={{
            padding: 10,
            borderRadius: 6,
            border: `1px solid ${theme.statusFailFg}`,
            color: theme.statusFailFg,
            fontSize: 12,
          }}
        >
          {solved.error}
        </div>
      ) : (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            border: `1px solid ${theme.borderCol}`,
            backgroundColor: theme.cardBg,
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 12, marginBottom: 8 }}>
            <span>
              Phase: <strong style={{ color: theme.statusPassFg }}>{solved.res.phase}</strong>
            </span>
            <span>
              Vapor Fraction β: <strong>{solved.res.vaporFraction.toFixed(4)}</strong>
            </span>
            {"T" in solved.res && (
              <span>
                Equilibrium T: <strong>{solved.res.T.toFixed(2)} K</strong>
              </span>
            )}
            {"liquid1Fraction" in solved.res && (
              <span>
                L1 / L2:{" "}
                <strong>
                  {solved.res.liquid1Fraction.toFixed(3)} / {solved.res.liquid2Fraction.toFixed(3)}
                </strong>
              </span>
            )}
            <span>
              Converged:{" "}
              <strong style={{ color: solved.res.converged ? theme.statusPassFg : theme.statusFailFg }}>
                {solved.res.converged ? `Yes (${solved.res.iterations} iters)` : "No"}
              </strong>
            </span>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12, fontFamily: "monospace" }}>
              <thead>
                <tr style={{ borderBottom: `1px solid ${theme.borderCol}`, color: theme.textMuted, textAlign: "left" }}>
                  <th style={{ padding: "4px 6px" }}>Component</th>
                  {"K" in solved.res ? (
                    <>
                      <th style={{ padding: "4px 6px" }}>Liquid x</th>
                      <th style={{ padding: "4px 6px" }}>Vapor y</th>
                      <th style={{ padding: "4px 6px" }}>K-value</th>
                    </>
                  ) : (
                    <>
                      <th style={{ padding: "4px 6px" }}>Liquid x1</th>
                      <th style={{ padding: "4px 6px" }}>Liquid x2</th>
                      <th style={{ padding: "4px 6px" }}>Vapor y</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {solved.components.map((c, idx) => (
                  <tr key={c.name ?? idx} style={{ borderBottom: `1px solid ${theme.borderCol}` }}>
                    <td style={{ padding: "4px 6px", fontWeight: 600 }}>{c.name ?? `C${idx + 1}`}</td>
                    {"K" in solved.res ? (
                      <>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.x[idx] ?? 0).toFixed(4)}</td>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.y[idx] ?? 0).toFixed(4)}</td>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.K[idx] ?? 0).toFixed(4)}</td>
                      </>
                    ) : (
                      <>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.x1[idx] ?? 0).toFixed(4)}</td>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.x2[idx] ?? 0).toFixed(4)}</td>
                        <td style={{ padding: "4px 6px" }}>{(solved.res.y[idx] ?? 0).toFixed(4)}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

// ── 2. SMILES Joback Properties Tab ──────────────────────────────────────────

const JOBACK_SAMPLES = [
  { label: "Ethanol (CCO)", smiles: "CCO" },
  { label: "Ethyl Acetate", smiles: "CC(=O)OCC" },
  { label: "Acetone", smiles: "CC(=O)C" },
  { label: "Phenol", smiles: "Oc1ccccc1" },
  { label: "Benzene", smiles: "c1ccccc1" },
];

export const BiochemJobackTab: React.FC<{ theme: StyleTheme; initialSmiles?: string | undefined }> = ({
  theme,
  initialSmiles,
}) => {
  const [smiles, setSmiles] = useState(initialSmiles || "CCO");

  const result = useMemo<{ data: JobackPropertiesResult } | { error: string }>(() => {
    const trimmed = smiles.trim();
    if (!trimmed) return { error: "Enter a SMILES string (e.g. CCO)." };
    try {
      return { data: estimateJobackProperties(trimmed) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [smiles]);

  const inputStyle = getInputStyle(theme);
  const cp298 =
    "data" in result
      ? result.data.cpCoeffs[0] +
        result.data.cpCoeffs[1] * 298.15 +
        result.data.cpCoeffs[2] * 298.15 ** 2 +
        result.data.cpCoeffs[3] * 298.15 ** 3
      : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div
        style={{ padding: 12, borderRadius: 8, border: `1px solid ${theme.borderCol}`, backgroundColor: theme.cardBg }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
          {JOBACK_SAMPLES.map((s) => (
            <button
              key={s.smiles}
              type="button"
              style={getBtnStyle(theme, smiles === s.smiles)}
              onClick={() => setSmiles(s.smiles)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <label style={{ fontSize: 11, color: theme.textMuted, display: "block" }}>
          SMILES String
          <input
            type="text"
            value={smiles}
            onChange={(e) => setSmiles(e.target.value)}
            style={{ ...inputStyle, marginTop: 4 }}
          />
        </label>
      </div>

      {"error" in result ? (
        <div
          style={{
            padding: 10,
            borderRadius: 6,
            border: `1px solid ${theme.statusFailFg}`,
            color: theme.statusFailFg,
            fontSize: 12,
          }}
        >
          {result.error}
        </div>
      ) : (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            border: `1px solid ${theme.borderCol}`,
            backgroundColor: theme.cardBg,
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
              gap: 8,
              marginBottom: 10,
            }}
          >
            {[
              ["Tb (Normal BP)", `${result.data.Tb.toFixed(2)} K`],
              ["Tc (Critical T)", `${result.data.Tc.toFixed(2)} K`],
              ["Pc (Critical P)", `${(result.data.Pc / 1e5).toFixed(2)} bar`],
              ["ω (Acentric)", result.data.omega.toFixed(4)],
              ["Cp(298 K)", `${cp298.toFixed(2)} J/mol·K`],
            ].map(([label, val]) => (
              <div key={label} style={{ padding: 8, borderRadius: 6, border: `1px solid ${theme.borderCol}` }}>
                <div style={{ fontSize: 11, color: theme.textMuted }}>{label}</div>
                <div style={{ fontSize: 13, fontWeight: 700, fontFamily: "monospace", marginTop: 2 }}>{val}</div>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: theme.textMuted, marginBottom: 6 }}>
            Ideal-Gas Cp(T) Coefficients: [{result.data.cpCoeffs.map((c) => c.toExponential(3)).join(", ")}]
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {Object.entries(result.data.groups).map(([grp, count]) => (
              <span
                key={grp}
                style={{
                  padding: "2px 8px",
                  borderRadius: 999,
                  border: `1px solid ${theme.borderCol}`,
                  fontSize: 11,
                  fontFamily: "monospace",
                }}
              >
                {grp}: {count}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

// ── 3. Fed-Batch dFBA Tab ────────────────────────────────────────────────────

const DFBA_BASE_CONFIG: Omit<DfbaConfig, "tEnd" | "dt" | "initialVolume" | "feedRate"> = {
  stoichiometry: [
    [-1, -2, -1],
    [0, 1, -1],
  ],
  lowerBounds: [-10, 0, 0],
  upperBounds: [0, 5, 10],
  objective: [0, 1, 0],
  biomassFluxIndex: 1,
  initialBiomass: 0.5,
  metabolites: [
    {
      name: "glucose",
      exchangeFluxIndex: 0,
      initialConcentration: 10.0,
      feedConcentration: 20.0,
      vmax: 3.0,
      km: 0.5,
      isSubstrate: true,
    },
    {
      name: "ethanol",
      exchangeFluxIndex: 2,
      initialConcentration: 0.0,
      isSubstrate: false,
    },
  ],
};

export const BiochemDfbaTab: React.FC<{ theme: StyleTheme }> = ({ theme }) => {
  const [tEnd, setTEnd] = useState("4.0");
  const [dt, setDt] = useState("0.2");
  const [initialVolume, setInitialVolume] = useState("1.0");
  const [feedRate, setFeedRate] = useState("0.05");

  const sim = useMemo<{ data: DfbaResult } | { error: string }>(() => {
    const tEndNum = Number(tEnd);
    const dtNum = Number(dt);
    const volNum = Number(initialVolume);
    const feedNum = Number(feedRate);
    if (!Number.isFinite(tEndNum) || tEndNum <= 0 || !Number.isFinite(dtNum) || dtNum <= 0) {
      return { error: "Horizon tEnd and step dt must be positive numbers." };
    }
    if (tEndNum / dtNum > 5000) {
      return { error: "Step count (tEnd / dt) capped at 5000 for interactive browser preview." };
    }
    try {
      return {
        data: runDynamicFba({
          ...DFBA_BASE_CONFIG,
          tEnd: tEndNum,
          dt: dtNum,
          initialVolume: volNum,
          feedRate: feedNum,
        }),
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [tEnd, dt, initialVolume, feedRate]);

  const inputStyle = getInputStyle(theme);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div
        style={{ padding: 12, borderRadius: 8, border: `1px solid ${theme.borderCol}`, backgroundColor: theme.cardBg }}
      >
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Horizon tEnd (h)
            <input type="number" step="0.5" value={tEnd} onChange={(e) => setTEnd(e.target.value)} style={inputStyle} />
          </label>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Step dt (h)
            <input type="number" step="0.05" value={dt} onChange={(e) => setDt(e.target.value)} style={inputStyle} />
          </label>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Initial Volume (L)
            <input
              type="number"
              step="0.1"
              value={initialVolume}
              onChange={(e) => setInitialVolume(e.target.value)}
              style={inputStyle}
            />
          </label>
          <label style={{ fontSize: 11, color: theme.textMuted }}>
            Feed Rate (L/h)
            <input
              type="number"
              step="0.01"
              value={feedRate}
              onChange={(e) => setFeedRate(e.target.value)}
              style={inputStyle}
            />
          </label>
        </div>
      </div>

      {"error" in sim ? (
        <div
          style={{
            padding: 10,
            borderRadius: 6,
            border: `1px solid ${theme.statusFailFg}`,
            color: theme.statusFailFg,
            fontSize: 12,
          }}
        >
          {sim.error}
        </div>
      ) : (
        <DfbaTrajectoryCard theme={theme} data={sim.data} />
      )}
    </div>
  );
};

const DfbaTrajectoryCard: React.FC<{ theme: StyleTheme; data: DfbaResult }> = ({ theme, data }) => {
  const n = data.times.length;
  const last = Math.max(0, n - 1);
  const glucose = data.metabolites["glucose"] ?? [];
  const ethanol = data.metabolites["ethanol"] ?? [];
  const maxT = Math.max(1e-6, data.times[last] ?? 1);
  const allVals = [...data.biomass, ...glucose, ...ethanol, ...data.volume];
  const maxY = Math.max(1e-6, ...allVals);
  const W = 520;
  const H = 170;
  const pad = 26;

  const polyline = (vals: readonly number[]) =>
    vals
      .map((v, idx) => {
        const x = pad + ((data.times[idx] ?? 0) / maxT) * (W - pad * 2);
        const y = H - pad - (v / maxY) * (H - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div
      style={{ padding: 12, borderRadius: 8, border: `1px solid ${theme.borderCol}`, backgroundColor: theme.cardBg }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
          gap: 8,
          marginBottom: 10,
        }}
      >
        {[
          ["Final Biomass", `${(data.biomass[last] ?? 0).toFixed(3)} g/L`],
          ["Final Glucose", `${(glucose[last] ?? 0).toFixed(3)} mM`],
          ["Final Ethanol", `${(ethanol[last] ?? 0).toFixed(3)} mM`],
          ["Final Volume", `${(data.volume[last] ?? 0).toFixed(3)} L`],
          ["Feasible Steps", `${data.feasibleSteps} / ${n}`],
        ].map(([label, val]) => (
          <div key={label} style={{ padding: 8, borderRadius: 6, border: `1px solid ${theme.borderCol}` }}>
            <div style={{ fontSize: 11, color: theme.textMuted }}>{label}</div>
            <div style={{ fontSize: 13, fontWeight: 700, fontFamily: "monospace", marginTop: 2 }}>{val}</div>
          </div>
        ))}
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxHeight: 200, display: "block" }}>
        <line x1={pad} y1={H - pad} x2={W - pad} y2={H - pad} stroke={theme.borderCol} strokeWidth={1} />
        <line x1={pad} y1={pad} x2={pad} y2={H - pad} stroke={theme.borderCol} strokeWidth={1} />
        <polyline fill="none" stroke="#10b981" strokeWidth={2} points={polyline(data.biomass)} />
        <polyline fill="none" stroke="#38bdf8" strokeWidth={2} points={polyline(glucose)} />
        <polyline fill="none" stroke="#f59e0b" strokeWidth={2} points={polyline(ethanol)} />
      </svg>
      <div style={{ display: "flex", gap: 14, fontSize: 11, color: theme.textMuted, marginTop: 4 }}>
        <span style={{ color: "#10b981" }}>● Biomass</span>
        <span style={{ color: "#38bdf8" }}>● Glucose</span>
        <span style={{ color: "#f59e0b" }}>● Ethanol</span>
      </div>
    </div>
  );
};

// ── 4. COMBINE OMEX & PEtab Validation Tab ───────────────────────────────────

const DEFAULT_OMEX_MANIFEST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">',
  '  <content location="." format="https://identifiers.org/combine.specifications/omex"/>',
  '  <content location="./model.xml" format="https://identifiers.org/combine.specifications/sbml" master="true"/>',
  "</omexManifest>",
].join("\n");

const DEFAULT_PETAB_YAML = [
  "format_version: 1",
  "parameter_file: parameters.tsv",
  "sbml_files: [model.xml]",
  "condition_files: [conditions.tsv]",
  "observable_files: [observables.tsv]",
  "measurement_files: [measurements.tsv]",
].join("\n");

const DEFAULT_PETAB_PARAMS =
  "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate\nk_cat\tlog10\t0.01\t100.0\t1.5\t1";
const DEFAULT_PETAB_CONDITIONS = "conditionId\tconditionName\tS0\ncond_low\tLow\t1.0";
const DEFAULT_PETAB_OBSERVABLES =
  "observableId\tobservableFormula\tobservableTransformation\tnoiseFormula\tnoiseDistribution\nobs_P\tP\tlin\t0.05\tnormal";
const DEFAULT_PETAB_MEASUREMENTS = "observableId\tsimulationConditionId\ttime\tmeasurement\nobs_P\tcond_low\t0\t0.0";

export const BiochemValidationTab: React.FC<{ theme: StyleTheme; code: string }> = ({ theme, code }) => {
  const looksLikeOmex = code.includes("<omexManifest");
  const looksLikePetab = code.includes("parameter_file:") && code.includes("measurement_files:");
  const [stdMode, setStdMode] = useState<"omex" | "petab">(looksLikePetab && !looksLikeOmex ? "petab" : "omex");
  const [omexXml, setOmexXml] = useState(() => (looksLikeOmex ? code : DEFAULT_OMEX_MANIFEST));
  const [petabYaml, setPetabYaml] = useState(() => (looksLikePetab ? code : DEFAULT_PETAB_YAML));

  const validation = useMemo(() => {
    try {
      if (stdMode === "omex") {
        const manifest = parseOmexManifestXml(omexXml);
        const bundle = createOmexBundle(
          manifest.map((e) => ({
            location: e.location,
            format: e.format,
            ...(e.master !== undefined ? { master: e.master } : {}),
            content: e.location.endsWith(".xml") ? "<sbml/>" : undefined,
          })),
        );
        bundle.manifestXml = omexXml;
        bundle.files["manifest.xml"] = omexXml;
        const res = validateOmexBundle(bundle);
        return { valid: res.valid, summary: `${bundle.manifest.length} manifest entries`, issues: res.issues };
      }
      const problem = parsePetabProblem({
        yaml: petabYaml,
        parametersTsv: DEFAULT_PETAB_PARAMS,
        conditionsTsv: DEFAULT_PETAB_CONDITIONS,
        observablesTsv: DEFAULT_PETAB_OBSERVABLES,
        measurementsTsv: DEFAULT_PETAB_MEASUREMENTS,
      });
      const res = validatePetabProblem(problem);
      return {
        valid: res.valid,
        summary: `${problem.parameters.length} params · ${problem.conditions.length} conds · ${problem.measurements.length} meas`,
        issues: res.issues,
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [stdMode, omexXml, petabYaml]);

  const inputStyle = getInputStyle(theme);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div
        style={{ padding: 12, borderRadius: 8, border: `1px solid ${theme.borderCol}`, backgroundColor: theme.cardBg }}
      >
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          <button type="button" style={getBtnStyle(theme, stdMode === "omex")} onClick={() => setStdMode("omex")}>
            COMBINE OMEX
          </button>
          <button type="button" style={getBtnStyle(theme, stdMode === "petab")} onClick={() => setStdMode("petab")}>
            PEtab Problem
          </button>
        </div>
        <textarea
          rows={6}
          value={stdMode === "omex" ? omexXml : petabYaml}
          onChange={(e) => (stdMode === "omex" ? setOmexXml(e.target.value) : setPetabYaml(e.target.value))}
          style={inputStyle}
        />
      </div>

      {"error" in validation ? (
        <div
          style={{
            padding: 10,
            borderRadius: 6,
            border: `1px solid ${theme.statusFailFg}`,
            color: theme.statusFailFg,
            fontSize: 12,
          }}
        >
          {validation.error}
        </div>
      ) : (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            border: `1px solid ${theme.borderCol}`,
            backgroundColor: theme.cardBg,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: 12,
              marginBottom: 8,
            }}
          >
            <strong style={{ color: validation.valid ? theme.statusPassFg : theme.statusFailFg }}>
              {validation.valid ? "✓ Valid" : "✗ Validation Issues Found"}
            </strong>
            <span style={{ color: theme.textMuted }}>{validation.summary}</span>
          </div>
          {validation.issues.length === 0 ? (
            <div style={{ fontSize: 12, color: theme.textMuted }}>No specification errors or warnings detected.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {validation.issues.map((iss, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 6,
                    border: `1px solid ${theme.borderCol}`,
                    fontSize: 12,
                    color: iss.severity === "error" ? theme.statusFailFg : theme.textPrimary,
                  }}
                >
                  <code>[{iss.code}]</code> {iss.message}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
