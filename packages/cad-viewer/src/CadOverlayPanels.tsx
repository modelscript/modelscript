// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Overlay UI sub-components for CadViewer: empty state, CAE quick-action bar,
 * floating face-tagging popover, and assembly-joint (mate) workflow popovers.
 */

import React from "react";
import type {
  CommitAssemblyJointPayload,
  CommitFaceTagPayload,
  FaceTagDraft,
  GizmoMode,
  MateDraft,
} from "./cad-viewer-helpers";
import type { VtkSlicePlane } from "./VtkRenderer";

// ── Local React ErrorBoundary ────────────────────────────────────────────────

export interface CadErrorBoundaryProps {
  label?: string | undefined;
  dark?: boolean | undefined;
  children: React.ReactNode;
}

interface CadErrorBoundaryState {
  error: Error | null;
}

export class CadErrorBoundary extends React.Component<CadErrorBoundaryProps, CadErrorBoundaryState> {
  public constructor(props: CadErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  public static getDerivedStateFromError(error: Error): CadErrorBoundaryState {
    return { error };
  }

  public override componentDidCatch(_error: Error, _info: React.ErrorInfo): void {
    // Error captured in state for local recovery UI
  }

  public override render(): React.ReactNode {
    if (this.state.error) {
      const dark = this.props.dark ?? true;
      return (
        <div
          role="alert"
          style={{
            padding: "12px 14px",
            borderRadius: 10,
            border: "1px solid rgba(239, 68, 68, 0.45)",
            background: dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)",
            color: dark ? "#fca5a5" : "#b91c1c",
            fontFamily: "system-ui, sans-serif",
            fontSize: 12,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            pointerEvents: "auto",
          }}
        >
          <strong>{this.props.label ? `${this.props.label} Error` : "Component Error"}</strong>
          <span style={{ fontSize: 11, color: dark ? "#cbd5e1" : "#334155" }}>{this.state.error.message}</span>
          <div>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: "1px solid rgba(239, 68, 68, 0.45)",
                background: "transparent",
                color: "inherit",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// ── CAE Viewport HUD Pill (Deformation Scale, Physical Time t, Field Units) ──

export function CaeViewportHudPill({
  dark,
  activeField,
  activeFieldUnit,
  deformationScale,
  isFeaWarpContext,
  animateDeformation,
  physicalTimeS,
  isTransient,
}: {
  dark: boolean;
  activeField?: string | undefined;
  activeFieldUnit?: string | undefined;
  deformationScale: number;
  isFeaWarpContext: boolean;
  animateDeformation: boolean;
  physicalTimeS?: number | undefined;
  isTransient?: boolean | undefined;
}) {
  return (
    <div
      data-testid="cae-viewport-hud-pill"
      style={{
        pointerEvents: "none",
        display: "inline-flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 8,
        padding: "4px 10px",
        borderRadius: 999,
        background: dark ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.92)",
        border: `1px solid ${dark ? "rgba(56, 189, 248, 0.3)" : "rgba(15, 23, 42, 0.14)"}`,
        color: dark ? "#e2e8f0" : "#0f172a",
        fontSize: 11,
        fontFamily: "var(--ms-font-mono, monospace)",
        fontVariantNumeric: "tabular-nums",
        fontWeight: 600,
        boxShadow: "0 2px 10px rgba(0, 0, 0, 0.2)",
        backdropFilter: "blur(8px)",
      }}
    >
      {activeField && (
        <span>
          Field: {activeField}
          {activeFieldUnit ? ` (${activeFieldUnit})` : ""}
        </span>
      )}
      {isFeaWarpContext && (
        <span style={{ color: deformationScale > 0 ? (dark ? "#38bdf8" : "#0e7490") : undefined }}>
          Warp: {deformationScale}×{animateDeformation && deformationScale > 0 ? " (osc)" : ""}
        </span>
      )}
      <span>
        t ={" "}
        {physicalTimeS !== undefined && Number.isFinite(physicalTimeS)
          ? `${physicalTimeS.toFixed(4)} s`
          : isTransient
            ? "0.0000 s"
            : "steady/static"}
      </span>
    </div>
  );
}

// ── Empty State ──────────────────────────────────────────────────────────────

export function CadEmptyState({
  dark,
  fitInsets,
}: {
  dark?: boolean | undefined;
  fitInsets?: { top: number; right: number; bottom: number; left: number } | undefined;
}) {
  return (
    <div
      data-testid="cad-empty-state"
      style={{
        position: "absolute",
        inset: 0,
        paddingTop: fitInsets?.top ?? 0,
        paddingRight: fitInsets?.right ?? 0,
        paddingBottom: fitInsets?.bottom ?? 0,
        paddingLeft: fitInsets?.left ?? 0,
        boxSizing: "border-box",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
        color: dark ? "#cbd5e1" : "#334155",
        fontFamily: "system-ui, sans-serif",
        fontSize: 14,
        flexDirection: "column",
        gap: 10,
        textAlign: "center",
      }}
    >
      <svg
        width="260"
        height="160"
        viewBox="0 0 360 220"
        fill="none"
        aria-hidden="true"
        style={{ maxWidth: "80%", height: "auto", opacity: dark ? 0.92 : 0.96 }}
      >
        <defs>
          <pattern id="ms-3d-empty-grid" width="20" height="20" patternUnits="userSpaceOnUse">
            <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#64748b" strokeOpacity="0.14" strokeWidth="1" />
          </pattern>
          <linearGradient id="ms-3d-empty-accent" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#0891b2" />
            <stop offset="100%" stopColor="#6366f1" />
          </linearGradient>
          <linearGradient id="ms-3d-empty-top" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#0891b2" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0.12" />
          </linearGradient>
          <linearGradient id="ms-3d-empty-side" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0891b2" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0.04" />
          </linearGradient>
        </defs>

        {/* Subtle blueprint grid frame */}
        <rect
          x="12"
          y="12"
          width="336"
          height="196"
          rx="14"
          fill="url(#ms-3d-empty-grid)"
          stroke="#64748b"
          strokeOpacity="0.22"
          strokeDasharray="4 4"
        />

        {/* Orbit ring */}
        <ellipse
          cx="180"
          cy="112"
          rx="96"
          ry="34"
          stroke="#64748b"
          strokeOpacity="0.26"
          strokeWidth="1.25"
          strokeDasharray="4 4"
        />

        {/* Isometric 3D CAD solid */}
        <g transform="translate(180, 102)">
          {/* Top face */}
          <polygon
            points="0,-48 52,-22 0,4 -52,-22"
            fill="url(#ms-3d-empty-top)"
            stroke="url(#ms-3d-empty-accent)"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          {/* Left face */}
          <polygon
            points="-52,-22 0,4 0,56 -52,30"
            fill="url(#ms-3d-empty-side)"
            stroke="#0891b2"
            strokeOpacity="0.65"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          {/* Right face */}
          <polygon
            points="52,-22 0,4 0,56 52,30"
            fill="url(#ms-3d-empty-side)"
            stroke="#6366f1"
            strokeOpacity="0.65"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          {/* Hidden wireframe back edges */}
          <path
            d="M 0,-48 V 4 M -52,30 L 0,4 L 52,30"
            stroke="#64748b"
            strokeOpacity="0.24"
            strokeWidth="1.1"
            strokeDasharray="3 3"
          />
          {/* Vertex pins */}
          <circle cx="0" cy="-48" r="3" fill="#0891b2" />
          <circle cx="52" cy="-22" r="3" fill="#6366f1" />
          <circle cx="-52" cy="-22" r="3" fill="#0891b2" />
          <circle cx="0" cy="4" r="3.5" fill="url(#ms-3d-empty-accent)" />
        </g>

        {/* Coordinate triad (bottom-left) */}
        <g transform="translate(46, 174)">
          <path d="M 0,0 L 24,0" stroke="#0891b2" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M 0,0 L 0,-24" stroke="#22c55e" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M 0,0 L -14,12" stroke="#6366f1" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="0" cy="0" r="2.5" fill="#64748b" />
        </g>

        {/* Dimension callout badge (top-right) */}
        <g transform="translate(262, 34)">
          <rect
            x="0"
            y="0"
            width="64"
            height="22"
            rx="11"
            fill="#64748b"
            fillOpacity="0.1"
            stroke="#64748b"
            strokeOpacity="0.26"
          />
          <rect x="12" y="8" width="40" height="6" rx="3" fill="url(#ms-3d-empty-accent)" fillOpacity="0.45" />
        </g>
      </svg>
      <span style={{ fontWeight: 600, fontSize: 14 }}>No 3D geometry in this model</span>
      <span style={{ fontSize: 12, opacity: 0.7, maxWidth: 320, lineHeight: 1.45 }}>
        Open a model with 3D geometry, visualizers, or spatial layout data to preview it here.
      </span>
    </div>
  );
}

export function CadLoadingState({
  dark,
  fitInsets,
}: {
  dark: boolean;
  fitInsets?: { top: number; right: number; bottom: number; left: number } | undefined;
}): React.JSX.Element {
  return (
    <div
      data-testid="cad-viewer-loading"
      role="status"
      aria-live="polite"
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        background: dark ? "#121214" : "#f8fafc",
        color: dark ? "#94a3b8" : "#475569",
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 13,
        textAlign: "center",
        padding: fitInsets
          ? `${fitInsets.top + 16}px ${fitInsets.right + 16}px ${fitInsets.bottom + 16}px ${fitInsets.left + 16}px`
          : 24,
        boxSizing: "border-box",
      }}
    >
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <circle
          cx="12"
          cy="12"
          r="9"
          stroke={dark ? "rgba(148,163,184,0.22)" : "rgba(15,23,42,0.14)"}
          strokeWidth="2.5"
        />
        <path d="M 12 3 A 9 9 0 0 1 21 12" stroke="#0891b2" strokeWidth="2.5" strokeLinecap="round">
          <animateTransform
            attributeName="transform"
            type="rotate"
            from="0 12 12"
            to="360 12 12"
            dur="0.85s"
            repeatCount="indefinite"
          />
        </path>
      </svg>
      <span style={{ fontWeight: 600, fontSize: 13 }}>Loading 3D model…</span>
    </div>
  );
}

// ── Compact CAE 2030 Quick-Action Bar ────────────────────────────────────────

export interface CaeQuickActionBarProps {
  dark: boolean;
  hasPrimarySurfaceMesh: boolean;
  hasComponentsAndVtk: boolean;
  enableExperimentalCaePanels: boolean;
  isPickBoundaryMode: boolean;
  isTelemetryOpen: boolean;
  isCaeSolving: boolean;
  isoSurfaceEnabled: boolean;
  isoThreshold: number;
  slicePlane: VtkSlicePlane | null;
  isFeaWarpContext: boolean;
  isCfdFlowContext: boolean;
  animateDeformation: boolean;
  deformationScale: number;
  animateFlow: boolean;
  showCaeStreamlines: boolean;
  showCaeVectors: boolean;
  ghostCadUnderlay: boolean;
  timestepFrameCount: number;
  activeVtkFrame: number;
  isPlayingTimesteps: boolean;
  onOpenStudyWizard: () => void;
  onOpenSweepDrawer: () => void;
  onTogglePickBoundaryMode: () => void;
  onOpenSurrogateTrain: () => void;
  onToggleTelemetry: () => void;
  onToggleIsoSurface: () => void;
  onChangeIsoThreshold: (val: number) => void;
  onCycleSlicePlane: () => void;
  onChangeSlicePosition: (val: number) => void;
  onToggleAnimateDeformation: () => void;
  onChangeDeformationScale: (val: number) => void;
  onToggleAnimateFlow: () => void;
  onToggleCaeStreamlines: () => void;
  onToggleCaeVectors: () => void;
  onToggleGhostCadUnderlay: () => void;
  onTogglePlayTimesteps: () => void;
  onChangeActiveVtkFrame: (frame: number) => void;
  onTriggerHpcRun?: (() => void) | undefined;
  /** Number of completed DoE sweep runs available for POD surrogate training */
  completedSweepCount?: number | undefined;
  /** Stretch to fill a uniform-width floating rail with translucent glass styling */
  fullWidth?: boolean | undefined;
}

const compactActionBtnStyle: React.CSSProperties = {
  padding: "4px 8px",
  borderRadius: "var(--ms-radius-sm, 6px)",
  border: "1px solid var(--ms-border, var(--color-border-default))",
  background: "var(--ms-bg-alt, var(--color-canvas-subtle))",
  color: "var(--ms-text-1, var(--color-fg-default))",
  fontSize: "var(--text-2xs, 11px)",
  fontWeight: 600,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

export function CaeQuickActionBar({
  dark,
  hasPrimarySurfaceMesh,
  hasComponentsAndVtk,
  enableExperimentalCaePanels,
  isPickBoundaryMode,
  isTelemetryOpen,
  isCaeSolving,
  isoSurfaceEnabled,
  isoThreshold,
  slicePlane,
  isFeaWarpContext,
  isCfdFlowContext,
  animateDeformation,
  deformationScale,
  animateFlow,
  showCaeStreamlines,
  showCaeVectors,
  ghostCadUnderlay,
  timestepFrameCount,
  activeVtkFrame,
  isPlayingTimesteps,
  onOpenStudyWizard,
  onOpenSweepDrawer,
  onTogglePickBoundaryMode,
  onOpenSurrogateTrain,
  onToggleTelemetry,
  onToggleIsoSurface,
  onChangeIsoThreshold,
  onCycleSlicePlane,
  onChangeSlicePosition,
  onToggleAnimateDeformation,
  onChangeDeformationScale,
  onToggleAnimateFlow,
  onToggleCaeStreamlines,
  onToggleCaeVectors,
  onToggleGhostCadUnderlay,
  onTogglePlayTimesteps,
  onChangeActiveVtkFrame,
  onTriggerHpcRun,
  completedSweepCount,
  fullWidth = false,
}: CaeQuickActionBarProps) {
  return (
    <div
      style={
        fullWidth
          ? {
              display: "flex",
              flexWrap: "wrap",
              gap: 4,
              padding: "6px 8px",
              borderRadius: "var(--ms-radius-md, 10px)",
              background: "var(--ms-surface-glass, var(--ms-bg))",
              backdropFilter: "blur(14px)",
              WebkitBackdropFilter: "blur(14px)",
              border: "1px solid var(--ms-border, var(--color-border-default))",
              boxShadow: "var(--ms-shadow-card, 0 8px 24px rgba(15, 23, 42, 0.14))",
              width: "100%",
              maxWidth: "100%",
              boxSizing: "border-box",
              pointerEvents: "auto",
              flexShrink: 0,
            }
          : {
              display: "flex",
              flexWrap: "wrap",
              gap: 4,
              padding: "6px 8px",
              borderRadius: 10,
              background: dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.96)",
              border: `1px solid ${dark ? "rgba(255,255,255,0.14)" : "rgba(15,23,42,0.12)"}`,
              maxWidth: 272,
            }
      }
    >
      <button type="button" onClick={onOpenStudyWizard} style={compactActionBtnStyle}>
        + Study
      </button>
      <button type="button" onClick={onOpenSweepDrawer} style={compactActionBtnStyle}>
        DoE Sweep
      </button>
      {hasPrimarySurfaceMesh && (
        <button
          type="button"
          onClick={onTogglePickBoundaryMode}
          style={{
            ...compactActionBtnStyle,
            color: isPickBoundaryMode ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
            borderColor: isPickBoundaryMode ? "var(--ms-brand, #0e7490)" : undefined,
          }}
          title="Click 3D model faces to assign FEA supports/loads or CFD boundary markers"
        >
          {isPickBoundaryMode ? "Picking BC" : "Pick Face BC"}
        </button>
      )}
      {enableExperimentalCaePanels && (
        <button
          type="button"
          onClick={onOpenSurrogateTrain}
          disabled={completedSweepCount !== undefined && completedSweepCount < 3}
          title={
            completedSweepCount !== undefined && completedSweepCount < 3
              ? `Requires ≥ 3 completed DoE sweep runs with field snapshots (currently ${completedSweepCount})`
              : "Train POD-Galerkin Reduced-Order Surrogate from completed sweep snapshots"
          }
          style={{
            ...compactActionBtnStyle,
            opacity: completedSweepCount !== undefined && completedSweepCount < 3 ? 0.5 : 1,
            cursor: completedSweepCount !== undefined && completedSweepCount < 3 ? "not-allowed" : "pointer",
          }}
        >
          POD ROM
        </button>
      )}
      <button
        type="button"
        onClick={onToggleTelemetry}
        style={{
          ...compactActionBtnStyle,
          color: isTelemetryOpen || isCaeSolving ? "#22d3ee" : compactActionBtnStyle.color,
        }}
      >
        Telemetry
      </button>
      <button
        type="button"
        onClick={onToggleIsoSurface}
        style={{
          ...compactActionBtnStyle,
          color: isoSurfaceEnabled ? "#22d3ee" : compactActionBtnStyle.color,
        }}
      >
        Iso {isoSurfaceEnabled ? "ON" : "OFF"}
      </button>
      <button
        type="button"
        onClick={onCycleSlicePlane}
        style={{
          ...compactActionBtnStyle,
          color: slicePlane ? "#22d3ee" : compactActionBtnStyle.color,
        }}
      >
        Slice {slicePlane ? slicePlane.axis.toUpperCase() : "OFF"}
      </button>
      {isFeaWarpContext && (
        <button
          type="button"
          onClick={onToggleAnimateDeformation}
          style={{
            ...compactActionBtnStyle,
            color: animateDeformation ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
          }}
          title="Play/Pause oscillating FEA structural deformation"
        >
          {animateDeformation ? "Pause Warp" : "Animate Warp"}
        </button>
      )}
      {isCfdFlowContext && (
        <>
          <button
            type="button"
            onClick={onToggleAnimateFlow}
            style={{
              ...compactActionBtnStyle,
              color: animateFlow ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
            }}
            title="Play/Pause animated CFD flow streaks"
          >
            {animateFlow ? "Pause Flow" : "Animate Flow"}
          </button>
          <button
            type="button"
            onClick={onToggleCaeStreamlines}
            style={{
              ...compactActionBtnStyle,
              color: showCaeStreamlines ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
            }}
          >
            Streamlines
          </button>
          <button
            type="button"
            onClick={onToggleCaeVectors}
            style={{
              ...compactActionBtnStyle,
              color: showCaeVectors ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
            }}
          >
            Vectors
          </button>
        </>
      )}
      {hasComponentsAndVtk && (
        <button
          type="button"
          onClick={onToggleGhostCadUnderlay}
          style={{
            ...compactActionBtnStyle,
            color: ghostCadUnderlay ? "var(--ms-brand, #0e7490)" : compactActionBtnStyle.color,
          }}
          title="Render companion CAD geometry as translucent ghost underlay"
        >
          Ghost CAD
        </button>
      )}
      {onTriggerHpcRun && (
        <button
          type="button"
          onClick={onTriggerHpcRun}
          style={{
            ...compactActionBtnStyle,
            color: "var(--ms-brand, #0e7490)",
          }}
          title="Dispatch CAE study to Cloud / HPC cluster"
        >
          Run on HPC
        </button>
      )}
      {isFeaWarpContext && (
        <label
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 10,
            color: dark ? "#cbd5e1" : "#334155",
            marginTop: 2,
          }}
        >
          <span>Warp</span>
          <input
            type="range"
            min={0}
            max={50}
            step={1}
            value={deformationScale}
            onChange={(e) => onChangeDeformationScale(parseFloat(e.target.value))}
            style={{ flex: 1 }}
          />
          <span>{deformationScale}x</span>
        </label>
      )}
      {timestepFrameCount > 1 && (
        <div
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 10,
            color: dark ? "#cbd5e1" : "#334155",
            marginTop: 2,
          }}
        >
          <button
            type="button"
            onClick={onTogglePlayTimesteps}
            style={{
              ...compactActionBtnStyle,
              color: isPlayingTimesteps ? "#22d3ee" : compactActionBtnStyle.color,
            }}
            title="Play/Pause transient VTK timestep frames"
          >
            {isPlayingTimesteps ? "⏸" : "▶"}
          </button>
          <input
            type="range"
            min={0}
            max={timestepFrameCount - 1}
            step={1}
            value={Math.min(activeVtkFrame, timestepFrameCount - 1)}
            onChange={(e) => onChangeActiveVtkFrame(parseInt(e.target.value, 10))}
            style={{ flex: 1 }}
          />
          <span>
            {Math.min(activeVtkFrame, timestepFrameCount - 1) + 1}/{timestepFrameCount}
          </span>
        </div>
      )}
      {isoSurfaceEnabled && (
        <label
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 10,
            color: dark ? "#cbd5e1" : "#334155",
            marginTop: 2,
          }}
        >
          <span>Iso τ</span>
          <input
            type="range"
            min={0.05}
            max={0.95}
            step={0.05}
            value={isoThreshold}
            onChange={(e) => onChangeIsoThreshold(parseFloat(e.target.value))}
            style={{ flex: 1 }}
          />
          <span>{isoThreshold.toFixed(2)}</span>
        </label>
      )}
      {slicePlane && (
        <label
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 10,
            color: dark ? "#cbd5e1" : "#334155",
            marginTop: 2,
          }}
        >
          <span>{slicePlane.axis.toUpperCase()} pos</span>
          <input
            type="range"
            min={0.05}
            max={0.95}
            step={0.05}
            value={slicePlane.position}
            onChange={(e) => onChangeSlicePosition(parseFloat(e.target.value))}
            style={{ flex: 1 }}
          />
          <span>{slicePlane.position.toFixed(2)}</span>
        </label>
      )}
    </div>
  );
}

// ── Floating Face Tagging Popover ────────────────────────────────────────────

export function FaceTagPopover({
  dark,
  draft,
  onChangeDraft,
  onClose,
  onCommit,
}: {
  dark: boolean;
  draft: FaceTagDraft;
  onChangeDraft: React.Dispatch<React.SetStateAction<FaceTagDraft | null>>;
  onClose: () => void;
  onCommit: (payload: CommitFaceTagPayload) => void;
}) {
  return (
    <div
      style={{
        pointerEvents: "auto",
        width: 248,
        padding: "10px 12px",
        background: dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        borderRadius: 10,
        border: "1px solid var(--ms-focus-border)",
        boxShadow: "0 10px 28px rgba(0, 0, 0, 0.32)",
        color: dark ? "#f0f6fc" : "#1f2328",
        fontSize: 12,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: 12, color: "#06b6d4" }}>Tag Face · {draft.hit.componentName}</strong>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close face tag popover"
          style={{
            background: "transparent",
            border: "none",
            color: dark ? "#94a3b8" : "#64748b",
            cursor: "pointer",
            fontSize: 13,
            padding: 0,
          }}
        >
          ✕
        </button>
      </div>
      {draft.hit.normal && (
        <div style={{ fontSize: 10, fontFamily: "var(--font-mono, monospace)", opacity: 0.75 }}>
          n = [{draft.hit.normal.map((v) => v.toFixed(2)).join(", ")}]
        </div>
      )}
      <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
        <span style={{ opacity: 0.8 }}>Port Name</span>
        <input
          type="text"
          value={draft.portName}
          onChange={(e) => onChangeDraft((prev) => (prev ? { ...prev, portName: e.target.value } : null))}
          style={{
            padding: "4px 7px",
            borderRadius: 6,
            border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.16)"}`,
            background: dark ? "#0f172a" : "#ffffff",
            color: "inherit",
            fontFamily: "var(--font-mono, monospace)",
            fontSize: 11,
          }}
        />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
        <span style={{ opacity: 0.8 }}>Port / Boundary Type</span>
        <select
          value={draft.portType}
          onChange={(e) => onChangeDraft((prev) => (prev ? { ...prev, portType: e.target.value } : null))}
          style={{
            padding: "4px 7px",
            borderRadius: 6,
            border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.16)"}`,
            background: dark ? "#0f172a" : "#ffffff",
            color: dark ? "#f0f6fc" : "#1f2328",
            fontSize: 11,
            colorScheme: dark ? "dark" : "light",
          }}
        >
          {(["fixed_support", "force_load", "thermal_boundary", "fluid_inlet", "mechanical_frame"] as const).map(
            (opt) => (
              <option
                key={opt}
                value={opt}
                style={{
                  backgroundColor: dark ? "#0f172a" : "#ffffff",
                  color: dark ? "#f0f6fc" : "#1f2328",
                }}
              >
                {opt}
              </option>
            ),
          )}
        </select>
      </label>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 2 }}>
        <button
          type="button"
          onClick={onClose}
          style={{
            padding: "4px 8px",
            borderRadius: 6,
            border: `1px solid ${dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.14)"}`,
            background: "transparent",
            color: "inherit",
            fontSize: 11,
            cursor: "pointer",
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            const portName = draft.portName.trim() || "port_1";
            onCommit({
              componentName: draft.hit.componentName,
              portName,
              portType: draft.portType,
              normal: draft.hit.normal,
              worldPos: draft.hit.worldPos,
              sourceMetadata: draft.hit.sourceMetadata,
            });
            onClose();
          }}
          style={{
            padding: "4px 10px",
            borderRadius: 6,
            border: "none",
            background: "#06b6d4",
            color: "#0f172a",
            fontSize: 11,
            fontWeight: 700,
            cursor: "pointer",
          }}
        >
          Tag Face
        </button>
      </div>
    </div>
  );
}

// ── Mate / Assembly Joint Popovers ───────────────────────────────────────────

export function MateWorkflowPopovers({
  dark,
  gizmoMode,
  matePartA,
  mateDraft,
  onClearMatePartA,
  onChangeMateDraft,
  onCancelMate,
  onCommitAssemblyJoint,
  onClearSelection,
}: {
  dark: boolean;
  gizmoMode: GizmoMode;
  matePartA: string | null;
  mateDraft: MateDraft | null;
  onClearMatePartA: () => void;
  onChangeMateDraft: React.Dispatch<React.SetStateAction<MateDraft | null>>;
  onCancelMate: () => void;
  onCommitAssemblyJoint?: ((payload: CommitAssemblyJointPayload) => void) | undefined;
  onClearSelection: () => void;
}) {
  return (
    <>
      {/* Mate Mode Status Hint (waiting for Part B) */}
      {gizmoMode === "mate" && matePartA && !mateDraft && (
        <div
          style={{
            pointerEvents: "auto",
            padding: "6px 10px",
            background: dark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.95)",
            backdropFilter: "blur(10px)",
            WebkitBackdropFilter: "blur(10px)",
            borderRadius: 10,
            border: "1px solid var(--ms-focus-border)",
            boxShadow: "0 6px 20px rgba(0, 0, 0, 0.25)",
            color: dark ? "#f0f6fc" : "#1f2328",
            fontSize: 11,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span>
            <strong style={{ color: "#06b6d4" }}>Mate:</strong> {matePartA} → click second part
          </span>
          <button
            type="button"
            onClick={onClearMatePartA}
            aria-label="Clear first mate part"
            style={{
              background: "transparent",
              border: "none",
              color: dark ? "#94a3b8" : "#64748b",
              cursor: "pointer",
              fontSize: 12,
              padding: 0,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Assembly Joint (Mate) Popover */}
      {mateDraft && (
        <div
          style={{
            pointerEvents: "auto",
            width: 256,
            padding: "10px 12px",
            background: dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            borderRadius: 10,
            border: "1px solid var(--ms-focus-border)",
            boxShadow: "0 10px 28px rgba(0, 0, 0, 0.32)",
            color: dark ? "#f0f6fc" : "#1f2328",
            fontSize: 12,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 12, color: "#06b6d4" }}>
              Mate · {mateDraft.partA} ↔ {mateDraft.partB}
            </strong>
            <button
              type="button"
              onClick={onCancelMate}
              aria-label="Close assembly joint popover"
              style={{
                background: "transparent",
                border: "none",
                color: dark ? "#94a3b8" : "#64748b",
                cursor: "pointer",
                fontSize: 13,
                padding: 0,
              }}
            >
              ✕
            </button>
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
            <span style={{ opacity: 0.8 }}>Joint Name</span>
            <input
              type="text"
              value={mateDraft.jointName}
              onChange={(e) => onChangeMateDraft((prev) => (prev ? { ...prev, jointName: e.target.value } : null))}
              style={{
                padding: "4px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.16)"}`,
                background: dark ? "#0f172a" : "#ffffff",
                color: "inherit",
                fontFamily: "var(--font-mono, monospace)",
                fontSize: 11,
              }}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
            <span style={{ opacity: 0.8 }}>Joint Type</span>
            <select
              value={mateDraft.jointType}
              onChange={(e) =>
                onChangeMateDraft((prev) =>
                  prev ? { ...prev, jointType: e.target.value as CommitAssemblyJointPayload["jointType"] } : null,
                )
              }
              style={{
                padding: "4px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.16)"}`,
                background: dark ? "#0f172a" : "#ffffff",
                color: dark ? "#f0f6fc" : "#1f2328",
                fontSize: 11,
                colorScheme: dark ? "dark" : "light",
              }}
            >
              {(["Revolute", "Prismatic", "Cylindrical", "Spherical", "Fixed"] as const).map((jt) => (
                <option
                  key={jt}
                  value={jt}
                  style={{
                    backgroundColor: dark ? "#0f172a" : "#ffffff",
                    color: dark ? "#f0f6fc" : "#1f2328",
                  }}
                >
                  {jt}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
            <span style={{ opacity: 0.8 }}>Axis</span>
            <select
              value={mateDraft.axisKey}
              onChange={(e) =>
                onChangeMateDraft((prev) => (prev ? { ...prev, axisKey: e.target.value as "z" | "y" | "x" } : null))
              }
              style={{
                padding: "4px 7px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.16)"}`,
                background: dark ? "#0f172a" : "#ffffff",
                color: dark ? "#f0f6fc" : "#1f2328",
                fontFamily: "var(--font-mono, monospace)",
                fontSize: 11,
                colorScheme: dark ? "dark" : "light",
              }}
            >
              {(
                [
                  ["z", "Z [0, 0, 1]"],
                  ["y", "Y [0, 1, 0]"],
                  ["x", "X [1, 0, 0]"],
                ] as const
              ).map(([axVal, axLabel]) => (
                <option
                  key={axVal}
                  value={axVal}
                  style={{
                    backgroundColor: dark ? "#0f172a" : "#ffffff",
                    color: dark ? "#f0f6fc" : "#1f2328",
                  }}
                >
                  {axLabel}
                </option>
              ))}
            </select>
          </label>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 2 }}>
            <button
              type="button"
              onClick={onCancelMate}
              style={{
                padding: "4px 8px",
                borderRadius: 6,
                border: `1px solid ${dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.14)"}`,
                background: "transparent",
                color: "inherit",
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                const axisMap: Record<"z" | "y" | "x", [number, number, number]> = {
                  z: [0, 0, 1],
                  y: [0, 1, 0],
                  x: [1, 0, 0],
                };
                const jointName = mateDraft.jointName.trim() || `joint_${mateDraft.partA}_${mateDraft.partB}`;
                onCommitAssemblyJoint?.({
                  jointName,
                  jointType: mateDraft.jointType,
                  partA: mateDraft.partA,
                  partB: mateDraft.partB,
                  axis: axisMap[mateDraft.axisKey],
                });
                onCancelMate();
                onClearSelection();
              }}
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: "none",
                background: "#06b6d4",
                color: "#0f172a",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Create Joint
            </button>
          </div>
        </div>
      )}
    </>
  );
}
