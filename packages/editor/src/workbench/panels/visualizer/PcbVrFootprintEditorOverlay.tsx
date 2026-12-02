// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent, CalloutPin3D } from "@modelscript/cad-viewer";
import { buildPcb3dScene, type PcbDetailLevel, type PcbSolderMaskColor } from "@modelscript/cad/ecad";
import {
  boardMmToVr3d,
  PcbVrEditSession,
  vr3dToBoardMm,
  type PcbVrEditSnapshot,
} from "@modelscript/kicad/vr-edit-session";
import type { RotundaCadPartInput } from "@modelscript/rotunda/types";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface PcbVrPreviewScene {
  components: CadComponent[];
  callouts: CalloutPin3D[];
  snapshot: PcbVrEditSnapshot;
}

/**
 * Pure helper computing the live 3D PCBA scene + live 3D ratsnest & selection halo meshes
 * + live DRC callout pins from an active `PcbVrEditSession`.
 */
export function buildVrLivePreviewScene(
  session: PcbVrEditSession,
  options?: {
    solderMaskColor?: PcbSolderMaskColor | undefined;
    detailLevel?: PcbDetailLevel | undefined;
  },
): PcbVrPreviewScene {
  const snap = session.getSnapshot();
  const layout = session.getController().getState().layout;
  const scene = buildPcb3dScene(layout, {
    boardThicknessMm: snap.frame.thicknessMm,
    solderMaskColor: options?.solderMaskColor ?? "green",
    detailLevel: options?.detailLevel ?? "medium",
  });
  const overlayMeshes = session.buildOverlayMeshComponents();
  const baseComponents = scene.components as unknown as CadComponent[];
  const extraComponents = overlayMeshes as unknown as CadComponent[];
  const baseCallouts = (scene.callouts ?? []) as unknown as CalloutPin3D[];
  const drcCallouts: CalloutPin3D[] = snap.drcPins.map((pin) => ({
    id: pin.id,
    code: pin.kind.toUpperCase(),
    label: pin.title,
    detail: pin.detail,
    anchor: pin.position,
    labelOffset: [0, 1.8, 0] as const,
    accentColor: pin.color,
    ...((pin.refDes ?? pin.netName) ? { subsystemId: pin.refDes ?? pin.netName } : {}),
  }));

  return {
    components: [...baseComponents, ...extraComponents],
    callouts: [...baseCallouts, ...drcCallouts],
    snapshot: snap,
  };
}

/**
 * Converts `CadComponent[]` (including procedural PBR meshes) into `RotundaCadPartInput[]`
 * matching `EditorVisualizerPane`'s conversion so live VR Rotunda previews update seamlessly.
 */
export function cadComponentsToRotundaParts(components: readonly CadComponent[]): RotundaCadPartInput[] {
  return components.map((comp) => {
    const rgba = comp.proceduralMesh?.color ?? comp.sourceMetadata?.color;
    const colorHex =
      rgba && rgba.length >= 3
        ? (() => {
            const needs255Norm = rgba[0]! > 1 || rgba[1]! > 1 || rgba[2]! > 1;
            return `#${[rgba[0]!, rgba[1]!, rgba[2]!]
              .map((c) =>
                Math.max(0, Math.min(255, Math.round(needs255Norm ? c : c * 255)))
                  .toString(16)
                  .padStart(2, "0"),
              )
              .join("")}`;
          })()
        : undefined;
    const isBakedCsgMesh = Boolean(
      comp.proceduralMesh && !comp.defaults && !comp.cad?.uri?.startsWith("procedural://msl"),
    );
    return {
      name: comp.name,
      shape: comp.shapeType ?? comp.sourceMetadata?.primitiveType,
      color: colorHex,
      position: comp.cad?.position,
      rotation: isBakedCsgMesh ? undefined : comp.cad?.rotation,
      scale: isBakedCsgMesh ? undefined : comp.cad?.scale,
      url: comp.cad?.uri,
      proceduralMesh: comp.proceduralMesh
        ? {
            vertices: comp.proceduralMesh.vertices,
            indices: comp.proceduralMesh.indices,
            normals: comp.proceduralMesh.normals,
            color: colorHex,
          }
        : undefined,
    };
  });
}

export interface PcbVrFootprintEditorOverlayProps {
  editorValue: string;
  colorMode: "dark" | "light";
  isVrMode: boolean;
  solderMaskColor?: PcbSolderMaskColor | undefined;
  detailLevel?: PcbDetailLevel | undefined;
  selectedComponent?: string | null | undefined;
  leftOffset?: number | undefined;
  bottomOffset?: number | undefined;
  onPreviewChange: (components: CadComponent[] | null, callouts: CalloutPin3D[] | null) => void;
  onCommitSource: (nextKiCadSource: string) => void;
}

export const PcbVrFootprintEditorOverlay: React.FC<PcbVrFootprintEditorOverlayProps> = ({
  editorValue,
  colorMode,
  isVrMode,
  solderMaskColor = "green",
  detailLevel = "medium",
  selectedComponent,
  leftOffset = 12,
  bottomOffset = 14,
  onPreviewChange,
  onCommitSource,
}) => {
  const [open, setOpen] = useState(false);
  const [liveSync, setLiveSync] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [snapshot, setSnapshot] = useState<PcbVrEditSnapshot | null>(null);
  const sessionRef = useRef<PcbVrEditSession | null>(null);
  const lastCommittedSourceRef = useRef<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const isDark = isVrMode || colorMode === "dark";

  const emitPreview = useCallback(
    (session: PcbVrEditSession) => {
      try {
        const preview = buildVrLivePreviewScene(session, { solderMaskColor, detailLevel });
        setSnapshot(preview.snapshot);
        onPreviewChange(preview.components, preview.callouts);
      } catch {
        // Keep session active even if optional 3D preview generation hits partial geometry
      }
    },
    [solderMaskColor, detailLevel, onPreviewChange],
  );

  // Initialize or reset session when overlay opens or external editorValue changes
  useEffect(() => {
    if (!open) {
      sessionRef.current = null;
      setSnapshot(null);
      setDirty(false);
      onPreviewChange(null, null);
      return;
    }
    if (
      lastCommittedSourceRef.current !== null &&
      lastCommittedSourceRef.current === editorValue &&
      sessionRef.current
    ) {
      return;
    }
    try {
      const nextSession = PcbVrEditSession.fromKiCadSource(editorValue, {
        gridMm: sessionRef.current?.getSnapshot().gridMm ?? 0.5,
        snapToGrid: sessionRef.current?.getSnapshot().snapToGrid ?? true,
      });
      if (selectedComponent) {
        const exists = nextSession.getSnapshot().footprints.some((fp) => fp.refdes === selectedComponent);
        if (exists) nextSession.selectComponent(selectedComponent);
      }
      sessionRef.current = nextSession;
      setDirty(false);
      emitPreview(nextSession);
    } catch {
      sessionRef.current = null;
      setSnapshot(null);
      onPreviewChange(null, null);
    }
  }, [open, editorValue, emitPreview, onPreviewChange, selectedComponent]);

  // Clear preview on unmount
  useEffect(() => {
    return () => {
      onPreviewChange(null, null);
    };
  }, [onPreviewChange]);

  const commitToEditor = useCallback(
    (session: PcbVrEditSession) => {
      const nextSrc = session.exportKiCadSource();
      lastCommittedSourceRef.current = nextSrc;
      setDirty(false);
      onCommitSource(nextSrc);
    },
    [onCommitSource],
  );

  const afterMutation = useCallback(
    (session: PcbVrEditSession, isFinalAction: boolean) => {
      emitPreview(session);
      setDirty(true);
      if (isFinalAction && liveSync) {
        commitToEditor(session);
      }
    },
    [emitPreview, liveSync, commitToEditor],
  );

  const svgClientToWorld = useCallback(
    (clientX: number, clientY: number, snap: PcbVrEditSnapshot): [number, number, number] => {
      const svg = svgRef.current;
      if (!svg) return [0, 0, 0];
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return [0, 0, 0];
      const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const minX = snap.frame.centerMm[0] - snap.frame.widthMm * 0.5;
      const minY = snap.frame.centerMm[1] - snap.frame.heightMm * 0.5;
      const xMm = minX + nx * snap.frame.widthMm;
      const yMm = minY + ny * snap.frame.heightMm;
      return boardMmToVr3d(xMm, yMm, snap.frame.thicknessMm * 0.5 + 0.5, snap.frame);
    },
    [],
  );

  const handlePadPointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const session = sessionRef.current;
      if (!session || !snapshot) return;
      const worldPt = svgClientToWorld(e.clientX, e.clientY, snapshot);
      const picked = session.pickComponentAt3d(worldPt[0], worldPt[2], Math.max(3, snapshot.frame.widthMm * 0.08));
      const target = picked ?? snapshot.selectedRefdes;
      if (!target) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      session.beginGrab(target, worldPt);
      emitPreview(session);
    },
    [snapshot, svgClientToWorld, emitPreview],
  );

  const handlePadPointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const session = sessionRef.current;
      if (!session) return;
      if (!session.getSnapshot().isGrabbing) return;
      const currentSnap = session.getSnapshot();
      const worldPt = svgClientToWorld(e.clientX, e.clientY, currentSnap);
      session.updateGrab(worldPt);
      afterMutation(session, false);
    },
    [svgClientToWorld, afterMutation],
  );

  const handlePadPointerUp = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const session = sessionRef.current;
      if (!session) return;
      if (!session.getSnapshot().isGrabbing) return;
      try {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore if pointer capture wasn't held
      }
      session.commitGrab();
      afterMutation(session, true);
    },
    [afterMutation],
  );

  const handleCancelGrab = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !session.getSnapshot().isGrabbing) return;
    session.cancelGrab();
    emitPreview(session);
  }, [emitPreview]);

  const selectedFp = useMemo(
    () => snapshot?.footprints.find((f) => f.refdes === snapshot.selectedRefdes) ?? null,
    [snapshot],
  );

  const containerStyle: React.CSSProperties = isVrMode
    ? { position: "absolute", bottom: 16, right: 16, zIndex: 42 }
    : { position: "absolute", bottom: bottomOffset, left: leftOffset, zIndex: 14 };

  if (!open) {
    return (
      <div style={containerStyle}>
        <button
          type="button"
          data-testid="pcb-vr-edit-toggle"
          onClick={() => setOpen(true)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 12px",
            borderRadius: 999,
            border: `1px solid ${isDark ? "rgba(56, 189, 248, 0.45)" : "rgba(9, 105, 218, 0.35)"}`,
            backgroundColor: isDark ? "rgba(13, 17, 23, 0.88)" : "rgba(255, 255, 255, 0.92)",
            backdropFilter: "blur(8px)",
            color: isDark ? "#7dd3fc" : "#0969da",
            fontSize: 11,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 4px 14px rgba(0,0,0,0.28)",
          }}
        >
          <span>3D/VR Footprint Edit</span>
        </button>
      </div>
    );
  }

  const cardBg = isDark ? "rgba(13, 17, 23, 0.92)" : "rgba(255, 255, 255, 0.95)";
  const borderCol = isDark ? "rgba(255, 255, 255, 0.16)" : "rgba(15, 23, 42, 0.14)";
  const textCol = isDark ? "#e6edf3" : "#1f2328";
  const mutedCol = isDark ? "#8b949e" : "#57606a";
  const frame = snapshot?.frame;
  const viewMinX = frame ? frame.centerMm[0] - frame.widthMm * 0.5 : 0;
  const viewMinY = frame ? frame.centerMm[1] - frame.heightMm * 0.5 : 0;

  return (
    <div
      data-testid="pcb-vr-edit-panel"
      onKeyDown={(e) => {
        if (e.key === "Escape") handleCancelGrab();
      }}
      style={{
        ...containerStyle,
        width: 312,
        padding: 10,
        borderRadius: 12,
        backgroundColor: cardBg,
        border: `1px solid ${borderCol}`,
        backdropFilter: "blur(10px)",
        color: textCol,
        fontSize: 11,
        boxShadow: "0 10px 28px rgba(0, 0, 0, 0.38)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <div style={{ fontWeight: 700, fontSize: 11.5, display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "#38bdf8" }}>3D/VR Placement</span>
          {snapshot && (
            <span
              style={{
                fontSize: 10,
                padding: "1px 6px",
                borderRadius: 999,
                background: snapshot.drcViolationCount === 0 ? "rgba(34,197,94,0.18)" : "rgba(239,68,68,0.22)",
                color: snapshot.drcViolationCount === 0 ? "#4ade80" : "#f87171",
              }}
            >
              DRC {snapshot.drcViolationCount}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          title="Close 3D/VR Footprint Editor"
          style={{
            border: `1px solid ${borderCol}`,
            background: "transparent",
            color: mutedCol,
            borderRadius: 6,
            padding: "1px 6px",
            fontSize: 10,
            cursor: "pointer",
          }}
        >
          Close
        </button>
      </div>

      {/* Component selector & coordinates */}
      {snapshot && (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <select
            aria-label="Select footprint"
            value={snapshot.selectedRefdes ?? ""}
            onChange={(e) => {
              const session = sessionRef.current;
              if (!session) return;
              session.selectComponent(e.target.value || null);
              emitPreview(session);
            }}
            style={{
              flex: 1,
              backgroundColor: isDark ? "#0d1117" : "#f6f8fa",
              color: textCol,
              border: `1px solid ${borderCol}`,
              borderRadius: 6,
              padding: "3px 6px",
              fontSize: 11,
            }}
          >
            {snapshot.footprints.map((fp) => (
              <option key={fp.refdes} value={fp.refdes}>
                {fp.refdes} {fp.value ? `(${fp.value})` : ""}
              </option>
            ))}
          </select>
          {selectedFp && (
            <span style={{ fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10, color: mutedCol }}>
              {selectedFp.xMm.toFixed(1)},{selectedFp.yMm.toFixed(1)}mm · {Math.round(selectedFp.rotationDeg)}°
            </span>
          )}
        </div>
      )}

      {/* Interactive XZ Board-Plane Grab & Drag Pad with Live Ratsnest */}
      {snapshot && frame && (
        <svg
          ref={svgRef}
          viewBox={`${viewMinX} ${viewMinY} ${frame.widthMm} ${frame.heightMm}`}
          onPointerDown={handlePadPointerDown}
          onPointerMove={handlePadPointerMove}
          onPointerUp={handlePadPointerUp}
          onPointerCancel={handleCancelGrab}
          style={{
            width: "100%",
            height: 118,
            borderRadius: 8,
            backgroundColor: isDark ? "#071019" : "#eff6ff",
            border: `1px solid ${snapshot.isGrabbing ? "#f59e0b" : borderCol}`,
            cursor: snapshot.isGrabbing ? "grabbing" : "grab",
            touchAction: "none",
          }}
        >
          {/* Live ratsnest lines */}
          {snapshot.ratsnestSegments.map((seg, idx) => {
            const fromMm = vr3dToBoardMm(seg.fromWorld, frame);
            const toMm = vr3dToBoardMm(seg.toWorld, frame);
            return (
              <line
                key={`rat-${idx}`}
                x1={fromMm.x}
                y1={fromMm.y}
                x2={toMm.x}
                y2={toMm.y}
                stroke="#38bdf8"
                strokeWidth={Math.max(0.15, frame.widthMm * 0.008)}
                strokeOpacity={0.75}
                strokeDasharray={`${Math.max(0.3, frame.widthMm * 0.015)} ${Math.max(0.3, frame.widthMm * 0.012)}`}
              />
            );
          })}
          {/* Footprints */}
          {snapshot.footprints.map((fp) => {
            const isSel = fp.refdes === snapshot.selectedRefdes;
            const r = Math.max(0.7, frame.widthMm * 0.028);
            return (
              <g key={fp.refdes} transform={`translate(${fp.xMm}, ${fp.yMm}) rotate(${fp.rotationDeg})`}>
                <rect
                  x={-r}
                  y={-r * 0.65}
                  width={r * 2}
                  height={r * 1.3}
                  rx={r * 0.2}
                  fill={isSel ? "rgba(245, 158, 11, 0.36)" : "rgba(148, 163, 184, 0.25)"}
                  stroke={isSel ? "#f59e0b" : "#94a3b8"}
                  strokeWidth={Math.max(0.12, frame.widthMm * 0.008)}
                />
                <text
                  x={0}
                  y={-r * 0.9}
                  textAnchor="middle"
                  fontSize={Math.max(1.2, frame.widthMm * 0.045)}
                  fill={isSel ? "#fbbf24" : mutedCol}
                >
                  {fp.refdes}
                </text>
              </g>
            );
          })}
        </svg>
      )}

      {/* Nudge, Rotate & Grid controls */}
      {snapshot && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
          {(
            [
              { label: "←X", dx: -snapshot.gridMm, dy: 0 },
              { label: "→X", dx: snapshot.gridMm, dy: 0 },
              { label: "↑Y", dx: 0, dy: -snapshot.gridMm },
              { label: "↓Y", dx: 0, dy: snapshot.gridMm },
            ] as const
          ).map((btn) => (
            <button
              key={btn.label}
              type="button"
              onClick={() => {
                const session = sessionRef.current;
                if (!session || !selectedFp) return;
                session.moveSelectedToBoardMm(selectedFp.xMm + btn.dx, selectedFp.yMm + btn.dy);
                afterMutation(session, true);
              }}
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: `1px solid ${borderCol}`,
                backgroundColor: isDark ? "rgba(255,255,255,0.06)" : "#f6f8fa",
                color: textCol,
                fontSize: 10,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {btn.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              const session = sessionRef.current;
              if (!session) return;
              session.rotateSelected(90);
              afterMutation(session, true);
            }}
            style={{
              padding: "3px 8px",
              borderRadius: 6,
              border: `1px solid ${borderCol}`,
              backgroundColor: isDark ? "rgba(56, 189, 248, 0.14)" : "#ddf4ff",
              color: isDark ? "#7dd3fc" : "#0969da",
              fontSize: 10,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Rot 90°
          </button>
          <select
            aria-label="Grid step mm"
            value={String(snapshot.gridMm)}
            onChange={(e) => {
              const session = sessionRef.current;
              if (!session) return;
              session.setGridMm(Number(e.target.value));
              emitPreview(session);
            }}
            style={{
              marginLeft: "auto",
              backgroundColor: isDark ? "#0d1117" : "#f6f8fa",
              color: textCol,
              border: `1px solid ${borderCol}`,
              borderRadius: 6,
              padding: "2px 4px",
              fontSize: 10,
            }}
          >
            <option value="0.25">0.25mm</option>
            <option value="0.5">0.5mm</option>
            <option value="1">1.0mm</option>
            <option value="2.54">2.54mm</option>
          </select>
        </div>
      )}

      {/* Telemetry + Undo/Redo + Source Commit */}
      {snapshot && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <span style={{ fontSize: 10, color: "#38bdf8" }}>
            Airwires: {snapshot.ratsnestSegments.length} ({snapshot.totalRatsnestLengthMm.toFixed(1)} mm)
          </span>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: mutedCol }}>
            <input type="checkbox" checked={liveSync} onChange={(e) => setLiveSync(e.target.checked)} />
            Auto-sync
          </label>
        </div>
      )}

      {snapshot && (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            disabled={!snapshot.canUndo}
            onClick={() => {
              const session = sessionRef.current;
              if (!session) return;
              session.undo();
              afterMutation(session, true);
            }}
            style={{
              padding: "3px 8px",
              borderRadius: 6,
              border: `1px solid ${borderCol}`,
              backgroundColor: "transparent",
              color: snapshot.canUndo ? textCol : mutedCol,
              fontSize: 10,
              cursor: snapshot.canUndo ? "pointer" : "not-allowed",
            }}
          >
            Undo
          </button>
          <button
            type="button"
            disabled={!snapshot.canRedo}
            onClick={() => {
              const session = sessionRef.current;
              if (!session) return;
              session.redo();
              afterMutation(session, true);
            }}
            style={{
              padding: "3px 8px",
              borderRadius: 6,
              border: `1px solid ${borderCol}`,
              backgroundColor: "transparent",
              color: snapshot.canRedo ? textCol : mutedCol,
              fontSize: 10,
              cursor: snapshot.canRedo ? "pointer" : "not-allowed",
            }}
          >
            Redo
          </button>
          <button
            type="button"
            data-testid="pcb-vr-apply-source"
            onClick={() => {
              const session = sessionRef.current;
              if (!session) return;
              commitToEditor(session);
            }}
            style={{
              marginLeft: "auto",
              padding: "4px 10px",
              borderRadius: 6,
              border: "none",
              backgroundColor: dirty ? "#2563eb" : isDark ? "rgba(255,255,255,0.1)" : "#e5e7eb",
              color: dirty ? "#ffffff" : textCol,
              fontSize: 10.5,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            {dirty ? "Apply to .kicad_pcb" : "Synced"}
          </button>
        </div>
      )}
    </div>
  );
};
