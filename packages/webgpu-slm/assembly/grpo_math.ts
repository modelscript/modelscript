// SPDX-License-Identifier: AGPL-3.0-or-later

// Group Relative Policy Optimization (GRPO) advantage normalization and clipped surrogate + KL loss.

/**
 * Computes normalized group advantages:
 *   adv[i] = (rewards[i] - mean) / (std + eps)
 */
export function grpo_compute_advantages(
  rewardsPtr: usize,
  groupSize: i32,
  eps: f32,
  outAdvPtr: usize
): void {
  if (groupSize <= 0) return;

  let sum: f32 = 0.0;
  for (let i: i32 = 0; i < groupSize; i++) {
    sum += load<f32>(rewardsPtr + ((i as usize) << 2));
  }
  const mean: f32 = sum / (groupSize as f32);

  let varSum: f32 = 0.0;
  for (let i: i32 = 0; i < groupSize; i++) {
    const d: f32 = load<f32>(rewardsPtr + ((i as usize) << 2)) - mean;
    varSum += d * d;
  }
  const std: f32 = Mathf.sqrt(varSum / (groupSize as f32));
  const denom: f32 = std + eps;
  const invDenom: f32 = denom > 0.0 ? (1.0 as f32) / denom : 0.0;

  for (let i: i32 = 0; i < groupSize; i++) {
    const r: f32 = load<f32>(rewardsPtr + ((i as usize) << 2));
    store<f32>(outAdvPtr + ((i as usize) << 2), (r - mean) * invDenom);
  }
}

/**
 * Computes GRPO clipped surrogate objective + Schulman unbiased KL penalty:
 *   L = (1/N) * sum_i [ -min(ratio * A_i, clip(ratio, 1-clipEps, 1+clipEps) * A_i)
 *                       + klBeta * (exp(logpRef - logpNew) - (logpRef - logpNew) - 1) ]
 * Optionally writes dL/d(logpNew[i]) to `outGradLogpPtr` if non-zero.
 */
export function grpo_clipped_surrogate_loss(
  logpNewPtr: usize,
  logpOldPtr: usize,
  logpRefPtr: usize,
  advPtr: usize,
  count: i32,
  clipEps: f32,
  klBeta: f32,
  outGradLogpPtr: usize
): f32 {
  if (count <= 0) return 0.0;

  const invCount: f32 = (1.0 as f32) / (count as f32);
  const loRatio: f32 = (1.0 as f32) - clipEps;
  const hiRatio: f32 = (1.0 as f32) + clipEps;
  let totalLoss: f32 = 0.0;

  for (let i: i32 = 0; i < count; i++) {
    const off: usize = (i as usize) << 2;
    const lpNew: f32 = load<f32>(logpNewPtr + off);
    const lpOld: f32 = load<f32>(logpOldPtr + off);
    const lpRef: f32 = load<f32>(logpRefPtr + off);
    const adv: f32 = load<f32>(advPtr + off);

    let logRatio: f32 = lpNew - lpOld;
    if (logRatio > 20.0) logRatio = 20.0;
    if (logRatio < -20.0) logRatio = -20.0;
    const ratio: f32 = Mathf.exp(logRatio);

    let clippedRatio: f32 = ratio;
    if (clippedRatio < loRatio) clippedRatio = loRatio;
    if (clippedRatio > hiRatio) clippedRatio = hiRatio;

    const unclipped: f32 = ratio * adv;
    const clipped: f32 = clippedRatio * adv;

    let surr: f32 = unclipped;
    let dSurrLoss: f32 = -ratio * adv;
    if (clipped < unclipped) {
      surr = clipped;
      dSurrLoss = 0.0;
    }

    let deltaRef: f32 = lpRef - lpNew;
    if (deltaRef > 20.0) deltaRef = 20.0;
    if (deltaRef < -20.0) deltaRef = -20.0;
    const expDelta: f32 = Mathf.exp(deltaRef);
    const kl: f32 = expDelta - deltaRef - (1.0 as f32);
    const dKl: f32 = (1.0 as f32) - expDelta;

    totalLoss += -surr + klBeta * kl;

    if (outGradLogpPtr != 0) {
      store<f32>(outGradLogpPtr + off, (dSurrLoss + klBeta * dKl) * invCount);
    }
  }

  return totalLoss * invCount;
}
