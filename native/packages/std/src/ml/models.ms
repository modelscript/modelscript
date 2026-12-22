// SPDX-License-Identifier: AGPL-3.0-or-later
// Classical ML algorithms: Ridge / OLS Linear Regression (Cholesky), K-Means Clustering,
// PCA (Jacobi symmetric eigen), Logistic Regression, KNN, Decision Stump, and Decision Tree.
// Reuses `choleskyDecompose`, `choleskySolve`, `jacobiEigenSym` from `math/dense`,
// `dotF64` from `math/stats`, and `sigmoidF64` from `nn/activations`.
// Zero hidden allocations: all workspaces/outputs are caller-provided.

import { choleskyDecompose, choleskySolve, jacobiEigenSym } from "../math/dense";
import { dotF64 } from "../math/stats";
import { sigmoidF64 } from "../nn/activations";

// Fit Ridge Regression: min ||X w - y||^2 + lambda ||w||^2
// X: rows x cols, y: rows, outW: cols
// `work`: caller buffer of size >= (cols * cols + cols) f64s.
export function ridgeFitF64(
  x: f64*,
  y: f64*,
  rows: i32,
  cols: i32,
  lambda: f64,
  outW: f64*,
  work: f64*
): bool {
  if (rows <= 0 || cols <= 0) return false;
  unsafe {
    let xtx: f64* = work;
    let xty: f64* = &work[cols * cols];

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

    if (!choleskyDecompose(xtx, xtx, cols as isize)) return false;
    // Aliasing `scratch = xty` is safe: forward substitution reads `b[i]` before writing `scratch[i]`.
    choleskySolve(xtx, xty, outW, xty, cols as isize);
    return true;
  }
}

export function linearPredictF64(x: f64*, w: f64*, bias: f64, outY: f64*, rows: i32, cols: i32): void {
  unsafe {
    for (let r: i32 = 0; r < rows; r += 1) {
      outY[r] = bias + dotF64(&x[r * cols], w, cols as isize);
    }
  }
}

// Lloyd's K-Means clustering on `rows x cols` data.
// `centroids`: k x cols (initialized by caller, updated in-place).
// `assign`: rows i32s, `counts`: k i32s.
export function kmeansFitF64(
  x: f64*,
  rows: i32,
  cols: i32,
  k: i32,
  centroids: f64*,
  assign: i32*,
  counts: i32*,
  maxIter: i32
): i32 {
  if (rows <= 0 || cols <= 0 || k <= 0) return 0;
  unsafe {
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
}

// ============================================================================
// PCA (Principal Component Analysis via Covariance Eigendecomposition)
// ============================================================================

// Fit PCA on `x` (rows x cols) and project to `nComp` components (`outProj`: rows x nComp).
// Eigenvalues in `outEvals` are sorted descending by `jacobiEigenSym`.
// `work` must have size >= (3 * cols * cols + cols) f64s.
export function pcaFitTransformF64(
  x: f64*,
  rows: i32,
  cols: i32,
  nComp: i32,
  outProj: f64*,
  outEvals: f64*,
  work: f64*
): bool {
  if (rows <= 1 || cols <= 0 || nComp <= 0 || nComp > cols) return false;
  let cc: i32 = cols * cols;
  unsafe {
    let cov: f64* = work;
    let evecs: f64* = &work[cc];
    let eigWork: f64* = &work[2 * cc];
    let mean: f64* = &work[3 * cc];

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

    if (!jacobiEigenSym(cov, outEvals, evecs, eigWork, cols as isize, 40)) return false;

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
}

// ============================================================================
// Binary Logistic Regression (L2-regularized Gradient Descent) & KNN
// ============================================================================

export function logisticFitF64(
  x: f64*,
  y: f64*,
  rows: i32,
  cols: i32,
  w: f64*,
  gradWork: f64*,
  lr: f64,
  l2: f64,
  epochs: i32
): f64 {
  if (rows <= 0 || cols <= 0) return 0.0;
  let invR: f64 = 1.0 / (rows as f64);
  unsafe {
    for (let c: i32 = 0; c <= cols; c += 1) w[c] = 0.0; // w[cols] = bias
    for (let ep: i32 = 0; ep < epochs; ep += 1) {
      for (let c: i32 = 0; c <= cols; c += 1) gradWork[c] = 0.0;
      for (let r: i32 = 0; r < rows; r += 1) {
        let off: i32 = r * cols;
        let z: f64 = w[cols] + dotF64(&x[off], w, cols as isize);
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
}

export function knnPredictClassF64(
  trainX: f64*,
  trainY: i32*,
  nTrain: i32,
  cols: i32,
  query: f64*,
  k: i32,
  numClasses: i32,
  bestDists: f64*,
  bestLabels: i32*,
  votes: i32*
): i32 {
  if (nTrain <= 0 || k <= 0 || numClasses <= 0) return 0;
  unsafe {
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
          let td: f64 = bestDists[j - 1];
          bestDists[j - 1] = bestDists[j];
          bestDists[j] = td;
          let tl: i32 = bestLabels[j - 1];
          bestLabels[j - 1] = bestLabels[j];
          bestLabels[j] = tl;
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
}

// ============================================================================
// Gini-Impurity Decision Stump (building block for Decision Trees / AdaBoost)
// ============================================================================

export class DecisionStump {
  featureIdx: i32;
  threshold: f64;
  leftClass: i32;
  rightClass: i32;
  bestGini: f64;
}

export function decisionStumpFitF64(
  x: f64*,
  y: i32*,
  rows: i32,
  cols: i32,
  stump: DecisionStump
): void {
  stump.featureIdx = 0;
  stump.threshold = 0.0;
  stump.leftClass = 0;
  stump.rightClass = 1;
  stump.bestGini = 1.0e30;
  if (rows <= 0 || cols <= 0) return;

  unsafe {
    for (let c: i32 = 0; c < cols; c += 1) {
      for (let r: i32 = 0; r < rows; r += 1) {
        let thr: f64 = x[r * cols + c];
        let l0: i32 = 0;
        let l1: i32 = 0;
        let r0: i32 = 0;
        let r1: i32 = 0;
        for (let i: i32 = 0; i < rows; i += 1) {
          let v: f64 = x[i * cols + c];
          if (v <= thr) {
            if (y[i] == 0) l0 += 1;
            else l1 += 1;
          } else {
            if (y[i] == 0) r0 += 1;
            else r1 += 1;
          }
        }
        let nl: i32 = l0 + l1;
        let nr: i32 = r0 + r1;
        let giniL: f64 =
          (1.0 - ((l0 as f64) * (l0 as f64) + (l1 as f64) * (l1 as f64)) / ((nl as f64) * (nl as f64)))
            if nl > 0
            else 0.0;
        let giniR: f64 =
          (1.0 - ((r0 as f64) * (r0 as f64) + (r1 as f64) * (r1 as f64)) / ((nr as f64) * (nr as f64)))
            if nr > 0
            else 0.0;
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
}

export function decisionStumpPredict(stump: DecisionStump, row: f64*): i32 {
  unsafe {
    return stump.leftClass if row[stump.featureIdx] <= stump.threshold else stump.rightClass;
  }
}

// ============================================================================
// Multi-Level Binary Decision Tree (flat array heap layout, up to maxNodes)
// ============================================================================

export class DecisionTree {
  maxNodes: i32;
  featIdx: i32*; // -1 = leaf
  thresh: f64*;
  leafClass: i32*;
}

function fitTreeNode(
  dt: DecisionTree,
  nodeIdx: i32,
  x: f64*,
  y: i32*,
  rowIdx: i32*,
  count: i32,
  cols: i32,
  depth: i32,
  maxDepth: i32,
  scratchRowIdx: i32*
): void {
  if (nodeIdx >= dt.maxNodes || count <= 0) return;
  unsafe {
    let c0: i32 = 0;
    let c1: i32 = 0;
    for (let i: i32 = 0; i < count; i += 1) {
      if (y[rowIdx[i]] == 0) c0 += 1;
      else c1 += 1;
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
        let l0: i32 = 0;
        let l1: i32 = 0;
        let r0: i32 = 0;
        let r1: i32 = 0;
        for (let j: i32 = 0; j < count; j += 1) {
          let rj: i32 = rowIdx[j];
          if (x[rj * cols + c] <= thr) {
            if (y[rj] == 0) l0 += 1;
            else l1 += 1;
          } else {
            if (y[rj] == 0) r0 += 1;
            else r1 += 1;
          }
        }
        let nl: i32 = l0 + l1;
        let nr: i32 = r0 + r1;
        if (nl == 0 || nr == 0) continue;
        let gL: f64 =
          1.0 - ((l0 as f64) * (l0 as f64) + (l1 as f64) * (l1 as f64)) / ((nl as f64) * (nl as f64));
        let gR: f64 =
          1.0 - ((r0 as f64) * (r0 as f64) + (r1 as f64) * (r1 as f64)) / ((nr as f64) * (nr as f64));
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
    fitTreeNode(
      dt,
      nodeIdx * 2 + 1,
      x,
      y,
      rowIdx,
      lCount,
      cols,
      depth + 1,
      maxDepth,
      &scratchRowIdx[count]
    );
    fitTreeNode(
      dt,
      nodeIdx * 2 + 2,
      x,
      y,
      &rowIdx[lCount],
      rCount,
      cols,
      depth + 1,
      maxDepth,
      &scratchRowIdx[count]
    );
  }
}

export function decisionTreeFitF64(
  dt: DecisionTree,
  maxNodes: i32,
  featBuf: i32*,
  threshBuf: f64*,
  leafBuf: i32*,
  x: f64*,
  y: i32*,
  rows: i32,
  cols: i32,
  maxDepth: i32,
  workI32: i32*
): void {
  dt.maxNodes = maxNodes;
  dt.featIdx = featBuf;
  dt.thresh = threshBuf;
  dt.leafClass = leafBuf;
  unsafe {
    for (let i: i32 = 0; i < maxNodes; i += 1) {
      featBuf[i] = -1;
      leafBuf[i] = 0;
    }
    let rowIdx: i32* = workI32;
    let scratch: i32* = &workI32[rows];
    for (let i: i32 = 0; i < rows; i += 1) rowIdx[i] = i;
    fitTreeNode(dt, 0, x, y, rowIdx, rows, cols, 0, maxDepth, scratch);
  }
}

export function decisionTreePredict(dt: DecisionTree, row: f64*): i32 {
  let idx: i32 = 0;
  unsafe {
    while (idx >= 0 && idx < dt.maxNodes) {
      let f: i32 = dt.featIdx[idx];
      if (f < 0) return dt.leafClass[idx];
      idx = (idx * 2 + 1) if row[f] <= dt.thresh[idx] else (idx * 2 + 2);
    }
  }
  return 0;
}
