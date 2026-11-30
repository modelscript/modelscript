// SPDX-License-Identifier: AGPL-3.0-or-later

import { arena_alloc, scratchPush, scratchPop } from "./arena";
import { rng_next_f32 } from "./shard_packer";

// Token sampling over logits: repetition penalty, temperature, greedy argmax, top-k, min-p, top-p.

function quicksortDescByProb(orderPtr: usize, probsPtr: usize, lo: i32, hi: i32): void {
  if (lo >= hi) return;
  let i: i32 = lo;
  let j: i32 = hi;
  const midIdx: i32 = load<i32>(orderPtr + ((((lo + hi) >> 1) as usize) << 2));
  const pivot: f32 = load<f32>(probsPtr + ((midIdx as usize) << 2));

  while (i <= j) {
    while (load<f32>(probsPtr + ((load<i32>(orderPtr + ((i as usize) << 2)) as usize) << 2)) > pivot) {
      i++;
    }
    while (load<f32>(probsPtr + ((load<i32>(orderPtr + ((j as usize) << 2)) as usize) << 2)) < pivot) {
      j--;
    }
    if (i <= j) {
      const tmp: i32 = load<i32>(orderPtr + ((i as usize) << 2));
      store<i32>(orderPtr + ((i as usize) << 2), load<i32>(orderPtr + ((j as usize) << 2)));
      store<i32>(orderPtr + ((j as usize) << 2), tmp);
      i++;
      j--;
    }
  }
  if (lo < j) quicksortDescByProb(orderPtr, probsPtr, lo, j);
  if (i < hi) quicksortDescByProb(orderPtr, probsPtr, i, hi);
}

export function sample_logits(
  logitsPtr: usize,
  vocabSize: i32,
  temperature: f32,
  topK: i32,
  topP: f32,
  minP: f32,
  repPenalty: f32,
  prevTokensPtr: usize,
  prevCount: i32
): i32 {
  if (vocabSize <= 0) return 0;

  scratchPush();
  const scoresPtr: usize = arena_alloc((vocabSize as usize) << 2, 4);
  const probsPtr: usize = arena_alloc((vocabSize as usize) << 2, 4);
  const orderPtr: usize = arena_alloc((vocabSize as usize) << 2, 4);
  const seenPtr: usize = arena_alloc(vocabSize as usize, 1);

  if (scoresPtr == 0 || probsPtr == 0 || orderPtr == 0 || seenPtr == 0) {
    scratchPop();
    return 0;
  }

  memory.copy(scoresPtr, logitsPtr, (vocabSize as usize) << 2);

  // Repetition penalty over unique previous tokens
  if (repPenalty > 0.0 && repPenalty != 1.0 && prevTokensPtr != 0 && prevCount > 0) {
    memory.fill(seenPtr, 0, vocabSize as usize);
    for (let i: i32 = 0; i < prevCount; i++) {
      const tok: i32 = load<i32>(prevTokensPtr + ((i as usize) << 2));
      if (tok >= 0 && tok < vocabSize && load<u8>(seenPtr + (tok as usize)) == 0) {
        store<u8>(seenPtr + (tok as usize), 1);
        const sOff: usize = scoresPtr + ((tok as usize) << 2);
        const val: f32 = load<f32>(sOff);
        if (val < 0.0) {
          store<f32>(sOff, val * repPenalty);
        } else {
          store<f32>(sOff, val / repPenalty);
        }
      }
    }
  }

  // Greedy argmax when temperature <= 0
  if (temperature <= 0.0) {
    let bestIdx: i32 = 0;
    let bestVal: f32 = load<f32>(scoresPtr);
    for (let i: i32 = 1; i < vocabSize; i++) {
      const v: f32 = load<f32>(scoresPtr + ((i as usize) << 2));
      if (v > bestVal) {
        bestVal = v;
        bestIdx = i;
      }
    }
    scratchPop();
    return bestIdx;
  }

  // Apply temperature and compute max logit
  const invTemp: f32 = (1.0 as f32) / temperature;
  let maxLogit: f32 = load<f32>(scoresPtr) * invTemp;
  store<f32>(scoresPtr, maxLogit);
  for (let i: i32 = 1; i < vocabSize; i++) {
    const scaled: f32 = load<f32>(scoresPtr + ((i as usize) << 2)) * invTemp;
    store<f32>(scoresPtr + ((i as usize) << 2), scaled);
    if (scaled > maxLogit) maxLogit = scaled;
  }

  // Softmax probabilities
  let sumExp: f32 = 0.0;
  for (let i: i32 = 0; i < vocabSize; i++) {
    const e: f32 = Mathf.exp(load<f32>(scoresPtr + ((i as usize) << 2)) - maxLogit);
    store<f32>(probsPtr + ((i as usize) << 2), e);
    store<i32>(orderPtr + ((i as usize) << 2), i);
    sumExp += e;
  }
  const invSum: f32 = sumExp > 0.0 ? (1.0 as f32) / sumExp : 0.0;
  for (let i: i32 = 0; i < vocabSize; i++) {
    const pOff: usize = probsPtr + ((i as usize) << 2);
    store<f32>(pOff, load<f32>(pOff) * invSum);
  }

  // Sort indices descending by probability
  if (vocabSize > 1) {
    quicksortDescByProb(orderPtr, probsPtr, 0, vocabSize - 1);
  }

  let activeCount: i32 = vocabSize;

  // Top-K filter
  if (topK > 0 && topK < activeCount) {
    activeCount = topK;
  }

  // Min-P filter
  if (minP > 0.0 && activeCount > 1) {
    const topProb: f32 = load<f32>(probsPtr + ((load<i32>(orderPtr) as usize) << 2));
    const thresh: f32 = minP * topProb;
    let keep: i32 = 1;
    while (keep < activeCount) {
      const idx: i32 = load<i32>(orderPtr + ((keep as usize) << 2));
      if (load<f32>(probsPtr + ((idx as usize) << 2)) < thresh) break;
      keep++;
    }
    activeCount = keep;
  }

  // Top-P (nucleus) filter
  if (topP > 0.0 && topP < 1.0 && activeCount > 1) {
    let cumProb: f32 = 0.0;
    let keep: i32 = 0;
    while (keep < activeCount) {
      const idx: i32 = load<i32>(orderPtr + ((keep as usize) << 2));
      cumProb += load<f32>(probsPtr + ((idx as usize) << 2));
      keep++;
      if (cumProb >= topP) break;
    }
    activeCount = keep;
  }

  // Renormalize kept subset and sample
  let keptSum: f32 = 0.0;
  for (let i: i32 = 0; i < activeCount; i++) {
    const idx: i32 = load<i32>(orderPtr + ((i as usize) << 2));
    keptSum += load<f32>(probsPtr + ((idx as usize) << 2));
  }

  const r: f32 = rng_next_f32() * keptSum;
  let acc: f32 = 0.0;
  let chosen: i32 = load<i32>(orderPtr + (((activeCount - 1) as usize) << 2));
  for (let i: i32 = 0; i < activeCount; i++) {
    const idx: i32 = load<i32>(orderPtr + ((i as usize) << 2));
    acc += load<f32>(probsPtr + ((idx as usize) << 2));
    if (acc >= r) {
      chosen = idx;
      break;
    }
  }

  scratchPop();
  return chosen;
}
