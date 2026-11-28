// SPDX-License-Identifier: AGPL-3.0-or-later

import { verifyFsmSafetyIc3, type FsmIc3VerificationResult } from "@modelscript/eda/formal";
import { exportDef, exportSpef } from "@modelscript/eda/formats";
import type { DigitalWaveform } from "@modelscript/eda/ir";
import { verilogToDigitalIr, vhdlToDigitalIr, type DigitalFsm, type DigitalModule } from "@modelscript/eda/ir";
import { runRtlToGdsiiTapeout, type TapeoutResult } from "@modelscript/eda/pnr";
import { runElectroThermalDieAnalysis, type ElectroThermalResult } from "@modelscript/eda/signoff";
import { runAffineSetBasedSta, type AffineStaResult } from "@modelscript/eda/sta";
import {
  evaluateWaveformStl,
  parseStlFormulaText,
  parseVcd,
  simulateGateNetlistWaveform,
} from "@modelscript/eda/waveform";
import { gdsiiToDieShotDataUrl, type GdsiiDieStyle } from "@modelscript/gdsii";
import React, { useMemo, useState } from "react";
import { DigitalWaveformViewer } from "./DigitalWaveformViewer";

export interface EdaTapeoutPanelProps {
  verilogSource: string;
  dialect?: "verilog" | "vhdl" | undefined;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  colorMode?: "dark" | "light" | undefined;
  onDownloadArtifact?: ((filename: string, content: string | Uint8Array) => void) | undefined;
}

type StudioTab = "tapeout" | "waveform" | "fsm";

function triggerBrowserDownload(filename: string, content: string | Uint8Array): void {
  if (typeof document === "undefined") return;
  const blobPart: BlobPart =
    typeof content === "string"
      ? content
      : new Uint8Array(content.buffer as ArrayBuffer, content.byteOffset, content.byteLength);
  const blob = new Blob([blobPart], { type: typeof content === "string" ? "text/plain" : "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Interactive Silicon Tapeout & Verification Studio panel for Verilog & VHDL RTL:
 * - Tapeout & Die Shot: Synthesize -> SAT LEC -> Place & Route -> Affine PVT STA -> Electro-Thermal -> Die Shot
 * - 4-State Waveform: Cycle-accurate digital gate simulation + STL quantitative monitoring + VCD export
 * - FSM & Formal Proof: IC3/PDR hardware transition-system invariant checking with counterexample trace
 */
function parseStimulusMap(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const bits = part.slice(eq + 1).trim();
    if (name && bits) out[name] = bits;
  }
  return out;
}

export const EdaTapeoutPanel: React.FC<EdaTapeoutPanelProps> = ({
  verilogSource,
  dialect = "verilog",
  projectFiles,
  activeFileName,
  colorMode = "dark",
  onDownloadArtifact,
}) => {
  const [activeTab, setActiveTab] = useState<StudioTab>("tapeout");
  const [utilization, setUtilization] = useState<number>(0.65);
  const [clockPeriodNs, setClockPeriodNs] = useState<number>(2.5);
  const [dieStyle, setDieStyle] = useState<GdsiiDieStyle>("optical-microscope");
  const [placerMode, setPlacerMode] = useState<"auto" | "force" | "electrostatic">("auto");
  const [unsafeStateInput, setUnsafeStateInput] = useState<string>("FAULT,ERROR");
  const [stimulusInput, setStimulusInput] = useState<string>("a=01011010, b=00110011");
  const [stlFormulaInput, setStlFormulaInput] = useState<string>("");
  const [uploadedWaveform, setUploadedWaveform] = useState<DigitalWaveform | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);

  const emitDownload = onDownloadArtifact ?? triggerBrowserDownload;

  const extraSources = useMemo(() => {
    if (!projectFiles) return undefined;
    const list: string[] = [];
    for (const [fname, content] of Object.entries(projectFiles)) {
      if (fname === activeFileName) continue;
      if (/\.(v|sv|vhd|vhdl)$/i.test(fname) && content.trim()) {
        list.push(content);
      }
    }
    return list.length > 0 ? list : undefined;
  }, [projectFiles, activeFileName]);

  const { tapeout, sta, thermal, dieDataUrl, error } = useMemo<{
    tapeout: TapeoutResult | null;
    sta: AffineStaResult | null;
    thermal: ElectroThermalResult | null;
    dieDataUrl: string;
    error?: string | undefined;
  }>(() => {
    if (!verilogSource.trim()) {
      return { tapeout: null, sta: null, thermal: null, dieDataUrl: "" };
    }
    try {
      const res = runRtlToGdsiiTapeout(verilogSource, {
        language: dialect,
        extraSources,
        placerMode,
        utilization,
        verifyLec: true,
        renderPng: false,
      });
      const spefText = exportSpef(res.routing, res.placement);
      void spefText;
      const staRes = runAffineSetBasedSta(res.netlist, { clockPeriodNs });
      const thermalRes = runElectroThermalDieAnalysis(res.placement, {
        clockFreqMHz: Math.min(800, Math.max(50, staRes.maxFreqMHz)),
      });
      const url = gdsiiToDieShotDataUrl(res.library, {
        width: 640,
        height: 640,
        style: dieStyle,
      });
      return { tapeout: res, sta: staRes, thermal: thermalRes, dieDataUrl: url };
    } catch (err) {
      return {
        tapeout: null,
        sta: null,
        thermal: null,
        dieDataUrl: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [verilogSource, dialect, extraSources, placerMode, utilization, clockPeriodNs, dieStyle]);

  const { waveform, stlRobustness, stlError } = useMemo(() => {
    const stim = parseStimulusMap(stimulusInput);
    const activeWf =
      uploadedWaveform ??
      (tapeout ? simulateGateNetlistWaveform(tapeout.netlist, { clockPeriodNs, cycles: 12, stimulus: stim }) : null);
    if (!activeWf) return { waveform: null, stlRobustness: undefined, stlError: undefined };

    let rho: number | undefined;
    let errText: string | undefined;
    const probeSig = activeWf.signals[0];
    const tEnd = activeWf.times[activeWf.times.length - 1] ?? 10;
    const formulaText = stlFormulaInput.trim() || (probeSig ? `always [0, ${tEnd}] (${probeSig.name} >= 0)` : "");
    if (formulaText) {
      try {
        const parsedFormula = parseStlFormulaText(formulaText, tEnd);
        const res = evaluateWaveformStl(activeWf, parsedFormula);
        rho = res.robustness;
      } catch (e) {
        errText = e instanceof Error ? e.message : String(e);
      }
    }
    return { waveform: activeWf, stlRobustness: rho, stlError: errText };
  }, [tapeout, uploadedWaveform, clockPeriodNs, stimulusInput, stlFormulaInput]);

  const fsmAnalyses = useMemo<
    Array<{
      modName: string;
      fsm: DigitalFsm;
      proof: FsmIc3VerificationResult;
    }>
  >(() => {
    if (!verilogSource.trim()) return [];
    try {
      const ir = dialect === "vhdl" ? vhdlToDigitalIr(verilogSource) : verilogToDigitalIr(verilogSource);
      const unsafeList = unsafeStateInput
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const out: Array<{ modName: string; fsm: DigitalFsm; proof: FsmIc3VerificationResult }> = [];
      for (const mod of ir.modules as DigitalModule[]) {
        for (const fsm of mod.fsms) {
          const targets = unsafeList.length > 0 ? unsafeList : fsm.unreachableStates;
          const proof = verifyFsmSafetyIc3(fsm, targets, { maxDepth: 24 });
          out.push({ modName: mod.name, fsm, proof });
        }
      }
      return out;
    } catch {
      return [];
    }
  }, [verilogSource, dialect, unsafeStateInput]);

  const isDark = colorMode === "dark";
  const cardBg = isDark ? "#0f172a" : "#f8fafc";
  const borderCol = isDark ? "#334155" : "#cbd5e1";

  const tabButtonStyle = (tab: StudioTab): React.CSSProperties => ({
    padding: "5px 10px",
    borderRadius: 6,
    border: `1px solid ${activeTab === tab ? "#38bdf8" : borderCol}`,
    background: activeTab === tab ? "rgba(56,189,248,0.18)" : "transparent",
    color: "inherit",
    fontWeight: activeTab === tab ? 600 : 400,
    cursor: "pointer",
    fontSize: 12,
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12, fontSize: 12 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          borderBottom: `1px solid ${borderCol}`,
          paddingBottom: 8,
        }}
      >
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" onClick={() => setActiveTab("tapeout")} style={tabButtonStyle("tapeout")}>
            Tapeout & Die Shot
          </button>
          <button type="button" onClick={() => setActiveTab("waveform")} style={tabButtonStyle("waveform")}>
            4-State Waveform
          </button>
          <button type="button" onClick={() => setActiveTab("fsm")} style={tabButtonStyle("fsm")}>
            FSM & Formal Proof ({fsmAnalyses.length})
          </button>
        </div>

        <span style={{ opacity: 0.7, fontFamily: "monospace" }}>
          RTL: {dialect.toUpperCase()}
          {tapeout ? ` • ${tapeout.moduleName}` : ""}
        </span>
      </div>

      {error && (
        <div style={{ padding: 10, borderRadius: 6, background: "rgba(239,68,68,0.16)", color: "#fca5a5" }}>
          Tapeout error: {error}
        </div>
      )}

      {activeTab === "tapeout" && (
        <>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: 10,
              borderRadius: 8,
              background: cardBg,
              border: `1px solid ${borderCol}`,
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span>Util {(utilization * 100).toFixed(0)}%</span>
                <input
                  type="range"
                  min={0.3}
                  max={0.85}
                  step={0.05}
                  value={utilization}
                  onChange={(e) => setUtilization(Number.parseFloat(e.target.value))}
                />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span>Clk {clockPeriodNs.toFixed(1)} ns</span>
                <input
                  type="range"
                  min={0.8}
                  max={10.0}
                  step={0.2}
                  value={clockPeriodNs}
                  onChange={(e) => setClockPeriodNs(Number.parseFloat(e.target.value))}
                />
              </label>
              <select
                value={dieStyle}
                onChange={(e) => setDieStyle(e.target.value as GdsiiDieStyle)}
                style={{ padding: "3px 6px", borderRadius: 4 }}
              >
                <option value="optical-microscope">Optical Microscope</option>
                <option value="iridescent">Iridescent Grating</option>
                <option value="darkfield">Darkfield</option>
                <option value="sem">SEM Topographic</option>
              </select>
              <select
                value={placerMode}
                onChange={(e) => setPlacerMode(e.target.value as "auto" | "force" | "electrostatic")}
                style={{ padding: "3px 6px", borderRadius: 4 }}
              >
                <option value="auto">Placer: Auto (&gt;200 ePlace)</option>
                <option value="force">Placer: Force-Directed</option>
                <option value="electrostatic">Placer: Electrostatic Poisson</option>
              </select>
            </div>

            {tapeout && (
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  onClick={() => emitDownload(`${tapeout.moduleName}.gds`, tapeout.gdsBytes)}
                  style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
                >
                  Export .gds
                </button>
                <button
                  type="button"
                  onClick={() =>
                    emitDownload(`${tapeout.moduleName}.def`, exportDef(tapeout.placement, tapeout.routing))
                  }
                  style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
                >
                  Export .def
                </button>
                <button
                  type="button"
                  onClick={() =>
                    emitDownload(`${tapeout.moduleName}.spef`, exportSpef(tapeout.routing, tapeout.placement))
                  }
                  style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
                >
                  Export .spef
                </button>
              </div>
            )}
          </div>

          {tapeout && sta && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 8 }}>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>Gates / Area</div>
                <strong>
                  {tapeout.netlist.gateCount} ({tapeout.netlist.cellAreaUm2} μm²)
                </strong>
              </div>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>SAT LEC</div>
                <strong style={{ color: tapeout.lec?.equivalent ? "#4ade80" : "#f87171" }}>
                  {tapeout.lec?.equivalent ? "EQUIVALENT" : "FAILED"}
                </strong>
              </div>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>Affine WNS / Fmax</div>
                <strong style={{ color: sta.wnsNs >= 0 ? "#4ade80" : "#f87171" }}>
                  {sta.wnsNs.toFixed(3)} ns ({sta.maxFreqMHz.toFixed(0)} MHz)
                </strong>
              </div>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>CPPR Credit</div>
                <strong>+{sta.cpprCreditNs.toFixed(3)} ns</strong>
              </div>
              {thermal && (
                <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                  <div style={{ opacity: 0.7 }}>Peak Temp / IR Drop</div>
                  <strong>
                    {thermal.maxTempC.toFixed(1)} °C / {thermal.maxIrDropMv.toFixed(2)} mV
                  </strong>
                </div>
              )}
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>Routing / Vias</div>
                <strong>
                  {tapeout.routing.totalWirelengthUm} μm ({tapeout.routing.viaCount} vias)
                </strong>
              </div>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>DRC Errors</div>
                <strong>{tapeout.drcDiagnostics.filter((d) => d.severity === "error").length}</strong>
              </div>
            </div>
          )}

          {dieDataUrl && (
            <div
              style={{
                display: "flex",
                justifyContent: "center",
                padding: 12,
                borderRadius: 8,
                background: "#0b1120",
                border: `1px solid ${borderCol}`,
              }}
            >
              <img
                src={dieDataUrl}
                alt="Synthesized GDSII Chip Die Shot"
                style={{ maxWidth: "100%", maxHeight: 460, borderRadius: 6 }}
              />
            </div>
          )}
        </>
      )}

      {activeTab === "waveform" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
              padding: 8,
              borderRadius: 6,
              background: cardBg,
              border: `1px solid ${borderCol}`,
            }}
          >
            <label htmlFor="eda-stimulus-input" style={{ opacity: 0.8 }}>
              Stimulus:
            </label>
            <input
              id="eda-stimulus-input"
              type="text"
              value={stimulusInput}
              onChange={(e) => setStimulusInput(e.target.value)}
              placeholder="a=01011010, b=00110011"
              style={{
                flex: "1 1 180px",
                padding: "4px 8px",
                borderRadius: 4,
                border: `1px solid ${borderCol}`,
                background: "transparent",
                color: "inherit",
                fontFamily: "monospace",
              }}
            />
            <label htmlFor="eda-stl-input" style={{ opacity: 0.8 }}>
              STL Property:
            </label>
            <input
              id="eda-stl-input"
              type="text"
              value={stlFormulaInput}
              onChange={(e) => setStlFormulaInput(e.target.value)}
              placeholder={`always [0, ${waveform?.times[waveform.times.length - 1] ?? 100}] (${waveform?.signals[0]?.name ?? "clk"} >= 0)`}
              style={{
                flex: "2 1 220px",
                padding: "4px 8px",
                borderRadius: 4,
                border: `1px solid ${borderCol}`,
                background: "transparent",
                color: "inherit",
                fontFamily: "monospace",
              }}
            />
            <label
              style={{
                padding: "4px 8px",
                borderRadius: 4,
                border: `1px solid ${borderCol}`,
                cursor: "pointer",
              }}
            >
              Upload .vcd
              <input
                type="file"
                accept=".vcd"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  void file.text().then((txt) => {
                    try {
                      setUploadedWaveform(parseVcd(txt));
                      setUploadedFileName(file.name);
                    } catch {
                      setUploadedWaveform(null);
                    }
                  });
                }}
              />
            </label>
            {uploadedWaveform && (
              <button
                type="button"
                onClick={() => {
                  setUploadedWaveform(null);
                  setUploadedFileName(null);
                }}
                style={{ padding: "4px 8px", borderRadius: 4, cursor: "pointer" }}
              >
                Reset ({uploadedFileName ?? "VCD"})
              </button>
            )}
          </div>

          {stlError && (
            <div style={{ padding: 6, borderRadius: 4, background: "rgba(239,68,68,0.16)", color: "#fca5a5" }}>
              STL parse error: {stlError}
            </div>
          )}

          {waveform ? (
            <div style={{ padding: 10, borderRadius: 8, background: cardBg, border: `1px solid ${borderCol}` }}>
              <DigitalWaveformViewer
                waveform={waveform}
                stlRobustness={stlRobustness}
                colorMode={colorMode}
                height={300}
                onExportVcd={(vcdText) => emitDownload(`${tapeout?.moduleName ?? "waveform"}.vcd`, vcdText)}
              />
            </div>
          ) : (
            <div
              style={{
                padding: 12,
                borderRadius: 6,
                background: cardBg,
                border: `1px solid ${borderCol}`,
                opacity: 0.8,
              }}
            >
              Enter valid Verilog or VHDL RTL (or upload a .vcd file) to inspect 4-state digital waveforms.
            </div>
          )}
        </div>
      )}

      {activeTab === "fsm" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: 8,
              borderRadius: 6,
              background: cardBg,
              border: `1px solid ${borderCol}`,
            }}
          >
            <label htmlFor="eda-unsafe-states" style={{ opacity: 0.8 }}>
              Unsafe States (IC3 Target):
            </label>
            <input
              id="eda-unsafe-states"
              type="text"
              value={unsafeStateInput}
              onChange={(e) => setUnsafeStateInput(e.target.value)}
              style={{
                flex: 1,
                padding: "4px 8px",
                borderRadius: 4,
                border: `1px solid ${borderCol}`,
                background: "transparent",
                color: "inherit",
                fontFamily: "monospace",
              }}
            />
          </div>

          {fsmAnalyses.length === 0 ? (
            <div
              style={{
                padding: 12,
                borderRadius: 6,
                background: cardBg,
                border: `1px solid ${borderCol}`,
                opacity: 0.8,
              }}
            >
              No explicit state machines detected in the active RTL module.
            </div>
          ) : (
            fsmAnalyses.map(({ modName, fsm, proof }, idx) => (
              <div
                key={`${modName}-${fsm.name}-${idx}`}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: 10,
                  borderRadius: 8,
                  background: cardBg,
                  border: `1px solid ${borderCol}`,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>
                    {modName}.{fsm.name} ({fsm.states.length} states, {fsm.transitions.length} transitions)
                  </strong>
                  <span
                    style={{
                      padding: "2px 8px",
                      borderRadius: 4,
                      fontFamily: "monospace",
                      background: proof.isProvenInvariant ? "rgba(34,197,94,0.18)" : "rgba(239,68,68,0.18)",
                      color: proof.isProvenInvariant ? "#4ade80" : "#f87171",
                    }}
                  >
                    {proof.isProvenInvariant ? "IC3 SAFE INVARIANT" : "COUNTEREXAMPLE REACHABLE"}
                  </span>
                </div>
                <div style={{ opacity: 0.85 }}>{proof.summary}</div>
                {proof.counterexampleStates && proof.counterexampleStates.length > 0 && (
                  <div style={{ fontFamily: "monospace", fontSize: 11, color: "#fca5a5" }}>
                    Witness Path: {proof.counterexampleStates.join(" -> ")}
                  </div>
                )}
                {proof.counterexampleWaveform && (
                  <DigitalWaveformViewer waveform={proof.counterexampleWaveform} colorMode={colorMode} height={160} />
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
