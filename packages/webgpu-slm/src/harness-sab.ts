// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Zero-Copy SharedArrayBuffer Trajectory Slot Ring & DAPO Advantage Engine.
 *
 * Provides `TrajectorySlotView` over a fixed 64-byte header + typed token/logprob/mask/advantage
 * views backed by `SharedArrayBuffer` (when available) or an `ArrayBuffer` fallback, plus
 * `computeGroupDapoAdvantages()` with zero-variance group filtering and optional potential-based
 * per-turn PRM shaping.
 */

export const TRAJECTORY_SLOT_STATE = {
  FREE: 0,
  DECODING: 1,
  AWAITING_TOOL: 2,
  VERIFYING: 3,
  READY_FOR_TRAIN: 4,
} as const;

export type TrajectorySlotState = (typeof TRAJECTORY_SLOT_STATE)[keyof typeof TRAJECTORY_SLOT_STATE];

export const TRAJECTORY_SLOT_FLAG_TRUNCATED: number = 1 << 0;

const HEADER_BYTES = 64;
const HDR_STATE_IDX = 0;
const HDR_TOKEN_COUNT_IDX = 1;
const HDR_TURN_COUNT_IDX = 2;
const HDR_SEGMENT_ID_IDX = 3;
const HDR_FUEL_USED_IDX = 4;
const HDR_FLAGS_IDX = 5;
const HDR_REWARD_BYTE_OFFSET = 24; // 8-byte aligned inside 64-byte header

function alignUp(value: number, align: number): number {
  const a = Math.max(1, align);
  return (value + a - 1) & ~(a - 1);
}

export interface TrajectorySlotOptions {
  maxSeqLen: number;
  slotId?: number | undefined;
  buffer?: ArrayBufferLike | undefined;
  byteOffset?: number | undefined;
  preferShared?: boolean | undefined;
}

/**
 * Typed view over a single trajectory slot's 64-byte control header and
 * contiguous `tokenIds`, `behaviorLogprobs`, `tokenAdvantages`, and `lossMask` buffers.
 */
export class TrajectorySlotView {
  public readonly slotId: number;
  public readonly maxSeqLen: number;
  public readonly buffer: ArrayBufferLike;
  public readonly byteOffset: number;
  public readonly isShared: boolean;

  public readonly tokenIds: Int32Array;
  public readonly behaviorLogprobs: Float32Array;
  public readonly lossMask: Uint8Array;
  public readonly tokenAdvantages: Float32Array;

  private readonly headerI32: Int32Array;
  private readonly rewardF64: Float64Array;

  constructor(options: TrajectorySlotOptions) {
    const maxSeqLen = Math.max(1, Math.floor(options.maxSeqLen));
    const byteOffset = options.byteOffset ?? 0;
    if (byteOffset < 0 || byteOffset % 8 !== 0) {
      throw new Error(`TrajectorySlotView byteOffset (${byteOffset}) must be non-negative and 8-byte aligned.`);
    }

    const requiredBytes = TrajectorySlotView.byteLengthForCapacity(maxSeqLen);
    const useShared =
      options.buffer !== undefined
        ? typeof SharedArrayBuffer !== "undefined" && options.buffer instanceof SharedArrayBuffer
        : (options.preferShared ?? true) && typeof SharedArrayBuffer !== "undefined";

    const buffer: ArrayBufferLike =
      options.buffer ??
      (useShared ? new SharedArrayBuffer(byteOffset + requiredBytes) : new ArrayBuffer(byteOffset + requiredBytes));

    if (buffer.byteLength < byteOffset + requiredBytes) {
      throw new Error(
        `TrajectorySlotView buffer too small: need ${byteOffset + requiredBytes} bytes, got ${buffer.byteLength}.`,
      );
    }

    this.slotId = options.slotId ?? 0;
    this.maxSeqLen = maxSeqLen;
    this.buffer = buffer;
    this.byteOffset = byteOffset;
    this.isShared = typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer;

    this.headerI32 = new Int32Array(buffer, byteOffset, 6);
    this.rewardF64 = new Float64Array(buffer, byteOffset + HDR_REWARD_BYTE_OFFSET, 1);

    const tokenOffset = byteOffset + HEADER_BYTES;
    const logpOffset = tokenOffset + maxSeqLen * 4;
    const advOffset = logpOffset + maxSeqLen * 4;
    const maskOffset = advOffset + maxSeqLen * 4;

    this.tokenIds = new Int32Array(buffer, tokenOffset, maxSeqLen);
    this.behaviorLogprobs = new Float32Array(buffer, logpOffset, maxSeqLen);
    this.tokenAdvantages = new Float32Array(buffer, advOffset, maxSeqLen);
    this.lossMask = new Uint8Array(buffer, maskOffset, maxSeqLen);
  }

  public static byteLengthForCapacity(maxSeqLen: number): number {
    const seq = Math.max(1, Math.floor(maxSeqLen));
    return alignUp(HEADER_BYTES + seq * 12 + alignUp(seq, 4), 8);
  }

  private loadI32(index: number): number {
    if (this.isShared) {
      return Atomics.load(this.headerI32, index);
    }
    return this.headerI32[index] ?? 0;
  }

  private storeI32(index: number, value: number): void {
    const v = value | 0;
    if (this.isShared) {
      Atomics.store(this.headerI32, index, v);
    } else {
      this.headerI32[index] = v;
    }
  }

  public get state(): TrajectorySlotState {
    return this.loadI32(HDR_STATE_IDX) as TrajectorySlotState;
  }

  public set state(value: TrajectorySlotState) {
    this.storeI32(HDR_STATE_IDX, value);
  }

  public compareExchangeState(expected: TrajectorySlotState, next: TrajectorySlotState): TrajectorySlotState {
    if (this.isShared) {
      return Atomics.compareExchange(this.headerI32, HDR_STATE_IDX, expected, next) as TrajectorySlotState;
    }
    const prev = (this.headerI32[HDR_STATE_IDX] ?? 0) as TrajectorySlotState;
    if (prev === expected) {
      this.headerI32[HDR_STATE_IDX] = next;
    }
    return prev;
  }

  public get tokenCount(): number {
    return Math.max(0, Math.min(this.maxSeqLen, this.loadI32(HDR_TOKEN_COUNT_IDX)));
  }

  public set tokenCount(value: number) {
    this.storeI32(HDR_TOKEN_COUNT_IDX, Math.max(0, Math.min(this.maxSeqLen, Math.floor(value))));
  }

  public get turnCount(): number {
    return this.loadI32(HDR_TURN_COUNT_IDX);
  }

  public set turnCount(value: number) {
    this.storeI32(HDR_TURN_COUNT_IDX, value);
  }

  public get segmentId(): number {
    return this.loadI32(HDR_SEGMENT_ID_IDX);
  }

  public set segmentId(value: number) {
    this.storeI32(HDR_SEGMENT_ID_IDX, value);
  }

  public get fuelUsed(): number {
    return this.loadI32(HDR_FUEL_USED_IDX);
  }

  public set fuelUsed(value: number) {
    this.storeI32(HDR_FUEL_USED_IDX, value);
  }

  public get flags(): number {
    return this.loadI32(HDR_FLAGS_IDX);
  }

  public set flags(value: number) {
    this.storeI32(HDR_FLAGS_IDX, value);
  }

  public get terminalReward(): number {
    return this.rewardF64[0] ?? 0;
  }

  public set terminalReward(value: number) {
    this.rewardF64[0] = Number.isFinite(value) ? value : 0;
  }

  /**
   * Appends generated or prompt tokens, logprobs, and loss masks into this slot.
   * Returns the number of tokens actually written (clamped at `maxSeqLen`).
   */
  public appendTokens(ids: ArrayLike<number>, logprobs: ArrayLike<number>, mask: ArrayLike<number>): number {
    const start = this.tokenCount;
    const available = Math.max(0, this.maxSeqLen - start);
    const requested = Math.min(ids.length, logprobs.length, mask.length);
    const toWrite = Math.min(available, requested);

    for (let i = 0; i < toWrite; i++) {
      const dst = start + i;
      this.tokenIds[dst] = (ids[i] ?? 0) | 0;
      const lp = logprobs[i] ?? 0;
      this.behaviorLogprobs[dst] = Number.isFinite(lp) ? lp : 0;
      this.lossMask[dst] = (mask[i] ?? 0) > 0 ? 1 : 0;
      this.tokenAdvantages[dst] = 0;
    }

    if (requested > available) {
      this.flags = this.flags | TRAJECTORY_SLOT_FLAG_TRUNCATED;
    }
    this.tokenCount = start + toWrite;
    return toWrite;
  }

  /**
   * Clears all header fields and zero-fills typed token arrays, resetting state to `FREE`.
   */
  public reset(): void {
    this.state = TRAJECTORY_SLOT_STATE.FREE;
    this.tokenCount = 0;
    this.turnCount = 0;
    this.segmentId = 0;
    this.fuelUsed = 0;
    this.flags = 0;
    this.terminalReward = 0;
    this.tokenIds.fill(0);
    this.behaviorLogprobs.fill(0);
    this.lossMask.fill(0);
    this.tokenAdvantages.fill(0);
  }

  /**
   * Copies trajectory header metadata and active token buffers from `other` into this slot.
   */
  public cloneFrom(other: TrajectorySlotView): void {
    if (other === this) return;
    const count = Math.min(this.maxSeqLen, other.tokenCount);
    this.tokenIds.fill(0);
    this.behaviorLogprobs.fill(0);
    this.lossMask.fill(0);
    this.tokenAdvantages.fill(0);

    if (count > 0) {
      this.tokenIds.set(other.tokenIds.subarray(0, count), 0);
      this.behaviorLogprobs.set(other.behaviorLogprobs.subarray(0, count), 0);
      this.lossMask.set(other.lossMask.subarray(0, count), 0);
      this.tokenAdvantages.set(other.tokenAdvantages.subarray(0, count), 0);
    }

    this.tokenCount = count;
    this.turnCount = other.turnCount;
    this.segmentId = other.segmentId;
    this.fuelUsed = other.fuelUsed;
    this.flags = other.flags | (other.tokenCount > this.maxSeqLen ? TRAJECTORY_SLOT_FLAG_TRUNCATED : 0);
    this.terminalReward = other.terminalReward;
    this.state = other.state;
  }
}

export interface ComputeGroupDapoOptions {
  zeroVarianceEps?: number | undefined;
  prmShapingWeight?: number | undefined;
  stepDeltas?: readonly (readonly number[])[] | undefined;
}

export interface GroupDapoAdvantageResult {
  meanReward: number;
  stdReward: number;
  skippedZeroVariance: boolean;
  advantages: number[];
}

/**
 * Computes DAPO group-normalized advantages across a group of `TrajectorySlotView`s,
 * filtering out zero-variance groups (`std < zeroVarianceEps`) and writing per-token
 * advantages (with optional potential-based PRM turn shaping deltas) into each slot's
 * `tokenAdvantages` buffer (strictly zeroed wherever `lossMask[t] === 0`).
 */
export function computeGroupDapoAdvantages(
  slots: readonly TrajectorySlotView[],
  options: ComputeGroupDapoOptions = {},
): GroupDapoAdvantageResult {
  const n = slots.length;
  if (n === 0) {
    return {
      meanReward: 0,
      stdReward: 0,
      skippedZeroVariance: true,
      advantages: [],
    };
  }

  const zeroVarianceEps = Math.max(0, options.zeroVarianceEps ?? 1e-6);
  const prmShapingWeight = options.prmShapingWeight ?? 0;

  const rewards = new Array<number>(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const r = slots[i]!.terminalReward;
    const finiteR = Number.isFinite(r) ? r : 0;
    rewards[i] = finiteR;
    sum += finiteR;
  }
  const meanReward = sum / n;

  let sqSum = 0;
  for (let i = 0; i < n; i++) {
    const d = rewards[i]! - meanReward;
    sqSum += d * d;
  }
  const stdReward = Math.sqrt(sqSum / n);

  if (stdReward < zeroVarianceEps) {
    for (let i = 0; i < n; i++) {
      slots[i]!.tokenAdvantages.fill(0);
    }
    return {
      meanReward,
      stdReward,
      skippedZeroVariance: true,
      advantages: new Array<number>(n).fill(0),
    };
  }

  const advantages = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const slot = slots[i]!;
    const groupAdv = (rewards[i]! - meanReward) / stdReward;
    advantages[i] = groupAdv;

    const len = slot.tokenCount;
    slot.tokenAdvantages.fill(0);

    const deltas = options.stepDeltas?.[i];
    if (prmShapingWeight !== 0 && deltas && deltas.length > 0) {
      if (deltas.length === len) {
        for (let t = 0; t < len; t++) {
          if (slot.lossMask[t] !== 0) {
            const delta = deltas[t] ?? 0;
            slot.tokenAdvantages[t] = groupAdv + prmShapingWeight * (Number.isFinite(delta) ? delta : 0);
          }
        }
      } else {
        const activeIndices: number[] = [];
        for (let t = 0; t < len; t++) {
          if (slot.lossMask[t] !== 0) {
            activeIndices.push(t);
          }
        }
        const activeCount = activeIndices.length;
        for (let k = 0; k < activeCount; k++) {
          const t = activeIndices[k]!;
          const bucket = Math.min(deltas.length - 1, Math.floor((k * deltas.length) / activeCount));
          const delta = deltas[bucket] ?? 0;
          slot.tokenAdvantages[t] = groupAdv + prmShapingWeight * (Number.isFinite(delta) ? delta : 0);
        }
      }
    } else {
      for (let t = 0; t < len; t++) {
        if (slot.lossMask[t] !== 0) {
          slot.tokenAdvantages[t] = groupAdv;
        }
      }
    }
  }

  return {
    meanReward,
    stdReward,
    skippedZeroVariance: false,
    advantages,
  };
}
