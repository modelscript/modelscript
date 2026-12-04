// SPDX-License-Identifier: AGPL-3.0-or-later

import { verifyFsmSafetyIc3, type FsmIc3VerificationResult } from "@modelscript/eda/formal";
import { exportDef, exportSpef } from "@modelscript/eda/formats";
import type { TapeoutIncrementalStats } from "@modelscript/eda/incremental";
import type { DigitalWaveform } from "@modelscript/eda/ir";
import { verilogToDigitalIr, vhdlToDigitalIr, type DigitalFsm, type DigitalModule } from "@modelscript/eda/ir";
import {
  BUILTIN_PDK_MANIFESTS,
  decodeMspdkContainer,
  type MemoryPdkProvider,
  type PdkCacheStats,
  type PdkManifest,
} from "@modelscript/eda/pdk";
import {
  evaluateWaveformStl,
  parseStlFormulaText,
  parseVcd,
  simulateGateNetlistWaveform,
} from "@modelscript/eda/waveform";
import type { GdsiiDieStyle } from "@modelscript/gdsii";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { runStudioTapeoutInWorker, type StudioTapeoutSnapshot } from "../workbench/util/eda-tapeout-client";
import { WorkerPdkClient } from "../workbench/util/pdk-client";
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

function formatIncrementalBadge(stats: TapeoutIncrementalStats | undefined, isRunning: boolean): string | null {
  if (isRunning && !stats) return "Building…";
  if (!stats) return null;
  const modeLabel =
    stats.lastMode === "cache-hit"
      ? "Cache"
      : stats.lastMode === "backdated"
        ? "Backdated"
        : stats.lastMode === "sta-only"
          ? "STA"
          : stats.lastMode === "eco-pnr"
            ? "ECO"
            : "Cold";
  const elapsed = `${Math.round(stats.elapsedMs)} ms`;
  return isRunning ? `${modeLabel} · ${elapsed} (updating…)` : `${modeLabel} · ${elapsed}`;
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
  const [techProfile, setTechProfile] = useState<"modern" | "classic" | "vintage-nmos">("modern");
  const [placerMode, setPlacerMode] = useState<"auto" | "force" | "electrostatic">("auto");
  const [unsafeStateInput, setUnsafeStateInput] = useState<string>("FAULT,ERROR");
  const [stimulusInput, setStimulusInput] = useState<string>("a=01011010, b=00110011");
  const [stlFormulaInput, setStlFormulaInput] = useState<string>("");
  const [uploadedWaveform, setUploadedWaveform] = useState<DigitalWaveform | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [selectedPdkId, setSelectedPdkId] = useState<string>("cleanroom-180");
  const [selectedTrackId, setSelectedTrackId] = useState<string>("cleanroom_sc_180");
  const [selectedCornerId, setSelectedCornerId] = useState<string>("tt_1p80v_25c");
  const [customMirrorUrl, setCustomMirrorUrl] = useState<string>("");
  const [localMspdk, setLocalMspdk] = useState<{
    fileName: string;
    manifest: PdkManifest;
    provider: MemoryPdkProvider;
  } | null>(null);
  const [studioState, setStudioState] = useState<StudioTapeoutSnapshot | null>(null);
  const [error, setError] = useState<string | undefined>(undefined);
  const [mspdkNotice, setMspdkNotice] = useState<string | undefined>(undefined);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [rebuildNonce, setRebuildNonce] = useState<number>(0);
  const pendingColdRebuildRef = useRef<boolean>(false);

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

  const pdkClient = useMemo(() => new WorkerPdkClient("cleanroom-180"), []);
  const activeManifest =
    localMspdk?.manifest ?? BUILTIN_PDK_MANIFESTS[selectedPdkId] ?? BUILTIN_PDK_MANIFESTS["cleanroom-180"]!;
  const activeTrack = activeManifest.tracks.find((t) => t.id === selectedTrackId) ?? activeManifest.tracks[0]!;
  const activeCorner = activeTrack.corners.find((c) => c.id === selectedCornerId) ?? activeTrack.corners[0]!;

  useEffect(() => {
    if (!verilogSource.trim()) {
      setStudioState(null);
      setError(undefined);
      setIsRunning(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const forceColdRebuild = pendingColdRebuildRef.current;
      pendingColdRebuildRef.current = false;
      setIsRunning(true);

      const mirrorOverride = customMirrorUrl.trim();
      const customManifest: PdkManifest | undefined =
        !localMspdk && selectedPdkId !== "cleanroom-180" && mirrorOverride
          ? {
              ...activeManifest,
              mirrors: [{ kind: "http", baseUrl: mirrorOverride, priority: 0 }, ...activeManifest.mirrors],
            }
          : undefined;

      void runStudioTapeoutInWorker(
        {
          rtlSource: verilogSource,
          language: dialect,
          extraSources,
          placerMode,
          techProfile,
          utilization,
          clockPeriodNs,
          verifyLec: true,
          dieStyle,
          forceColdRebuild,
          pdkId: localMspdk ? localMspdk.manifest.id : selectedPdkId,
          trackId: activeTrack.id,
          cornerId: activeCorner.id,
          customManifest,
          localProvider: localMspdk?.provider,
        },
        (pass1) => {
          if (cancelled) return;
          setStudioState(pass1);
          setError(undefined);
        },
      )
        .then((finalSnap) => {
          if (cancelled) return;
          setStudioState(finalSnap);
          setError(undefined);
          setIsRunning(false);
        })
        .catch((err) => {
          if (cancelled) return;
          if (err instanceof Error && (err.name === "QueryCancelledError" || err.message === "Cancelled")) {
            return;
          }
          setError(err instanceof Error ? err.message : String(err));
          setIsRunning(false);
        });
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    verilogSource,
    dialect,
    extraSources,
    placerMode,
    techProfile,
    utilization,
    clockPeriodNs,
    dieStyle,
    selectedPdkId,
    customMirrorUrl,
    localMspdk,
    activeManifest,
    activeTrack.id,
    activeCorner.id,
    rebuildNonce,
  ]);

  const tapeout = studioState?.tapeout ?? null;
  const sta = studioState?.sta ?? null;
  const thermal = studioState?.thermal ?? null;
  const dieDataUrl = studioState?.dieDataUrl ?? "";
  const pass = studioState?.pass ?? null;
  const cacheStats: PdkCacheStats | undefined = studioState?.cacheStats;
  const incrementalStats = studioState?.incrementalStats;
  const activeNotice = mspdkNotice ?? studioState?.notice;
  const incrementalBadge = formatIncrementalBadge(incrementalStats, isRunning);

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
  const cardBg = isDark ? "var(--ms-bg-alt, #0f172a)" : "var(--ms-bg-alt, #f8fafc)";
  const borderCol = isDark ? "var(--ms-border, #334155)" : "var(--ms-border, #cbd5e1)";
  const controlBg = isDark ? "var(--ms-bg, #161b22)" : "var(--ms-bg, #ffffff)";
  const failFg = isDark ? "var(--ms-status-fail-fg, #f87171)" : "var(--ms-status-fail-fg, #be123c)";
  const warnFg = isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #b45309)";
  const passFg = isDark ? "var(--ms-status-pass-fg, #4ade80)" : "var(--ms-status-pass-fg, #15803d)";

  const controlStyle: React.CSSProperties = {
    padding: "4px 8px",
    borderRadius: 6,
    border: `1px solid ${borderCol}`,
    background: controlBg,
    color: "var(--ms-text-1, inherit)",
    colorScheme: isDark ? "dark" : "light",
    fontSize: 12,
  };
  const optionStyle: React.CSSProperties = {
    backgroundColor: isDark ? "#161b22" : "#ffffff",
    color: isDark ? "#e6edf3" : "#1f2328",
  };

  const tabButtonStyle = (tab: StudioTab): React.CSSProperties => ({
    padding: "5px 10px",
    borderRadius: 6,
    border: `1px solid ${activeTab === tab ? "var(--ms-brand, #0891b2)" : borderCol}`,
    background: activeTab === tab ? "var(--ms-brand-soft, rgba(8,145,178,0.14))" : "transparent",
    color: "inherit",
    fontWeight: activeTab === tab ? 600 : 400,
    cursor: "pointer",
    fontSize: 12,
  });

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        width: "100%",
        height: "100%",
        overflowY: "auto",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: 12,
        padding: 12,
        fontSize: 12,
        color: "var(--ms-text-1, inherit)",
      }}
    >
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
        <div
          role="alert"
          style={{
            padding: 10,
            borderRadius: 6,
            background: "var(--ms-status-fail-bg, rgba(239,68,68,0.12))",
            border: "1px solid var(--ms-status-fail-border, rgba(239,68,68,0.35))",
            color: failFg,
          }}
        >
          Tapeout error: {error}
        </div>
      )}

      {activeNotice && (
        <div
          role="status"
          style={{
            padding: 8,
            borderRadius: 6,
            background: "var(--ms-status-warn-bg, rgba(245,158,11,0.12))",
            border: "1px solid var(--ms-status-warn-border, rgba(245,158,11,0.35))",
            color: warnFg,
          }}
        >
          {activeNotice}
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
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              <select
                aria-label="Target PDK"
                value={selectedPdkId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  const nextMan = BUILTIN_PDK_MANIFESTS[nextId] ?? BUILTIN_PDK_MANIFESTS["cleanroom-180"]!;
                  const nextTrk = nextMan.tracks[0];
                  setSelectedPdkId(nextId);
                  if (nextTrk) {
                    setSelectedTrackId(nextTrk.id);
                    if (nextTrk.corners[0]) setSelectedCornerId(nextTrk.corners[0].id);
                  }
                }}
                style={controlStyle}
              >
                {Object.values(BUILTIN_PDK_MANIFESTS).map((m) => (
                  <option key={m.id} value={m.id} style={optionStyle}>
                    {m.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Standard Cell Track"
                value={activeTrack.id}
                onChange={(e) => {
                  const nextTrk = activeManifest.tracks.find((t) => t.id === e.target.value);
                  setSelectedTrackId(e.target.value);
                  if (nextTrk?.corners[0]) setSelectedCornerId(nextTrk.corners[0].id);
                }}
                style={controlStyle}
              >
                {activeManifest.tracks.map((t) => (
                  <option key={t.id} value={t.id} style={optionStyle}>
                    {t.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="PVT Corner"
                value={activeCorner.id}
                onChange={(e) => setSelectedCornerId(e.target.value)}
                style={controlStyle}
              >
                {activeTrack.corners.map((c) => (
                  <option key={c.id} value={c.id} style={optionStyle}>
                    {c.process.toUpperCase()} ({c.voltageV}V, {c.tempC}°C)
                  </option>
                ))}
              </select>
              <span style={{ opacity: 0.75, fontFamily: "monospace", fontSize: 11 }}>
                {localMspdk
                  ? `Local .mspdk (${localMspdk.fileName})`
                  : selectedPdkId === "cleanroom-180"
                    ? "0 KB remote (built-in)"
                    : `${((cacheStats?.cachedBytes ?? 0) / 1024).toFixed(0)} KB / ${(activeManifest.totalRemoteBytes / (1024 * 1024)).toFixed(1)} MB`}
                {pass ? ` • Pass ${pass}` : ""}
              </span>
              <label
                style={{
                  padding: "3px 7px",
                  borderRadius: 4,
                  border: `1px solid ${borderCol}`,
                  cursor: "pointer",
                }}
              >
                Load .mspdk
                <input
                  type="file"
                  accept=".mspdk"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    void file.arrayBuffer().then((buf) => {
                      try {
                        const decoded = decodeMspdkContainer(new Uint8Array(buf));
                        const provider = decoded.toMemoryProvider();
                        setMspdkNotice(undefined);
                        setLocalMspdk({ fileName: file.name, manifest: decoded.manifest, provider });
                        const firstTrk = decoded.manifest.tracks[0];
                        if (firstTrk) {
                          setSelectedTrackId(firstTrk.id);
                          if (firstTrk.corners[0]) setSelectedCornerId(firstTrk.corners[0].id);
                        }
                      } catch (err) {
                        setMspdkNotice(`Invalid .mspdk archive: ${err instanceof Error ? err.message : String(err)}`);
                      }
                    });
                  }}
                />
              </label>
              {localMspdk && (
                <button
                  type="button"
                  onClick={() => {
                    setMspdkNotice(undefined);
                    setLocalMspdk(null);
                  }}
                  style={{ ...controlStyle, cursor: "pointer" }}
                >
                  Clear Local PDK
                </button>
              )}
              {!localMspdk && selectedPdkId !== "cleanroom-180" && (
                <>
                  <input
                    aria-label="Custom PDK Mirror URL"
                    type="text"
                    value={customMirrorUrl}
                    onChange={(e) => setCustomMirrorUrl(e.target.value)}
                    placeholder="Optional mirror URL (S3 / GitHub)"
                    style={{
                      ...controlStyle,
                      width: 190,
                      fontFamily: "monospace",
                      fontSize: 11,
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const mirrorOverride = customMirrorUrl.trim();
                      const manifestWithOverride = mirrorOverride
                        ? {
                            ...activeManifest,
                            mirrors: [
                              { kind: "http" as const, baseUrl: mirrorOverride, priority: 0 },
                              ...activeManifest.mirrors,
                            ],
                          }
                        : undefined;
                      void pdkClient
                        .setActivePdk(selectedPdkId, manifestWithOverride)
                        .then(() => pdkClient.pinTrackOffline(activeTrack.id, activeCorner.id))
                        .catch(() => {});
                    }}
                    style={{ ...controlStyle, cursor: "pointer" }}
                  >
                    Pin Offline
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void pdkClient.clearCache().then(() => {
                        setStudioState(null);
                        pendingColdRebuildRef.current = true;
                        setRebuildNonce((n) => n + 1);
                      });
                    }}
                    style={{ ...controlStyle, cursor: "pointer" }}
                  >
                    Clear Cache
                  </button>
                </>
              )}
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
                aria-label="Die Visual Style"
                value={dieStyle}
                onChange={(e) => setDieStyle(e.target.value as GdsiiDieStyle)}
                style={controlStyle}
              >
                <option value="optical-microscope" style={optionStyle}>
                  Optical Microscope
                </option>
                <option value="vintage-nmos" style={optionStyle}>
                  Vintage 1975 NMOS
                </option>
                <option value="iridescent" style={optionStyle}>
                  Iridescent Grating
                </option>
                <option value="darkfield" style={optionStyle}>
                  Darkfield
                </option>
                <option value="sem" style={optionStyle}>
                  SEM Topographic
                </option>
              </select>
              <select
                aria-label="Technology Metal Stack Profile"
                value={techProfile}
                onChange={(e) => {
                  const next = e.target.value as "modern" | "classic" | "vintage-nmos";
                  setTechProfile(next);
                  if (next === "vintage-nmos") setDieStyle("vintage-nmos");
                }}
                style={controlStyle}
              >
                <option value="modern" style={optionStyle}>
                  Tech: Modern (M1–M4)
                </option>
                <option value="classic" style={optionStyle}>
                  Tech: Classic (Low M4)
                </option>
                <option value="vintage-nmos" style={optionStyle}>
                  Tech: Vintage 1975 NMOS
                </option>
              </select>
              <select
                aria-label="Standard Cell Placer Mode"
                value={placerMode}
                onChange={(e) => setPlacerMode(e.target.value as "auto" | "force" | "electrostatic")}
                style={controlStyle}
              >
                <option value="auto" style={optionStyle}>
                  Placer: Auto (&gt;200 ePlace)
                </option>
                <option value="force" style={optionStyle}>
                  Placer: Force-Directed
                </option>
                <option value="electrostatic" style={optionStyle}>
                  Placer: Electrostatic Poisson
                </option>
              </select>
              <button
                type="button"
                onClick={() => {
                  pendingColdRebuildRef.current = true;
                  setRebuildNonce((n) => n + 1);
                }}
                style={{
                  ...controlStyle,
                  cursor: "pointer",
                }}
                title="Bypass incremental Salsa cache and run a full cold RTL-to-GDSII rebuild"
              >
                Clean Rebuild
              </button>
              {incrementalBadge && (
                <span
                  data-testid="eda-incremental-badge"
                  title={
                    incrementalStats
                      ? `Salsa recomputes: ${incrementalStats.salsaRecomputes}, backdate hits: ${incrementalStats.salsaBackdateHits}${
                          incrementalStats.changedCellRatio !== undefined
                            ? `, changed cells: ${(incrementalStats.changedCellRatio * 100).toFixed(1)}%`
                            : ""
                        }`
                      : undefined
                  }
                  style={{
                    padding: "2px 8px",
                    borderRadius: 999,
                    border: `1px solid ${borderCol}`,
                    background: isDark ? "rgba(56,189,248,0.12)" : "rgba(14,165,233,0.12)",
                    fontFamily: "monospace",
                    fontSize: 11,
                    whiteSpace: "nowrap",
                  }}
                >
                  {incrementalBadge}
                </span>
              )}
            </div>

            {tapeout && (
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  onClick={() => emitDownload(`${tapeout.moduleName}.gds`, tapeout.gdsBytes)}
                  style={{ ...controlStyle, cursor: "pointer" }}
                >
                  Export .gds
                </button>
                <button
                  type="button"
                  onClick={() =>
                    emitDownload(`${tapeout.moduleName}.def`, exportDef(tapeout.placement, tapeout.routing))
                  }
                  style={{ ...controlStyle, cursor: "pointer" }}
                >
                  Export .def
                </button>
                <button
                  type="button"
                  onClick={() =>
                    emitDownload(`${tapeout.moduleName}.spef`, exportSpef(tapeout.routing, tapeout.placement))
                  }
                  style={{ ...controlStyle, cursor: "pointer" }}
                >
                  Export .spef
                </button>
              </div>
            )}
          </div>

          {tapeout?.synthesisDiagnostics && tapeout.synthesisDiagnostics.length > 0 && (
            <div
              role="status"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                padding: 10,
                borderRadius: 8,
                background: "rgba(245,158,11,0.14)",
                border: "1px solid rgba(245,158,11,0.4)",
                color: isDark ? "#fcd34d" : "#92400e",
              }}
            >
              <strong>Synthesis Warnings ({tapeout.synthesisDiagnostics.length})</strong>
              <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
                {tapeout.synthesisDiagnostics.map((diag, idx) => (
                  <li
                    key={`${diag.code}-${diag.moduleName}-${diag.line ?? idx}`}
                    style={{ fontFamily: "monospace", fontSize: 11 }}
                  >
                    [{diag.code}] {diag.moduleName}
                    {diag.line !== undefined
                      ? ` (line ${diag.line}${diag.column !== undefined ? `:${diag.column}` : ""})`
                      : ""}
                    : {diag.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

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
                <strong style={{ color: tapeout.lec?.equivalent ? passFg : failFg }}>
                  {tapeout.lec?.equivalent ? "EQUIVALENT" : "FAILED"}
                </strong>
              </div>
              <div style={{ padding: 8, borderRadius: 6, background: cardBg, border: `1px solid ${borderCol}` }}>
                <div style={{ opacity: 0.7 }}>Affine WNS / Fmax</div>
                <strong style={{ color: sta.wnsNs >= 0 ? passFg : failFg }}>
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
                background: isDark ? "var(--ms-bg-canvas, #0b1120)" : "var(--ms-bg-elv, #f8fafc)",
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
                style={{ ...controlStyle, cursor: "pointer" }}
              >
                Reset ({uploadedFileName ?? "VCD"})
              </button>
            )}
          </div>

          {stlError && (
            <div
              role="alert"
              style={{
                padding: 6,
                borderRadius: 4,
                background: "var(--ms-status-fail-bg, rgba(239,68,68,0.12))",
                border: "1px solid var(--ms-status-fail-border, rgba(239,68,68,0.35))",
                color: failFg,
              }}
            >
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
                      background: proof.isProvenInvariant
                        ? "var(--ms-status-pass-bg, rgba(34,197,94,0.14))"
                        : "var(--ms-status-fail-bg, rgba(239,68,68,0.14))",
                      color: proof.isProvenInvariant ? passFg : failFg,
                    }}
                  >
                    {proof.isProvenInvariant ? "IC3 SAFE INVARIANT" : "COUNTEREXAMPLE REACHABLE"}
                  </span>
                </div>
                <div style={{ opacity: 0.85 }}>{proof.summary}</div>
                {proof.counterexampleStates && proof.counterexampleStates.length > 0 && (
                  <div style={{ fontFamily: "monospace", fontSize: 11, color: failFg }}>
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
