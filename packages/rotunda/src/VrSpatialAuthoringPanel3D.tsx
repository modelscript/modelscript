// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-3D Stereo-Native WebXR Spatial Authoring Panel & Source Diff Card.
 *
 * Renders entirely inside Three.js / R3F (zero DOM overlays) so desktop 3D
 * mouse users AND stereo WebXR controller rays share the exact same authoring UI:
 *   - Entity switcher (`◀ / ▶`)
 *   - Capability-gated XZ / 3D nudge & 90°/45° rotation buttons
 *   - Detented engineering parameter steppers (`− / +`)
 *   - Diagnostic spotlight (`Next Fault`) with 3D glowing target beacon
 *   - Undo / Redo + Source Diff & Validation Card (`Accept` / `Revert`)
 */

import type { ThreeEvent } from "@react-three/fiber";
import React, { useEffect, useMemo, useState } from "react";
import * as THREE from "three";
import {
  computeVrAuthoringHitZones,
  executeVrAuthoringHit,
  hitTestVrAuthoringPanel,
  hitTestVrDiffCard,
  VR_AUTHORING_CANVAS_H,
  VR_AUTHORING_CANVAS_W,
  VR_DIFF_CANVAS_H,
  VR_DIFF_CANVAS_W,
  VR_DIFF_CARD_ACCEPT_RECT,
  VR_DIFF_CARD_REVERT_RECT,
  type VrPanelRect,
} from "./spatial-authoring-3d-logic.js";
import type { SpatialAuthoringHost, SpatialHostState, SpatialSourceDiffPayload } from "./spatial-authoring.js";
import { pulseEventHaptic } from "./xr-handle.js";
import type { RotundaCueKind } from "./xr-session.js";

const UI_FONT = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
const MONO_FONT = "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace";

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawNormalizedButton(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  rect: VrPanelRect,
  label: string,
  options?: { disabled?: boolean | undefined; accent?: string | undefined },
): void {
  const px = rect.x * canvasW;
  const py = rect.y * canvasH;
  const pw = rect.w * canvasW;
  const ph = rect.h * canvasH;
  drawRoundedRect(ctx, px, py, pw, ph, 10);
  if (options?.disabled) {
    ctx.fillStyle = "rgba(30, 41, 59, 0.45)";
    ctx.fill();
    ctx.strokeStyle = "rgba(100, 116, 139, 0.25)";
  } else if (options?.accent) {
    ctx.fillStyle = "rgba(14, 116, 144, 0.32)";
    ctx.fill();
    ctx.strokeStyle = options.accent;
  } else {
    ctx.fillStyle = "rgba(30, 41, 59, 0.86)";
    ctx.fill();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.42)";
  }
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = options?.disabled ? "#64748b" : "#f8fafc";
  ctx.font = `700 20px ${UI_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, px + pw * 0.5, py + ph * 0.52);
}

function paintAuthoringCanvas(state: SpatialHostState): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = VR_AUTHORING_CANVAS_W;
  canvas.height = VR_AUTHORING_CANVAS_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const W = VR_AUTHORING_CANVAS_W;
  const H = VR_AUTHORING_CANVAS_H;

  ctx.clearRect(0, 0, W, H);
  drawRoundedRect(ctx, 8, 8, W - 16, H - 16, 22);
  ctx.fillStyle = "rgba(9, 15, 29, 0.94)";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#38bdf8";
  ctx.stroke();

  // Header strip
  drawRoundedRect(ctx, 20, 20, W - 40, 64, 14);
  ctx.fillStyle = "rgba(15, 23, 42, 0.95)";
  ctx.fill();

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#38bdf8";
  ctx.font = `800 24px ${UI_FONT}`;
  ctx.fillText(state.displayName, 38, 52);

  // Diagnostic pill on top right
  const errCount = state.validation.errorCount;
  const diagCount = state.validation.diagnosticCount;
  drawRoundedRect(ctx, W - 210, 32, 174, 40, 18);
  ctx.fillStyle =
    errCount > 0 ? "rgba(239,68,68,0.24)" : diagCount > 0 ? "rgba(245,158,11,0.22)" : "rgba(34,197,94,0.22)";
  ctx.fill();
  ctx.fillStyle = errCount > 0 ? "#fca5a5" : diagCount > 0 ? "#fde68a" : "#86efac";
  ctx.font = `700 18px ${UI_FONT}`;
  ctx.textAlign = "center";
  ctx.fillText(`${diagCount} Diagnostics`, W - 123, 52);

  // Selected entity banner
  const selected = state.entities.find((e) => e.id === state.validation.selectedEntityId) ?? null;
  drawRoundedRect(ctx, 146, 0.165 * H, W - 292, 0.075 * H, 10);
  ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.3)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#f8fafc";
  ctx.font = `700 22px ${MONO_FONT}`;
  const entText = selected
    ? `${selected.label} · [${selected.position.map((v) => v.toFixed(2)).join(", ")}]`
    : "No entity selected";
  ctx.fillText(entText.length > 48 ? `${entText.slice(0, 47)}…` : entText, W * 0.5, 0.203 * H);

  // Parameter labels alongside -/+ stepper rows
  if (state.capabilities.editParameters && selected?.parameters) {
    selected.parameters.slice(0, 3).forEach((p, idx) => {
      const rowY = (0.4 + idx * 0.095) * H;
      drawRoundedRect(ctx, 40, rowY, 680, 0.075 * H, 10);
      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      ctx.fill();
      ctx.textAlign = "left";
      ctx.fillStyle = "#94a3b8";
      ctx.font = `600 20px ${UI_FONT}`;
      ctx.fillText(p.label, 58, rowY + 0.038 * H);
      ctx.textAlign = "right";
      ctx.fillStyle = "#e2e8f0";
      ctx.font = `700 22px ${MONO_FONT}`;
      const unitSuffix = p.unit ? ` ${p.unit}` : "";
      ctx.fillText(`${String(p.value)}${unitSuffix}`, 700, rowY + 0.038 * H);
    });
  }

  // Summary / Diagnostic spotlight status line
  ctx.textAlign = "left";
  ctx.fillStyle = state.focusedDiagnostic ? "#fde68a" : "#94a3b8";
  ctx.font = `600 18px ${UI_FONT}`;
  const statusLine = state.focusedDiagnostic
    ? `${state.focusedDiagnostic.title}: ${state.focusedDiagnostic.detail}`
    : state.validation.summaryText;
  ctx.fillText(statusLine.length > 56 ? `${statusLine.slice(0, 55)}…` : statusLine, 40, 0.745 * H);

  // Paint all capability-gated buttons
  const zones = computeVrAuthoringHitZones(state);
  for (const zone of zones) {
    drawNormalizedButton(ctx, W, H, zone.rect, zone.label, {
      disabled: zone.disabled,
      accent: zone.accent,
    });
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function paintDiffCardCanvas(diff: SpatialSourceDiffPayload): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = VR_DIFF_CANVAS_W;
  canvas.height = VR_DIFF_CANVAS_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const W = VR_DIFF_CANVAS_W;
  const H = VR_DIFF_CANVAS_H;

  ctx.clearRect(0, 0, W, H);
  drawRoundedRect(ctx, 6, 6, W - 12, H - 12, 18);
  ctx.fillStyle = "rgba(8, 22, 34, 0.95)";
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = diff.changed ? "#22d3ee" : "#64748b";
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#38bdf8";
  ctx.font = `800 18px ${UI_FONT}`;
  ctx.fillText("LAST VR SOURCE DIFF", 28, 40);

  ctx.fillStyle = "#f8fafc";
  ctx.font = `700 22px ${MONO_FONT}`;
  const summary = diff.summary.length > 46 ? `${diff.summary.slice(0, 45)}…` : diff.summary;
  ctx.fillText(summary, 28, 88);

  ctx.fillStyle = "#94a3b8";
  ctx.font = `600 17px ${UI_FONT}`;
  const valStr = diff.validation.summaryText;
  ctx.fillText(valStr.length > 42 ? `${valStr.slice(0, 41)}…` : valStr, 28, 166);

  drawNormalizedButton(ctx, W, H, VR_DIFF_CARD_ACCEPT_RECT, "Accept", {
    accent: "#22c55e",
  });
  drawNormalizedButton(ctx, W, H, VR_DIFF_CARD_REVERT_RECT, "Revert", {
    accent: "#ef4444",
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export interface VrSpatialAuthoringPanel3DProps {
  host: SpatialAuthoringHost | null | undefined;
  visible?: boolean | undefined;
  position?: [number, number, number] | undefined;
  rotation?: [number, number, number] | undefined;
  onDiffCommitted?: ((diff: SpatialSourceDiffPayload) => void) | undefined;
  onCue?: ((kind: RotundaCueKind) => void) | undefined;
}

export function VrSpatialAuthoringPanel3D({
  host,
  visible = true,
  position = [1.56, 1.38, -0.78],
  rotation = [0, -0.42, 0],
  onDiffCommitted,
  onCue,
}: VrSpatialAuthoringPanel3DProps): React.ReactElement | null {
  const [tick, setTick] = useState(0);
  const [dismissedDiffSummary, setDismissedDiffSummary] = useState<string | null>(null);

  useEffect(() => {
    if (!host) return;
    return host.subscribe(() => {
      setTick((t) => t + 1);
    });
  }, [host]);

  const hostState = useMemo(() => {
    void tick;
    return host ? host.getState() : null;
  }, [host, tick]);

  const mainTexture = useMemo(() => {
    if (!visible || !hostState) return null;
    return paintAuthoringCanvas(hostState);
  }, [visible, hostState]);

  const activeDiff =
    hostState?.lastDiff && hostState.lastDiff.summary !== dismissedDiffSummary ? hostState.lastDiff : null;

  const diffTexture = useMemo(() => {
    if (!visible || !activeDiff) return null;
    return paintDiffCardCanvas(activeDiff);
  }, [visible, activeDiff]);

  useEffect(() => {
    return () => {
      mainTexture?.dispose();
    };
  }, [mainTexture]);

  useEffect(() => {
    return () => {
      diffTexture?.dispose();
    };
  }, [diffTexture]);

  if (!visible || !host || !hostState || !mainTexture) {
    return null;
  }

  const handleMainPointerDown = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!e.uv) return;
    const zone = hitTestVrAuthoringPanel(e.uv.x, e.uv.y, hostState);
    if (!zone) return;
    pulseEventHaptic(e, 0.35, 22);
    onCue?.("click");
    setDismissedDiffSummary(null);
    const diff = executeVrAuthoringHit(zone, host);
    if (diff?.changed) {
      onDiffCommitted?.(diff);
    }
  };

  const handleDiffPointerDown = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (!e.uv || !activeDiff) return;
    const hit = hitTestVrDiffCard(e.uv.x, e.uv.y);
    if (!hit) return;
    pulseEventHaptic(e, 0.3, 18);
    onCue?.("click");
    if (hit === "accept") {
      setDismissedDiffSummary(activeDiff.summary);
    } else if (hit === "revert") {
      const undoDiff = host.undo();
      if (undoDiff.changed) {
        onDiffCommitted?.(undoDiff);
      }
      setDismissedDiffSummary(undoDiff.summary);
    }
  };

  return (
    <>
      <group position={position} rotation={rotation} name="vr-spatial-authoring-wing">
        <mesh onPointerDown={handleMainPointerDown}>
          <planeGeometry args={[1.08, 0.675]} />
          <meshBasicMaterial map={mainTexture} transparent side={THREE.DoubleSide} />
        </mesh>

        {diffTexture && (
          <mesh position={[0, -0.49, 0.01]} onPointerDown={handleDiffPointerDown}>
            <planeGeometry args={[0.96, 0.275]} />
            <meshBasicMaterial map={diffTexture} transparent side={THREE.DoubleSide} />
          </mesh>
        )}
      </group>

      {hostState.focusedDiagnostic && (
        <mesh
          position={[
            hostState.focusedDiagnostic.position[0],
            hostState.focusedDiagnostic.position[1] + 0.05,
            hostState.focusedDiagnostic.position[2],
          ]}
          rotation={[-Math.PI / 2, 0, 0]}
          name="vr-spatial-diagnostic-beacon"
        >
          <ringGeometry args={[0.07, 0.11, 24]} />
          <meshBasicMaterial
            color={hostState.focusedDiagnostic.color}
            transparent
            opacity={0.9}
            side={THREE.DoubleSide}
          />
        </mesh>
      )}
    </>
  );
}
