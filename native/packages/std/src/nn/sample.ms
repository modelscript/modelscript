// SPDX-License-Identifier: AGPL-3.0-or-later
// Autoregressive LLM token sampling: Greedy, Temperature, Top-K, and Top-P (Nucleus).
// Reuses `Rng` (Xoshiro256**) from `@modelscript/std/math/random` and `expF32`.

import { Rng } from "../math/random";
import { expF32 } from "./activations";

export function sampleGreedyF32(logits: f32*, vocabSize: i32): i32 {
  if (vocabSize <= 0) return -1;
  unsafe {
    let bestI: i32 = 0;
    let bestV: f32 = logits[0];
    for (let i: i32 = 1; i < vocabSize; i += 1) {
      if (logits[i] > bestV) {
        bestV = logits[i];
        bestI = i;
      }
    }
    return bestI;
  }
}

// Top-K + Top-P (Nucleus) temperature sampling.
// `scratchIdx` (vocabSize i32s) and `scratchProb` (vocabSize f32s) are caller-provided.
export function sampleTopKTopPF32(
  rng: Rng,
  logits: f32*,
  vocabSize: i32,
  topK: i32,
  topP: f32,
  temp: f32,
  scratchIdx: i32*,
  scratchProb: f32*
): i32 {
  if (vocabSize <= 0) return -1;
  if (temp <= 0.0f32 || topK == 1) return sampleGreedyF32(logits, vocabSize);

  let invT: f32 = 1.0f32 / temp;
  unsafe {
    let maxL: f32 = logits[0];
    for (let i: i32 = 1; i < vocabSize; i += 1) {
      if (logits[i] > maxL) maxL = logits[i];
    }

    let k: i32 = topK if (topK > 0 && topK < vocabSize) else vocabSize;
    // Partial selection sort for top-k highest logits
    for (let i: i32 = 0; i < vocabSize; i += 1) scratchIdx[i] = i;
    for (let i: i32 = 0; i < k; i += 1) {
      let best: i32 = i;
      let bestV: f32 = logits[scratchIdx[i]];
      for (let j: i32 = i + 1; j < vocabSize; j += 1) {
        let cand: f32 = logits[scratchIdx[j]];
        if (cand > bestV) {
          bestV = cand;
          best = j;
        }
      }
      if (best != i) {
        let tmp: i32 = scratchIdx[i];
        scratchIdx[i] = scratchIdx[best];
        scratchIdx[best] = tmp;
      }
    }

    let sumP: f32 = 0.0f32;
    for (let i: i32 = 0; i < k; i += 1) {
      let p: f32 = expF32((logits[scratchIdx[i]] - maxL) * invT);
      scratchProb[i] = p;
      sumP = sumP + p;
    }
    let invSum: f32 = 1.0f32 / sumP;
    for (let i: i32 = 0; i < k; i += 1) scratchProb[i] = scratchProb[i] * invSum;

    // Nucleus (Top-P) cutoff
    let activeK: i32 = k;
    let cumP: f32 = 0.0f32;
    if (topP > 0.0f32 && topP < 1.0f32) {
      for (let i: i32 = 0; i < k; i += 1) {
        cumP = cumP + scratchProb[i];
        if (cumP >= topP) {
          activeK = i + 1;
          break;
        }
      }
    } else {
      cumP = 1.0f32;
    }

    let r: f32 = (rng.nextF64() as f32) * cumP;
    let acc: f32 = 0.0f32;
    for (let i: i32 = 0; i < activeK; i += 1) {
      acc = acc + scratchProb[i];
      if (r <= acc) return scratchIdx[i];
    }
    return scratchIdx[activeK - 1];
  }
}
