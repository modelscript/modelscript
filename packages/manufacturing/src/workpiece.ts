// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  WorkpieceGenealogyEntry,
  WorkpieceGeometryRef,
  WorkpieceKpiTotals,
  WorkpieceMaterialState,
  WorkpieceQualityFeature,
  WorkpieceState,
} from "./types.js";

const ZERO_KPIS: WorkpieceKpiTotals = {
  cycleTimeSec: 0,
  energyKwh: 0,
  co2Kg: 0,
  costUsd: 0,
  scrapMassKg: 0,
  toolWearFraction: 0,
};

/** Input payload to initialize a new `WorkpieceState` token. */
export interface CreateWorkpieceStateInput {
  id: string;
  partNumber: string;
  revision: string;
  geometry: WorkpieceGeometryRef;
  materialState: WorkpieceMaterialState;
  features?: readonly WorkpieceQualityFeature[] | undefined;
  genealogy?: readonly WorkpieceGenealogyEntry[] | undefined;
  kpis?: Partial<WorkpieceKpiTotals> | undefined;
}

/** Transition payload describing the state changes produced by a single UMP step. */
export interface WorkpieceTransition {
  step: WorkpieceGenealogyEntry;
  geometry?: WorkpieceGeometryRef | undefined;
  materialState?: Partial<WorkpieceMaterialState> | undefined;
  features?: readonly WorkpieceQualityFeature[] | undefined;
  kpiDelta?: Partial<WorkpieceKpiTotals> | undefined;
}

/** Creates an immutable `WorkpieceState` token with zero-initialized KPI defaults. */
export function createWorkpieceState(input: CreateWorkpieceStateInput): WorkpieceState {
  return {
    id: input.id,
    partNumber: input.partNumber,
    revision: input.revision,
    geometry: input.geometry,
    materialState: input.materialState,
    features: input.features ? [...input.features] : [],
    genealogy: input.genealogy ? [...input.genealogy] : [],
    kpis: mergeWorkpieceKpis(ZERO_KPIS, input.kpis ?? {}),
  };
}

/** Returns a new `WorkpieceKpiTotals` adding `delta` onto `base`. */
export function mergeWorkpieceKpis(base: WorkpieceKpiTotals, delta: Partial<WorkpieceKpiTotals>): WorkpieceKpiTotals {
  return {
    cycleTimeSec: base.cycleTimeSec + (delta.cycleTimeSec ?? 0),
    energyKwh: base.energyKwh + (delta.energyKwh ?? 0),
    co2Kg: base.co2Kg + (delta.co2Kg ?? 0),
    costUsd: base.costUsd + (delta.costUsd ?? 0),
    scrapMassKg: base.scrapMassKg + (delta.scrapMassKg ?? 0),
    toolWearFraction: base.toolWearFraction + (delta.toolWearFraction ?? 0),
  };
}

/** Checks whether a feature's measured (or predicted) value lies within its bilateral tolerance. */
function evaluateFeatureInSpec(feature: WorkpieceQualityFeature): boolean {
  if (feature.inSpec !== undefined) {
    return feature.inSpec;
  }
  const value = feature.measuredValueMm ?? feature.predictedValueMm;
  if (value === undefined) {
    return true;
  }
  const minAllowed = feature.nominalMm - feature.toleranceMinusMm;
  const maxAllowed = feature.nominalMm + feature.tolerancePlusMm;
  return value >= minAllowed && value <= maxAllowed;
}

/**
 * Produces the updated `WorkpieceState` after executing a UMP step, preserving lineage
 * and accumulating KPIs, geometry, material state, and quality features.
 */
export function advanceWorkpieceState(state: WorkpieceState, transition: WorkpieceTransition): WorkpieceState {
  const nextMaterial: WorkpieceMaterialState = transition.materialState
    ? {
        ...state.materialState,
        ...transition.materialState,
        ...(transition.materialState.phaseFractions || state.materialState.phaseFractions
          ? {
              phaseFractions: {
                ...state.materialState.phaseFractions,
                ...transition.materialState.phaseFractions,
              },
            }
          : {}),
      }
    : state.materialState;

  const nextFeatures = transition.features ? [...transition.features] : [...state.features];

  return {
    id: state.id,
    partNumber: state.partNumber,
    revision: state.revision,
    geometry: transition.geometry ?? state.geometry,
    materialState: nextMaterial,
    features: nextFeatures,
    genealogy: [...state.genealogy, transition.step],
    kpis: mergeWorkpieceKpis(state.kpis, transition.kpiDelta ?? {}),
  };
}

/** Returns `true` if every tracked quality feature on `state` is within specification. */
export function isWorkpieceInSpec(state: WorkpieceState): boolean {
  return state.features.every(evaluateFeatureInSpec);
}
