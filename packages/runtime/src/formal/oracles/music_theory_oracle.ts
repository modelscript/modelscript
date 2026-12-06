// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Music Theory & Counterpoint Oracle (MEI / MusicXML Verification).
 *
 * Verifies exact rhythmic and contrapuntal well-formedness:
 *   1. Exact BigInt rational measure-duration accounting (`sum(noteNum / noteDen) === timeSigNum / timeSigDen`).
 *   2. Forbidden parallel perfect fifths and parallel octaves/unisons in two-voice motion.
 */

import type { ConflictClause, SharedEquality, TheoryLiteral, TheoryOracle } from "../theory_coordinator.js";
import { hasSharedEqualityWithLiteral, retainSharedEqualitiesWithoutLiteral } from "./retraction_utils.js";
import { UndoTrail } from "./undo_trail.js";

interface MeasureDurationConstraint {
  measureId: string;
  timeSigNum: number;
  timeSigDen: number;
  noteDurations: Array<[number, number]>;
  literalId: number;
}

interface VoiceStepConstraint {
  measureId: string;
  voiceA: string;
  voiceB: string;
  prevPitchA: number;
  prevPitchB: number;
  currPitchA: number;
  currPitchB: number;
  literalId: number;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export class MusicTheoryOracle implements TheoryOracle {
  public readonly name = "MusicTheoryOracle";
  public readonly domain = "constraint" as const;

  private measureDurations: MeasureDurationConstraint[] = [];
  private voiceSteps: VoiceStepConstraint[] = [];

  private aliases = new Map<string, string>();
  private sharedEqualities: SharedEquality[] = [];
  private assertedLiterals = new Map<number, TheoryLiteral>();
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public reset(): void {
    this.measureDurations = [];
    this.voiceSteps = [];
    this.aliases.clear();
    this.sharedEqualities = [];
    this.assertedLiterals.clear();
    this.trail.reset();
  }

  public hasActiveState(): boolean {
    return this.measureDurations.length > 0 || this.voiceSteps.length > 0 || this.aliases.size > 0;
  }

  public hasAssertions(): boolean {
    return this.assertedLiterals.size > 0;
  }

  public pushLevel(): void {
    this.trail.pushLevel();
  }

  public popLevel(): void {
    this.trail.popLevel();
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;

    switch (predicate) {
      case "measureDuration": {
        const [measureId, timeSigNum, timeSigDen, noteDurations] = args as [
          string,
          number,
          number,
          Array<[number, number]>,
        ];
        this.trail.arrayPush(this.measureDurations, {
          measureId,
          timeSigNum,
          timeSigDen,
          noteDurations: noteDurations.map(([n, d]) => [n, d]),
          literalId: lit.id,
        });
        break;
      }
      case "voiceStep": {
        const [measureId, voiceA, voiceB, prevPitchA, prevPitchB, currPitchA, currPitchB] = args as [
          string,
          string,
          string,
          number,
          number,
          number,
          number,
        ];
        this.trail.arrayPush(this.voiceSteps, {
          measureId,
          voiceA,
          voiceB,
          prevPitchA,
          prevPitchB,
          currPitchA,
          currPitchB,
          literalId: lit.id,
        });
        break;
      }
    }

    return true;
  }

  public retractLiteral(litId: number): void {
    const hasShared = hasSharedEqualityWithLiteral(this.sharedEqualities, litId);
    if (!this.assertedLiterals.has(litId) && !hasShared) return;

    this.assertedLiterals.delete(litId);
    const savedDepth = this.trail.depth;
    const remaining = Array.from(this.assertedLiterals.values());
    const remainingSharedEqs = retainSharedEqualitiesWithoutLiteral(this.sharedEqualities, litId);

    this.reset();
    for (const lit of remaining) {
      this.assertLiteral(lit);
    }
    for (const eq of remainingSharedEqs) {
      this.onSharedEquality(eq);
    }
    for (let i = 0; i < savedDepth; i++) {
      this.trail.pushLevel();
    }
  }

  private collectLiterals(ids: Iterable<number>): TheoryLiteral[] {
    const seen = new Set<number>();
    const out: TheoryLiteral[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const lit = this.assertedLiterals.get(id);
      if (lit) out.push(lit);
    }
    return out;
  }

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    // 1. Exact rational duration accounting for each measure
    for (const m of this.measureDurations) {
      if (
        !Number.isInteger(m.timeSigNum) ||
        !Number.isInteger(m.timeSigDen) ||
        m.timeSigNum <= 0 ||
        m.timeSigDen <= 0
      ) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([m.literalId]),
            explanation: `Invalid Time Signature (${m.timeSigNum}/${m.timeSigDen}) in measure '${m.measureId}'.`,
            culpritEntities: [m.measureId],
            theoryName: this.name,
          },
        };
      }

      let sumNum = 0n;
      let sumDen = 1n;

      for (const [n, d] of m.noteDurations) {
        if (!Number.isInteger(n) || !Number.isInteger(d) || n < 0 || d <= 0) {
          return {
            isSat: false,
            conflict: {
              literals: this.collectLiterals([m.literalId]),
              explanation: `Invalid note duration (${n}/${d}) in measure '${m.measureId}'.`,
              culpritEntities: [m.measureId],
              theoryName: this.name,
            },
          };
        }

        const bn = BigInt(n);
        const bd = BigInt(d);
        const nextNum = sumNum * bd + bn * sumDen;
        const nextDen = sumDen * bd;
        const g = gcdBigInt(nextNum, nextDen);
        sumNum = nextNum / g;
        sumDen = nextDen / g;
      }

      const targetNum = BigInt(m.timeSigNum);
      const targetDen = BigInt(m.timeSigDen);
      const tg = gcdBigInt(targetNum, targetDen);
      const normTargetNum = targetNum / tg;
      const normTargetDen = targetDen / tg;

      if (sumNum * normTargetDen !== normTargetNum * sumDen) {
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([m.literalId]),
            explanation: `Measure Duration Mismatch in '${m.measureId}': sum of note durations (${sumNum}/${sumDen}) does not match time signature ${m.timeSigNum}/${m.timeSigDen}.`,
            culpritEntities: [m.measureId],
            theoryName: this.name,
          },
        };
      }
    }

    // 2. Forbidden parallel fifths and parallel octaves/unisons
    for (const s of this.voiceSteps) {
      const prevInterval = Math.abs(s.prevPitchA - s.prevPitchB) % 12;
      const currInterval = Math.abs(s.currPitchA - s.currPitchB) % 12;
      const deltaA = s.currPitchA - s.prevPitchA;
      const deltaB = s.currPitchB - s.prevPitchB;

      const isParallelMotion = deltaA !== 0 && deltaA * deltaB > 0;
      const isParallelFifth = prevInterval === 7 && currInterval === 7;
      const isParallelOctave = prevInterval === 0 && currInterval === 0;

      if (isParallelMotion && (isParallelFifth || isParallelOctave)) {
        const kind = isParallelFifth ? "parallel fifths" : "parallel octaves";
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals([s.literalId]),
            explanation: `Counterpoint Violation in '${s.measureId}': forbidden ${kind} between voices '${s.voiceA}' (${s.prevPitchA} -> ${s.currPitchA}) and '${s.voiceB}' (${s.prevPitchB} -> ${s.currPitchB}).`,
            culpritEntities: [s.measureId, s.voiceA, s.voiceB],
            theoryName: this.name,
          },
        };
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    return [];
  }

  public onSharedEquality(eq: SharedEquality): void {
    if (!eq.varA || !eq.varB) return;
    this.trail.arrayPush(this.sharedEqualities, eq);
    if (eq.varA !== eq.varB) {
      this.trail.mapSet(this.aliases, eq.varA, eq.varB);
    }
  }
}
