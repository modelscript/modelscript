// SPDX-License-Identifier: AGPL-3.0-or-later
// Classical ML algorithms: Ridge / OLS Linear Regression (via Cholesky) & K-Means Clustering.
// Zero hidden allocations: all workspaces/outputs are caller-provided.

import { choleskyFactorF64, choleskySolveF64, jacobiEigenSymF64 } from "../linalg/linalg";
import { sigmoidF64 } from "../math/elementary";

// Fit Ridge Regression: min ||X w - y||^2 + lambda ||w||^2
// X: rows x cols, y: rows, outW: cols
// `work`: caller buffer of size (cols * cols + cols) f64s.
export function ridgeFitF64(
  x: ptr<f64>,
  y: ptr<f64>,
  rows: i32,
  cols: i32,
  lambda: f64,
  outW: ptr<f64>,
  work: ptr<f64>
): bool {
  if (rows <= 0 || cols <= 0) return false;
  let xtx: ptr<f64> = work;
  let xty: ptr<f64> = ((work as usize) + ((cols * cols * 8) as usize)) as ptr<f64>;

  // Form X^T * X + lambda * I and X^T * y
  for (let i: i32 = 0; i < cols; i += 1) {
    let accY: f64 = 0.0;
    for (let r: i32 = 0; r < rows; r += 1) {
      accY += x[r * cols + i] * y[r];
    }
    xty[i] = accY;

    for (let j: i32 = 0; j <= i; j += 1) {
      let acc: f64 = 0.0;
      for (let r: i32 = 0; r < rows; r += 1) {
        acc += x[r * cols + i] * x[r * cols + j];
      }
      if (i == j) acc += lambda;
      xtx[i * cols + j] = acc;
      xtx[j * cols + i] = acc;
    }
  }

  if (!choleskyFactorF64(cols, xtx)) return false;
  choleskySolveF64(cols, xtx, xty, outW);
  return true;
}

export function linearPredictF64(x: ptr<f64>, w: ptr<f64>, bias: f64, outY: ptr<f64>, rows: i32, cols: i32): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let acc: f64 = bias;
    for (let c: i32 = 0; c < cols; c += 1) {
      acc += x[off + c] * w[c];
    }
    outY[r] = acc;
  }
}

// Lloyd's K-Means clustering on `rows x cols` data.
// `centroids`: k x cols (initialized by caller, updated in-place).
// `assign`: rows i32s, `counts`: k i32s.
export function kmeansFitF64(
  x: ptr<f64>,
  rows: i32,
  cols: i32,
  k: i32,
  centroids: ptr<f64>,
  assign: ptr<i32>,
  counts: ptr<i32>,
  maxIter: i32
): i32 {
  if (rows <= 0 || cols <= 0 || k <= 0) return 0;
  for (let i: i32 = 0; i < rows; i += 1) assign[i] = -1;

  let iters: i32 = 0;
  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    iters = iter + 1;
    let changed: i32 = 0;

    // Assignment step
    for (let r: i32 = 0; r < rows; r += 1) {
      let rOff: i32 = r * cols;
      let bestC: i32 = 0;
      let bestD: f64 = 1.0e308;
      for (let c: i32 = 0; c < k; c += 1) {
        let cOff: i32 = c * cols;
        let dist: f64 = 0.0;
        for (let d: i32 = 0; d < cols; d += 1) {
          let diff: f64 = x[rOff + d] - centroids[cOff + d];
          dist += diff * diff;
        }
        if (dist < bestD) {
          bestD = dist;
          bestC = c;
        }
      }
      if (assign[r] != bestC) {
        assign[r] = bestC;
        changed += 1;
      }
    }

    if (changed == 0 && iter > 0) break;

    // Update step
    for (let c: i32 = 0; c < k; c += 1) {
      counts[c] = 0;
      for (let d: i32 = 0; d < cols; d += 1) centroids[c * cols + d] = 0.0;
    }
    for (let r: i32 = 0; r < rows; r += 1) {
      let c: i32 = assign[r];
      counts[c] += 1;
      let rOff: i32 = r * cols;
      let cOff: i32 = c * cols;
      for (let d: i32 = 0; d < cols; d += 1) {
        centroids[cOff + d] += x[rOff + d];
      }
    }
    for (let c: i32 = 0; c < k; c += 1) {
      if (counts[c] > 0) {
        let inv: f64 = 1.0 / (counts[c] as f64);
        let cOff: i32 = c * cols;
        for (let d: i32 = 0; d < cols; d += 1) {
          centroids[cOff + d] *= inv;
        }
      }
    }
  }
  return iters;
}

// ============================================================================
// PCA (Principal Component Analysis via Covariance Eigendecomposition)
// ============================================================================

// Fit PCA on `x` (rows x cols) and project to `nComp` components (`outProj`: rows x nComp).
// `work` must have size >= (cols*cols + cols*cols + cols + cols) f64s.
export function pcaFitTransformF64(
  x: ptr<f64>,
  rows: i32,
  cols: i32,
  nComp: i32,
  outProj: ptr<f64>,
  outEvals: ptr<f64>,
  work: ptr<f64>
): bool {
  if (rows <= 1 || cols <= 0 || nComp <= 0 || nComp > cols) return false;
  let cov: ptr<f64> = work;
  let evecs: ptr<f64> = ((work as usize) + ((cols * cols * 8) as usize)) as ptr<f64>;
  let mean: ptr<f64> = ((work as usize) + ((2 * cols * cols * 8) as usize)) as ptr<f64>;

  for (let c: i32 = 0; c < cols; c += 1) {
    let s: f64 = 0.0;
    for (let r: i32 = 0; r < rows; r += 1) s += x[r * cols + c];
    mean[c] = s / (rows as f64);
  }

  let invN: f64 = 1.0 / ((rows - 1) as f64);
  for (let i: i32 = 0; i < cols; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let acc: f64 = 0.0;
      for (let r: i32 = 0; r < rows; r += 1) {
        acc += (x[r * cols + i] - mean[i]) * (x[r * cols + j] - mean[j]);
      }
      cov[i * cols + j] = acc * invN;
      cov[j * cols + i] = acc * invN;
    }
  }

  if (jacobiEigenSymF64(cols, cov, outEvals, evecs, 40) < 0) return false;

  for (let r: i32 = 0; r < rows; r += 1) {
    for (let k: i32 = 0; k < nComp; k += 1) {
      let acc: f64 = 0.0;
      for (let c: i32 = 0; c < cols; c += 1) {
        acc += (x[r * cols + c] - mean[c]) * evecs[c * cols + k];
      }
      outProj[r * nComp + k] = acc;
    }
  }
  return true;
}

// ============================================================================
// Binary Logistic Regression (L2-regularized Gradient Descent) & KNN
// ============================================================================

export function logisticFitF64(
  x: ptr<f64>,
  y: ptr<f64>,
  rows: i32,
  cols: i32,
  w: ptr<f64>,
  gradWork: ptr<f64>,
  lr: f64,
  l2: f64,
  epochs: i32
): f64 {
  for (let c: i32 = 0; c <= cols; c += 1) w[c] = 0.0; // w[cols] = bias
  let invR: f64 = 1.0 / (rows as f64);
  for (let ep: i32 = 0; ep < epochs; ep += 1) {
    for (let c: i32 = 0; c <= cols; c += 1) gradWork[c] = 0.0;
    for (let r: i32 = 0; r < rows; r += 1) {
      let off: i32 = r * cols;
      let z: f64 = w[cols];
      for (let c: i32 = 0; c < cols; c += 1) z += x[off + c] * w[c];
      let err: f64 = sigmoidF64(z) - y[r];
      for (let c: i32 = 0; c < cols; c += 1) gradWork[c] += err * x[off + c];
      gradWork[cols] += err;
    }
    for (let c: i32 = 0; c < cols; c += 1) {
      w[c] -= lr * (gradWork[c] * invR + l2 * w[c]);
    }
    w[cols] -= lr * gradWork[cols] * invR;
  }
  return w[cols];
}

export function knnPredictClassF64(
  trainX: ptr<f64>,
  trainY: ptr<i32>,
  nTrain: i32,
  cols: i32,
  query: ptr<f64>,
  k: i32,
  numClasses: i32,
  bestDists: ptr<f64>,
  bestLabels: ptr<i32>,
  votes: ptr<i32>
): i32 {
  for (let i: i32 = 0; i < k; i += 1) {
    bestDists[i] = 1.0e308;
    bestLabels[i] = -1;
  }
  for (let r: i32 = 0; r < nTrain; r += 1) {
    let off: i32 = r * cols;
    let d2: f64 = 0.0;
    for (let c: i32 = 0; c < cols; c += 1) {
      let diff: f64 = trainX[off + c] - query[c];
      d2 += diff * diff;
    }
    if (d2 < bestDists[k - 1]) {
      bestDists[k - 1] = d2;
      bestLabels[k - 1] = trainY[r];
      let j: i32 = k - 1;
      while (j > 0 && bestDists[j] < bestDists[j - 1]) {
        let td: f64 = bestDists[j - 1]; bestDists[j - 1] = bestDists[j]; bestDists[j] = td;
        let tl: i32 = bestLabels[j - 1]; bestLabels[j - 1] = bestLabels[j]; bestLabels[j] = tl;
        j -= 1;
      }
    }
  }
  for (let c: i32 = 0; c < numClasses; c += 1) votes[c] = 0;
  for (let i: i32 = 0; i < k; i += 1) {
    let lbl: i32 = bestLabels[i];
    if (lbl >= 0 && lbl < numClasses) votes[lbl] += 1;
  }
  let bestC: i32 = 0;
  for (let c: i32 = 1; c < numClasses; c += 1) {
    if (votes[c] > votes[bestC]) bestC = c;
  }
  return bestC;
}

// ============================================================================
// Gini-Impurity Decision Stump (building block for Decision Trees / AdaBoost)
// ============================================================================

export struct DecisionStump {
  featureIdx: i32;
  threshold: f64;
  leftClass: i32;
  rightClass: i32;
  bestGini: f64;
}

export function decisionStumpFitF64(
  x: ptr<f64>,
  y: ptr<i32>,
  rows: i32,
  cols: i32,
  stump: DecisionStump
): void {
  stump.featureIdx = 0;
  stump.threshold = 0.0;
  stump.leftClass = 0;
  stump.rightClass = 1;
  stump.bestGini = 1.0e30;

  for (let c: i32 = 0; c < cols; c += 1) {
    for (let r: i32 = 0; r < rows; r += 1) {
      let thr: f64 = x[r * cols + c];
      let l0: i32 = 0; let l1: i32 = 0;
      let r0: i32 = 0; let r1: i32 = 0;
      for (let i: i32 = 0; i < rows; i += 1) {
        let v: f64 = x[i * cols + c];
        if (v <= thr) {
          if (y[i] == 0) l0 += 1; else l1 += 1;
        } else {
          if (y[i] == 0) r0 += 1; else r1 += 1;
        }
      }
      let nl: i32 = l0 + l1;
      let nr: i32 = r0 + r1;
      let giniL: f64 = (1.0 - ((l0 as f64) * (l0 as f64) + (l1 as f64) * (l1 as f64)) / ((nl as f64) * (nl as f64))) if nl > 0 else 0.0;
      let giniR: f64 = (1.0 - ((r0 as f64) * (r0 as f64) + (r1 as f64) * (r1 as f64)) / ((nr as f64) * (nr as f64))) if nr > 0 else 0.0;
      let weighted: f64 = ((nl as f64) * giniL + (nr as f64) * giniR) / (rows as f64);
      if (weighted < stump.bestGini) {
        stump.bestGini = weighted;
        stump.featureIdx = c;
        stump.threshold = thr;
        stump.leftClass = 0 if l0 >= l1 else 1;
        stump.rightClass = 0 if r0 >= r1 else 1;
      }
    }
  }
}

export function decisionStumpPredict(stump: DecisionStump, row: ptr<f64>): i32 {
  return stump.leftClass if row[stump.featureIdx] <= stump.threshold else stump.rightClass;
}

// ============================================================================
// Multi-Level Binary Decision Tree (flat array heap layout, up to maxNodes)
// ============================================================================

export struct DecisionTree {
  maxNodes: i32;
  featIdx: ptr<i32>;   // -1 = leaf
  thresh: ptr<f64>;
  leafClass: ptr<i32>;
}

function fitTreeNode(
  dt: DecisionTree,
  nodeIdx: i32,
  x: ptr<f64>,
  y: ptr<i32>,
  rowIdx: ptr<i32>,
  count: i32,
  cols: i32,
  depth: i32,
  maxDepth: i32,
  scratchRowIdx: ptr<i32>
): void {
  if (nodeIdx >= dt.maxNodes || count <= 0) return;
  let c0: i32 = 0;
  let c1: i32 = 0;
  for (let i: i32 = 0; i < count; i += 1) {
    if (y[rowIdx[i]] == 0) c0 += 1; else c1 += 1;
  }
  let maj: i32 = 0 if c0 >= c1 else 1;
  if (depth >= maxDepth || c0 == 0 || c1 == 0 || (nodeIdx * 2 + 2) >= dt.maxNodes) {
    dt.featIdx[nodeIdx] = -1;
    dt.leafClass[nodeIdx] = maj;
    return;
  }

  let bestGini: f64 = 1.0e30;
  let bestF: i32 = -1;
  let bestT: f64 = 0.0;
  for (let c: i32 = 0; c < cols; c += 1) {
    for (let i: i32 = 0; i < count; i += 1) {
      let thr: f64 = x[rowIdx[i] * cols + c];
      let l0: i32 = 0; let l1: i32 = 0;
      let r0: i32 = 0; let r1: i32 = 0;
      for (let j: i32 = 0; j < count; j += 1) {
        let rj: i32 = rowIdx[j];
        if (x[rj * cols + c] <= thr) {
          if (y[rj] == 0) l0 += 1; else l1 += 1;
        } else {
          if (y[rj] == 0) r0 += 1; else r1 += 1;
        }
      }
      let nl: i32 = l0 + l1;
      let nr: i32 = r0 + r1;
      if (nl == 0 || nr == 0) continue;
      let gL: f64 = 1.0 - ((l0 as f64) * (l0 as f64) + (l1 as f64) * (l1 as f64)) / ((nl as f64) * (nl as f64));
      let gR: f64 = 1.0 - ((r0 as f64) * (r0 as f64) + (r1 as f64) * (r1 as f64)) / ((nr as f64) * (nr as f64));
      let w: f64 = ((nl as f64) * gL + (nr as f64) * gR) / (count as f64);
      if (w < bestGini) {
        bestGini = w;
        bestF = c;
        bestT = thr;
      }
    }
  }

  if (bestF < 0) {
    dt.featIdx[nodeIdx] = -1;
    dt.leafClass[nodeIdx] = maj;
    return;
  }
  dt.featIdx[nodeIdx] = bestF;
  dt.thresh[nodeIdx] = bestT;

  let lCount: i32 = 0;
  for (let i: i32 = 0; i < count; i += 1) {
    let ri: i32 = rowIdx[i];
    if (x[ri * cols + bestF] <= bestT) {
      scratchRowIdx[lCount] = ri;
      lCount += 1;
    }
  }
  let rOff: i32 = lCount;
  let rCount: i32 = 0;
  for (let i: i32 = 0; i < count; i += 1) {
    let ri: i32 = rowIdx[i];
    if (x[ri * cols + bestF] > bestT) {
      scratchRowIdx[rOff + rCount] = ri;
      rCount += 1;
    }
  }
  for (let i: i32 = 0; i < count; i += 1) rowIdx[i] = scratchRowIdx[i];
  fitTreeNode(dt, nodeIdx * 2 + 1, x, y, rowIdx, lCount, cols, depth + 1, maxDepth, ((scratchRowIdx as usize) + ((count * 4) as usize)) as ptr<i32>);
  fitTreeNode(dt, nodeIdx * 2 + 2, x, y, ((rowIdx as usize) + ((lCount * 4) as usize)) as ptr<i32>, rCount, cols, depth + 1, maxDepth, ((scratchRowIdx as usize) + ((count * 4) as usize)) as ptr<i32>);
}

export function decisionTreeFitF64(
  dt: DecisionTree,
  maxNodes: i32,
  featBuf: ptr<i32>,
  threshBuf: ptr<f64>,
  leafBuf: ptr<i32>,
  x: ptr<f64>,
  y: ptr<i32>,
  rows: i32,
  cols: i32,
  maxDepth: i32,
  workI32: ptr<i32>
): void {
  dt.maxNodes = maxNodes;
  dt.featIdx = featBuf;
  dt.thresh = threshBuf;
  dt.leafClass = leafBuf;
  for (let i: i32 = 0; i < maxNodes; i += 1) {
    featBuf[i] = -1;
    leafBuf[i] = 0;
  }
  let rowIdx: ptr<i32> = workI32;
  let scratch: ptr<i32> = ((workI32 as usize) + ((rows * 4) as usize)) as ptr<i32>;
  for (let i: i32 = 0; i < rows; i += 1) rowIdx[i] = i;
  fitTreeNode(dt, 0, x, y, rowIdx, rows, cols, 0, maxDepth, scratch);
}

export function decisionTreePredict(dt: DecisionTree, row: ptr<f64>): i32 {
  let idx: i32 = 0;
  while (idx >= 0 && idx < dt.maxNodes) {
    let f: i32 = dt.featIdx[idx];
    if (f < 0) return dt.leafClass[idx];
    idx = (idx * 2 + 1) if row[f] <= dt.thresh[idx] else (idx * 2 + 2);
  }
  return 0;
}
