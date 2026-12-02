// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  SpatialAuthoringHost,
  SpatialHostState,
  SpatialSourceDiffPayload,
} from "@modelscript/rotunda/spatial-authoring";
import React, { useEffect, useState } from "react";

export interface UniversalVrAuthoringOverlayProps {
  host: SpatialAuthoringHost | null;
  colorMode: "dark" | "light";
  onDiffCommitted?: ((diff: SpatialSourceDiffPayload) => void) | undefined;
}

/**
 * Capability-driven Universal VR Authoring HUD.
 * Adapts automatically to any `SpatialAuthoringHost` (Diagram, CAD/URDF, or ECAD).
 */
export const UniversalVrAuthoringOverlay: React.FC<UniversalVrAuthoringOverlayProps> = ({
  host,
  colorMode,
  onDiffCommitted,
}) => {
  const [open, setOpen] = useState(false);
  const [hostState, setHostState] = useState<SpatialHostState | null>(() => (host ? host.getState() : null));

  useEffect(() => {
    if (!host) {
      setHostState(null);
      return;
    }
    setHostState(host.getState());
    return host.subscribe((next) => setHostState(next));
  }, [host]);

  if (!host || !hostState) return null;

  const isDark = colorMode === "dark";
  const caps = hostState.capabilities;
  const selectedEntity = hostState.entities.find((e) => e.id === hostState.validation.selectedEntityId) ?? null;

  const emitDiff = (diff: SpatialSourceDiffPayload | null) => {
    if (diff && diff.changed) {
      onDiffCommitted?.(diff);
    }
  };

  if (!open) {
    return (
      <div style={{ position: "absolute", bottom: 16, right: 16, zIndex: 42 }}>
        <button
          type="button"
          data-testid="universal-vr-authoring-toggle"
          onClick={() => setOpen(true)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 12px",
            borderRadius: 999,
            border: "1px solid rgba(56, 189, 248, 0.45)",
            backgroundColor: isDark
              ? "var(--ms-surface-glass, rgba(13, 17, 23, 0.88))"
              : "var(--ms-surface-glass, rgba(255, 255, 255, 0.92))",
            backdropFilter: "blur(8px)",
            color: isDark ? "#7dd3fc" : "var(--ms-brand, #0e7490)",
            fontSize: 11,
            fontWeight: 700,
            cursor: "pointer",
            boxShadow: "0 4px 14px rgba(0,0,0,0.28)",
          }}
        >
          <span>VR Author ({hostState.languageId.toUpperCase()})</span>
        </button>
      </div>
    );
  }

  const borderCol = isDark ? "var(--ms-border, rgba(255, 255, 255, 0.16))" : "var(--ms-border, rgba(15, 23, 42, 0.14))";
  const textCol = isDark ? "var(--ms-text-1, #e6edf3)" : "var(--ms-text-1, #0f172a)";
  const mutedCol = isDark ? "var(--ms-text-2, #8b949e)" : "var(--ms-text-2, #475569)";
  const nudgeStep = hostState.languageId === "kicad" ? 0.25 : 0.15;

  return (
    <div
      data-testid="universal-vr-authoring-panel"
      style={{
        position: "absolute",
        bottom: 16,
        right: 16,
        zIndex: 42,
        width: 318,
        padding: 10,
        borderRadius: 12,
        backgroundColor: isDark
          ? "var(--ms-bg-elv, rgba(13, 17, 23, 0.92))"
          : "var(--ms-bg-elv, rgba(255, 255, 255, 0.94))",
        border: `1px solid ${borderCol}`,
        backdropFilter: "blur(10px)",
        color: textCol,
        fontSize: 11,
        boxShadow: "0 10px 28px rgba(0, 0, 0, 0.4)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <div style={{ fontWeight: 700, fontSize: 11.5, display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "#38bdf8" }}>{hostState.displayName}</span>
          {hostState.validation.diagnosticCount > 0 && (
            <span
              style={{
                fontSize: 10,
                padding: "1px 6px",
                borderRadius: 999,
                background: hostState.validation.errorCount > 0 ? "rgba(239,68,68,0.22)" : "rgba(245,158,11,0.2)",
                color: hostState.validation.errorCount > 0 ? "#f87171" : "#fbbf24",
              }}
            >
              {hostState.validation.diagnosticCount} diag
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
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

      {/* Entity selector */}
      {hostState.entities.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <select
            aria-label="Select entity"
            value={hostState.validation.selectedEntityId ?? ""}
            onChange={(e) => host.selectEntity(e.target.value || null)}
            style={{
              flex: 1,
              backgroundColor: isDark ? "var(--ms-bg-canvas, #0d1117)" : "var(--ms-bg-elv, #ffffff)",
              color: textCol,
              border: `1px solid ${borderCol}`,
              borderRadius: 6,
              padding: "3px 6px",
              fontSize: 11,
            }}
          >
            {hostState.entities.map((ent) => (
              <option key={ent.id} value={ent.id}>
                {ent.label} [{ent.kind}]
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Transform & rotation controls gated by adapter capabilities */}
      {selectedEntity && (caps.move !== "none" || caps.rotate !== "none") && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
          {caps.move !== "none" && caps.move !== "joint-axis" && (
            <>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(-nudgeStep, 0, 0))}
                style={btnStyle(borderCol, textCol)}
              >
                -X
              </button>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(nudgeStep, 0, 0))}
                style={btnStyle(borderCol, textCol)}
              >
                +X
              </button>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(0, 0, -nudgeStep))}
                style={btnStyle(borderCol, textCol)}
              >
                -Z
              </button>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(0, 0, nudgeStep))}
                style={btnStyle(borderCol, textCol)}
              >
                +Z
              </button>
            </>
          )}
          {(caps.move === "free-3d" || caps.move === "joint-axis") && (
            <>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(0, -nudgeStep, 0))}
                style={btnStyle(borderCol, textCol)}
              >
                -Y
              </button>
              <button
                type="button"
                onClick={() => emitDiff(host.nudgeSelected(0, nudgeStep, 0))}
                style={btnStyle(borderCol, textCol)}
              >
                +Y
              </button>
            </>
          )}
          {caps.rotate !== "none" && (
            <button
              type="button"
              onClick={() => emitDiff(host.rotateSelected(90))}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: `1px solid ${borderCol}`,
                backgroundColor: "rgba(56, 189, 248, 0.14)",
                color: "#7dd3fc",
                fontSize: 10,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Rot 90°
            </button>
          )}
        </div>
      )}

      {/* Inline parameter quick-editor */}
      {caps.editParameters && selectedEntity && selectedEntity.parameters && selectedEntity.parameters.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {selectedEntity.parameters.slice(0, 3).map((p) => (
            <div key={p.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ minWidth: 68, color: mutedCol, fontSize: 10 }}>{p.label}</span>
              <input
                type={p.kind === "number" ? "number" : "text"}
                step={p.step ?? "any"}
                defaultValue={String(p.value)}
                onBlur={(e) => {
                  const val = p.kind === "number" ? Number(e.target.value) : e.target.value;
                  if (String(val) !== String(p.value)) {
                    emitDiff(host.setParameter(selectedEntity.id, p.key, val));
                  }
                }}
                style={{
                  flex: 1,
                  backgroundColor: isDark ? "var(--ms-bg-canvas, #0d1117)" : "var(--ms-bg-elv, #ffffff)",
                  color: textCol,
                  border: `1px solid ${borderCol}`,
                  borderRadius: 5,
                  padding: "2px 6px",
                  fontSize: 10.5,
                }}
              />
              {p.unit && <span style={{ color: mutedCol, fontSize: 10 }}>{p.unit}</span>}
            </div>
          ))}
        </div>
      )}

      {/* Diagnostic spotlight & validation card */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ fontSize: 10, color: mutedCol }}>{hostState.validation.summaryText}</span>
        {hostState.validation.diagnosticCount > 0 && (
          <button type="button" onClick={() => host.focusNextDiagnostic()} style={btnStyle(borderCol, "#fbbf24")}>
            Next Fault
          </button>
        )}
      </div>

      {hostState.focusedDiagnostic && (
        <div
          style={{
            padding: "4px 6px",
            borderRadius: 6,
            backgroundColor: "rgba(245, 158, 11, 0.12)",
            border: "1px solid rgba(245, 158, 11, 0.3)",
            fontSize: 10,
            color: "#fde68a",
          }}
        >
          <strong>{hostState.focusedDiagnostic.title}:</strong> {hostState.focusedDiagnostic.detail}
        </div>
      )}

      {/* Undo / Redo + Pattern Copy/Stamp + Last Diff badge */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          disabled={!hostState.validation.canUndo}
          onClick={() => emitDiff(host.undo())}
          style={{
            ...btnStyle(borderCol, hostState.validation.canUndo ? textCol : mutedCol),
            cursor: hostState.validation.canUndo ? "pointer" : "not-allowed",
          }}
        >
          Undo
        </button>
        <button
          type="button"
          disabled={!hostState.validation.canRedo}
          onClick={() => emitDiff(host.redo())}
          style={{
            ...btnStyle(borderCol, hostState.validation.canRedo ? textCol : mutedCol),
            cursor: hostState.validation.canRedo ? "pointer" : "not-allowed",
          }}
        >
          Redo
        </button>
        {caps.instantiateFromLibrary && (
          <>
            <button
              type="button"
              disabled={!selectedEntity}
              onClick={() => host.capturePattern()}
              style={{
                ...btnStyle(borderCol, selectedEntity ? textCol : mutedCol),
                cursor: selectedEntity ? "pointer" : "not-allowed",
              }}
            >
              Copy
            </button>
            <button
              type="button"
              disabled={!hostState.capturedPatternLabel}
              onClick={() => {
                const pos: [number, number, number] = selectedEntity
                  ? [selectedEntity.position[0] + 0.35, selectedEntity.position[1], selectedEntity.position[2] + 0.35]
                  : [0, 0, 0];
                emitDiff(host.stampPattern(pos));
              }}
              style={{
                ...btnStyle(borderCol, hostState.capturedPatternLabel ? "#7dd3fc" : mutedCol),
                cursor: hostState.capturedPatternLabel ? "pointer" : "not-allowed",
              }}
            >
              Stamp
            </button>
          </>
        )}
        {hostState.lastDiff && (
          <span
            title={hostState.lastDiff.summary}
            style={{
              marginLeft: "auto",
              fontSize: 10,
              color: "#38bdf8",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 165,
            }}
          >
            {hostState.lastDiff.summary}
          </span>
        )}
      </div>
    </div>
  );
};

function btnStyle(borderCol: string, color: string): React.CSSProperties {
  return {
    padding: "3px 7px",
    borderRadius: 6,
    border: `1px solid ${borderCol}`,
    backgroundColor: "rgba(255,255,255,0.06)",
    color,
    fontSize: 10,
    fontWeight: 600,
    cursor: "pointer",
  };
}
