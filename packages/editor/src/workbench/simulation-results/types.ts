// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EnsembleResult } from "@modelscript/simulate";
import type { SimulationProgressStatus } from "./components/SimulationProgressCard";

export interface SimulationResultsProps {
  jobId?: string | null | undefined;
  localData?: Record<string, number | string>[] | null | undefined;
  sweepResults?: { value: number; y: number[][] }[] | null | undefined;
  ensembleResult?: EnsembleResult | null | undefined;
  syncedTime?: number | null | undefined;
  onSelectTime?: ((time: number) => void) | undefined;
  onApplyWorstParams?: ((params: Record<string, number>) => void) | undefined;
  simulationVariables?: string[] | undefined;
  simulationStatus?: SimulationProgressStatus | null | undefined;
  error?: string | null | undefined;
  selectedVariables?: string[] | undefined;
  onToggleVariable?: ((variable: string) => void) | undefined;
  onVariablesLoaded?: ((variables: string[]) => void) | undefined;
  colorMode?: "light" | "dark" | undefined;
  compact?: boolean | undefined;
  dialect?: string | undefined;
  xAxisLabel?: string | undefined;
  complianceReport?: unknown | undefined;
  pscadExports?:
    | {
        projectName?: string | undefined;
        psoutBase64?: string | undefined;
        comtrade?: { cfg: string; dat: string } | undefined;
        pscadOut?: { inf: string; files: { name: string; content: string }[] } | undefined;
        snapshot?: string | undefined;
        graphFrames?:
          | Array<{
              id: string;
              title: string;
              kind: "graphframe" | "overlay" | "poly" | "xy";
              curves: string[];
              min?: number | undefined;
              max?: number | undefined;
            }>
          | undefined;
        nominalFreqHz?: number | undefined;
      }
    | undefined;
}

export interface TooltipPayloadItem {
  name?: string | number | undefined;
  dataKey?: string | number | undefined;
  color?: string | undefined;
  stroke?: string | undefined;
  value?: unknown;
}

export interface CustomInspectionTooltipProps {
  active?: boolean | undefined;
  payload?: TooltipPayloadItem[] | undefined;
  label?: string | number | undefined;
  xAxisVar: string;
  xAxisLabel?: string | undefined;
  minMaxMap: Record<string, { min: number; max: number }>;
  isNormalized: boolean;
  isComparingBaseline: boolean;
  colorMode: "light" | "dark";
  rawData?: Record<string, number | string>[] | undefined;
}

export interface VariableStatEntry {
  min: number;
  max: number;
  peakToPeak: number;
  mean: number;
  finalVal: number;
}

export interface CursorMetricsData {
  t1: number;
  t2: number;
  dt: number;
  freq: number;
  deltas: Record<string, { y1: number; y2: number; dy: number; slope: number }>;
}
