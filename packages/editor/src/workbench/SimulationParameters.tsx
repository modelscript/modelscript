// SPDX-License-Identifier: AGPL-3.0-or-later

import { SyncIcon, VersionsIcon } from "@primer/octicons-react";
import { ActionList, ActionMenu, IconButton, TextInput, ToggleSwitch } from "@primer/react";
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { useEditorModelingPreferences as useModelingPreferences } from "../host";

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
  /** Sweep configuration state. */
  sweepState?: SweepState | null | undefined;
  /** Called when the user edits a parameter value. */
  onChange: (name: string, value: number) => void;
  /** Called when the user resets a parameter to its default. */
  onReset: (name: string) => void;
  /** Called when the sweep mode is toggled or sweep config is changed. */
  onSweepChange?: ((sweep: SweepState | null) => void) | undefined;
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
  onChange,
  onReset,
  onSweepChange,
}: {
  info: ParameterInfo;
  currentValue: number;
  isOverridden: boolean;
  sweepState?: SweepState | null | undefined;
  onChange: (name: string, value: number) => void;
  onReset: (name: string) => void;
  onSweepChange?: ((sweep: SweepState | null) => void) | undefined;
}) {
  const [editValue, setEditValue] = useState(String(currentValue));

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
  const isSweeping = sweepState?.parameterName === info.name;

  const toggleSweep = useCallback(() => {
    if (isSweeping) {
      onSweepChange?.(null);
    } else {
      onSweepChange?.({ parameterName: info.name, start: currentValue, end: currentValue * 2 || 1, steps: 5 });
    }
  }, [isSweeping, info.name, currentValue, onSweepChange]);

  return (
    <div
      style={{
        ...ROW_STYLE,
        flexDirection: isSweeping && sweepState ? "column" : "row",
        alignItems: isSweeping && sweepState ? "stretch" : "center",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          width: isSweeping && sweepState ? "100%" : undefined,
          flex: isSweeping && sweepState ? undefined : 1,
          minWidth: 0,
        }}
      >
        <ResetButton visible={isOverridden && !isSweeping} name={info.name} onReset={onReset} />
        <span style={labelStyle(isOverridden || isSweeping)} title={info.name}>
          {info.name}
        </span>
        {onSweepChange && (
          <IconButton
            icon={VersionsIcon}
            aria-label="Toggle Sweep"
            title={isSweeping ? "Exit parameter sweep" : "Configure parameter sweep"}
            size="small"
            variant="invisible"
            onClick={toggleSweep}
            style={{
              color: isSweeping ? "var(--fgColor-accent, var(--ms-brand))" : "var(--fgColor-muted, #656d76)",
              width: 24,
              height: 24,
              padding: 0,
              flexShrink: 0,
            }}
          />
        )}
      </div>
      {isSweeping && sweepState ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
            gap: 4,
            width: "100%",
            paddingTop: 2,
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
            gap: 4,
            flexShrink: 0,
            minWidth: 80,
            maxWidth: unit ? 164 : 120,
          }}
        >
          <TextInput
            size="small"
            aria-label={unit ? `${info.name} (${unit})` : info.name}
            value={editValue}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              e.stopPropagation();
              setEditValue(e.target.value);
            }}
            onBlur={commit}
            onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                (e.target as HTMLInputElement).blur();
              }
            }}
            style={{
              width: Math.min(116, Math.max(84, editValue.length * 9 + 24)),
              minWidth: 84,
              height: 24,
              fontFamily: "var(--ms-font-mono, monospace)",
              fontSize: 12,
              fontVariantNumeric: "tabular-nums",
            }}
          />
          {unit && (
            <span
              title={unit}
              style={{
                fontSize: 10,
                color: "var(--fgColor-muted, #656d76)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {unit}
            </span>
          )}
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
  return unit;
}

const ROW_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: "4px 8px",
  fontSize: 12,
};

function labelStyle(isOverridden: boolean): React.CSSProperties {
  return {
    flex: 1,
    minWidth: 48,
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
  onChange,
  onReset,
  onSweepChange,
  liveSimulate,
  onToggleLiveSimulate,
}: SimulationParametersProps) {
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

  if (parameters.length === 0) {
    return (
      <div style={{ padding: "12px", color: "var(--color-fg-muted)", fontSize: 13 }}>No parameters available.</div>
    );
  }

  return (
    <div style={{ paddingTop: 4, paddingBottom: 4 }}>
      {effectiveOnToggleLiveSimulate && (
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
      {parameters.map((info) => {
        const isOverridden = overrides.has(info.name);
        const currentValue = isOverridden ? (overrides.get(info.name) ?? info.defaultValue) : info.defaultValue;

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
                onChange={onChange}
                onReset={onReset}
                onSweepChange={onSweepChange}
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
