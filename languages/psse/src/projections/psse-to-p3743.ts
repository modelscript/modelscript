// SPDX-License-Identifier: AGPL-3.0-or-later

import type { P3743BoundaryEquivalent } from "@modelscript/exchange";
import { calculateShortCircuit } from "../solver/ac-powerflow.js";
import type { PsseCase } from "../types.js";

function computeSeqR0OverX0(psseCase: PsseCase, busNumber: number): number | undefined {
  const seq = psseCase.seq;
  if (!seq) return undefined;
  let sumR0 = 0;
  let sumX0 = 0;
  for (const g of seq.generators) {
    if (g.i === busNumber && g.zx0 > 0) {
      sumR0 += Math.max(0, g.zr0);
      sumX0 += g.zx0;
    }
  }
  for (const br of seq.branches) {
    if ((br.i === busNumber || Math.abs(br.j) === busNumber) && br.x0 > 0) {
      sumR0 += Math.max(0, br.r0);
      sumX0 += br.x0;
    }
  }
  for (const tf of seq.transformers) {
    if ((tf.i === busNumber || tf.j === busNumber || tf.k === busNumber) && tf.x01 > 0) {
      sumR0 += Math.max(0, tf.r01);
      sumX0 += tf.x01;
    }
  }
  if (sumX0 > 0) return sumR0 / sumX0;
  // Network-wide fallback when busNumber has no local zero-sequence branch/gen entry
  for (const br of seq.branches) {
    if (br.x0 > 0) {
      sumR0 += Math.max(0, br.r0);
      sumX0 += br.x0;
    }
  }
  return sumX0 > 0 ? sumR0 / sumX0 : undefined;
}

/**
 * Computes IEEE P3743 short-circuit boundary equivalents (`P3743BoundaryEquivalent`)
 * for selected (or all) buses in a PSS/E `.raw` + `.seq` case.
 */
export function psseToP3743Boundaries(psseCase: PsseCase, busNumbers?: number[]): P3743BoundaryEquivalent[] {
  const sc = calculateShortCircuit(psseCase, { seq: psseCase.seq });
  const filter = busNumbers ? new Set(busNumbers) : undefined;
  const sbase = sc.sbaseMva > 0 ? sc.sbaseMva : 100.0;

  return sc.buses
    .filter((b) => !filter || filter.has(b.busNumber))
    .map((b) => {
      const zBaseOhm = (b.baseKv * b.baseKv) / sbase;
      const r1Ohm = b.theveninR1Pu * zBaseOhm;
      const x1Ohm = b.theveninX1Pu * zBaseOhm;
      const x0Ohm = b.theveninX0Pu * zBaseOhm;
      const seqRatio = computeSeqR0OverX0(psseCase, b.busNumber);
      const r0Ohm = seqRatio !== undefined ? x0Ohm * seqRatio : b.xrRatio > 0 ? x0Ohm / b.xrRatio : r1Ohm;
      return {
        busId: String(b.busNumber),
        shortCircuitMva: b.sk3PhaseMva,
        xOverRRatio: b.xrRatio,
        z1Ohm: { r: r1Ohm, x: x1Ohm },
        z0Ohm: { r: r0Ohm, x: x0Ohm },
        sourceTool: "psse-seq",
      };
    });
}
