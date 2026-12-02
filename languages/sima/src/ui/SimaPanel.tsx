// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import { renderSimaCatenaryProfileSvg, renderSimaMooringSpreadSvg } from "@modelscript/diagram/sima-diagram-builder";
import React, { useMemo, useState } from "react";
import { lintSimaProject } from "../lints/index.js";
import { parseSimaFile } from "../parser/index.js";
import { solveCatenary } from "../solver/index.js";

import type { MooringLine, SimaModel } from "../types.js";

const DEFAULT_SUBMERGED_WEIGHT_N_M = 1500;
const DEFAULT_AXIAL_STIFFNESS_EA_N = 5e8;
const DEFAULT_TENSION_KN = 1200;
const DEFAULT_HORIZONTAL_SPAN_M = 400;

interface ResolvedLineMetrics {
  id: string;
  name: string;
  fairleadId: string;
  fairleadPos: [number, number, number];
  anchorPos: [number, number, number];
  horizontalSpanM: number;
  azimuthDeg: number;
  lineLength: number;
  submergedWeight: number;
  axialStiffnessEA: number;
  tensionKN: number;
  mbl?: number | undefined;
  segmentCount: number;
  usedFallback: boolean;
}

function resolveLineMetrics(
  ln: MooringLine,
  idx: number,
  totalLines: number,
  depth: number,
  project: SimaModel,
): ResolvedLineMetrics {
  let usedFallback = false;

  const fairleadMatch = project.vessels
    ?.flatMap((v) => v.fairleads ?? [])
    .find((f) => f.id === ln.fairleadId || f.name === ln.fairleadId);
  const fairleadPos: [number, number, number] = ln.fairleadPosition ?? fairleadMatch?.position ?? [0, 0, 0];

  const hasExplicitAnchor =
    Array.isArray(ln.anchorPosition) &&
    ln.anchorPosition.length >= 2 &&
    Number.isFinite(ln.anchorPosition[0]) &&
    Number.isFinite(ln.anchorPosition[1]) &&
    Math.hypot(ln.anchorPosition[0] - fairleadPos[0], ln.anchorPosition[1] - fairleadPos[1]) > 0;

  let horizontalSpanM: number;
  let azimuthDeg: number;
  let anchorPos: [number, number, number];

  if (hasExplicitAnchor) {
    anchorPos = ln.anchorPosition;
    const dx = anchorPos[0] - fairleadPos[0];
    const dy = anchorPos[1] - fairleadPos[1];
    horizontalSpanM = Math.hypot(dx, dy);
    azimuthDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
  } else {
    usedFallback = true;
    azimuthDeg = (idx * 360) / Math.max(1, totalLines);
    horizontalSpanM = depth > 0 ? Math.max(DEFAULT_HORIZONTAL_SPAN_M, depth * 2.5) : DEFAULT_HORIZONTAL_SPAN_M;
    const rad = (azimuthDeg * Math.PI) / 180;
    anchorPos = [
      fairleadPos[0] + horizontalSpanM * Math.cos(rad),
      fairleadPos[1] + horizontalSpanM * Math.sin(rad),
      -depth,
    ];
  }

  const segments = ln.segments ?? [];
  const segLenSum = segments.reduce((acc, s) => acc + (s.length > 0 ? s.length : 0), 0);
  let lineLength: number;
  if (ln.totalLength > 0) {
    lineLength = ln.totalLength;
  } else if (segLenSum > 0) {
    lineLength = segLenSum;
  } else {
    usedFallback = true;
    lineLength = Math.max(depth * 3, horizontalSpanM + depth);
  }

  let wWeighted = 0;
  let wLen = 0;
  let eaInvSum = 0;
  let eaLen = 0;
  let minMbl: number | undefined;
  for (const seg of segments) {
    const segL = seg.length > 0 ? seg.length : 1;
    if (seg.submergedWeightPerMeter > 0) {
      wWeighted += seg.submergedWeightPerMeter * segL;
      wLen += segL;
    }
    if (seg.axialStiffnessEA > 0) {
      eaInvSum += segL / seg.axialStiffnessEA;
      eaLen += segL;
    }
    if (seg.mbl > 0) {
      minMbl = minMbl === undefined ? seg.mbl : Math.min(minMbl, seg.mbl);
    }
  }

  let submergedWeight: number;
  if (wLen > 0) {
    submergedWeight = wWeighted / wLen;
  } else {
    usedFallback = true;
    submergedWeight = DEFAULT_SUBMERGED_WEIGHT_N_M;
  }

  let axialStiffnessEA: number;
  if (eaInvSum > 0 && eaLen > 0) {
    axialStiffnessEA = eaLen / eaInvSum;
  } else {
    usedFallback = true;
    axialStiffnessEA = DEFAULT_AXIAL_STIFFNESS_EA_N;
  }

  let tensionKN: number;
  if (ln.pretension !== undefined && ln.pretension > 0) {
    tensionKN = ln.pretension / 1000;
  } else {
    usedFallback = true;
    tensionKN = DEFAULT_TENSION_KN;
  }

  return {
    id: ln.id || `line_${idx + 1}`,
    name: ln.name || `Line ${idx + 1}`,
    fairleadId: ln.fairleadId,
    fairleadPos,
    anchorPos,
    horizontalSpanM,
    azimuthDeg,
    lineLength,
    submergedWeight,
    axialStiffnessEA,
    tensionKN,
    mbl: minMbl,
    segmentCount: segments.length,
    usedFallback,
  };
}

type SimaTabId = "catenary" | "spread" | "bodies" | "lints";

export const SimaPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<SimaTabId>("catenary");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { project: null, lints: [] as ReturnType<typeof lintSimaProject>, error: undefined as string | undefined };
    }
    try {
      const project = parseSimaFile(code);
      const lints = lintSimaProject(project);
      return { project, lints, error: undefined };
    } catch (err) {
      return { project: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.project?.title ||
    "SIMA Offshore Marine Operations";

  const { svg, usedFallback } = useMemo(() => {
    if (!computed.project) return { svg: "", usedFallback: false };
    try {
      const depth = computed.project.environment?.waterDepth ?? 150;
      const rawLines = computed.project.lines ?? [];
      const resolvedLines = rawLines.map((ln, idx) =>
        resolveLineMetrics(ln, idx, rawLines.length, depth, computed.project!),
      );

      if (activeTab === "spread") {
        const anyFallback = resolvedLines.length === 0 || resolvedLines.some((l) => l.usedFallback);
        const vessel = computed.project.vessels?.[0];
        const spreadSvg = renderSimaMooringSpreadSvg({
          title,
          waterDepth: depth,
          vesselName: vessel?.name ?? "Vessel",
          fairleads: vessel?.fairleads?.map((f) => ({ id: f.id, name: f.name, position: f.position })),
          lines: resolvedLines.map((rl) => {
            const tensionN = rl.tensionKN * 1000;
            const safetyFactor = rl.mbl && tensionN > 0 ? rl.mbl / tensionN : undefined;
            return {
              id: rl.id,
              name: rl.name,
              fairleadId: rl.fairleadId,
              fairleadPos: rl.fairleadPos,
              anchorPos: rl.anchorPos,
              tension: tensionN,
              mbl: rl.mbl,
              safetyFactor,
              segmentCount: rl.segmentCount,
              totalLength: rl.lineLength,
              azimuthDeg: rl.azimuthDeg,
              horizontalSpanM: rl.horizontalSpanM,
              tensionKN: rl.tensionKN,
            };
          }),
          environment: computed.project.environment
            ? {
                waveDir: computed.project.environment.wave?.direction,
                waveHs: computed.project.environment.wave?.hs,
                waveTp: computed.project.environment.wave?.tp,
                windDir: computed.project.environment.wind?.direction,
                windSpeed: computed.project.environment.wind?.speed,
                currentDir: computed.project.environment.current?.direction,
                currentSpeed: computed.project.environment.current?.surfaceSpeed,
              }
            : undefined,
        } as never);
        return { svg: spreadSvg, usedFallback: anyFallback };
      }

      const primaryLine = rawLines[0];
      const primaryMetrics = resolvedLines[0];
      let catFallback = !primaryMetrics || primaryMetrics.usedFallback;
      let lineLength = primaryMetrics?.lineLength ?? depth * 3;
      const horizontalSpan = primaryMetrics?.horizontalSpanM ?? depth * 2.5;
      const submergedWeight = primaryMetrics?.submergedWeight ?? DEFAULT_SUBMERGED_WEIGHT_N_M;
      const axialStiffnessEA = primaryMetrics?.axialStiffnessEA ?? DEFAULT_AXIAL_STIFFNESS_EA_N;

      if (lineLength <= depth) {
        lineLength = Math.max(depth * 1.25, horizontalSpan + depth);
        catFallback = true;
      }

      const cat = solveCatenary({
        waterDepth: depth,
        lineLength,
        submergedWeight,
        horizontalSpan,
        axialStiffnessEA,
      });

      const fairleadTotalTension =
        primaryLine?.pretension && primaryLine.pretension > 0 ? primaryLine.pretension : cat.fairleadTotalTension;
      const mbl = primaryMetrics?.mbl;
      const safetyFactor = mbl && fairleadTotalTension > 0 ? mbl / fairleadTotalTension : undefined;

      const catSvg = renderSimaCatenaryProfileSvg({
        title,
        waterDepth: depth,
        horizontalSpan,
        lineLength,
        submergedWeight,
        profile: cat.profile,
        fairleadTotalTension,
        horizontalTension: cat.horizontalTension,
        fairleadVerticalTension: cat.fairleadVerticalTension,
        fairleadAngleDeg: cat.fairleadAngleDeg,
        anchorAngleDeg: cat.anchorAngleDeg,
        suspendedLength: cat.suspendedLength,
        groundedLength: cat.groundedLength,
        touchdownDistance: cat.touchdownDistance,
        topTensionKN: fairleadTotalTension / 1000,
        groundedLengthM: cat.groundedLength,
        mbl,
        safetyFactor,
        vesselName: computed.project.vessels?.[0]?.name,
        segments: primaryLine?.segments?.map((s) => ({
          id: s.id,
          name: s.name,
          length: s.length,
          diameter: s.diameter,
          submergedWeight: s.submergedWeightPerMeter,
          mbl: s.mbl,
          material: s.material,
        })),
      } as never);
      return { svg: catSvg, usedFallback: catFallback };
    } catch {
      return { svg: "", usedFallback: false };
    }
  }, [computed.project, activeTab, title]);

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const bodies = computed.project?.vessels?.length ?? 0;
    const lines = computed.project?.lines?.length ?? 0;
    const depth = computed.project?.environment?.waterDepth;
    return [
      { label: "Vessels", value: bodies, tone: "info" },
      { label: "Mooring Lines", value: lines },
      { label: "Water Depth", value: depth !== undefined ? depth : "—", unit: depth !== undefined ? "m" : undefined },
      { label: "Diagnostics", value: computed.lints.length, tone: computed.lints.length > 0 ? "warning" : "success" },
    ];
  }, [computed.project, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="SIMA Offshore Hydrodynamics"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "SIMA", tone: "info" }}
        actions={
          <>
            {(activeTab === "catenary" || activeTab === "spread") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`sima-${activeTab}.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "sima", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<SimaTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "catenary", label: "Catenary Profile" },
          { id: "spread", label: "Mooring Spread" },
          { id: "bodies", label: "Vessels", count: computed.project?.vessels?.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {(activeTab === "catenary" || activeTab === "spread") && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {computed.project && usedFallback && (
            <div
              role="status"
              style={{
                padding: "6px 12px",
                fontSize: "11px",
                color: "var(--ms-text-2)",
                background: "var(--ms-status-info-bg, rgba(6,182,212,0.08))",
                borderBottom: "1px solid var(--ms-border)",
                flexShrink: 0,
              }}
            >
              Preview catenary &amp; spread geometry using default nominal tension (1200 kN) and axial stiffness (500
              MN) where line properties are not explicitly specified.
            </div>
          )}
          <PanelSvgStage
            svg={svg}
            onRevealLine={host.onRevealLine}
            emptyMessage={
              computed.error ?? "Load a SIMA (.sima / .stask) offshore model to inspect mooring & hydrodynamics."
            }
          />
        </div>
      )}

      {activeTab === "bodies" && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 12px" }}>
          {(computed.project?.vessels ?? []).length === 0 ? (
            <div style={{ color: "var(--ms-text-2)", fontSize: "12px", padding: "12px 0" }}>
              No floating vessels or rigid bodies parsed in this SIMA model.
            </div>
          ) : (
            (computed.project?.vessels ?? []).map((b, idx) => (
              <div
                key={`${b.name}-${idx}`}
                style={{
                  padding: "7px 10px",
                  marginBottom: "6px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                }}
              >
                <div style={{ fontWeight: 600 }}>{b.name}</div>
                <div style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)", fontSize: "11px" }}>
                  Mass: {b.mass ?? "—"} kg
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {activeTab === "lints" && (
        <div
          style={{
            flex: 1,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No SIMA lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => (
              <div
                key={`${d.code}-${idx}`}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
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

export default SimaPanel;
