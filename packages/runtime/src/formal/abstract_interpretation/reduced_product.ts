// SPDX-License-Identifier: AGPL-3.0-or-later

import { Float64OctagonDBM, OCTAGON_INF, OCTAGON_INF_F64, OctagonDBM } from "../../analysis/octagon_dbm.js";
import { ArraySegmentState } from "./array_segment_domain.js";
import { CongruenceDomain, CongruenceEnv, CongruenceValue } from "./congruence_domain.js";
import type { AbstractDomain } from "./domain.js";
import { FloatErrorDomain, FloatErrorEnv, FloatErrorValue } from "./float_error_domain.js";
import { NumericalInterval as Interval, IntervalDomain, IntervalEnvironment } from "./interval_domain.js";
import { KnownBitsDomain, KnownBitsEnv, KnownBitsValue } from "./known_bits_domain.js";
import { MemoryStoreDomain, MemoryStoreState } from "./memory_store_domain.js";
import { TvpiDomain, TvpiState } from "./tvpi_domain.js";
import { TypestateDomain, TypestateState } from "./typestate_domain.js";

/**
 * State of the Reduced Product Domain combining:
 *   1. Machine-precision Numerical Intervals
 *   2. Relational Octagon Difference Bound Matrix (±x_i ± x_j ≤ c)
 *   3. Symbolic Array Segment Partitions
 *   4. Relational Two-Variables-Per-Inequality (TVPI) Planar Network (a*x + b*y ≤ c)
 *   5. Field-Sensitive Points-To, Nullability & Allocation Typestate (`MemoryStoreState`)
 *   6. Bitwise Known-Bits & Modular Congruence (`KnownBitsEnv`)
 *   7. Multi-Protocol Resource Typestate (`TypestateState`)
 *   8. Fluctuat-style Affine Real & Rounding-Error Bounds (`FloatErrorEnv`)
 *   9. Linear Congruence Lattice `aℤ + b` (`CongruenceEnv`)
 */
export class ReducedProductState {
  constructor(
    public readonly intervals: IntervalEnvironment,
    public readonly octagon: OctagonDBM | Float64OctagonDBM,
    public readonly varIndices: Map<string, number>,
    public readonly arraySegments: Map<string, ArraySegmentState> = new Map(),
    public readonly isBottomState: boolean = false,
    public readonly tvpi: TvpiState = TvpiState.top(),
    public readonly memory: MemoryStoreState = MemoryStoreState.top(),
    public readonly knownBits: KnownBitsEnv = KnownBitsEnv.top(),
    public readonly typestate: TypestateState = TypestateState.top(),
    public readonly floatErrors: FloatErrorEnv = FloatErrorEnv.top(),
    public readonly congruence: CongruenceEnv = CongruenceEnv.top(),
  ) {}

  static top(maxVars: number = 32): ReducedProductState {
    return new ReducedProductState(
      IntervalEnvironment.top(),
      new OctagonDBM(maxVars),
      new Map(),
      new Map(),
      false,
      TvpiState.top(),
      MemoryStoreState.top(),
      KnownBitsEnv.top(),
      TypestateState.top(),
      FloatErrorEnv.top(),
      CongruenceEnv.top(),
    );
  }

  static topContinuous(maxVars: number = 32): ReducedProductState {
    return new ReducedProductState(
      IntervalEnvironment.top(),
      new Float64OctagonDBM(maxVars),
      new Map(),
      new Map(),
      false,
      TvpiState.top(),
      MemoryStoreState.top(),
      KnownBitsEnv.top(),
      TypestateState.top(),
      FloatErrorEnv.top(),
      CongruenceEnv.top(),
    );
  }

  static bottom(maxVars: number = 32): ReducedProductState {
    const s = new ReducedProductState(
      IntervalEnvironment.bottom(),
      new OctagonDBM(maxVars),
      new Map(),
      new Map(),
      true,
      TvpiState.bottom(),
      MemoryStoreState.bottom(),
      KnownBitsEnv.bottom(),
      TypestateState.bottom(),
      FloatErrorEnv.bottom(),
      CongruenceEnv.bottom(),
    );
    return s;
  }

  isBottom(): boolean {
    return (
      this.isBottomState ||
      this.intervals.isBottomState ||
      this.octagon.hasNegativeCycle() ||
      this.tvpi.isBottomState ||
      this.memory.isBottom() ||
      this.knownBits.isBottomState ||
      this.typestate.isBottomState ||
      this.floatErrors.isBottomState ||
      this.congruence.isBottomState
    );
  }

  clone(): ReducedProductState {
    const newIndices = new Map(this.varIndices);
    const newArrays = new Map<string, ArraySegmentState>();
    for (const [k, v] of this.arraySegments) {
      newArrays.set(k, v.clone());
    }
    return new ReducedProductState(
      this.intervals.clone(),
      this.octagon.clone(),
      newIndices,
      newArrays,
      this.isBottomState,
      this.tvpi.clone(),
      this.memory.clone(),
      this.knownBits.clone(),
      this.typestate.clone(),
      this.floatErrors.clone(),
      this.congruence.clone(),
    );
  }

  getVarIndex(name: string): number {
    let idx = this.varIndices.get(name);
    if (idx === undefined) {
      idx = this.varIndices.size;
      if (idx < this.octagon.numVars) {
        this.varIndices.set(name, idx);
      }
    }
    return idx;
  }

  /**
   * Bidirectional reduction between Intervals and Octagon DBM.
   * Tightens intervals using relational DBM closure and vice-versa.
   */
  reduce(): ReducedProductState {
    if (this.isBottom()) {
      return ReducedProductState.bottom(this.octagon.numVars);
    }

    // 0. KnownBits -> Intervals pre-tightening (so Octagon & TVPI receive bitwise bounds too)
    let seededIntervals = this.intervals;
    for (const [name, kbVal] of this.knownBits.entries()) {
      if (kbVal.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
      if (!kbVal.isTop()) {
        const currIval = seededIntervals.get(name);
        const kbIval = kbVal.toNumericalInterval(currIval.low < 0);
        if (kbIval.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        if (Number.isFinite(kbIval.low) && Number.isFinite(kbIval.high)) {
          const met = currIval.meet(kbIval);
          if (met.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
          if (!met.equals(currIval)) seededIntervals = seededIntervals.set(name, met);
        }
      }
    }

    // 0b. Congruence -> Intervals pre-tightening (tightens [lo, hi] to aℤ + b)
    for (const [name, congVal] of this.congruence.entries()) {
      if (congVal.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
      if (!congVal.isTop()) {
        const currIval = seededIntervals.get(name);
        const tightened = congVal.tightenInterval(currIval.low, currIval.high);
        if (tightened.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        const nextIval = new Interval(
          tightened.low,
          tightened.high,
          currIval.canBeNaN,
          currIval.canBeInf && (!Number.isFinite(tightened.low) || !Number.isFinite(tightened.high)),
        );
        if (!nextIval.equals(currIval)) seededIntervals = seededIntervals.set(name, nextIval);
      }
    }

    // 0c. FloatError -> Intervals pre-tightening (syncs total bounds & NaN/Inf flags)
    const intervalKeys = new Set<string>(seededIntervals.keys());
    for (const [name, feVal] of this.floatErrors.entries()) {
      if (feVal.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
      if (!feVal.isTop()) {
        const hasExplicitIval = intervalKeys.has(name);
        const currIval = seededIntervals.get(name);
        if (feVal.hasFiniteRealRange()) {
          const fLo = feVal.floatLo;
          const fHi = feVal.floatHi;
          if (!hasExplicitIval) {
            const nextIval = new Interval(
              fLo,
              fHi,
              feVal.canBeNaN,
              feVal.canBeInf || !Number.isFinite(fLo) || !Number.isFinite(fHi),
            );
            seededIntervals = seededIntervals.set(name, nextIval);
            intervalKeys.add(name);
          } else {
            const lo = Math.max(currIval.low, fLo);
            const hi = Math.min(currIval.high, fHi);
            if (lo > hi) return ReducedProductState.bottom(this.octagon.numVars);
            const canBeNaN = currIval.canBeNaN || feVal.canBeNaN;
            const canBeInf = currIval.canBeInf || feVal.canBeInf || !Number.isFinite(lo) || !Number.isFinite(hi);
            const nextIval = new Interval(lo, hi, canBeNaN, canBeInf);
            if (!nextIval.equals(currIval)) seededIntervals = seededIntervals.set(name, nextIval);
          }
        } else {
          if (!feVal.canBeNaN && !feVal.canBeInf) {
            return ReducedProductState.bottom(this.octagon.numVars);
          }
          if (!hasExplicitIval) {
            seededIntervals = seededIntervals.set(
              name,
              new Interval(-Infinity, Infinity, feVal.canBeNaN, feVal.canBeInf),
            );
            intervalKeys.add(name);
          } else if (!(currIval.canBeNaN && feVal.canBeNaN) && !(currIval.canBeInf && feVal.canBeInf)) {
            return ReducedProductState.bottom(this.octagon.numVars);
          }
        }
      }
    }

    // 1. Intervals -> Octagon
    const isF64 = this.octagon instanceof Float64OctagonDBM;
    const infBound = isF64 ? OCTAGON_INF_F64 / 2 : OCTAGON_INF / 2;

    for (const [name, ival] of seededIntervals.entries()) {
      if (ival.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
      const idx = this.getVarIndex(name);
      if (idx < this.octagon.numVars) {
        let low: number;
        let high: number;
        if (isF64) {
          low = ival.low !== -Infinity && !isNaN(ival.low) ? ival.low : -infBound;
          high = ival.high !== Infinity && !isNaN(ival.high) ? ival.high : infBound;
        } else {
          low = ival.low !== -Infinity && !isNaN(ival.low) ? Math.floor(ival.low) : -infBound;
          high = ival.high !== Infinity && !isNaN(ival.high) ? Math.ceil(ival.high) : infBound;
        }
        this.octagon.setInterval(idx, low, high);
      }
    }

    // 2. Transitive closure in Octagon DBM
    this.octagon.close();

    if (this.octagon.hasNegativeCycle()) {
      return ReducedProductState.bottom(this.octagon.numVars);
    }

    // 3. Octagon -> Intervals tightening
    let tightenedEnv = seededIntervals;
    for (const [name, idx] of this.varIndices.entries()) {
      const dbmLow = this.octagon.getLowerBound(idx);
      const dbmHigh = this.octagon.getUpperBound(idx);

      const dbmIval = new Interval(
        dbmLow <= -infBound || dbmLow === -Infinity ? -Infinity : dbmLow,
        dbmHigh >= infBound || dbmHigh === Infinity ? Infinity : dbmHigh,
      );

      const curr = tightenedEnv.get(name);
      const meetIval = curr.meet(dbmIval);
      if (meetIval.isBottom()) {
        return ReducedProductState.bottom(this.octagon.numVars);
      }
      if (!meetIval.equals(curr)) {
        tightenedEnv = tightenedEnv.set(name, meetIval);
      }
    }

    // 4. Bidirectional Intervals <-> TVPI reduction
    if (this.tvpi.pairs.size > 0) {
      for (const [pairKey, poly] of this.tvpi.pairs.entries()) {
        const [u, v] = pairKey.split("|");
        if (!u || !v) continue;
        const uIval = tightenedEnv.get(u);
        const vIval = tightenedEnv.get(v);
        if (uIval.isBottom() || vIval.isBottom()) {
          return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(uIval.high)) {
          if (!poly.addConstraint(1, 0, uIval.high)) return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(uIval.low)) {
          if (!poly.addConstraint(-1, 0, -uIval.low)) return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(vIval.high)) {
          if (!poly.addConstraint(0, 1, vIval.high)) return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(vIval.low)) {
          if (!poly.addConstraint(0, -1, -vIval.low)) return ReducedProductState.bottom(this.octagon.numVars);
        }
      }

      if (!this.tvpi.close()) {
        return ReducedProductState.bottom(this.octagon.numVars);
      }

      for (const [pairKey, poly] of this.tvpi.pairs.entries()) {
        const [u, v] = pairKey.split("|");
        if (!u || !v) continue;
        const uHigh = poly.support(1, 0);
        const uLow = -poly.support(-1, 0);
        if (uLow > uHigh + 1e-7) {
          return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(uLow) || Number.isFinite(uHigh)) {
          const currU = tightenedEnv.get(u);
          const meetU = currU.meet(new Interval(uLow, uHigh));
          if (meetU.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
          if (!meetU.equals(currU)) tightenedEnv = tightenedEnv.set(u, meetU);
        }

        const vHigh = poly.support(0, 1);
        const vLow = -poly.support(0, -1);
        if (vLow > vHigh + 1e-7) {
          return ReducedProductState.bottom(this.octagon.numVars);
        }
        if (Number.isFinite(vLow) || Number.isFinite(vHigh)) {
          const currV = tightenedEnv.get(v);
          const meetV = currV.meet(new Interval(vLow, vHigh));
          if (meetV.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
          if (!meetV.equals(currV)) tightenedEnv = tightenedEnv.set(v, meetV);
        }
      }
    }

    // 4. Intervals -> KnownBits tightening (skip for continuous Float64 octagons / fractional bounds)
    let tightenedKnownBits = this.knownBits;
    if (!isF64) {
      for (const [name, ival] of tightenedEnv.entries()) {
        if (Number.isFinite(ival.low) && Number.isFinite(ival.high) && Math.ceil(ival.low) <= Math.floor(ival.high)) {
          const curKb = tightenedKnownBits.get(name);
          const refinedKb = curKb.meetWithInterval(ival, ival.low < 0);
          if (refinedKb.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
          if (!refinedKb.equals(curKb)) tightenedKnownBits = tightenedKnownBits.set(name, refinedKb);
        }
      }
    }

    // 5. Bidirectional Intervals <-> Congruence tightening after Octagon/TVPI closure
    let tightenedCongruence = this.congruence;
    for (const [name, ival] of tightenedEnv.entries()) {
      if (ival.isConstant() && Number.isSafeInteger(ival.low) && (!isF64 || tightenedCongruence.has(name))) {
        const curCong = tightenedCongruence.get(name);
        const refinedCong = curCong.meet(CongruenceValue.const(ival.low));
        if (refinedCong.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        if (!refinedCong.equals(curCong)) tightenedCongruence = tightenedCongruence.set(name, refinedCong);
      }
    }
    for (const [name, cong] of tightenedCongruence.entries()) {
      if (!cong.isTop()) {
        const currIval = tightenedEnv.get(name);
        const reTightened = cong.tightenInterval(currIval.low, currIval.high);
        if (reTightened.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        const nextIval = new Interval(
          reTightened.low,
          reTightened.high,
          currIval.canBeNaN,
          currIval.canBeInf && (!Number.isFinite(reTightened.low) || !Number.isFinite(reTightened.high)),
        );
        if (!nextIval.equals(currIval)) tightenedEnv = tightenedEnv.set(name, nextIval);
      }
    }

    // 6. Intervals -> FloatError tightening (syncs real/total bounds & NaN/Inf flags)
    let tightenedFloatErrors = this.floatErrors;
    for (const [name, ival] of tightenedEnv.entries()) {
      if (tightenedFloatErrors.has(name)) {
        const curFe = tightenedFloatErrors.get(name);
        const refinedFe = curFe.meetWithInterval(ival);
        if (refinedFe.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        if (!refinedFe.equals(curFe)) tightenedFloatErrors = tightenedFloatErrors.set(name, refinedFe);
        if (refinedFe.canBeNaN !== ival.canBeNaN || refinedFe.canBeInf !== ival.canBeInf) {
          tightenedEnv = tightenedEnv.set(
            name,
            new Interval(ival.low, ival.high, ival.canBeNaN || refinedFe.canBeNaN, ival.canBeInf || refinedFe.canBeInf),
          );
        }
      } else if (ival.canBeNaN) {
        const feFromIval = FloatErrorValue.top(tightenedFloatErrors.defaultPrecision).meetWithInterval(ival);
        if (feFromIval.isBottom()) return ReducedProductState.bottom(this.octagon.numVars);
        tightenedFloatErrors = tightenedFloatErrors.set(name, feFromIval);
      }
    }

    return new ReducedProductState(
      tightenedEnv,
      this.octagon,
      this.varIndices,
      this.arraySegments,
      false,
      this.tvpi,
      this.memory,
      tightenedKnownBits,
      this.typestate,
      tightenedFloatErrors,
      tightenedCongruence,
    );
  }
}

/**
 * Formal AbstractDomain instance for ReducedProductState.
 */
export class ReducedProductDomain implements AbstractDomain<ReducedProductState> {
  readonly name = "ReducedProductDomain";
  private intervalDomain = new IntervalDomain();
  private tvpiDomain = new TvpiDomain();
  private memoryDomain = new MemoryStoreDomain();
  private knownBitsDomain = new KnownBitsDomain();
  private typestateDomain = new TypestateDomain();
  private floatErrorDomain = new FloatErrorDomain();
  private congruenceDomain = new CongruenceDomain();

  constructor(private maxVars: number = 64) {}

  top(): ReducedProductState {
    return ReducedProductState.top(this.maxVars);
  }

  bottom(): ReducedProductState {
    return ReducedProductState.bottom(this.maxVars);
  }

  isBottom(state: ReducedProductState): boolean {
    return state.isBottom();
  }

  isTop(state: ReducedProductState): boolean {
    if (state.isBottom()) return false;
    return (
      this.intervalDomain.isTop(state.intervals) &&
      this.tvpiDomain.isTop(state.tvpi) &&
      this.memoryDomain.isTop(state.memory) &&
      this.knownBitsDomain.isTop(state.knownBits) &&
      this.typestateDomain.isTop(state.typestate) &&
      this.floatErrorDomain.isTop(state.floatErrors) &&
      this.congruenceDomain.isTop(state.congruence)
    );
  }

  /**
   * Aligns two ReducedProductState octagons into a single shared variable-index space
   * so that matrix-level join/meet/widen/narrow/isLeq never merge unrelated variables
   * when branches allocate variables in different orders.
   */
  private alignOctagons(
    a: ReducedProductState,
    b: ReducedProductState,
  ):
    | { isF64: true; octA: Float64OctagonDBM; octB: Float64OctagonDBM; mergedIndices: Map<string, number> }
    | { isF64: false; octA: OctagonDBM; octB: OctagonDBM; mergedIndices: Map<string, number> } {
    const mergedIndices = new Map<string, number>();
    let nextIdx = 0;
    for (const k of a.varIndices.keys()) {
      mergedIndices.set(k, nextIdx++);
    }
    for (const k of b.varIndices.keys()) {
      if (!mergedIndices.has(k)) mergedIndices.set(k, nextIdx++);
    }

    const useF64 = a.octagon instanceof Float64OctagonDBM || b.octagon instanceof Float64OctagonDBM;
    const totalVars = Math.max(this.maxVars, nextIdx);

    const copyBounds = <T extends OctagonDBM | Float64OctagonDBM>(src: ReducedProductState, dst: T): T => {
      const srcInf = src.octagon instanceof Float64OctagonDBM ? OCTAGON_INF_F64 : OCTAGON_INF;
      const entries = Array.from(src.varIndices.entries());
      for (const [varI, oldI] of entries) {
        const newI = mergedIndices.get(varI)!;
        for (const [varJ, oldJ] of entries) {
          const newJ = mergedIndices.get(varJ)!;
          for (let si = 0; si < 2; si++) {
            for (let sj = 0; sj < 2; sj++) {
              const val = src.octagon.getBound(oldI * 2 + si, oldJ * 2 + sj);
              if (val < srcInf) {
                dst.setBound(newI * 2 + si, newJ * 2 + sj, val);
              }
            }
          }
        }
      }
      return dst;
    };

    if (useF64) {
      return {
        isF64: true,
        octA: copyBounds(a, new Float64OctagonDBM(totalVars)),
        octB: copyBounds(b, new Float64OctagonDBM(totalVars)),
        mergedIndices,
      };
    }
    return {
      isF64: false,
      octA: copyBounds(a, new OctagonDBM(totalVars)),
      octB: copyBounds(b, new OctagonDBM(totalVars)),
      mergedIndices,
    };
  }

  isLeq(a: ReducedProductState, b: ReducedProductState): boolean {
    if (a.isBottom()) return true;
    if (b.isBottom()) return false;
    const aligned = this.alignOctagons(a, b);
    const octLeq = aligned.isF64 ? aligned.octA.isLeq(aligned.octB) : aligned.octA.isLeq(aligned.octB);
    return (
      this.intervalDomain.isLeq(a.intervals, b.intervals) &&
      octLeq &&
      this.tvpiDomain.isLeq(a.tvpi, b.tvpi) &&
      this.memoryDomain.isLeq(a.memory, b.memory) &&
      this.knownBitsDomain.isLeq(a.knownBits, b.knownBits) &&
      this.typestateDomain.isLeq(a.typestate, b.typestate) &&
      this.floatErrorDomain.isLeq(a.floatErrors, b.floatErrors) &&
      this.congruenceDomain.isLeq(a.congruence, b.congruence)
    );
  }

  join(a: ReducedProductState, b: ReducedProductState): ReducedProductState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();

    const joinedIntervals = this.intervalDomain.join(a.intervals, b.intervals);
    const aligned = this.alignOctagons(a, b);
    const joinedOctagon = aligned.isF64 ? aligned.octA.join(aligned.octB) : aligned.octA.join(aligned.octB);
    const joinedTvpi = this.tvpiDomain.join(a.tvpi, b.tvpi);
    const joinedMemory = this.memoryDomain.join(a.memory, b.memory);
    const joinedKnownBits = this.knownBitsDomain.join(a.knownBits, b.knownBits);
    const joinedTypestate = this.typestateDomain.join(a.typestate, b.typestate);
    const joinedFloatErrors = this.floatErrorDomain.join(a.floatErrors, b.floatErrors);
    const joinedCongruence = this.congruenceDomain.join(a.congruence, b.congruence);

    // Merge array segment states
    const joinedArrays = new Map<string, ArraySegmentState>();
    const allArrayKeys = new Set([...a.arraySegments.keys(), ...b.arraySegments.keys()]);
    for (const k of allArrayKeys) {
      const aArr = a.arraySegments.get(k) ?? ArraySegmentState.top();
      const bArr = b.arraySegments.get(k) ?? ArraySegmentState.top();
      joinedArrays.set(k, aArr.join(bArr));
    }

    const res = new ReducedProductState(
      joinedIntervals,
      joinedOctagon,
      aligned.mergedIndices,
      joinedArrays,
      false,
      joinedTvpi,
      joinedMemory,
      joinedKnownBits,
      joinedTypestate,
      joinedFloatErrors,
      joinedCongruence,
    );
    return res.reduce();
  }

  meet(a: ReducedProductState, b: ReducedProductState): ReducedProductState {
    if (a.isBottom() || b.isBottom()) return this.bottom();

    const meetIntervals = this.intervalDomain.meet(a.intervals, b.intervals);
    if (this.intervalDomain.isBottom(meetIntervals)) return this.bottom();

    const aligned = this.alignOctagons(a, b);
    const meetOctagon = aligned.isF64 ? aligned.octA.meet(aligned.octB) : aligned.octA.meet(aligned.octB);
    if (meetOctagon.hasNegativeCycle()) return this.bottom();

    const meetTvpi = this.tvpiDomain.meet(a.tvpi, b.tvpi);
    if (this.tvpiDomain.isBottom(meetTvpi)) return this.bottom();

    const meetMemory = this.memoryDomain.meet(a.memory, b.memory);
    if (this.memoryDomain.isBottom(meetMemory)) return this.bottom();

    const meetKnownBits = this.knownBitsDomain.meet(a.knownBits, b.knownBits);
    if (this.knownBitsDomain.isBottom(meetKnownBits)) return this.bottom();

    const meetTypestate = this.typestateDomain.meet(a.typestate, b.typestate);
    if (this.typestateDomain.isBottom(meetTypestate)) return this.bottom();

    const meetFloatErrors = this.floatErrorDomain.meet(a.floatErrors, b.floatErrors);
    if (this.floatErrorDomain.isBottom(meetFloatErrors)) return this.bottom();

    const meetCongruence = this.congruenceDomain.meet(a.congruence, b.congruence);
    if (this.congruenceDomain.isBottom(meetCongruence)) return this.bottom();

    const meetArrays = new Map<string, ArraySegmentState>();
    const allArrayKeys = new Set([...a.arraySegments.keys(), ...b.arraySegments.keys()]);
    for (const k of allArrayKeys) {
      const aArr = a.arraySegments.get(k) ?? ArraySegmentState.top();
      const bArr = b.arraySegments.get(k) ?? ArraySegmentState.top();
      const m = aArr.meet(bArr);
      if (m.isBottom()) return this.bottom();
      meetArrays.set(k, m);
    }

    const res = new ReducedProductState(
      meetIntervals,
      meetOctagon,
      aligned.mergedIndices,
      meetArrays,
      false,
      meetTvpi,
      meetMemory,
      meetKnownBits,
      meetTypestate,
      meetFloatErrors,
      meetCongruence,
    );
    return res.reduce();
  }

  widen(a: ReducedProductState, b: ReducedProductState, thresholds?: number[]): ReducedProductState {
    if (a.isBottom()) return b.clone();
    if (b.isBottom()) return a.clone();

    const widenedIntervals = this.intervalDomain.widen(a.intervals, b.intervals, thresholds);
    const aligned = this.alignOctagons(a, b);
    const widenedOctagon = aligned.isF64
      ? aligned.octA.widenWithThresholds(aligned.octB, thresholds)
      : aligned.octA.widenWithThresholds(aligned.octB, thresholds);
    const widenedTvpi = this.tvpiDomain.widen(a.tvpi, b.tvpi, thresholds);
    const widenedMemory = this.memoryDomain.widen(a.memory, b.memory, thresholds);
    let widenedKnownBits = this.knownBitsDomain.widen(a.knownBits, b.knownBits, thresholds);
    for (const name of widenedKnownBits.keys()) {
      const wIval = widenedIntervals.get(name);
      const bIval = b.intervals.get(name);
      if (wIval.high > bIval.high || wIval.low < bIval.low) {
        const joinedKb = widenedKnownBits.get(name);
        if (!joinedKb.isTop() && !joinedKb.isBottom()) {
          const kbIval = joinedKb.toNumericalInterval(wIval.low < 0);
          if (kbIval.high < wIval.high || kbIval.low > wIval.low) {
            const mask = (1n << BigInt(joinedKb.width)) - 1n;
            const aKb = a.knownBits.get(name);
            const diffMask = ((aKb.knownZero ^ joinedKb.knownZero) | (aKb.knownOne ^ joinedKb.knownOne)) & mask;
            const lowMask = diffMask !== 0n ? (diffMask & -diffMask) - 1n : 0n;
            widenedKnownBits = widenedKnownBits.set(
              name,
              KnownBitsValue.fromBits(
                joinedKb.knownZero & lowMask,
                joinedKb.knownOne & lowMask,
                joinedKb.width,
                joinedKb.congruence,
              ),
            );
          }
        }
      }
    }
    const widenedTypestate = this.typestateDomain.widen(a.typestate, b.typestate, thresholds);
    const widenedFloatErrors = this.floatErrorDomain.widen(a.floatErrors, b.floatErrors, thresholds);
    const widenedCongruence = this.congruenceDomain.widen(a.congruence, b.congruence, thresholds);

    const widenedArrays = new Map<string, ArraySegmentState>();
    const allArrayKeys = new Set([...a.arraySegments.keys(), ...b.arraySegments.keys()]);
    for (const k of allArrayKeys) {
      const aArr = a.arraySegments.get(k) ?? ArraySegmentState.top();
      const bArr = b.arraySegments.get(k) ?? ArraySegmentState.top();
      widenedArrays.set(k, aArr.widen(bArr, thresholds));
    }

    return new ReducedProductState(
      widenedIntervals,
      widenedOctagon,
      aligned.mergedIndices,
      widenedArrays,
      false,
      widenedTvpi,
      widenedMemory,
      widenedKnownBits,
      widenedTypestate,
      widenedFloatErrors,
      widenedCongruence,
    );
  }

  narrow(a: ReducedProductState, b: ReducedProductState): ReducedProductState {
    if (a.isBottom() || b.isBottom()) return this.bottom();

    const narrowedIntervals = this.intervalDomain.narrow(a.intervals, b.intervals);
    const aligned = this.alignOctagons(a, b);
    const narrowedOctagon = aligned.isF64 ? aligned.octA.narrow(aligned.octB) : aligned.octA.narrow(aligned.octB);
    const narrowedTvpi = this.tvpiDomain.narrow(a.tvpi, b.tvpi);
    const narrowedMemory = this.memoryDomain.narrow(a.memory, b.memory);
    const narrowedKnownBits = this.knownBitsDomain.narrow(a.knownBits, b.knownBits);
    const narrowedTypestate = this.typestateDomain.narrow(a.typestate, b.typestate);
    const narrowedFloatErrors = this.floatErrorDomain.narrow(a.floatErrors, b.floatErrors);
    const narrowedCongruence = this.congruenceDomain.narrow(a.congruence, b.congruence);

    return new ReducedProductState(
      narrowedIntervals,
      narrowedOctagon,
      aligned.mergedIndices,
      new Map(a.arraySegments),
      false,
      narrowedTvpi,
      narrowedMemory,
      narrowedKnownBits,
      narrowedTypestate,
      narrowedFloatErrors,
      narrowedCongruence,
    ).reduce();
  }

  clone(state: ReducedProductState): ReducedProductState {
    return state.clone();
  }

  equals(a: ReducedProductState, b: ReducedProductState): boolean {
    if (a.isBottom() && b.isBottom()) return true;
    if (a.isBottom() !== b.isBottom()) return false;
    if (!this.intervalDomain.equals(a.intervals, b.intervals)) return false;
    if (!this.tvpiDomain.equals(a.tvpi, b.tvpi)) return false;
    if (!this.memoryDomain.equals(a.memory, b.memory)) return false;
    if (!this.knownBitsDomain.equals(a.knownBits, b.knownBits)) return false;
    if (!this.typestateDomain.equals(a.typestate, b.typestate)) return false;
    if (!this.floatErrorDomain.equals(a.floatErrors, b.floatErrors)) return false;
    if (!this.congruenceDomain.equals(a.congruence, b.congruence)) return false;
    const aligned = this.alignOctagons(a, b);
    const octEq = aligned.isF64
      ? aligned.octA.isLeq(aligned.octB) && aligned.octB.isLeq(aligned.octA)
      : aligned.octA.isLeq(aligned.octB) && aligned.octB.isLeq(aligned.octA);
    if (!octEq) return false;
    return true;
  }
}
