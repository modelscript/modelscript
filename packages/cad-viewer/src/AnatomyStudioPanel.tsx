// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive 3D Full-Body Anatomy & Live Physiology Studio Panel.
 *
 * Combines 11 anatomical organ-system layers + Ghost-Shell skin toggle with
 * real-time Modelica cardio-respiratory pulsatile playback, clinical disease
 * presets, closed-loop medical device titration (Vasopressor / LVAD / Pacemaker),
 * ISO 14971 safety invariant checks, and FMA/Uberon organ telemetry inspection.
 */

import React, { useEffect, useMemo, useState } from "react";
import { evaluateAnatomyAnimationFrame } from "./anatomy-animator";
import { ANATOMY_SUBSYSTEMS, createBodyParts3dManifest, resolveAnatomyMeshUrl } from "./anatomy-atlas";
import {
  createDefaultAssemblyVisibility,
  resolvePartPresentation,
  type AssemblyVisibilityState,
} from "./assembly-visibility";
import {
  CLINICAL_SCENARIO_PRESETS,
  simulateClosedLoopClinicalIntervention,
  type ClinicalScenarioId,
  type ClinicalSimulationSummary,
  type MedicalDeviceKind,
} from "./clinical-twin";

export interface AnatomyStudioPanelProps {
  readonly initialScenarioId?: ClinicalScenarioId | undefined;
  readonly initialDeviceKind?: MedicalDeviceKind | undefined;
  readonly visibility?: AssemblyVisibilityState | undefined;
  readonly onVisibilityChange?: ((next: AssemblyVisibilityState) => void) | undefined;
  readonly onScenarioChange?: ((summary: ClinicalSimulationSummary) => void) | undefined;
  readonly onSelectOrgan?: ((fmaId: string, organName: string) => void) | undefined;
  readonly dark?: boolean | undefined;
  readonly style?: React.CSSProperties | undefined;
}

const ORGAN_KEYS = [
  { key: "FMA:7088", fmaId: "FMA:7088", label: "Left Ventricle / Heart", systemId: "cardiovascular" },
  { key: "FMA:3734", fmaId: "FMA:3734", label: "Ascending Aorta", systemId: "cardiovascular" },
  { key: "FMA:7195", fmaId: "FMA:7195", label: "Lungs (Pair)", systemId: "respiratory" },
  { key: "FMA:13295", fmaId: "FMA:13295", label: "Thoracic Diaphragm", systemId: "respiratory" },
  { key: "FMA:10952", fmaId: "FMA:10952", label: "Inferior Vena Cava", systemId: "cardiovascular" },
] as const;

const DEVICE_OPTIONS: ReadonlyArray<{ readonly id: MedicalDeviceKind; readonly label: string }> = [
  { id: "none", label: "None" },
  { id: "vasopressor", label: "Vasopressor" },
  { id: "lvad", label: "LVAD Pump" },
  { id: "pacemaker", label: "Pacemaker" },
];

export const AnatomyStudioPanel: React.FC<AnatomyStudioPanelProps> = ({
  initialScenarioId = "healthy_rest",
  initialDeviceKind = "none",
  visibility: controlledVisibility,
  onVisibilityChange,
  onScenarioChange,
  onSelectOrgan,
  dark = true,
  style,
}) => {
  const [scenarioId, setScenarioId] = useState<ClinicalScenarioId>(initialScenarioId);
  const [deviceKind, setDeviceKind] = useState<MedicalDeviceKind>(initialDeviceKind);
  const [walkingSpeedMps, setWalkingSpeedMps] = useState<number>(
    CLINICAL_SCENARIO_PRESETS[initialScenarioId].defaultWalkingSpeedMps,
  );
  const [playing, setPlaying] = useState<boolean>(true);
  const [timeSec, setTimeSec] = useState<number>(0.18);
  const [selectedOrganKey, setSelectedOrganKey] = useState<string>("FMA:7088");

  const [internalVisibility, setInternalVisibility] = useState<AssemblyVisibilityState>(() =>
    createDefaultAssemblyVisibility({ ghostShellEnabled: true }),
  );
  const visibility = controlledVisibility ?? internalVisibility;

  const updateVisibility = (next: AssemblyVisibilityState) => {
    if (!controlledVisibility) setInternalVisibility(next);
    onVisibilityChange?.(next);
  };

  const summary = useMemo(
    () =>
      simulateClosedLoopClinicalIntervention(scenarioId, deviceKind, {
        durationSec: 4.0,
        dtSec: 0.005,
        walkingSpeedMps:
          scenarioId === "healthy_rest" || scenarioId === "exercise_brisk_walk" ? walkingSpeedMps : undefined,
      }),
    [scenarioId, deviceKind, walkingSpeedMps],
  );

  useEffect(() => {
    onScenarioChange?.(summary);
  }, [summary, onScenarioChange]);

  useEffect(() => {
    if (!playing) return undefined;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      setTimeSec((prev) => (prev + dt) % 4.0);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing]);

  const frame = useMemo(
    () => evaluateAnatomyAnimationFrame(summary.samples, timeSec, { loop: true, particleCount: 20 }),
    [summary.samples, timeSec],
  );

  const border = dark ? "rgba(148, 163, 184, 0.24)" : "rgba(15, 23, 42, 0.14)";
  const bg = dark ? "rgba(13, 17, 23, 0.90)" : "rgba(248, 250, 252, 0.94)";
  const cardBg = dark ? "rgba(30, 41, 59, 0.56)" : "rgba(226, 232, 240, 0.65)";
  const fg = dark ? "#f8fafc" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";

  const integumentaryDef = ANATOMY_SUBSYSTEMS.find((s) => s.id === "integumentary");
  const skinPresentation = resolvePartPresentation("integumentary", visibility, {
    isDefaultGhostable: integumentaryDef?.defaultGhostable,
  });
  const atlasManifest = useMemo(
    () => createBodyParts3dManifest("https://assets.modelscript.org/anatomy/bodyparts3d/"),
    [],
  );
  const cvPresentation = resolvePartPresentation("cardiovascular", visibility);
  const respPresentation = resolvePartPresentation("respiratory", visibility);

  const heartState = frame.organs["FMA:7088"];
  const aortaState = frame.organs["FMA:3734"];
  const lungState = frame.organs["FMA:7195"];
  const diaphragmState = frame.organs["FMA:13295"];

  const selectedOrganMeta = ORGAN_KEYS.find((o) => o.key === selectedOrganKey) ?? ORGAN_KEYS[0];
  const selectedOrganFrame = frame.organs[selectedOrganKey] ?? heartState;

  const handleSelectScenario = (nextId: ClinicalScenarioId) => {
    setScenarioId(nextId);
    setWalkingSpeedMps(CLINICAL_SCENARIO_PRESETS[nextId].defaultWalkingSpeedMps);
  };

  const toggleSubsystemHidden = (id: string) => {
    const exists = visibility.hiddenSubsystems.includes(id);
    updateVisibility({
      ...visibility,
      hiddenSubsystems: exists
        ? visibility.hiddenSubsystems.filter((x) => x !== id)
        : [...visibility.hiddenSubsystems, id],
    });
  };

  const toggleIsolate = (id: string) => {
    updateVisibility({
      ...visibility,
      isolatedSubsystemId: visibility.isolatedSubsystemId === id ? null : id,
    });
  };

  return (
    <aside
      data-testid="anatomy-studio-panel"
      aria-label="Full-Body Anatomy and Physiology Studio"
      style={{
        width: 340,
        borderRadius: 10,
        border: `1px solid ${border}`,
        background: bg,
        color: fg,
        padding: "11px 12px",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 10.5,
        backdropFilter: "blur(10px)",
        boxShadow: "0 10px 28px rgba(0, 0, 0, 0.24)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        pointerEvents: "auto",
        ...style,
      }}
    >
      {/* Header + ISO 14971 Verdict Badge */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: "0.06em" }}>
            ANATOMY &amp; PHYSIOLOGY STUDIO
          </div>
          <div style={{ fontSize: 9, color: muted }}>Suga-Sagawa · Windkessel · FMA/Uberon</div>
        </div>
        <span
          style={{
            padding: "2px 7px",
            borderRadius: 999,
            fontSize: 9,
            fontWeight: 700,
            background: summary.overallSafe ? "rgba(34, 197, 94, 0.18)" : "rgba(239, 68, 68, 0.2)",
            color: summary.overallSafe ? "#4ade80" : "#f87171",
            border: `1px solid ${summary.overallSafe ? "rgba(74, 222, 128, 0.45)" : "rgba(248, 113, 113, 0.5)"}`,
          }}
        >
          {summary.overallSafe ? "ISO 14971 SAFE" : "CLINICAL ALERT"}
        </span>
      </div>

      {/* Scenario + Device + Speed Controls */}
      <div
        style={{ display: "flex", flexDirection: "column", gap: 6, background: cardBg, borderRadius: 7, padding: 8 }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ fontSize: 9, color: muted, fontWeight: 700, letterSpacing: "0.06em" }}>CLINICAL SCENARIO</span>
          <select
            value={scenarioId}
            onChange={(e) => handleSelectScenario(e.target.value as ClinicalScenarioId)}
            style={{
              background: dark ? "#0f172a" : "#ffffff",
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 5,
              padding: "4px 6px",
              fontSize: 10,
              fontFamily: "inherit",
            }}
          >
            {Object.values(CLINICAL_SCENARIO_PRESETS).map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>

        <div>
          <div style={{ fontSize: 9, color: muted, fontWeight: 700, letterSpacing: "0.06em", marginBottom: 4 }}>
            ACTIVE MEDICAL DEVICE
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 4 }}>
            {DEVICE_OPTIONS.map((dev) => {
              const active = deviceKind === dev.id;
              return (
                <button
                  key={dev.id}
                  type="button"
                  onClick={() => setDeviceKind(dev.id)}
                  style={{
                    padding: "4px 4px",
                    borderRadius: 4,
                    border: `1px solid ${active ? "#38bdf8" : border}`,
                    background: active ? "rgba(56, 189, 248, 0.22)" : "transparent",
                    color: active ? "#38bdf8" : fg,
                    fontSize: 9,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {dev.label}
                </button>
              );
            })}
          </div>
        </div>

        {(scenarioId === "healthy_rest" || scenarioId === "exercise_brisk_walk") && (
          <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 9, color: muted }}>WALK SPEED: {walkingSpeedMps.toFixed(1)} m/s</span>
            <input
              type="range"
              min={0}
              max={2.5}
              step={0.1}
              value={walkingSpeedMps}
              onChange={(e) => setWalkingSpeedMps(Number(e.target.value))}
              style={{ width: 135 }}
            />
          </label>
        )}

        <div style={{ fontSize: 9, color: muted, lineHeight: 1.35 }}>
          {summary.deviceTelemetry.active
            ? summary.deviceTelemetry.description
            : CLINICAL_SCENARIO_PRESETS[scenarioId].description}
        </div>
      </div>

      {/* Live Hemodynamic KPI Strip */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 5 }}>
        {[
          { k: "MAP", v: `${summary.metrics.mapMmhg} mmHg`, warn: summary.metrics.mapMmhg < 65 },
          { k: "BP", v: `${summary.metrics.systolicMmhg}/${summary.metrics.diastolicMmhg}`, warn: false },
          {
            k: "CO",
            v: `${summary.metrics.cardiacOutputLPerMin} L/m`,
            warn: summary.metrics.cardiacOutputLPerMin < 3.5,
          },
          { k: "EF", v: `${summary.metrics.ejectionFractionPct}%`, warn: summary.metrics.ejectionFractionPct < 40 },
          { k: "HR", v: `${summary.metrics.heartRateBpm} bpm`, warn: summary.metrics.heartRateBpm > 110 },
          { k: "SpO2", v: `${summary.metrics.spo2Pct}%`, warn: summary.metrics.spo2Pct < 92 },
        ].map((kpi) => (
          <div
            key={kpi.k}
            style={{
              background: cardBg,
              borderRadius: 6,
              padding: "5px 6px",
              border: `1px solid ${kpi.warn ? "rgba(248, 113, 113, 0.55)" : border}`,
            }}
          >
            <div style={{ fontSize: 8.5, color: muted }}>{kpi.k}</div>
            <div style={{ fontSize: 10.5, fontWeight: 700, color: kpi.warn ? "#f87171" : fg }}>{kpi.v}</div>
          </div>
        ))}
      </div>

      {/* Interactive Anatomical SVG Preview & Playback Scrubber */}
      <div style={{ background: cardBg, borderRadius: 7, padding: 8, border: `1px solid ${border}` }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <span style={{ fontSize: 9, fontWeight: 700, color: muted, letterSpacing: "0.06em" }}>
            PULSATILE 3D/2D ANATOMY PREVIEW
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              onClick={() => setPlaying((p) => !p)}
              style={{
                padding: "2px 6px",
                borderRadius: 4,
                border: `1px solid ${border}`,
                background: "transparent",
                color: fg,
                fontSize: 9,
                cursor: "pointer",
              }}
            >
              {playing ? "PAUSE" : "PLAY"}
            </button>
            <span style={{ fontSize: 9, color: muted }}>{timeSec.toFixed(2)}s</span>
          </div>
        </div>

        <svg viewBox="-120 -130 240 240" width="100%" height={152} style={{ display: "block" }}>
          {/* Integumentary Ghost Shell */}
          {skinPresentation.visible && (
            <path
              d="M -68 96 C -76 28 -78 -36 -54 -72 C -34 -96 34 -96 54 -72 C 78 -36 76 28 68 96 Z"
              fill="rgba(148, 163, 184, 0.09)"
              stroke="rgba(148, 163, 184, 0.35)"
              strokeDasharray="3 3"
              opacity={skinPresentation.opacity}
            />
          )}

          {/* Respiratory Lungs + Diaphragm */}
          {respPresentation.visible && (
            <g opacity={respPresentation.opacity}>
              <g
                transform={`translate(-40, -18) scale(${lungState?.scale[0] ?? 1}, ${lungState?.scale[1] ?? 1})`}
                onClick={() => {
                  setSelectedOrganKey("FMA:7195");
                  onSelectOrgan?.("FMA:7195", "Lungs (Pair)");
                }}
                style={{ cursor: "pointer" }}
              >
                <ellipse
                  rx={24}
                  ry={44}
                  fill={lungState?.colorHex ?? "#fda4af"}
                  fillOpacity={0.42}
                  stroke={selectedOrganKey === "FMA:7195" ? "#f8fafc" : "#fb7185"}
                  strokeWidth={selectedOrganKey === "FMA:7195" ? 2 : 1}
                />
              </g>
              <g
                transform={`translate(40, -18) scale(${lungState?.scale[0] ?? 1}, ${lungState?.scale[1] ?? 1})`}
                onClick={() => {
                  setSelectedOrganKey("FMA:7195");
                  onSelectOrgan?.("FMA:7195", "Lungs (Pair)");
                }}
                style={{ cursor: "pointer" }}
              >
                <ellipse
                  rx={25}
                  ry={45}
                  fill={lungState?.colorHex ?? "#fda4af"}
                  fillOpacity={0.42}
                  stroke={selectedOrganKey === "FMA:7195" ? "#f8fafc" : "#fb7185"}
                  strokeWidth={selectedOrganKey === "FMA:7195" ? 2 : 1}
                />
              </g>
              <path
                d={`M -66 ${42 - (diaphragmState?.positionOffsetM[1] ?? 0) * 650} Q 0 ${24 - (diaphragmState?.positionOffsetM[1] ?? 0) * 650} 66 ${42 - (diaphragmState?.positionOffsetM[1] ?? 0) * 650}`}
                fill="none"
                stroke="#f59e0b"
                strokeWidth={3}
                onClick={() => {
                  setSelectedOrganKey("FMA:13295");
                  onSelectOrgan?.("FMA:13295", "Thoracic Diaphragm");
                }}
                style={{ cursor: "pointer" }}
              />
            </g>
          )}

          {/* Cardiovascular Heart + Aorta + Live Blood Particles */}
          {cvPresentation.visible && (
            <g opacity={cvPresentation.opacity}>
              <g
                transform={`translate(0, -18) scale(${aortaState?.scale[0] ?? 1}, 1)`}
                onClick={() => {
                  setSelectedOrganKey("FMA:3734");
                  onSelectOrgan?.("FMA:3734", "Ascending Aorta");
                }}
                style={{ cursor: "pointer" }}
              >
                <path
                  d="M -6 -22 C -6 -62 20 -66 22 -34 L 22 72"
                  fill="none"
                  stroke={aortaState?.colorHex ?? "#ef4444"}
                  strokeWidth={7}
                  strokeLinecap="round"
                />
              </g>
              <g
                transform={`translate(-10, -8) rotate(${heartState?.rotationDeg[1] ?? 0}) scale(${heartState?.scale[0] ?? 1}, ${heartState?.scale[1] ?? 1})`}
                onClick={() => {
                  setSelectedOrganKey("FMA:7088");
                  onSelectOrgan?.("FMA:7088", "Left Ventricle / Heart");
                }}
                style={{ cursor: "pointer" }}
              >
                <path
                  d="M 0 -22 C 16 -26 24 -8 18 10 C 12 24 0 32 -4 34 C -10 30 -22 16 -20 -4 C -18 -20 -6 -24 0 -22 Z"
                  fill={heartState?.colorHex ?? "#dc2626"}
                  fillOpacity={0.85}
                  stroke={selectedOrganKey === "FMA:7088" ? "#f8fafc" : "#991b1b"}
                  strokeWidth={selectedOrganKey === "FMA:7088" ? 2.2 : 1.2}
                />
              </g>

              {frame.particles.map((pt) => {
                const px = -pt.positionThreeM[0] * 170;
                const py = 58 - pt.positionThreeM[1] * 210;
                return <circle key={pt.index} cx={px} cy={py} r={2.3} fill={pt.colorHex} opacity={0.9} />;
              })}
            </g>
          )}
        </svg>

        <input
          type="range"
          min={0}
          max={4.0}
          step={0.02}
          value={timeSec}
          onChange={(e) => {
            setPlaying(false);
            setTimeSec(Number(e.target.value));
          }}
          style={{ width: "100%" }}
        />

        {selectedOrganFrame && (
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: muted, marginTop: 4 }}>
            <span>
              <strong style={{ color: fg }}>{selectedOrganMeta.label}</strong> ({selectedOrganMeta.fmaId})
            </span>
            <span>
              {selectedOrganFrame.telemetryValue.toFixed(1)} {selectedOrganFrame.telemetryUnit}
            </span>
          </div>
        )}
      </div>

      {/* ISO 14971 Safety Invariants */}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ fontSize: 9, fontWeight: 700, color: muted, letterSpacing: "0.06em" }}>
          ISO 14971 SAFETY INVARIANTS
        </div>
        {summary.safetyVerdicts.map((v) => (
          <div
            key={v.id}
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "3px 6px",
              borderRadius: 4,
              background: cardBg,
              fontSize: 9.2,
            }}
          >
            <span>{v.label}</span>
            <span style={{ fontWeight: 700, color: v.passed ? "#4ade80" : "#f87171" }}>
              {v.actual} ({v.threshold})
            </span>
          </div>
        ))}
      </div>

      {/* Organ-System Layer Toggles + Ghost Shell Skin */}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 9, fontWeight: 700, color: muted, letterSpacing: "0.06em" }}>
            ORGAN SYSTEMS (11 FMA LAYERS)
          </span>
          <button
            type="button"
            onClick={() => updateVisibility({ ...visibility, ghostShellEnabled: !visibility.ghostShellEnabled })}
            style={{
              padding: "2px 6px",
              borderRadius: 4,
              border: `1px solid ${visibility.ghostShellEnabled ? "#38bdf8" : border}`,
              background: visibility.ghostShellEnabled ? "rgba(56, 189, 248, 0.18)" : "transparent",
              color: visibility.ghostShellEnabled ? "#38bdf8" : muted,
              fontSize: 8.5,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            GHOST SKIN
          </button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 3 }}>
          {ANATOMY_SUBSYSTEMS.map((sys) => {
            const hidden = visibility.hiddenSubsystems.includes(sys.id);
            const isolated = visibility.isolatedSubsystemId === sys.id;
            return (
              <div
                key={sys.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "3px 5px",
                  borderRadius: 4,
                  background: isolated ? "rgba(249, 115, 22, 0.22)" : cardBg,
                  border: `1px solid ${isolated ? "#f97316" : border}`,
                }}
              >
                <button
                  type="button"
                  onClick={() => toggleIsolate(sys.id)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: hidden ? muted : fg,
                    textDecoration: hidden ? "line-through" : "none",
                    fontSize: 9,
                    cursor: "pointer",
                    textAlign: "left",
                    padding: 0,
                  }}
                >
                  <span style={{ color: sys.accentColor, marginRight: 4 }}>●</span>
                  {sys.label}
                </button>
                <button
                  type="button"
                  onClick={() => toggleSubsystemHidden(sys.id)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: hidden ? "#f87171" : muted,
                    fontSize: 8.5,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  {hidden ? "OFF" : "ON"}
                </button>
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: 8.5, color: muted }}>
          Atlas URI: {resolveAnatomyMeshUrl(atlasManifest, selectedOrganMeta.fmaId) ?? "procedural"}
        </div>
      </div>
    </aside>
  );
};
