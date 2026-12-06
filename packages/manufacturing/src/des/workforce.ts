// SPDX-License-Identifier: AGPL-3.0-or-later

/** Recurring daily shift window expressed in 24-hour clock hours `[0, 24]`. */
export interface ShiftWindow {
  startHour: number;
  endHour: number;
}

/** Shop-floor operator profile with skill tags and walking speed. */
export interface OperatorProfile {
  id: string;
  skills: readonly string[];
  walkSpeedMmSec: number;
  currentStationId?: string | undefined;
}

/** Result of allocating an operator to a station task. */
export interface OperatorAllocation {
  operatorId: string;
  travelSec: number;
  startSec: number;
  endSec: number;
}

interface OperatorState {
  profile: OperatorProfile;
  currentStationId: string | undefined;
  busyUntilSec: number;
  totalBusySec: number;
}

/** Manages shift availability, skill-based operator allocation, travel time, and utilization. */
export class WorkforcePool {
  readonly #operators: OperatorState[];

  constructor(operators: readonly OperatorProfile[]) {
    this.#operators = operators.map((op) => ({
      profile: { ...op, skills: [...op.skills] },
      currentStationId: op.currentStationId,
      busyUntilSec: 0,
      totalBusySec: 0,
    }));
  }

  /** Returns `true` if `timeSec` falls within any configured `ShiftWindow` (or if `shifts` is empty). */
  isShiftActive(timeSec: number, shifts: readonly ShiftWindow[]): boolean {
    if (shifts.length === 0) {
      return true;
    }
    const hourOfDay = (((timeSec / 3600) % 24) + 24) % 24;
    for (const shift of shifts) {
      if (shift.startHour === shift.endHour) {
        return true;
      }
      if (shift.startHour < shift.endHour) {
        if (hourOfDay >= shift.startHour && hourOfDay < shift.endHour) {
          return true;
        }
      } else {
        // Overnight shift wrapping past midnight
        if (hourOfDay >= shift.startHour || hourOfDay < shift.endHour) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Allocates an available operator possessing `requiredSkill` to `targetStationId`.
   * Computes walking travel time from `distanceMm / walkSpeedMmSec` (0 if already at station).
   */
  allocateOperator(
    requiredSkill: string,
    targetStationId: string,
    distanceMm: number,
    nowSec: number,
    durationSec: number,
  ): OperatorAllocation | null {
    const candidates = this.#operators
      .filter((op) => op.profile.skills.includes(requiredSkill) && op.busyUntilSec <= nowSec)
      .sort((a, b) => {
        const aAtTarget = a.currentStationId === targetStationId ? 0 : 1;
        const bAtTarget = b.currentStationId === targetStationId ? 0 : 1;
        if (aAtTarget !== bAtTarget) {
          return aAtTarget - bAtTarget;
        }
        return b.profile.walkSpeedMmSec - a.profile.walkSpeedMmSec;
      });

    const chosen = candidates[0];
    if (!chosen) {
      return null;
    }

    const speed = Math.max(1e-6, chosen.profile.walkSpeedMmSec);
    const travelSec = chosen.currentStationId === targetStationId ? 0 : Math.max(0, distanceMm) / speed;
    const taskSec = Math.max(0, durationSec);
    const startSec = nowSec + travelSec;
    const endSec = startSec + taskSec;

    chosen.busyUntilSec = endSec;
    chosen.totalBusySec += travelSec + taskSec;
    chosen.currentStationId = targetStationId;

    return {
      operatorId: chosen.profile.id,
      travelSec,
      startSec,
      endSec,
    };
  }

  /** Returns per-operator utilization fraction `[0, 1]` over `totalHorizonSec`. */
  getUtilization(totalHorizonSec: number): Record<string, number> {
    const result: Record<string, number> = {};
    if (totalHorizonSec <= 0) {
      for (const op of this.#operators) {
        result[op.profile.id] = 0;
      }
      return result;
    }
    for (const op of this.#operators) {
      result[op.profile.id] = Math.min(1, op.totalBusySec / totalHorizonSec);
    }
    return result;
  }
}
