// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  EnsembleConfig,
  EnsembleDistribution,
  EnsembleMode,
  EnsembleParameterSpec,
  EnsembleSampler,
  EnsembleSetMethod,
} from "@modelscript/simulate";
import { SyncIcon, VersionsIcon } from "@primer/octicons-react";
import { ActionList, ActionMenu, IconButton, TextInput, ToggleSwitch } from "@primer/react";
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { useEditorFeatureFlag, useEditorModelingPreferences as useModelingPreferences } from "../host";
import {
  buildDefaultEnsembleParamSpec,
  estimateEnsembleRunCount,
  switchEnsembleMode,
  toggleEnsembleParameter,
} from "./util/ensemble-helpers";
export { buildDefaultEnsembleParamSpec, switchEnsembleMode, toggleEnsembleParameter };

export interface LiveSimulationContextValue {
  liveSimulate: boolean;
  onToggleLiveSimulate: (enabled: boolean) => void;
}

export const LiveSimulationContext = createContext<LiveSimulationContextValue | null>(null);

export interface ParameterInfo {
  name: string;
  type: "real" | "integer" | "boolean" | "enumeration";
  defaultValue: number;
  step?: number | undefined;
  unit?: string | undefined;
  enumLiterals?: { ordinal: number; label: string }[] | undefined;
}

export interface SweepState {
  parameterName: string;
  start: number;
  end: number;
  steps: number;
}

interface SimulationParametersProps {
  /** Parameter metadata from the simulator. */
  parameters: ParameterInfo[];
  /** Current user overrides (sparse — only contains changed values). */
  overrides: Map<string, number>;
  /** Sweep configuration state (legacy 1D linear sweep). */
  sweepState?: SweepState | null | undefined;
  /** Unified 3-mode ensemble configuration (Deterministic / Monte Carlo / Formal Set). */
  ensembleConfig?: EnsembleConfig | null | undefined;
  /** Available state variables (used to pick optional STL safety threshold variable). */
  simulationVariables?: string[] | undefined;
  /** Called when the user edits a parameter value. */
  onChange: (name: string, value: number) => void;
  /** Called when the user resets a parameter to its default. */
  onReset: (name: string) => void;
  /** Called when the sweep mode is toggled or sweep config is changed. */
  onSweepChange?: ((sweep: SweepState | null) => void) | undefined;
  /** Called when the 3-mode ensemble config changes. */
  onEnsembleChange?: ((config: EnsembleConfig | null) => void) | undefined;
  /** Whether parameter edits automatically re-run simulation after a 350ms debounce. */
  liveSimulate?: boolean | undefined;
  /** Called when the user toggles Live Simulation mode. */
  onToggleLiveSimulate?: ((enabled: boolean) => void) | undefined;
}

// ──────────────────────────────────────────────────────────────────
// Numeric parameter row (Real or Integer)
// ──────────────────────────────────────────────────────────────────
function NumericParameterRow({
  info,
  currentValue,
  isOverridden,
  sweepState,
  ensembleMode,
  ensembleParam,
  onChange,
  onReset,
  onSweepChange,
  onToggleEnsembleParam,
  onUpdateEnsembleParam,
}: {
  info: ParameterInfo;
  currentValue: number;
  isOverridden: boolean;
  sweepState?: SweepState | null | undefined;
  ensembleMode?: EnsembleMode | undefined;
  ensembleParam?: EnsembleParameterSpec | undefined;
  onChange: (name: string, value: number) => void;
  onReset: (name: string) => void;
  onSweepChange?: ((sweep: SweepState | null) => void) | undefined;
  onToggleEnsembleParam?: ((name: string, nominalValue: number) => void) | undefined;
  onUpdateEnsembleParam?: ((patch: Partial<EnsembleParameterSpec>) => void) | undefined;
}) {
  const [editValue, setEditValue] = useState(String(currentValue));
  const [isFocused, setIsFocused] = useState(false);

  // Sync local edit value when external value changes (e.g. after reset)
  const prevValueRef = useRef(currentValue);
  if (prevValueRef.current !== currentValue) {
    prevValueRef.current = currentValue;
    setEditValue(String(currentValue));
  }

  const commit = useCallback(() => {
    const parsed = parseFloat(editValue);
    if (!isNaN(parsed) && parsed !== currentValue) {
      onChange(info.name, parsed);
    } else {
      setEditValue(String(currentValue));
    }
  }, [editValue, currentValue, info.name, onChange]);

  const unit = info.unit ? formatUnit(info.unit) : undefined;
  const isEnsembleActive = Boolean(ensembleParam);
  const isLegacySweeping = !isEnsembleActive && sweepState?.parameterName === info.name;
  const isSweeping = isEnsembleActive || isLegacySweeping;

  const toggleSweep = useCallback(() => {
    if (onToggleEnsembleParam) {
      onToggleEnsembleParam(info.name, currentValue);
      return;
    }
    if (isLegacySweeping) {
      onSweepChange?.(null);
    } else {
      onSweepChange?.({ parameterName: info.name, start: currentValue, end: currentValue * 2 || 1, steps: 5 });
    }
  }, [onToggleEnsembleParam, isLegacySweeping, info.name, currentValue, onSweepChange]);

  const sweepToggleButton =
    onToggleEnsembleParam || onSweepChange ? (
      <button
        type="button"
        aria-label="Toggle Sweep"
        aria-pressed={isSweeping}
        title={isSweeping ? "Remove from ensemble / sweep" : "Add to Sweep / Monte Carlo / Formal Set"}
        onClick={toggleSweep}
        style={{
          width: 24,
          height: 24,
          padding: 0,
          borderRadius: 6,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          cursor: "pointer",
          border: isSweeping
            ? "1px solid var(--fgColor-accent, var(--ms-brand, #0969da))"
            : "1px solid var(--borderColor-muted, rgba(128,128,128,0.22))",
          background: isSweeping
            ? "color-mix(in srgb, var(--fgColor-accent, var(--ms-brand, #0969da)) 12%, transparent)"
            : "transparent",
          color: isSweeping ? "var(--fgColor-accent, var(--ms-brand, #0969da))" : "var(--fgColor-muted, #656d76)",
          transition: "background-color 120ms ease, border-color 120ms ease, color 120ms ease",
        }}
      >
        <VersionsIcon size={12} />
      </button>
    ) : null;

  return (
    <div
      style={{
        ...ROW_STYLE,
        flexDirection: isSweeping ? "column" : "row",
        alignItems: isSweeping ? "stretch" : "center",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          width: isSweeping ? "100%" : undefined,
          flex: isSweeping ? undefined : 1,
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0 }}>
          <ResetButton visible={isOverridden && !isSweeping} name={info.name} onReset={onReset} />
          <span style={labelStyle(isOverridden || isSweeping)} title={info.name}>
            {info.name}
          </span>
        </div>
        {isSweeping && sweepToggleButton}
      </div>
      {isEnsembleActive && ensembleParam ? (
        <div
          style={{
            marginTop: 5,
            padding: "7px 8px",
            borderRadius: 6,
            background: "var(--bgColor-muted, rgba(128,128,128,0.06))",
            border: "1px solid var(--borderColor-muted, rgba(128,128,128,0.18))",
          }}
        >
          {ensembleMode === "monte-carlo" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
              <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 4 }}>
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    fontSize: 10,
                    color: "var(--fgColor-muted, #656d76)",
                    minWidth: 0,
                  }}
                >
                  <span>Min</span>
                  <TextInput
                    size="small"
                    block
                    aria-label={`${info.name} MC Min`}
                    value={String(ensembleParam.min ?? 0)}
                    onChange={(e) => onUpdateEnsembleParam?.({ min: parseFloat(e.target.value) || 0 })}
                    style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                  />
                </label>
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    fontSize: 10,
                    color: "var(--fgColor-muted, #656d76)",
                    minWidth: 0,
                  }}
                >
                  <span>Max</span>
                  <TextInput
                    size="small"
                    block
                    aria-label={`${info.name} MC Max`}
                    value={String(ensembleParam.max ?? 1)}
                    onChange={(e) => onUpdateEnsembleParam?.({ max: parseFloat(e.target.value) || 0 })}
                    style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                  />
                </label>
              </div>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  fontSize: 10,
                  color: "var(--fgColor-muted, #656d76)",
                }}
              >
                <span>Distribution</span>
                <div
                  style={{
                    position: "relative",
                    display: "inline-flex",
                    alignItems: "center",
                    width: "58%",
                    minWidth: 0,
                  }}
                >
                  <select
                    aria-label={`${info.name} MC Distribution`}
                    value={ensembleParam.distribution ?? "uniform"}
                    onChange={(e) => onUpdateEnsembleParam?.({ distribution: e.target.value as EnsembleDistribution })}
                    style={{
                      appearance: "none",
                      WebkitAppearance: "none",
                      MozAppearance: "none",
                      width: "100%",
                      minWidth: 0,
                      height: 22,
                      fontSize: 10.5,
                      borderRadius: 4,
                      border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                      background: "var(--bgColor-default, transparent)",
                      color: "inherit",
                      padding: "0 20px 0 6px",
                      cursor: "pointer",
                    }}
                  >
                    <option value="uniform">Uniform</option>
                    <option value="normal">Normal</option>
                    <option value="log-uniform">Log-Uniform</option>
                    <option value="triangular">Triangular</option>
                  </select>
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    style={{ position: "absolute", right: 6, pointerEvents: "none", opacity: 0.65 }}
                  >
                    <path
                      d="M4 6L8 10L12 6"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
              </label>
            </div>
          ) : ensembleMode === "reachability" ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                gap: 6,
                width: "100%",
              }}
            >
              <label
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 1,
                  fontSize: 10,
                  color: "var(--fgColor-muted, #656d76)",
                  minWidth: 0,
                }}
              >
                <span>Center</span>
                <TextInput
                  size="small"
                  block
                  aria-label={`${info.name} Set Center`}
                  value={String(ensembleParam.center ?? currentValue)}
                  onChange={(e) => onUpdateEnsembleParam?.({ center: parseFloat(e.target.value) || 0 })}
                  style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                />
              </label>
              <label
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 1,
                  fontSize: 10,
                  color: "var(--fgColor-muted, #656d76)",
                  minWidth: 0,
                }}
              >
                <span>± Radius</span>
                <TextInput
                  size="small"
                  block
                  aria-label={`${info.name} Set Radius`}
                  value={String(ensembleParam.radius ?? 0.1)}
                  onChange={(e) => onUpdateEnsembleParam?.({ radius: Math.abs(parseFloat(e.target.value) || 0) })}
                  style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                />
              </label>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
              <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 6 }}>
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    fontSize: 10,
                    color: "var(--fgColor-muted, #656d76)",
                    minWidth: 0,
                  }}
                >
                  <span>Start</span>
                  <TextInput
                    size="small"
                    block
                    aria-label={`${info.name} Sweep Start`}
                    value={String(ensembleParam.start ?? currentValue)}
                    onChange={(e) => onUpdateEnsembleParam?.({ start: parseFloat(e.target.value) || 0 })}
                    style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                  />
                </label>
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    fontSize: 10,
                    color: "var(--fgColor-muted, #656d76)",
                    minWidth: 0,
                  }}
                >
                  <span>End</span>
                  <TextInput
                    size="small"
                    block
                    aria-label={`${info.name} Sweep End`}
                    value={String(ensembleParam.end ?? currentValue * 2)}
                    onChange={(e) => onUpdateEnsembleParam?.({ end: parseFloat(e.target.value) || 0 })}
                    style={{ width: "100%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                  />
                </label>
              </div>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  fontSize: 10,
                  color: "var(--fgColor-muted, #656d76)",
                }}
              >
                <span>Steps</span>
                <TextInput
                  size="small"
                  aria-label={`${info.name} Sweep Steps`}
                  value={String(ensembleParam.steps ?? 5)}
                  onChange={(e) => onUpdateEnsembleParam?.({ steps: Math.max(2, parseInt(e.target.value) || 2) })}
                  style={{ width: "58%", minWidth: 0, padding: "0 4px", fontSize: 11, height: 22 }}
                />
              </label>
            </div>
          )}
        </div>
      ) : isLegacySweeping && sweepState ? (
        <div
          style={{
            marginTop: 5,
            padding: "7px 8px",
            borderRadius: 6,
            background: "var(--bgColor-muted, rgba(128,128,128,0.06))",
            border: "1px solid var(--borderColor-muted, rgba(128,128,128,0.18))",
            display: "grid",
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
            gap: 6,
            width: "100%",
          }}
        >
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 1,
              fontSize: 10,
              color: "var(--fgColor-muted, #656d76)",
            }}
          >
            <span>Start</span>
            <TextInput
              size="small"
              block
              title="Sweep Start"
              aria-label={`${info.name} Sweep Start`}
              placeholder="Start"
              value={String(sweepState.start)}
              onChange={(e) => onSweepChange?.({ ...sweepState, start: parseFloat(e.target.value) || 0 })}
              style={{ width: "100%", padding: "0 4px", fontSize: 11, height: 22 }}
            />
          </label>
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 1,
              fontSize: 10,
              color: "var(--fgColor-muted, #656d76)",
            }}
          >
            <span>End</span>
            <TextInput
              size="small"
              block
              title="Sweep End"
              aria-label={`${info.name} Sweep End`}
              placeholder="End"
              value={String(sweepState.end)}
              onChange={(e) => onSweepChange?.({ ...sweepState, end: parseFloat(e.target.value) || 0 })}
              style={{ width: "100%", padding: "0 4px", fontSize: 11, height: 22 }}
            />
          </label>
          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 1,
              fontSize: 10,
              color: "var(--fgColor-muted, #656d76)",
            }}
          >
            <span>Steps</span>
            <TextInput
              size="small"
              block
              title="Sweep Steps"
              aria-label={`${info.name} Sweep Steps`}
              placeholder="Steps"
              value={String(sweepState.steps)}
              onChange={(e) => onSweepChange?.({ ...sweepState, steps: parseInt(e.target.value) || 2 })}
              style={{ width: "100%", padding: "0 4px", fontSize: 11, height: 22 }}
            />
          </label>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
          }}
        >
          {sweepToggleButton}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              height: 26,
              width: 122,
              flexShrink: 0,
              borderRadius: 6,
              border: isFocused
                ? "1px solid var(--fgColor-accent, var(--ms-brand, #0969da))"
                : "1px solid var(--borderColor-default, rgba(128,128,128,0.28))",
              boxShadow: isFocused
                ? "0 0 0 2px color-mix(in srgb, var(--fgColor-accent, var(--ms-brand, #0969da)) 22%, transparent)"
                : "none",
              background: "var(--bgColor-default, #ffffff)",
              padding: "0 7px",
              gap: 4,
              transition: "border-color 120ms ease, box-shadow 120ms ease",
            }}
          >
            <input
              type="text"
              inputMode="decimal"
              aria-label={unit ? `${info.name} (${unit})` : info.name}
              value={editValue}
              onFocus={() => setIsFocused(true)}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                e.stopPropagation();
                setEditValue(e.target.value);
              }}
              onBlur={() => {
                setIsFocused(false);
                commit();
              }}
              onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  (e.target as HTMLInputElement).blur();
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                width: "100%",
                border: "none",
                outline: "none",
                background: "transparent",
                color: "inherit",
                fontFamily: "var(--ms-font-mono, monospace)",
                fontSize: 12,
                fontVariantNumeric: "tabular-nums",
                padding: 0,
              }}
            />
            {unit && (
              <span
                title={info.unit ?? unit}
                style={{
                  fontSize: 10.5,
                  fontFamily: "var(--ms-font-mono, monospace)",
                  color: "var(--fgColor-muted, #656d76)",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  userSelect: "none",
                }}
              >
                {unit}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────
// Boolean parameter row
// ──────────────────────────────────────────────────────────────────
function BooleanParameterRow({
  info,
  currentValue,
  isOverridden,
  onChange,
  onReset,
}: {
  info: ParameterInfo;
  currentValue: number;
  isOverridden: boolean;
  onChange: (name: string, value: number) => void;
  onReset: (name: string) => void;
}) {
  // In controlled mode, Primer's ToggleSwitch only calls `onClick` on interaction and fires
  // `onChange(Boolean(checked))` inside an effect, so handle toggles via `onClick` instead.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const currentValueRef = useRef(currentValue);
  currentValueRef.current = currentValue;

  const handleToggle = useCallback(() => {
    onChangeRef.current(info.name, currentValueRef.current === 0 ? 1 : 0);
  }, [info.name]);

  return (
    <div style={ROW_STYLE}>
      <ResetButton visible={isOverridden} name={info.name} onReset={onReset} />
      <span id={`sim-param-label-${info.name}`} style={labelStyle(isOverridden)} title={info.name}>
        {info.name}
      </span>
      <ToggleSwitch
        checked={currentValue !== 0}
        onClick={handleToggle}
        size="small"
        aria-label={info.name}
        aria-labelledby={`sim-param-label-${info.name}`}
      />
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────
// Enumeration parameter row
// ──────────────────────────────────────────────────────────────────
function EnumParameterRow({
  info,
  currentValue,
  isOverridden,
  onChange,
  onReset,
}: {
  info: ParameterInfo;
  currentValue: number;
  isOverridden: boolean;
  onChange: (name: string, value: number) => void;
  onReset: (name: string) => void;
}) {
  const literals = info.enumLiterals ?? [];
  const selectedLabel =
    literals.find((l: { ordinal: number; label: string }) => l.ordinal === currentValue)?.label ?? String(currentValue);

  return (
    <div style={ROW_STYLE}>
      <ResetButton visible={isOverridden} name={info.name} onReset={onReset} />
      <span style={labelStyle(isOverridden)} title={info.name}>
        {info.name}
      </span>
      <ActionMenu>
        <ActionMenu.Button size="small" style={{ fontSize: 12, maxWidth: 120 }}>
          {selectedLabel}
        </ActionMenu.Button>
        <ActionMenu.Overlay width="auto">
          <ActionList>
            {literals.map((lit: { ordinal: number; label: string }) => (
              <ActionList.Item
                key={lit.ordinal}
                selected={lit.ordinal === currentValue}
                onSelect={() => onChange(info.name, lit.ordinal)}
              >
                {lit.label}
              </ActionList.Item>
            ))}
          </ActionList>
        </ActionMenu.Overlay>
      </ActionMenu>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────
// Shared helpers
// ──────────────────────────────────────────────────────────────────
function ResetButton({ visible, name, onReset }: { visible: boolean; name: string; onReset: (name: string) => void }) {
  if (!visible) return null;
  return (
    <IconButton
      icon={SyncIcon}
      aria-label={`Reset ${name} to default`}
      size="small"
      variant="invisible"
      onClick={() => onReset(name)}
      style={{ flexShrink: 0 }}
    />
  );
}

function formatUnit(unit: string): string {
  if (unit === "Ohm") return "Ω";
  if (unit === "kg.m2") return "kg·m²";
  return unit;
}

const ROW_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "5px 10px",
  minHeight: 34,
  fontSize: 12,
};

function labelStyle(isOverridden: boolean): React.CSSProperties {
  return {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: "var(--ms-font-mono, monospace)",
    fontSize: 11.5,
    fontWeight: isOverridden ? 600 : 400,
    color: isOverridden ? "var(--color-accent-fg)" : "var(--color-fg-default)",
  };
}

// ──────────────────────────────────────────────────────────────────
// Main component
// ──────────────────────────────────────────────────────────────────
export function SimulationParameters({
  parameters,
  overrides,
  sweepState,
  ensembleConfig,
  simulationVariables,
  onChange,
  onReset,
  onSweepChange,
  onEnsembleChange,
  liveSimulate,
  onToggleLiveSimulate,
}: SimulationParametersProps) {
  const hasLiveSimFlag = useEditorFeatureFlag("live_sim");
  const liveCtx = useContext(LiveSimulationContext);
  const effectiveLiveSimulate = liveSimulate ?? liveCtx?.liveSimulate ?? false;
  const effectiveOnToggleLiveSimulate = onToggleLiveSimulate ?? liveCtx?.onToggleLiveSimulate;

  // In controlled mode, Primer's ToggleSwitch fires `onChange` inside an effect and expects
  // `onClick` for user interactions, so toggle via `onClick` using stable refs.
  const onToggleLiveRef = useRef(effectiveOnToggleLiveSimulate);
  onToggleLiveRef.current = effectiveOnToggleLiveSimulate;
  const effectiveLiveSimulateRef = useRef(effectiveLiveSimulate);
  effectiveLiveSimulateRef.current = effectiveLiveSimulate;
  const handleToggleLive = useCallback(() => {
    onToggleLiveRef.current?.(!effectiveLiveSimulateRef.current);
  }, []);

  const handleToggleEnsembleParam = useCallback(
    (name: string, nominalValue: number) => {
      if (!onEnsembleChange) return;
      onEnsembleChange(toggleEnsembleParameter(ensembleConfig, name, nominalValue));
    },
    [onEnsembleChange, ensembleConfig],
  );

  const handleUpdateEnsembleParam = useCallback(
    (name: string, patch: Partial<EnsembleParameterSpec>) => {
      if (!onEnsembleChange || !ensembleConfig) return;
      onEnsembleChange({
        ...ensembleConfig,
        parameters: ensembleConfig.parameters.map((p) => (p.name === name ? { ...p, ...patch } : p)),
      });
    },
    [onEnsembleChange, ensembleConfig],
  );

  if (parameters.length === 0) {
    return (
      <div style={{ padding: "12px", color: "var(--color-fg-muted)", fontSize: 13 }}>No parameters available.</div>
    );
  }

  const numericParams = parameters.filter((p) => p.type !== "boolean" && p.type !== "enumeration");
  const activeParamNames = new Set(ensembleConfig?.parameters.map((p) => p.name) ?? []);
  const remainingNumericParams = numericParams.filter((p) => !activeParamNames.has(p.name));
  const activeReq = ensembleConfig?.requirements?.[0];
  const estimatedRuns = estimateEnsembleRunCount(ensembleConfig, sweepState);
  const activeMode: "single" | EnsembleMode =
    ensembleConfig && ensembleConfig.parameters.length > 0 ? ensembleConfig.mode : "single";

  const handleSelectTopMode = (nextMode: "single" | EnsembleMode) => {
    if (!onEnsembleChange) return;
    if (nextMode === "single") {
      onEnsembleChange(null);
      return;
    }
    if (ensembleConfig && ensembleConfig.parameters.length > 0) {
      onEnsembleChange(switchEnsembleMode(ensembleConfig, nextMode));
      return;
    }
    const first = numericParams[0];
    if (!first) return;
    const val = overrides.get(first.name) ?? first.defaultValue;
    onEnsembleChange(
      switchEnsembleMode(
        {
          mode: nextMode,
          preferGpu: true,
          parameters: [buildDefaultEnsembleParamSpec(first.name, val, nextMode)],
        },
        nextMode,
      ),
    );
  };

  return (
    <div style={{ paddingTop: 4, paddingBottom: 4, overflowX: "hidden", minWidth: 0 }}>
      {hasLiveSimFlag && effectiveOnToggleLiveSimulate && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "5px 8px 7px 8px",
            marginBottom: 2,
            borderBottom: "1px solid var(--borderColor-muted, var(--ms-divider, rgba(128,128,128,0.16)))",
            fontSize: 12,
          }}
        >
          <span
            id="sim-live-sim-label"
            title="Automatically re-run simulation (350ms debounce) whenever a parameter override changes"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontWeight: 600,
              color: effectiveLiveSimulate
                ? "var(--fgColor-accent, var(--ms-brand))"
                : "var(--fgColor-default, var(--color-fg-default))",
            }}
          >
            <span>Live Sim</span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 500,
                color: "var(--fgColor-muted, var(--color-fg-muted))",
              }}
            >
              350ms
            </span>
          </span>
          <ToggleSwitch
            checked={effectiveLiveSimulate}
            onClick={handleToggleLive}
            size="small"
            aria-label="Live Sim"
            aria-labelledby="sim-live-sim-label"
          />
        </div>
      )}

      {onEnsembleChange && numericParams.length > 0 && (
        <div
          data-testid="ensemble-mode-switcher"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
            gap: 2,
            margin: "2px 8px 6px",
            padding: 2,
            borderRadius: 6,
            border: "1px solid var(--borderColor-muted, rgba(128,128,128,0.22))",
            background: "var(--bgColor-muted, rgba(128,128,128,0.06))",
          }}
        >
          {(
            [
              ["single", "Single", "Single deterministic simulation"],
              ["deterministic", "Sweep", "Deterministic multi-parameter sweep"],
              ["monte-carlo", "MC", "Monte Carlo uncertainty quantification"],
              ["reachability", "Verify", "Formal set-based reachability verification"],
            ] as const
          ).map(([mId, mLabel, mTitle]) => {
            const active = activeMode === mId;
            return (
              <button
                key={mId}
                type="button"
                title={mTitle}
                aria-pressed={active}
                onClick={() => handleSelectTopMode(mId)}
                style={{
                  minWidth: 0,
                  padding: "3px 2px",
                  fontSize: 10.5,
                  fontWeight: active ? 700 : 500,
                  borderRadius: 4,
                  border: active
                    ? "1px solid var(--borderColor-accent-muted, var(--ms-brand, #0891b2))"
                    : "1px solid transparent",
                  background: active ? "var(--ms-brand-soft, rgba(8, 145, 178, 0.16))" : "transparent",
                  color: active ? "var(--fgColor-accent, var(--ms-brand, #38bdf8))" : "var(--fgColor-muted, inherit)",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {mLabel}
              </button>
            );
          })}
        </div>
      )}

      {onEnsembleChange && ensembleConfig && ensembleConfig.parameters.length > 0 && (
        <div
          data-testid="ensemble-mode-panel"
          style={{
            margin: "0 8px 6px",
            padding: "7px 8px",
            borderRadius: 6,
            border: "1px solid var(--borderColor-accent-muted, rgba(8, 145, 178, 0.35))",
            background: "var(--ms-brand-soft, rgba(8, 145, 178, 0.08))",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            minWidth: 0,
          }}
        >
          <div
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 10.5 }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "var(--fgColor-accent, var(--ms-brand, #38bdf8))",
                whiteSpace: "nowrap",
              }}
            >
              {ensembleConfig.parameters.length} param{ensembleConfig.parameters.length === 1 ? "" : "s"} ·{" "}
              {ensembleConfig.mode === "reachability"
                ? `${estimatedRuns} corners`
                : ensembleConfig.mode === "monte-carlo"
                  ? `${estimatedRuns} MC`
                  : `${estimatedRuns} runs`}
            </span>
            <button
              type="button"
              title="Reset to single simulation"
              onClick={() => onEnsembleChange(null)}
              style={{
                background: "transparent",
                border: "none",
                color: "var(--fgColor-muted, #8b949e)",
                fontSize: 10.5,
                cursor: "pointer",
                padding: "0 2px",
                whiteSpace: "nowrap",
              }}
            >
              Clear
            </button>
          </div>

          {ensembleConfig.mode === "monte-carlo" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span style={{ fontSize: 10.5, color: "var(--fgColor-muted, #8b949e)", whiteSpace: "nowrap" }}>
                  Samples
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <TextInput
                    size="small"
                    aria-label="Monte Carlo Sample Count"
                    value={String(ensembleConfig.numSamples ?? 128)}
                    onChange={(e) =>
                      onEnsembleChange({ ...ensembleConfig, numSamples: Math.max(8, parseInt(e.target.value) || 64) })
                    }
                    style={{ width: 64, height: 22, fontSize: 11, padding: "0 4px" }}
                  />
                  <button
                    type="button"
                    aria-pressed={ensembleConfig.preferGpu !== false}
                    title="Prefer WebGPU batched execution when available"
                    onClick={() =>
                      onEnsembleChange({ ...ensembleConfig, preferGpu: ensembleConfig.preferGpu === false })
                    }
                    style={{
                      height: 22,
                      padding: "0 7px",
                      borderRadius: 4,
                      fontSize: 10,
                      fontWeight: 700,
                      border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                      background: ensembleConfig.preferGpu !== false ? "rgba(16, 185, 129, 0.18)" : "transparent",
                      color: ensembleConfig.preferGpu !== false ? "#10b981" : "inherit",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    GPU
                  </button>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span style={{ fontSize: 10.5, color: "var(--fgColor-muted, #8b949e)", whiteSpace: "nowrap" }}>
                  Sampler
                </span>
                <select
                  aria-label="Monte Carlo Sampler"
                  value={ensembleConfig.sampler ?? "lhs"}
                  onChange={(e) => onEnsembleChange({ ...ensembleConfig, sampler: e.target.value as EnsembleSampler })}
                  style={{
                    width: "58%",
                    minWidth: 0,
                    height: 22,
                    fontSize: 10.5,
                    borderRadius: 4,
                    border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                    background: "var(--bgColor-default, transparent)",
                    color: "inherit",
                    padding: "0 4px",
                  }}
                >
                  <option value="lhs">Latin Hypercube (LHS)</option>
                  <option value="sobol">Sobol Quasi-Random</option>
                  <option value="random">Random (PRNG)</option>
                </select>
              </div>
            </div>
          )}

          {ensembleConfig.mode === "reachability" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span style={{ fontSize: 10.5, color: "var(--fgColor-muted, #8b949e)", whiteSpace: "nowrap" }}>
                  Method
                </span>
                <select
                  aria-label="Formal Set Method"
                  value={ensembleConfig.setMethod ?? "zonotope"}
                  onChange={(e) =>
                    onEnsembleChange({ ...ensembleConfig, setMethod: e.target.value as EnsembleSetMethod })
                  }
                  style={{
                    width: "58%",
                    minWidth: 0,
                    height: 22,
                    fontSize: 10.5,
                    borderRadius: 4,
                    border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                    background: "var(--bgColor-default, transparent)",
                    color: "inherit",
                    padding: "0 4px",
                  }}
                >
                  <option value="zonotope">Zonotope</option>
                  <option value="affine">Affine</option>
                  <option value="interval">Interval</option>
                </select>
              </div>
              {simulationVariables && simulationVariables.length > 0 && (
                <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontSize: 10.5, color: "var(--fgColor-muted, #8b949e)", whiteSpace: "nowrap" }}>
                      Limit
                    </span>
                    <select
                      aria-label="Safety Limit Variable"
                      value={activeReq?.variable ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) {
                          onEnsembleChange({ ...ensembleConfig, requirements: undefined });
                        } else {
                          onEnsembleChange({
                            ...ensembleConfig,
                            requirements: [
                              { variable: v, direction: activeReq?.direction ?? "max", limit: activeReq?.limit ?? 1.0 },
                            ],
                          });
                        }
                      }}
                      style={{
                        width: "58%",
                        minWidth: 0,
                        height: 22,
                        fontSize: 10.5,
                        borderRadius: 4,
                        border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                        background: "var(--bgColor-default, transparent)",
                        color: "inherit",
                        padding: "0 4px",
                      }}
                    >
                      <option value="">None (Tube only)</option>
                      {simulationVariables.slice(0, 32).map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </div>
                  {activeReq && (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <select
                        aria-label="Safety Limit Direction"
                        value={activeReq.direction}
                        onChange={(e) =>
                          onEnsembleChange({
                            ...ensembleConfig,
                            requirements: [{ ...activeReq, direction: e.target.value as "max" | "min" }],
                          })
                        }
                        style={{
                          width: "38%",
                          minWidth: 0,
                          height: 22,
                          fontSize: 10.5,
                          borderRadius: 4,
                          border: "1px solid var(--borderColor-default, rgba(128,128,128,0.3))",
                          background: "var(--bgColor-default, transparent)",
                          color: "inherit",
                          padding: "0 4px",
                        }}
                      >
                        <option value="max">≤ Max</option>
                        <option value="min">≥ Min</option>
                      </select>
                      <TextInput
                        size="small"
                        aria-label="Safety Limit Value"
                        value={String(activeReq.limit)}
                        onChange={(e) =>
                          onEnsembleChange({
                            ...ensembleConfig,
                            requirements: [{ ...activeReq, limit: parseFloat(e.target.value) || 0 }],
                          })
                        }
                        style={{ width: "58%", minWidth: 0, height: 22, fontSize: 11, padding: "0 4px" }}
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {remainingNumericParams.length > 0 && (
            <select
              aria-label="Add parameter to study"
              value=""
              onChange={(e) => {
                const name = e.target.value;
                if (!name) return;
                const info = remainingNumericParams.find((p) => p.name === name);
                const val = info ? (overrides.get(info.name) ?? info.defaultValue) : 0;
                handleToggleEnsembleParam(name, val);
              }}
              style={{
                width: "100%",
                height: 22,
                fontSize: 10.5,
                borderRadius: 4,
                border: "1px dashed var(--borderColor-default, rgba(128,128,128,0.35))",
                background: "transparent",
                color: "var(--fgColor-muted, inherit)",
                padding: "0 6px",
                cursor: "pointer",
              }}
            >
              <option value="">+ Add parameter ({remainingNumericParams.length} available)…</option>
              {remainingNumericParams.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {parameters.map((info) => {
        const isOverridden = overrides.has(info.name);
        const currentValue = isOverridden ? (overrides.get(info.name) ?? info.defaultValue) : info.defaultValue;
        const ensembleParam = ensembleConfig?.parameters.find((p) => p.name === info.name);

        switch (info.type) {
          case "boolean":
            return (
              <BooleanParameterRow
                key={info.name}
                info={info}
                currentValue={currentValue}
                isOverridden={isOverridden}
                onChange={onChange}
                onReset={onReset}
              />
            );
          case "enumeration":
            return (
              <EnumParameterRow
                key={info.name}
                info={info}
                currentValue={currentValue}
                isOverridden={isOverridden}
                onChange={onChange}
                onReset={onReset}
              />
            );
          default:
            return (
              <NumericParameterRow
                key={info.name}
                info={info}
                currentValue={currentValue}
                isOverridden={isOverridden}
                sweepState={sweepState}
                ensembleMode={ensembleConfig?.mode}
                ensembleParam={ensembleParam}
                onChange={onChange}
                onReset={onReset}
                onSweepChange={onSweepChange}
                onToggleEnsembleParam={onEnsembleChange ? handleToggleEnsembleParam : undefined}
                onUpdateEnsembleParam={
                  onEnsembleChange ? (patch) => handleUpdateEnsembleParam(info.name, patch) : undefined
                }
              />
            );
        }
      })}
    </div>
  );
}

export interface ExperimentOverrides {
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  tolerance?: number | undefined;
  solver?: string | undefined;
  numberOfIntervals?: number | undefined;
  atol?: number | undefined;
  equidistant?: boolean | undefined;
  steadyStateOnly?: boolean | undefined;
  maxIterations?: number | undefined;
  presolve?: boolean | undefined;
}

export function SimulationExperimentSettings({
  experiment,
  overrides,
  onChange,
  onReset,
}: {
  experiment?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        interval?: number | undefined;
        tolerance?: number | undefined;
        solver?: string | undefined;
        numberOfIntervals?: number | undefined;
        StartTime?: number | undefined;
        StopTime?: number | undefined;
        Interval?: number | undefined;
        Tolerance?: number | undefined;
      }
    | undefined;
  overrides: ExperimentOverrides;
  onChange: <K extends keyof ExperimentOverrides>(name: K, value: ExperimentOverrides[K]) => void;
  onReset: (name: keyof ExperimentOverrides) => void;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const { preferences: modelingPrefs } = useModelingPreferences();

  const prefStopTime = typeof modelingPrefs.defaultStopTime === "number" ? modelingPrefs.defaultStopTime : 10;
  const prefIntervals =
    typeof modelingPrefs.defaultNumberOfIntervals === "number" ? modelingPrefs.defaultNumberOfIntervals : 500;
  const prefTolerance =
    typeof modelingPrefs.solverTolerance === "number"
      ? modelingPrefs.solverTolerance
      : typeof modelingPrefs.defaultRelativeTolerance === "number"
        ? modelingPrefs.defaultRelativeTolerance
        : 1e-4;
  const prefSolver = typeof modelingPrefs.defaultSolver === "string" ? modelingPrefs.defaultSolver : "cvode";

  const expStartTime = experiment?.startTime ?? experiment?.StartTime ?? 0;
  const expStopTime = experiment?.stopTime ?? experiment?.StopTime ?? prefStopTime;
  const expIntervals = experiment?.numberOfIntervals ?? prefIntervals;
  const expInterval =
    experiment?.interval ?? experiment?.Interval ?? (expStopTime - expStartTime) / Math.max(1, expIntervals);
  const expTolerance = experiment?.tolerance ?? experiment?.Tolerance ?? prefTolerance;
  const expSolver = experiment?.solver ?? prefSolver;

  const defaults = {
    startTime: expStartTime,
    stopTime: expStopTime,
    interval: expInterval,
    tolerance: expTolerance,
    solver: expSolver,
    numberOfIntervals: expIntervals,
    atol: expTolerance,
    equidistant: true,
    steadyStateOnly: false,
  };

  const fields: { key: "startTime" | "stopTime" | "interval" | "tolerance"; label: string }[] = [
    { key: "startTime", label: "Start Time" },
    { key: "stopTime", label: "Stop Time" },
    { key: "interval", label: "Interval" },
    { key: "tolerance", label: "Tolerance" },
  ];

  const currentSolver = overrides.solver ?? defaults.solver;
  const isSolverOverridden = overrides.solver !== undefined && overrides.solver !== defaults.solver;

  return (
    <div style={{ paddingTop: 4, paddingBottom: 4 }}>
      {fields.map(({ key, label }) => {
        const isOverridden = overrides[key] !== undefined;
        const currentValue = isOverridden ? (overrides[key] as number) : defaults[key];

        return (
          <NumericParameterRow
            key={key}
            info={{ name: label, type: "real", defaultValue: defaults[key] }}
            currentValue={currentValue}
            isOverridden={isOverridden}
            onChange={(_, val) => onChange(key, val)}
            onReset={() => onReset(key)}
          />
        );
      })}

      {/* Solver Engine Selector */}
      <div style={ROW_STYLE}>
        <ResetButton visible={isSolverOverridden} name="solver" onReset={() => onReset("solver")} />
        <span style={labelStyle(isSolverOverridden)} title="Numerical Integration Solver">
          Solver
        </span>
        <select
          value={currentSolver}
          onChange={(e) => onChange("solver", e.target.value)}
          style={{
            fontSize: "12px",
            padding: "3px 6px",
            borderRadius: "6px",
            border: "1px solid var(--color-border-default)",
            background: "var(--color-canvas-default, #ffffff)",
            color: "var(--color-fg-default, #24292f)",
            width: 140,
            cursor: "pointer",
            outline: "none",
          }}
          title="Select numerical solver algorithm"
        >
          <option value="dassl">DASSL (DAE Variable-Order)</option>
          <option value="dopri5">DOPRI5 (Adaptive 5(4))</option>
          <option value="cvode">CVODE (SUNDIALS BDF)</option>
          <option value="ida">IDA (SUNDIALS DAE)</option>
          <option value="tsit5">TSIT5 (Adaptive 5(4))</option>
          <option value="bdf">BDF (Stiff Multi-Step)</option>
          <option value="rk4">RK4 (Fixed Step 4th)</option>
          <option value="euler">Euler (Fixed Step 1st)</option>
          <option value="rodas4p">RODAS4P (Stiff DAE)</option>
          <option value="trbdf2">TR-BDF2 (SDIRK)</option>
          <option value="auto">Auto (Adaptive)</option>
          <option value="webgpu">WebGPU (Batched)</option>
        </select>
      </div>

      {/* Advanced Settings Accordion */}
      <div style={{ padding: "6px 12px 2px 12px" }}>
        <button
          type="button"
          onClick={() => setShowAdvanced(!showAdvanced)}
          style={{
            fontSize: "11px",
            background: "transparent",
            border: "none",
            color: "var(--fgColor-accent, var(--ms-brand))",
            cursor: "pointer",
            padding: "2px 0",
            display: "flex",
            alignItems: "center",
            gap: "4px",
            fontWeight: 600,
          }}
        >
          <span>{showAdvanced ? "▾" : "▸"}</span>
          <span>Advanced Solver Options</span>
        </button>
      </div>

      {showAdvanced && (
        <div
          style={{
            background: "var(--bgColor-muted, rgba(0,0,0,0.02))",
            padding: "4px 0",
            borderRadius: "4px",
            margin: "2px 8px",
          }}
        >
          <NumericParameterRow
            key="numberOfIntervals"
            info={{ name: "Intervals", type: "integer", defaultValue: defaults.numberOfIntervals }}
            currentValue={
              overrides.numberOfIntervals !== undefined ? overrides.numberOfIntervals : defaults.numberOfIntervals
            }
            isOverridden={overrides.numberOfIntervals !== undefined}
            onChange={(_, val) => onChange("numberOfIntervals", Math.round(val))}
            onReset={() => onReset("numberOfIntervals")}
          />
          <NumericParameterRow
            key="atol"
            info={{ name: "Absolute Tol", type: "real", defaultValue: defaults.atol }}
            currentValue={overrides.atol !== undefined ? overrides.atol : defaults.atol}
            isOverridden={overrides.atol !== undefined}
            onChange={(_, val) => onChange("atol", val)}
            onReset={() => onReset("atol")}
          />
          <div style={ROW_STYLE}>
            <div style={{ width: 24, flexShrink: 0 }} />
            <label
              style={{
                flex: 1,
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                cursor: "pointer",
                color: "var(--color-fg-default)",
              }}
            >
              <span>Equidistant Grid</span>
              <input
                type="checkbox"
                checked={overrides.equidistant !== false}
                onChange={(e) => onChange("equidistant", e.target.checked)}
                style={{ cursor: "pointer", accentColor: "var(--ms-brand)" }}
              />
            </label>
          </div>
          <div style={ROW_STYLE}>
            <div style={{ width: 24, flexShrink: 0 }} />
            <label
              style={{
                flex: 1,
                fontSize: 12,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                cursor: "pointer",
                color: "var(--color-fg-default)",
              }}
            >
              <span>Steady-State Equilibrium</span>
              <input
                type="checkbox"
                checked={!!overrides.steadyStateOnly}
                onChange={(e) => onChange("steadyStateOnly", e.target.checked)}
                style={{ cursor: "pointer", accentColor: "var(--ms-brand)" }}
              />
            </label>
          </div>
        </div>
      )}
    </div>
  );
}

export function OptimizationExperimentSettings({
  overrides,
  onChange,
  onReset,
}: {
  overrides: ExperimentOverrides;
  onChange: (name: keyof ExperimentOverrides, value: number | string | boolean) => void;
  onReset: (name: keyof ExperimentOverrides) => void;
}) {
  const defaultTolerance = 1e-6;
  const defaultMaxIterations = 1000;
  const defaultSolver = "auto";
  const defaultPresolve = true;

  const currentTolerance = overrides.tolerance ?? defaultTolerance;
  const currentMaxIterations = overrides.maxIterations ?? defaultMaxIterations;
  const currentSolver = overrides.solver ?? defaultSolver;
  const currentPresolve = overrides.presolve ?? defaultPresolve;
  const isSolverOverridden = overrides.solver !== undefined && overrides.solver !== defaultSolver;

  return (
    <div style={{ paddingTop: 4, paddingBottom: 4 }}>
      <NumericParameterRow
        info={{ name: "Tolerance", type: "real", defaultValue: defaultTolerance }}
        currentValue={currentTolerance}
        isOverridden={overrides.tolerance !== undefined && overrides.tolerance !== defaultTolerance}
        onChange={(_, val) => onChange("tolerance", val)}
        onReset={() => onReset("tolerance")}
      />
      <NumericParameterRow
        info={{ name: "Max Iterations", type: "integer", defaultValue: defaultMaxIterations }}
        currentValue={currentMaxIterations}
        isOverridden={overrides.maxIterations !== undefined && overrides.maxIterations !== defaultMaxIterations}
        onChange={(_, val) => onChange("maxIterations", Math.max(1, Math.round(val)))}
        onReset={() => onReset("maxIterations")}
      />

      {/* Optimization Solver Engine Selector */}
      <div style={ROW_STYLE}>
        <ResetButton visible={isSolverOverridden} name="solver" onReset={() => onReset("solver")} />
        <span style={labelStyle(isSolverOverridden)} title="WASM Mathematical Optimization Solver">
          Solver
        </span>
        <select
          value={currentSolver}
          onChange={(e) => onChange("solver", e.target.value)}
          style={{
            fontSize: "12px",
            padding: "3px 6px",
            borderRadius: "6px",
            border: "1px solid var(--ms-border, var(--color-border-default))",
            background: "var(--ms-bg, var(--color-canvas-default, #ffffff))",
            color: "var(--ms-text-1, var(--color-fg-default, #24292f))",
            width: 140,
            cursor: "pointer",
            outline: "none",
          }}
          title="Select WASM optimization solver"
        >
          <option value="auto">Auto (Best WASM)</option>
          <option value="clp">CLP (COIN-OR LP)</option>
          <option value="cbc">CBC (COIN-OR MILP)</option>
          <option value="ipopt">IPOPT (COIN-OR NLP)</option>
          <option value="bonmin">Bonmin (MINLP)</option>
          <option value="couenne">Couenne (Global MINLP)</option>
          <option value="lbfgsb">L-BFGS-B (Quasi-Newton NLP)</option>
          <option value="de">Differential Evolution (Global)</option>
          <option value="cma-es">CMA-ES (Evolutionary)</option>
          <option value="pso">Particle Swarm (PSO)</option>
          <option value="highs">HiGHS (LP / MILP)</option>
          <option value="pure-js">Pure-JS (Simplex / B&amp;B)</option>
        </select>
      </div>

      {/* Presolve Toggle */}
      <div style={{ ...ROW_STYLE, paddingTop: 4 }}>
        <div style={{ width: 24, flexShrink: 0 }} />
        <label
          style={{
            flex: 1,
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            cursor: "pointer",
            color: "var(--ms-text-1, var(--color-fg-default))",
          }}
        >
          <span>Presolve</span>
          <input
            type="checkbox"
            checked={currentPresolve}
            onChange={(e) => onChange("presolve", e.target.checked)}
            style={{ cursor: "pointer", accentColor: "var(--ms-brand)" }}
          />
        </label>
      </div>
    </div>
  );
}
