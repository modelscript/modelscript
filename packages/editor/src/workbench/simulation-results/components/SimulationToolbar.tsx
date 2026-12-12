// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EnsembleResult } from "@modelscript/simulate";
import type { EnsembleDisplayMode } from "@modelscript/simulate/charts";
import { CheckIcon, CopyIcon, DownloadIcon, PinIcon, SlidersIcon, ToolsIcon, XIcon } from "@primer/octicons-react";
import { ActionList, ActionMenu, Button } from "@primer/react";
import React from "react";
import { loadInitialSnapshotFromJson } from "../../util/initial-snapshot-store";

export interface SimulationToolbarProps {
  xAxisVar: string;
  onXAxisVarChange: (v: string) => void;
  allVars: string[];
  selectedVariables?: string[] | undefined;
  onToggleVariable?: ((variable: string) => void) | undefined;
  isNormalized: boolean;
  onToggleNormalized: (v: boolean) => void;
  isLogScale: boolean;
  onToggleLogScale: (v: boolean) => void;
  isMultiTrack?: boolean | undefined;
  onToggleMultiTrack?: ((v: boolean) => void) | undefined;
  isDualY?: boolean | undefined;
  onToggleDualY?: ((v: boolean) => void) | undefined;
  useCanvas?: boolean | undefined;
  onToggleCanvas?: ((v: boolean) => void) | undefined;
  isComparingBaseline: boolean;
  pinnedRunLabels?: string[] | undefined;
  onPinBaseline: () => void;
  onRemovePinnedRun?: ((index: number) => void) | undefined;
  onClearBaseline: () => void;
  cursorMode: boolean;
  onToggleCursorMode: () => void;
  showStats: boolean;
  onToggleShowStats: () => void;
  showPlayback?: boolean | undefined;
  onToggleShowPlayback?: (() => void) | undefined;
  showInstruments?: boolean | undefined;
  onToggleInstruments?: (() => void) | undefined;
  showIeee2800?: boolean | undefined;
  onToggleIeee2800?: (() => void) | undefined;
  isPowerDialect?: boolean | undefined;
  compact?: boolean | undefined;
  onExportCsv: () => void;
  onExportJson: () => void;
  onExportParquet: () => void;
  onExportPsout?: (() => void) | undefined;
  onExportPscadOut?: (() => void) | undefined;
  onExportComtrade?: (() => void) | undefined;
  onExportSnapshot?: (() => void) | undefined;
  onCopyClipboard: () => void;
  copied: boolean;
  ensembleResult?: EnsembleResult | null | undefined;
  ensembleDisplayMode?: EnsembleDisplayMode | undefined;
  onEnsembleDisplayModeChange?: ((mode: EnsembleDisplayMode) => void) | undefined;
  onSelectTime?: ((time: number) => void) | undefined;
  onApplyWorstParams?: ((params: Record<string, number>) => void) | undefined;
}

const toggleBtnSx = (active: boolean): React.CSSProperties =>
  active
    ? {
        background: "var(--ms-brand-soft)",
        color: "var(--fgColor-accent, var(--ms-brand))",
        borderColor: "var(--borderColor-accent-muted, transparent)",
      }
    : {};

export const SimulationToolbar: React.FC<SimulationToolbarProps> = ({
  xAxisVar,
  onXAxisVarChange,
  allVars,
  selectedVariables,
  onToggleVariable,
  isNormalized,
  onToggleNormalized,
  isLogScale,
  onToggleLogScale,
  isMultiTrack = false,
  onToggleMultiTrack,
  isDualY = false,
  onToggleDualY,
  useCanvas = false,
  onToggleCanvas,
  isComparingBaseline,
  pinnedRunLabels,
  onPinBaseline,
  onRemovePinnedRun,
  onClearBaseline,
  cursorMode,
  onToggleCursorMode,
  showStats,
  onToggleShowStats,
  showPlayback = false,
  onToggleShowPlayback,
  showInstruments = false,
  onToggleInstruments,
  showIeee2800 = false,
  onToggleIeee2800,
  isPowerDialect = false,
  compact = false,
  onExportCsv,
  onExportJson,
  onExportParquet,
  onExportPsout,
  onExportPscadOut,
  onExportComtrade,
  onExportSnapshot,
  onCopyClipboard,
  copied,
  ensembleResult,
  ensembleDisplayMode = "bands",
  onEnsembleDisplayModeChange,
  onSelectTime,
  onApplyWorstParams,
}) => {
  const viewBadges: string[] = [];
  if (isMultiTrack) viewBadges.push("Multi-Track");
  else if (isDualY) viewBadges.push("Dual-Y");
  if (isNormalized) viewBadges.push("Norm");
  if (isLogScale) viewBadges.push("Log");
  if (useCanvas) viewBadges.push("Hi-Res");

  const hasCustomView = viewBadges.length > 0 || xAxisVar !== "time";
  const viewLabel = viewBadges.length > 0 ? `View · ${viewBadges.slice(0, 2).join(", ")}` : "View";

  const activeToolCount =
    (cursorMode ? 1 : 0) +
    (showStats ? 1 : 0) +
    (showPlayback ? 1 : 0) +
    (showInstruments ? 1 : 0) +
    (showIeee2800 ? 1 : 0);

  const selectOverlayLayout = (mode: "overlay" | "dual-y" | "multi-track") => {
    if (mode === "overlay") {
      onToggleMultiTrack?.(false);
      if (isDualY) onToggleDualY?.(false);
    } else if (mode === "dual-y") {
      onToggleMultiTrack?.(false);
      if (!isDualY) onToggleDualY?.(true);
    } else {
      onToggleMultiTrack?.(true);
      if (isDualY) onToggleDualY?.(false);
    }
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: compact ? 6 : 8,
        flexShrink: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", minWidth: 0 }}>
        {/* Consolidated View Menu */}
        <ActionMenu>
          <ActionMenu.Button
            size="small"
            leadingVisual={() => <SlidersIcon size={12} />}
            style={toggleBtnSx(hasCustomView)}
          >
            {viewLabel}
          </ActionMenu.Button>
          <ActionMenu.Overlay width="medium">
            <ActionList>
              <ActionList.Group selectionVariant="single">
                <ActionList.GroupHeading>Plot Layout</ActionList.GroupHeading>
                <ActionList.Item selected={!isMultiTrack && !isDualY} onSelect={() => selectOverlayLayout("overlay")}>
                  Overlay (Single Y)
                </ActionList.Item>
                {onToggleDualY && (
                  <ActionList.Item selected={!isMultiTrack && isDualY} onSelect={() => selectOverlayLayout("dual-y")}>
                    Dual-Y Axis
                  </ActionList.Item>
                )}
                {onToggleMultiTrack && (
                  <ActionList.Item selected={isMultiTrack} onSelect={() => selectOverlayLayout("multi-track")}>
                    Multi-Track (Stacked)
                  </ActionList.Item>
                )}
              </ActionList.Group>

              <ActionList.Divider />

              <ActionList.Group selectionVariant="multiple">
                <ActionList.GroupHeading>Scale &amp; Rendering</ActionList.GroupHeading>
                <ActionList.Item selected={isNormalized} onSelect={() => onToggleNormalized(!isNormalized)}>
                  Normalize (0–100%)
                </ActionList.Item>
                <ActionList.Item selected={isLogScale} onSelect={() => onToggleLogScale(!isLogScale)}>
                  Logarithmic Y-Axis
                </ActionList.Item>
                {onToggleCanvas && (
                  <ActionList.Item selected={useCanvas} onSelect={() => onToggleCanvas(!useCanvas)}>
                    High-Res Canvas Engine
                  </ActionList.Item>
                )}
              </ActionList.Group>

              <ActionList.Divider />

              <ActionMenu>
                <ActionMenu.Anchor>
                  <ActionList.Item>
                    X-Axis
                    <ActionList.TrailingVisual>
                      <span
                        style={{
                          fontSize: 11,
                          color: "var(--fgColor-muted, var(--ms-text-2))",
                          maxWidth: 140,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {xAxisVar === "time" ? "time (s)" : xAxisVar}
                      </span>
                    </ActionList.TrailingVisual>
                  </ActionList.Item>
                </ActionMenu.Anchor>
                <ActionMenu.Overlay width="medium">
                  <ActionList selectionVariant="single" style={{ maxHeight: 280, overflowY: "auto" }}>
                    <ActionList.Item selected={xAxisVar === "time"} onSelect={() => onXAxisVarChange("time")}>
                      time (s)
                    </ActionList.Item>
                    {allVars.map((v) => (
                      <ActionList.Item key={v} selected={xAxisVar === v} onSelect={() => onXAxisVarChange(v)}>
                        {v}
                      </ActionList.Item>
                    ))}
                  </ActionList>
                </ActionMenu.Overlay>
              </ActionMenu>
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>

        {xAxisVar !== "time" && (
          <Button
            size="small"
            variant="invisible"
            trailingVisual={() => <XIcon size={12} />}
            style={toggleBtnSx(true)}
            onClick={() => onXAxisVarChange("time")}
            title={`Phase portrait X-axis: ${xAxisVar} (click to reset to time)`}
          >
            x: {xAxisVar}
          </Button>
        )}

        {/* Consolidated Analysis & Inspection Tools Menu */}
        <ActionMenu>
          <ActionMenu.Button
            size="small"
            leadingVisual={() => <ToolsIcon size={12} />}
            style={toggleBtnSx(activeToolCount > 0)}
          >
            {activeToolCount > 0 ? `Tools (${activeToolCount})` : "Tools"}
          </ActionMenu.Button>
          <ActionMenu.Overlay width="medium">
            <ActionList selectionVariant="multiple">
              <ActionList.Item selected={cursorMode} onSelect={onToggleCursorMode}>
                Measurement Cursors
              </ActionList.Item>
              <ActionList.Item selected={showStats} onSelect={onToggleShowStats}>
                Statistics Table
              </ActionList.Item>
              {onToggleShowPlayback && (
                <ActionList.Item selected={showPlayback} onSelect={onToggleShowPlayback}>
                  Playback Scrubber
                </ActionList.Item>
              )}
              {onToggleInstruments && (
                <>
                  <ActionList.Divider />
                  <ActionList.Item
                    selected={showInstruments}
                    onSelect={onToggleInstruments}
                    data-testid="toggle-pscad-instruments-btn"
                  >
                    Phasor &amp; FFT{isPowerDialect ? "" : " (AC / Harmonic)"}
                  </ActionList.Item>
                </>
              )}
              {onToggleIeee2800 && (
                <ActionList.Item selected={showIeee2800} onSelect={onToggleIeee2800} data-testid="toggle-ieee2800-btn">
                  IEEE 2800 Verification
                </ActionList.Item>
              )}
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>

        {allVars.length > 0 && onToggleVariable && (
          <ActionMenu>
            <ActionMenu.Button size="small" variant="invisible">
              Variables ({selectedVariables?.length ?? 0})
            </ActionMenu.Button>
            <ActionMenu.Overlay width="medium" style={{ maxHeight: 320, overflowY: "auto" }}>
              <ActionList selectionVariant="multiple">
                {allVars.map((v) => {
                  const isSel = selectedVariables ? selectedVariables.includes(v) : false;
                  return (
                    <ActionList.Item key={v} selected={isSel} onSelect={() => onToggleVariable(v)}>
                      <span style={{ fontFamily: "monospace", fontSize: 12 }}>{v}</span>
                    </ActionList.Item>
                  );
                })}
              </ActionList>
            </ActionMenu.Overlay>
          </ActionMenu>
        )}

        {/* Pinned Run / Baseline Comparison */}
        {pinnedRunLabels && pinnedRunLabels.length > 0 ? (
          <>
            {pinnedRunLabels.map((lbl, idx) => (
              <Button
                key={lbl}
                size="small"
                variant="invisible"
                trailingVisual={() => <XIcon size={12} />}
                style={toggleBtnSx(true)}
                onClick={() => (onRemovePinnedRun ? onRemovePinnedRun(idx) : onClearBaseline())}
                title={`Remove pinned ${lbl} (dashed overlay)`}
              >
                {lbl}
              </Button>
            ))}
            {pinnedRunLabels.length < 4 && (
              <Button
                size="small"
                variant="invisible"
                leadingVisual={() => <PinIcon size={12} />}
                onClick={onPinBaseline}
                title={`Pin current run for multi-run comparison (${pinnedRunLabels.length}/4)`}
              >
                +Pin
              </Button>
            )}
          </>
        ) : isComparingBaseline ? (
          <Button
            size="small"
            variant="invisible"
            trailingVisual={() => <XIcon size={12} />}
            style={toggleBtnSx(true)}
            onClick={onClearBaseline}
            title="Clear pinned baseline (dashed lines)"
          >
            Baseline
          </Button>
        ) : (
          <Button
            size="small"
            variant="invisible"
            leadingVisual={() => <PinIcon size={12} />}
            onClick={onPinBaseline}
            title="Pin this run as a baseline for comparison"
          >
            Pin run
          </Button>
        )}
      </div>

      {ensembleResult && (
        <div
          data-testid="ensemble-toolbar-controls"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
        >
          {onEnsembleDisplayModeChange && (
            <div
              style={{
                display: "inline-flex",
                borderRadius: 5,
                border: "1px solid var(--borderColor-default, rgba(128,128,128,0.28))",
                overflow: "hidden",
              }}
            >
              {(
                [
                  ["bands", "Bands"],
                  ["curves", "Curves"],
                  ...(ensembleResult.densityGrids && Object.keys(ensembleResult.densityGrids).length > 0
                    ? ([["density", "Density"]] as const)
                    : []),
                ] as const
              ).map(([mId, mLabel]) => {
                const active = ensembleDisplayMode === mId;
                return (
                  <button
                    key={mId}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onEnsembleDisplayModeChange(mId)}
                    style={{
                      padding: "2px 7px",
                      fontSize: 10.5,
                      fontWeight: active ? 700 : 500,
                      border: "none",
                      background: active ? "var(--ms-brand-soft, rgba(8,145,178,0.18))" : "transparent",
                      color: active ? "var(--fgColor-accent, var(--ms-brand, #38bdf8))" : "inherit",
                      cursor: "pointer",
                    }}
                  >
                    {mLabel}
                  </button>
                );
              })}
            </div>
          )}

          {ensembleResult.mode === "reachability" && ensembleResult.verificationStatus ? (
            (() => {
              const vs = ensembleResult.verificationStatus;
              const isProven = vs.verdict === "proven" && vs.certified;
              const isViolated = vs.verdict === "violated";
              const label = isProven
                ? vs.method === "filippov-dae"
                  ? "Certified Filippov"
                  : vs.method === "interval-dae"
                    ? "Certified Interval"
                    : "Certified Zonotope"
                : isViolated
                  ? "Violated"
                  : "Inconclusive";
              const bg = isProven
                ? "rgba(16, 185, 129, 0.16)"
                : isViolated
                  ? "rgba(239, 68, 68, 0.16)"
                  : "rgba(245, 158, 11, 0.16)";
              const fg = isProven ? "#10b981" : isViolated ? "#f87171" : "#f59e0b";
              const border = isProven
                ? "rgba(16, 185, 129, 0.4)"
                : isViolated
                  ? "rgba(239, 68, 68, 0.45)"
                  : "rgba(245, 158, 11, 0.45)";
              return (
                <span
                  data-testid="reachability-verdict-badge"
                  title={
                    vs.reason
                      ? `${label}: ${vs.reason} (${ensembleResult.elapsedMs.toFixed(1)} ms)`
                      : `${label} (${ensembleResult.numSamples} set pass in ${ensembleResult.elapsedMs.toFixed(1)} ms)`
                  }
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    padding: "2px 7px",
                    borderRadius: 999,
                    border: `1px solid ${border}`,
                    background: bg,
                    color: fg,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {label} · {Math.round(ensembleResult.elapsedMs)}ms
                </span>
              );
            })()
          ) : (
            <span
              title={`Backend: ${ensembleResult.backend.toUpperCase()} (${ensembleResult.numSamples} runs in ${ensembleResult.elapsedMs.toFixed(1)} ms)`}
              style={{
                fontSize: 10,
                fontWeight: 600,
                padding: "2px 6px",
                borderRadius: 999,
                background:
                  ensembleResult.backend === "webgpu" ? "rgba(16, 185, 129, 0.16)" : "rgba(56, 189, 248, 0.14)",
                color: ensembleResult.backend === "webgpu" ? "#10b981" : "#38bdf8",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {ensembleResult.backend.toUpperCase()} · {ensembleResult.numSamples}× ·{" "}
              {Math.round(ensembleResult.elapsedMs)}ms
            </span>
          )}

          {ensembleResult.breaches && ensembleResult.breaches.length > 0 && (
            <>
              <button
                type="button"
                title={`Jump to ${ensembleResult.breaches[0]!.variable} breach at t=${ensembleResult.breaches[0]!.time.toFixed(3)}s`}
                onClick={() => onSelectTime?.(ensembleResult.breaches![0]!.time)}
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "2px 6px",
                  borderRadius: 999,
                  border: "1px solid rgba(239, 68, 68, 0.45)",
                  background: "rgba(239, 68, 68, 0.16)",
                  color: "#f87171",
                  cursor: "pointer",
                }}
              >
                Breach @ {ensembleResult.breaches[0]!.time.toFixed(2)}s
              </button>
              {onApplyWorstParams && (
                <button
                  type="button"
                  title="Apply worst-case counterexample parameters ξ* to Simulation Parameters"
                  onClick={() => onApplyWorstParams(ensembleResult.breaches![0]!.worstParams)}
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    padding: "2px 6px",
                    borderRadius: 999,
                    border: "1px solid rgba(245, 158, 11, 0.45)",
                    background: "rgba(245, 158, 11, 0.14)",
                    color: "#fbbf24",
                    cursor: "pointer",
                  }}
                >
                  Apply ξ*
                </button>
              )}
            </>
          )}
        </div>
      )}

      <ActionMenu>
        <ActionMenu.Button size="small" leadingVisual={() => <DownloadIcon size={12} />}>
          Export
        </ActionMenu.Button>
        <ActionMenu.Overlay>
          <ActionList>
            <ActionList.Item onSelect={onExportCsv}>CSV</ActionList.Item>
            <ActionList.Item onSelect={onExportJson}>JSON</ActionList.Item>
            <ActionList.Item onSelect={onExportParquet}>Parquet</ActionList.Item>
            {onExportPsout && <ActionList.Item onSelect={onExportPsout}>PSCAD (.psout)</ActionList.Item>}
            {onExportPscadOut && <ActionList.Item onSelect={onExportPscadOut}>PSCAD (.inf / .out)</ActionList.Item>}
            {onExportComtrade && <ActionList.Item onSelect={onExportComtrade}>COMTRADE (.cfg / .dat)</ActionList.Item>}
            {onExportSnapshot && <ActionList.Item onSelect={onExportSnapshot}>Save Snapshot (.snp)</ActionList.Item>}
            <ActionList.Item
              onSelect={() => {
                const inp = document.createElement("input");
                inp.type = "file";
                inp.accept = ".snp,.json";
                inp.onchange = async () => {
                  const file = inp.files?.[0];
                  if (!file) return;
                  const text = await file.text();
                  loadInitialSnapshotFromJson(text);
                };
                inp.click();
              }}
            >
              Start from Snapshot (.snp)…
            </ActionList.Item>
            <ActionList.Divider />
            <ActionList.Item onSelect={onCopyClipboard}>
              <ActionList.LeadingVisual>
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </ActionList.LeadingVisual>
              {copied ? "Copied" : "Copy as TSV"}
            </ActionList.Item>
          </ActionList>
        </ActionMenu.Overlay>
      </ActionMenu>
    </div>
  );
};
