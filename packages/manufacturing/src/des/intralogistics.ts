// SPDX-License-Identifier: AGPL-3.0-or-later

/** Configuration parameters for a discrete-event conveyor segment. */
export interface ConveyorConfig {
  id: string;
  lengthMm: number;
  speedMmSec: number;
  itemSpacingMm: number;
  accumulating: boolean;
  maxCapacity: number;
}

/** Mutable or snapshot state of parts currently moving or queued on a conveyor. */
export interface ConveyorState {
  inTransit: { partId: string; readyAtSec: number }[];
  blockedCount: number;
}

/** Result of attempting to transfer a part onto a conveyor segment. */
export interface ConveyorTransferResult {
  accepted: boolean;
  exitTimeSec: number;
  state: ConveyorState;
}

/**
 * Simulates a part entering a conveyor at `nowSec`.
 * Expired items (`readyAtSec <= nowSec`) are cleared first.
 * When `accumulating` is false and the conveyor is at capacity (or spacing is violated),
 * the transfer is rejected and `blockedCount` is incremented; when `accumulating` is true
 * and capacity permits, items queue behind the preceding item's spacing headway.
 */
export function simulateConveyorTransfer(
  config: ConveyorConfig,
  state: ConveyorState,
  partId: string,
  nowSec: number,
): ConveyorTransferResult {
  const speed = Math.max(1e-6, config.speedMmSec);
  const transitSec = Math.max(0, config.lengthMm) / speed;
  const headwaySec = Math.max(0, config.itemSpacingMm) / speed;

  const active = state.inTransit.filter((item) => item.readyAtSec > nowSec);

  const maxSlotsByLength =
    config.itemSpacingMm > 0 ? Math.max(1, Math.floor(config.lengthMm / config.itemSpacingMm)) : config.maxCapacity;
  const effectiveCapacity = Math.max(
    1,
    config.accumulating ? config.maxCapacity : Math.min(config.maxCapacity, maxSlotsByLength),
  );

  if (active.length >= effectiveCapacity) {
    return {
      accepted: false,
      exitTimeSec: nowSec,
      state: {
        inTransit: active,
        blockedCount: state.blockedCount + 1,
      },
    };
  }

  let exitTimeSec = nowSec + transitSec;
  const lastItem = active[active.length - 1];
  if (lastItem !== undefined) {
    const earliestAfterLast = lastItem.readyAtSec + headwaySec;
    if (!config.accumulating && exitTimeSec < earliestAfterLast) {
      return {
        accepted: false,
        exitTimeSec: nowSec,
        state: {
          inTransit: active,
          blockedCount: state.blockedCount + 1,
        },
      };
    }
    if (exitTimeSec < earliestAfterLast) {
      exitTimeSec = earliestAfterLast;
    }
  }

  return {
    accepted: true,
    exitTimeSec,
    state: {
      inTransit: [...active, { partId, readyAtSec: exitTimeSec }],
      blockedCount: state.blockedCount,
    },
  };
}

/** State snapshot of an automated guided vehicle (AGV). */
export interface AgvVehicle {
  id: string;
  currentNode: string;
  batteryFraction: number;
  busyUntilSec: number;
  charging: boolean;
}

/** Outcome of dispatching an AGV transfer between two guidepath nodes. */
export interface AgvDispatchResult {
  dispatched: boolean;
  agvId?: string | undefined;
  arrivalSec?: number | undefined;
  sentToCharger?: boolean | undefined;
  reason?: string | undefined;
}

/** Manages an AGV fleet with single-occupancy node reservation and battery recharge logic. */
export class AgvFleetManager {
  readonly #vehicles: AgvVehicle[];
  readonly #reservedNodes = new Map<string, string>();
  readonly #chargerNode: string;
  readonly #drainPerMm: number;
  readonly #chargeDurationSec: number;

  constructor(
    vehicles: readonly AgvVehicle[],
    options?: {
      chargerNode?: string | undefined;
      drainPerMm?: number | undefined;
      chargeDurationSec?: number | undefined;
    },
  ) {
    this.#vehicles = vehicles.map((v) => ({ ...v }));
    this.#chargerNode = options?.chargerNode ?? "CHARGER";
    this.#drainPerMm = options?.drainPerMm ?? 1e-6;
    this.#chargeDurationSec = options?.chargeDurationSec ?? 600;
  }

  get vehicles(): readonly AgvVehicle[] {
    return this.#vehicles;
  }

  isNodeReserved(nodeId: string): boolean {
    return this.#reservedNodes.has(nodeId);
  }

  getNodeHolder(nodeId: string): string | undefined {
    return this.#reservedNodes.get(nodeId);
  }

  reserveNode(nodeId: string, agvId: string): boolean {
    const holder = this.#reservedNodes.get(nodeId);
    if (holder !== undefined && holder !== agvId) {
      return false;
    }
    this.#reservedNodes.set(nodeId, agvId);
    return true;
  }

  releaseNode(nodeId: string): void {
    this.#reservedNodes.delete(nodeId);
  }

  dispatchTransfer(
    fromNode: string,
    toNode: string,
    distanceMm: number,
    speedMmSec: number,
    nowSec: number,
  ): AgvDispatchResult {
    // Refresh charging vehicles whose charge window has elapsed
    for (const v of this.#vehicles) {
      if (v.charging && v.busyUntilSec <= nowSec) {
        v.charging = false;
        v.batteryFraction = 1.0;
      }
    }

    const available = this.#vehicles
      .filter((v) => !v.charging && v.busyUntilSec <= nowSec && v.batteryFraction >= 0.2)
      .sort((a, b) => b.batteryFraction - a.batteryFraction);

    const chosen = available[0];
    if (!chosen) {
      return {
        dispatched: false,
        reason: "No available AGV with sufficient battery",
      };
    }

    const fromHolder = this.#reservedNodes.get(fromNode);
    if (fromHolder !== undefined && fromHolder !== chosen.id) {
      return {
        dispatched: false,
        reason: `Origin node '${fromNode}' is already reserved by '${fromHolder}'`,
      };
    }

    const toHolder = this.#reservedNodes.get(toNode);
    if (toHolder !== undefined && toHolder !== chosen.id) {
      return {
        dispatched: false,
        reason: `Destination node '${toNode}' is already reserved by '${toHolder}'`,
      };
    }

    // Reserve destination node (and release previous node held by this AGV if different)
    if (chosen.currentNode !== toNode && this.#reservedNodes.get(chosen.currentNode) === chosen.id) {
      this.#reservedNodes.delete(chosen.currentNode);
    }
    this.#reservedNodes.set(toNode, chosen.id);

    const speed = Math.max(1e-6, speedMmSec);
    const travelSec = Math.max(0, distanceMm) / speed;
    const arrivalSec = nowSec + travelSec;
    const drained = Math.max(0, distanceMm) * this.#drainPerMm;
    const nextBattery = Math.max(0, chosen.batteryFraction - drained);

    chosen.currentNode = toNode;
    chosen.batteryFraction = nextBattery;

    let sentToCharger = false;
    if (nextBattery < 0.2) {
      sentToCharger = true;
      chosen.charging = true;
      chosen.busyUntilSec = arrivalSec + this.#chargeDurationSec;
      chosen.currentNode = this.#chargerNode;
    } else {
      chosen.busyUntilSec = arrivalSec;
    }

    return {
      dispatched: true,
      agvId: chosen.id,
      arrivalSec,
      sentToCharger,
    };
  }
}

/** Configuration parameters for an automated storage and retrieval system (AS/RS) rack. */
export interface AsrsConfig {
  id: string;
  bays: number;
  levels: number;
  craneSpeedMmSec: number;
  bayPitchMm: number;
  levelPitchMm: number;
  handlingSec: number;
}

/** Rack coordinate `(bay, level)` inside an `AsrsRack`. */
export interface AsrsSlot {
  bay: number;
  level: number;
}

/** Result of storing a part into an `AsrsRack`. */
export interface AsrsStoreResult {
  stored: boolean;
  readyAtSec: number;
  slot?: AsrsSlot | undefined;
}

/** Result of retrieving a part from an `AsrsRack`. */
export interface AsrsRetrieveResult {
  retrieved: boolean;
  readyAtSec: number;
}

/**
 * Discrete-event AS/RS rack model tracking slot occupancy and single-crane
 * Chebyshev travel + handling serialization.
 */
export class AsrsRack {
  readonly #config: AsrsConfig;
  readonly #bays: number;
  readonly #levels: number;
  readonly #capacity: number;
  readonly #storedParts = new Map<string, AsrsSlot>();
  readonly #freedSlots: AsrsSlot[] = [];
  #nextSlotIdx = 0;
  #craneBusyUntilSec = 0;

  constructor(config: AsrsConfig) {
    this.#config = { ...config };
    this.#bays = Math.max(0, Math.floor(config.bays));
    this.#levels = Math.max(0, Math.floor(config.levels));
    this.#capacity = this.#bays * this.#levels;
  }

  get id(): string {
    return this.#config.id;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get occupancy(): number {
    return this.#storedParts.size;
  }

  hasPart(partId: string): boolean {
    return this.#storedParts.has(partId);
  }

  #computeOperationSec(slot: AsrsSlot): number {
    const speed = Math.max(1e-6, this.#config.craneSpeedMmSec);
    const horizMm = (slot.bay + 1) * Math.max(0, this.#config.bayPitchMm);
    const vertMm = (slot.level + 1) * Math.max(0, this.#config.levelPitchMm);
    const oneWaySec = Math.max(horizMm, vertMm) / speed;
    return 2 * oneWaySec + Math.max(0, this.#config.handlingSec);
  }

  store(partId: string, nowSec: number): AsrsStoreResult {
    if (this.#storedParts.has(partId) || this.#storedParts.size >= this.#capacity || this.#levels === 0) {
      return {
        stored: false,
        readyAtSec: nowSec,
      };
    }

    let slot = this.#freedSlots.pop();
    if (!slot) {
      const idx = this.#nextSlotIdx++;
      slot = {
        bay: Math.floor(idx / this.#levels),
        level: idx % this.#levels,
      };
    }

    this.#storedParts.set(partId, slot);
    const startSec = Math.max(nowSec, this.#craneBusyUntilSec);
    const readyAtSec = startSec + this.#computeOperationSec(slot);
    this.#craneBusyUntilSec = readyAtSec;

    return {
      stored: true,
      readyAtSec,
      slot,
    };
  }

  retrieve(partId: string, nowSec: number): AsrsRetrieveResult {
    const slot = this.#storedParts.get(partId);
    if (!slot) {
      return {
        retrieved: false,
        readyAtSec: nowSec,
      };
    }

    this.#storedParts.delete(partId);
    this.#freedSlots.push(slot);

    const startSec = Math.max(nowSec, this.#craneBusyUntilSec);
    const readyAtSec = startSec + this.#computeOperationSec(slot);
    this.#craneBusyUntilSec = readyAtSec;

    return {
      retrieved: true,
      readyAtSec,
    };
  }
}
