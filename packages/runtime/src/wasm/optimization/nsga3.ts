// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript kernels for NSGA-III:
 *  - Fast non-dominated sorting (`nsga3FastNonDominatedSortWasm`)
 *  - Reference point perpendicular-distance association (`nsga3AssociateRefPointsWasm`)
 *  - Das-Dennis simplex reference point counting & generation (`nsga3CountDasDennisWasm`, `nsga3GenerateDasDennisWasm`)
 *  - Objective normalization with ASF extreme points + Gaussian elimination (`nsga3NormalizeObjectivesWasm`)
 *  - Niche-preservation survivor selection (`nsga3NichePreservationSelectWasm`)
 *  - Seeded tournament selection + SBX crossover + polynomial mutation (`nsga3GenerateOffspringWasm`)
 */

@inline
function dominatesFlat(objs: usize, iOff: usize, jOff: usize, m: u32): bool {
  let betterInAtLeastOne = false;
  for (let k: u32 = 0; k < m; k++) {
    let off = (k as usize) << 3;
    let a = load<f64>(objs + iOff + off);
    let b = load<f64>(objs + jOff + off);
    if (a > b) return false;
    if (a < b) betterInAtLeastOne = true;
  }
  return betterInAtLeastOne;
}

/**
 * Computes Pareto front ranks (0-based) for `n` individuals with `m` objectives.
 * Returns the number of fronts.
 */
export function nsga3FastNonDominatedSortWasm(
  n: u32,
  m: u32,
  objsPtr: u32,
  ranksPtr: u32,
): u32 {
  if (n == 0) return 0;
  let objs = objsPtr as usize;
  let ranks = ranksPtr as usize;
  let nn = (n as usize) * (n as usize);
  let domMat = heap.alloc(nn);
  let domCount = heap.alloc((n as usize) << 2);
  let queue = heap.alloc((n as usize) << 2);
  let nextQueue = heap.alloc((n as usize) << 2);

  memory.fill(domMat, 0, nn);
  memory.fill(domCount, 0, (n as usize) << 2);

  let mStride = (m as usize) << 3;
  let qLen: u32 = 0;

  for (let i: u32 = 0; i < n; i++) {
    let iOff = (i as usize) * mStride;
    let iRow = (i as usize) * (n as usize);
    let cnt: i32 = 0;
    for (let j: u32 = 0; j < n; j++) {
      if (i == j) continue;
      let jOff = (j as usize) * mStride;
      if (dominatesFlat(objs, iOff, jOff, m)) {
        store<u8>(domMat + iRow + (j as usize), 1);
      } else if (dominatesFlat(objs, jOff, iOff, m)) {
        cnt++;
      }
    }
    store<i32>(domCount + ((i as usize) << 2), cnt);
    if (cnt == 0) {
      store<i32>(ranks + ((i as usize) << 2), 0);
      store<u32>(queue + ((qLen as usize) << 2), i);
      qLen++;
    }
  }

  let currentRank: i32 = 0;
  while (qLen > 0) {
    let nqLen: u32 = 0;
    for (let qi: u32 = 0; qi < qLen; qi++) {
      let p = load<u32>(queue + ((qi as usize) << 2));
      let pRow = domMat + (p as usize) * (n as usize);
      for (let q: u32 = 0; q < n; q++) {
        if (load<u8>(pRow + (q as usize)) != 0) {
          let qOff = (q as usize) << 2;
          let rem = load<i32>(domCount + qOff) - 1;
          store<i32>(domCount + qOff, rem);
          if (rem == 0) {
            store<i32>(ranks + qOff, currentRank + 1);
            store<u32>(nextQueue + ((nqLen as usize) << 2), q);
            nqLen++;
          }
        }
      }
    }
    currentRank++;
    if (nqLen > 0) {
      memory.copy(queue, nextQueue, (nqLen as usize) << 2);
    }
    qLen = nqLen;
  }

  heap.free(domMat);
  heap.free(domCount);
  heap.free(queue);
  heap.free(nextQueue);

  return currentRank as u32;
}

/**
 * Associates each of `n` normalized objective vectors (`n x m`) with its nearest
 * reference point among `rCount` reference points (`rCount x m`).
 */
export function nsga3AssociateRefPointsWasm(
  n: u32,
  rCount: u32,
  m: u32,
  normObjsPtr: u32,
  refPointsPtr: u32,
  outRefIdxPtr: u32,
  outDistPtr: u32,
): void {
  if (n == 0 || rCount == 0) return;
  let normObjs = normObjsPtr as usize;
  let refPts = refPointsPtr as usize;
  let outIdx = outRefIdxPtr as usize;
  let outDist = outDistPtr as usize;
  let mStride = (m as usize) << 3;

  let refNormSqPtr = heap.alloc((rCount as usize) << 3);
  for (let r: u32 = 0; r < rCount; r++) {
    let rOff = refPts + (r as usize) * mStride;
    let sumSq: f64 = 0.0;
    for (let k: u32 = 0; k < m; k++) {
      let v = load<f64>(rOff + ((k as usize) << 3));
      sumSq += v * v;
    }
    store<f64>(refNormSqPtr + ((r as usize) << 3), sumSq);
  }

  for (let i: u32 = 0; i < n; i++) {
    let pOff = normObjs + (i as usize) * mStride;
    let bestRef: i32 = 0;
    let minDist: f64 = Infinity;

    for (let r: u32 = 0; r < rCount; r++) {
      let refNormSq = load<f64>(refNormSqPtr + ((r as usize) << 3));
      let d: f64 = 0.0;
      if (refNormSq >= 1e-12) {
        let rOff = refPts + (r as usize) * mStride;
        let dot: f64 = 0.0;
        for (let k: u32 = 0; k < m; k++) {
          let kOff = (k as usize) << 3;
          dot += load<f64>(pOff + kOff) * load<f64>(rOff + kOff);
        }
        let scale = dot / refNormSq;
        let distSq: f64 = 0.0;
        for (let k: u32 = 0; k < m; k++) {
          let kOff = (k as usize) << 3;
          let diff = load<f64>(pOff + kOff) - scale * load<f64>(rOff + kOff);
          distSq += diff * diff;
        }
        d = Math.sqrt(distSq > 0.0 ? distSq : 0.0);
      }
      if (d < minDist) {
        minDist = d;
        bestRef = r as i32;
      }
    }

    store<i32>(outIdx + ((i as usize) << 2), bestRef);
    store<f64>(outDist + ((i as usize) << 3), minDist);
  }

  heap.free(refNormSqPtr);
}

/**
 * Computes the number of Das-Dennis reference points on a `numObjectives`-dimensional
 * unit simplex with `divisions` divisions per objective: C(M + p - 1, p).
 */
export function nsga3CountDasDennisWasm(numObjectives: i32, divisions: i32): i32 {
  if (numObjectives <= 0 || divisions <= 0) return 0;
  if (numObjectives == 1) return 1;
  let n: i64 = (numObjectives as i64) + (divisions as i64) - 1;
  let k: i64 = (divisions < numObjectives - 1 ? divisions : numObjectives - 1) as i64;
  let res: i64 = 1;
  for (let i: i64 = 1; i <= k; i++) {
    res = (res * (n - k + i)) / i;
  }
  return res as i32;
}

/**
 * Generates Das-Dennis reference points (`count x numObjectives` f64 values) in `outPtr`
 * matching the exact recursive lexicographic order of the TypeScript reference implementation.
 * Returns the number of generated points.
 */
export function nsga3GenerateDasDennisWasm(
  numObjectives: i32,
  divisions: i32,
  outPtr: usize,
): i32 {
  if (numObjectives <= 0 || divisions <= 0 || outPtr == 0) return 0;
  if (numObjectives == 1) {
    store<f64>(outPtr, 1.0);
    return 1;
  }

  let m = numObjectives;
  let p = divisions;
  let pF = p as f64;
  let coordsPtr = heap.alloc((m as usize) << 2);
  let leftPtr = heap.alloc((m as usize) << 2);

  let dim: i32 = 0;
  store<i32>(coordsPtr, 0);
  store<i32>(leftPtr, p);
  while (dim < m - 1) {
    let curOff = (dim as usize) << 2;
    let nextLeft = load<i32>(leftPtr + curOff) - load<i32>(coordsPtr + curOff);
    dim++;
    let nextOff = (dim as usize) << 2;
    store<i32>(leftPtr + nextOff, nextLeft);
    store<i32>(coordsPtr + nextOff, 0);
  }

  let count: i32 = 0;
  let mStride = (m as usize) << 3;
  while (true) {
    let lastOff = ((m - 1) as usize) << 2;
    store<i32>(coordsPtr + lastOff, load<i32>(leftPtr + lastOff));

    let ptOut = outPtr + (count as usize) * mStride;
    for (let k: i32 = 0; k < m; k++) {
      let val = (load<i32>(coordsPtr + ((k as usize) << 2)) as f64) / pF;
      if (val < 0.0) val = 0.0;
      else if (val > 1.0) val = 1.0;
      store<f64>(ptOut + ((k as usize) << 3), val);
    }
    count++;

    dim = m - 2;
    while (dim >= 0) {
      let dOff = (dim as usize) << 2;
      let c = load<i32>(coordsPtr + dOff);
      let l = load<i32>(leftPtr + dOff);
      if (c < l) {
        store<i32>(coordsPtr + dOff, c + 1);
        while (dim < m - 1) {
          let curOff = (dim as usize) << 2;
          let nextLeft = load<i32>(leftPtr + curOff) - load<i32>(coordsPtr + curOff);
          dim++;
          let nextOff = (dim as usize) << 2;
          store<i32>(leftPtr + nextOff, nextLeft);
          store<i32>(coordsPtr + nextOff, 0);
        }
        break;
      }
      dim--;
    }
    if (dim < 0) break;
  }

  heap.free(coordsPtr);
  heap.free(leftPtr);
  return count;
}

/**
 * Updates the ideal point in place, computes hyperplane intercepts via ASF extreme points
 * and Gaussian elimination (with max-difference fallback when degenerate), and writes
 * normalized objectives (`n x m`) to `outNormPtr` and intercepts (`m`) to `outInterceptsPtr`.
 */
export function nsga3NormalizeObjectivesWasm(
  n: u32,
  m: u32,
  objsPtr: usize,
  idealPtr: usize,
  outNormPtr: usize,
  outInterceptsPtr: usize,
): void {
  if (n == 0 || m == 0 || objsPtr == 0 || idealPtr == 0 || outNormPtr == 0) return;

  let mStride = (m as usize) << 3;

  // 1. Update ideal point
  for (let k: u32 = 0; k < m; k++) {
    let kOff = (k as usize) << 3;
    let minVal = load<f64>(idealPtr + kOff);
    for (let i: u32 = 0; i < n; i++) {
      let v = load<f64>(objsPtr + (i as usize) * mStride + kOff);
      if (v < minVal) minVal = v;
    }
    store<f64>(idealPtr + kOff, minVal);
  }

  let maxDiffPtr = heap.alloc(mStride);
  let interceptsPtr = heap.alloc(mStride);
  for (let k: u32 = 0; k < m; k++) {
    store<f64>(maxDiffPtr + ((k as usize) << 3), -Infinity);
  }

  // 2. Translate objectives into outNormPtr and record per-objective maxima
  for (let i: u32 = 0; i < n; i++) {
    let rowSrc = objsPtr + (i as usize) * mStride;
    let rowDst = outNormPtr + (i as usize) * mStride;
    for (let k: u32 = 0; k < m; k++) {
      let kOff = (k as usize) << 3;
      let diff = load<f64>(rowSrc + kOff) - load<f64>(idealPtr + kOff);
      store<f64>(rowDst + kOff, diff);
      if (diff > load<f64>(maxDiffPtr + kOff)) {
        store<f64>(maxDiffPtr + kOff, diff);
      }
    }
  }

  // 3. Find extreme points via ASF and solve A * u = 1 via Gaussian elimination
  let useHyperplane = false;
  if (m >= 2 && n >= m) {
    let mm = (m as usize) * (m as usize);
    let matPtr = heap.alloc(mm << 3);
    let rhsPtr = heap.alloc(mStride);

    for (let j: u32 = 0; j < m; j++) {
      let bestIdx: u32 = 0;
      let bestAsf: f64 = Infinity;
      for (let i: u32 = 0; i < n; i++) {
        let row = outNormPtr + (i as usize) * mStride;
        let maxRatio: f64 = -Infinity;
        for (let k: u32 = 0; k < m; k++) {
          let d = load<f64>(row + ((k as usize) << 3));
          let ratio = k == j ? d : d * 1e6;
          if (ratio > maxRatio) maxRatio = ratio;
        }
        if (maxRatio < bestAsf) {
          bestAsf = maxRatio;
          bestIdx = i;
        }
      }
      memory.copy(matPtr + (j as usize) * mStride, outNormPtr + (bestIdx as usize) * mStride, mStride);
      store<f64>(rhsPtr + ((j as usize) << 3), 1.0);
    }

    let singular = false;
    for (let col: u32 = 0; col < m; col++) {
      let pivotRow = col;
      let maxAbs = Math.abs(load<f64>(matPtr + (col as usize) * mStride + ((col as usize) << 3)));
      for (let r: u32 = col + 1; r < m; r++) {
        let val = Math.abs(load<f64>(matPtr + (r as usize) * mStride + ((col as usize) << 3)));
        if (val > maxAbs) {
          maxAbs = val;
          pivotRow = r;
        }
      }
      if (maxAbs < 1e-12 || !isFinite(maxAbs)) {
        singular = true;
        break;
      }
      if (pivotRow != col) {
        let colRow = matPtr + (col as usize) * mStride;
        let pivRow = matPtr + (pivotRow as usize) * mStride;
        for (let c: u32 = col; c < m; c++) {
          let cOff = (c as usize) << 3;
          let tmp = load<f64>(colRow + cOff);
          store<f64>(colRow + cOff, load<f64>(pivRow + cOff));
          store<f64>(pivRow + cOff, tmp);
        }
        let rOffA = (col as usize) << 3;
        let rOffB = (pivotRow as usize) << 3;
        let tmpR = load<f64>(rhsPtr + rOffA);
        store<f64>(rhsPtr + rOffA, load<f64>(rhsPtr + rOffB));
        store<f64>(rhsPtr + rOffB, tmpR);
      }

      let colRow = matPtr + (col as usize) * mStride;
      let diag = load<f64>(colRow + ((col as usize) << 3));
      let rhsCol = load<f64>(rhsPtr + ((col as usize) << 3));
      for (let r: u32 = col + 1; r < m; r++) {
        let rRow = matPtr + (r as usize) * mStride;
        let factor = load<f64>(rRow + ((col as usize) << 3)) / diag;
        store<f64>(rRow + ((col as usize) << 3), 0.0);
        for (let c: u32 = col + 1; c < m; c++) {
          let cOff = (c as usize) << 3;
          store<f64>(rRow + cOff, load<f64>(rRow + cOff) - factor * load<f64>(colRow + cOff));
        }
        let rhsROff = (r as usize) << 3;
        store<f64>(rhsPtr + rhsROff, load<f64>(rhsPtr + rhsROff) - factor * rhsCol);
      }
    }

    if (!singular) {
      let valid = true;
      for (let ii: i32 = (m as i32) - 1; ii >= 0; ii--) {
        let iiRow = matPtr + (ii as usize) * mStride;
        let sum = load<f64>(rhsPtr + ((ii as usize) << 3));
        for (let c: i32 = ii + 1; c < (m as i32); c++) {
          sum -= load<f64>(iiRow + ((c as usize) << 3)) * load<f64>(rhsPtr + ((c as usize) << 3));
        }
        let diag = load<f64>(iiRow + ((ii as usize) << 3));
        if (Math.abs(diag) < 1e-12) {
          valid = false;
          break;
        }
        let uVal = sum / diag;
        if (!isFinite(uVal) || uVal <= 1e-12) {
          valid = false;
          break;
        }
        store<f64>(rhsPtr + ((ii as usize) << 3), uVal);
        let aVal = 1.0 / uVal;
        if (!isFinite(aVal) || aVal <= 1e-6) {
          valid = false;
          break;
        }
        store<f64>(interceptsPtr + ((ii as usize) << 3), aVal);
      }
      if (valid) useHyperplane = true;
    }

    heap.free(matPtr);
    heap.free(rhsPtr);
  }

  if (!useHyperplane) {
    for (let k: u32 = 0; k < m; k++) {
      let kOff = (k as usize) << 3;
      let md = load<f64>(maxDiffPtr + kOff);
      store<f64>(interceptsPtr + kOff, md > 1e-6 ? md : 1.0);
    }
  }

  // 4. Normalize objectives in outNormPtr
  for (let i: u32 = 0; i < n; i++) {
    let row = outNormPtr + (i as usize) * mStride;
    for (let k: u32 = 0; k < m; k++) {
      let kOff = (k as usize) << 3;
      store<f64>(row + kOff, load<f64>(row + kOff) / load<f64>(interceptsPtr + kOff));
    }
  }

  if (outInterceptsPtr != 0) {
    memory.copy(outInterceptsPtr, interceptsPtr, mStride);
  }

  heap.free(maxDiffPtr);
  heap.free(interceptsPtr);
}

@inline
function nextRandF64(statePtr: usize): f64 {
  let s: u32 = load<u32>(statePtr) + 0x6d2b79f5;
  store<u32>(statePtr, s);
  let t: u32 = (s ^ (s >>> 15)) * (1 | s);
  t = (t + ((t ^ (t >>> 7)) * (61 | t))) ^ t;
  return ((t ^ (t >>> 14)) as f64) / 4294967296.0;
}

/**
 * Selects `kToSelect` survivors from `lastFrontCount` candidates using NSGA-III
 * niche preservation based on reference point niche counts `rho`.
 * Writes 0-based indices into `lastFront` to `outIndicesPtr` and returns count written.
 */
export function nsga3NichePreservationSelectWasm(
  selectedCount: i32,
  selectedRefIdxPtr: usize,
  lastFrontCount: i32,
  lastFrontRefIdxPtr: usize,
  lastFrontDistPtr: usize,
  refCount: i32,
  kToSelect: i32,
  seed: u32,
  outIndicesPtr: usize,
): i32 {
  if (
    kToSelect <= 0 ||
    lastFrontCount <= 0 ||
    refCount <= 0 ||
    lastFrontRefIdxPtr == 0 ||
    lastFrontDistPtr == 0 ||
    outIndicesPtr == 0
  ) {
    return 0;
  }

  let limit = kToSelect < lastFrontCount ? kToSelect : lastFrontCount;
  let refBytes = (refCount as usize) << 2;
  let rhoPtr = heap.alloc(refBytes);
  let candCountPtr = heap.alloc(refBytes);
  let minRefPtr = heap.alloc(refBytes);
  let usedPtr = heap.alloc(lastFrontCount as usize);
  let rngStatePtr = heap.alloc(4);

  memory.fill(rhoPtr, 0, refBytes);
  memory.fill(candCountPtr, 0, refBytes);
  memory.fill(usedPtr, 0, lastFrontCount as usize);
  store<u32>(rngStatePtr, seed);

  if (selectedCount > 0 && selectedRefIdxPtr != 0) {
    for (let i: i32 = 0; i < selectedCount; i++) {
      let r = load<i32>(selectedRefIdxPtr + ((i as usize) << 2));
      if (r >= 0 && r < refCount) {
        let rOff = (r as usize) << 2;
        store<i32>(rhoPtr + rOff, load<i32>(rhoPtr + rOff) + 1);
      }
    }
  }

  for (let i: i32 = 0; i < lastFrontCount; i++) {
    let r = load<i32>(lastFrontRefIdxPtr + ((i as usize) << 2));
    if (r >= 0 && r < refCount) {
      let rOff = (r as usize) << 2;
      store<i32>(candCountPtr + rOff, load<i32>(candCountPtr + rOff) + 1);
    }
  }

  let written: i32 = 0;
  for (let k: i32 = 0; k < limit; k++) {
    let minRho: i32 = i32.MAX_VALUE;
    for (let r: i32 = 0; r < refCount; r++) {
      let rOff = (r as usize) << 2;
      if (load<i32>(candCountPtr + rOff) > 0) {
        let rho = load<i32>(rhoPtr + rOff);
        if (rho < minRho) minRho = rho;
      }
    }

    if (minRho == i32.MAX_VALUE) {
      for (let i: i32 = 0; i < lastFrontCount && written < limit; i++) {
        if (load<u8>(usedPtr + (i as usize)) == 0) {
          store<u8>(usedPtr + (i as usize), 1);
          store<i32>(outIndicesPtr + ((written as usize) << 2), i);
          written++;
        }
      }
      break;
    }

    let minCount: i32 = 0;
    for (let r: i32 = 0; r < refCount; r++) {
      let rOff = (r as usize) << 2;
      if (load<i32>(candCountPtr + rOff) > 0 && load<i32>(rhoPtr + rOff) == minRho) {
        store<i32>(minRefPtr + ((minCount as usize) << 2), r);
        minCount++;
      }
    }

    let pickPos: i32 = <i32>Math.floor(nextRandF64(rngStatePtr) * (minCount as f64));
    if (pickPos >= minCount) pickPos = minCount - 1;
    let chosenRef = load<i32>(minRefPtr + ((pickPos as usize) << 2));
    let chosenRefOff = (chosenRef as usize) << 2;

    let chosenIdx: i32 = -1;
    if (load<i32>(rhoPtr + chosenRefOff) == 0) {
      let bestDist: f64 = Infinity;
      for (let i: i32 = 0; i < lastFrontCount; i++) {
        if (
          load<u8>(usedPtr + (i as usize)) == 0 &&
          load<i32>(lastFrontRefIdxPtr + ((i as usize) << 2)) == chosenRef
        ) {
          let d = load<f64>(lastFrontDistPtr + ((i as usize) << 3));
          if (d < bestDist || chosenIdx < 0) {
            bestDist = d;
            chosenIdx = i;
          }
        }
      }
    } else {
      for (let i: i32 = 0; i < lastFrontCount; i++) {
        if (
          load<u8>(usedPtr + (i as usize)) == 0 &&
          load<i32>(lastFrontRefIdxPtr + ((i as usize) << 2)) == chosenRef
        ) {
          chosenIdx = i;
          break;
        }
      }
    }

    if (chosenIdx >= 0) {
      store<u8>(usedPtr + (chosenIdx as usize), 1);
      store<i32>(outIndicesPtr + ((written as usize) << 2), chosenIdx);
      written++;
      store<i32>(candCountPtr + chosenRefOff, load<i32>(candCountPtr + chosenRefOff) - 1);
      store<i32>(rhoPtr + chosenRefOff, load<i32>(rhoPtr + chosenRefOff) + 1);
    } else {
      store<i32>(candCountPtr + chosenRefOff, 0);
    }
  }

  heap.free(rhoPtr);
  heap.free(candCountPtr);
  heap.free(minRefPtr);
  heap.free(usedPtr);
  heap.free(rngStatePtr);
  return written;
}

@inline
function tournamentSelect(popSize: i32, ranksPtr: usize, rngStatePtr: usize): i32 {
  let a: i32 = <i32>Math.floor(nextRandF64(rngStatePtr) * (popSize as f64));
  if (a >= popSize) a = popSize - 1;
  if (ranksPtr == 0) return a;
  let b: i32 = <i32>Math.floor(nextRandF64(rngStatePtr) * (popSize as f64));
  if (b >= popSize) b = popSize - 1;
  let ra = load<i32>(ranksPtr + ((a as usize) << 2));
  let rb = load<i32>(ranksPtr + ((b as usize) << 2));
  if (ra < rb) return a;
  if (rb < ra) return b;
  return nextRandF64(rngStatePtr) < 0.5 ? a : b;
}

function mutateIndividual(
  childPtr: usize,
  dim: i32,
  minBoundsPtr: usize,
  maxBoundsPtr: usize,
  pm: f64,
  etaM: f64,
  rngStatePtr: usize,
): void {
  let mutPow = 1.0 / (etaM + 1.0);
  for (let i: i32 = 0; i < dim; i++) {
    let off = (i as usize) << 3;
    let lb = load<f64>(minBoundsPtr + off);
    let ub = load<f64>(maxBoundsPtr + off);
    let y = load<f64>(childPtr + off);
    if (y < lb) y = lb;
    else if (y > ub) y = ub;

    if (nextRandF64(rngStatePtr) < pm) {
      let span = ub - lb;
      if (span > 1e-14) {
        let delta1 = (y - lb) / span;
        let delta2 = (ub - y) / span;
        let u = nextRandF64(rngStatePtr);
        let deltaq: f64;
        if (u <= 0.5) {
          let xy = 1.0 - delta1;
          let val = 2.0 * u + (1.0 - 2.0 * u) * Math.pow(xy, etaM + 1.0);
          deltaq = Math.pow(val, mutPow) - 1.0;
        } else {
          let xy = 1.0 - delta2;
          let val = 2.0 * (1.0 - u) + 2.0 * (u - 0.5) * Math.pow(xy, etaM + 1.0);
          deltaq = 1.0 - Math.pow(val, mutPow);
        }
        y = y + deltaq * span;
        if (y < lb) y = lb;
        else if (y > ub) y = ub;
      }
    }
    store<f64>(childPtr + off, y);
  }
}

/**
 * Generates `popSize` offspring (`popSize x dim` f64 values) into `outOffspringPtr`
 * using seeded Mulberry32 PRNG, binary tournament selection, SBX crossover,
 * polynomial mutation, and box-bound clamping.
 */
export function nsga3GenerateOffspringWasm(
  popSize: i32,
  dim: i32,
  popPointsPtr: usize,
  ranksPtr: usize,
  minBoundsPtr: usize,
  maxBoundsPtr: usize,
  pc: f64,
  pm: f64,
  etaC: f64,
  etaM: f64,
  seed: u32,
  outOffspringPtr: usize,
): void {
  if (
    popSize <= 0 ||
    dim <= 0 ||
    popPointsPtr == 0 ||
    minBoundsPtr == 0 ||
    maxBoundsPtr == 0 ||
    outOffspringPtr == 0
  ) {
    return;
  }

  let dimStride = (dim as usize) << 3;
  let rngStatePtr = heap.alloc(4);
  let c2Scratch = heap.alloc(dimStride);
  store<u32>(rngStatePtr, seed);

  let sbxExp = etaC + 1.0;
  let sbxPow = 1.0 / sbxExp;
  let generated: i32 = 0;

  while (generated < popSize) {
    let idx1 = tournamentSelect(popSize, ranksPtr, rngStatePtr);
    let idx2 = tournamentSelect(popSize, ranksPtr, rngStatePtr);
    let p1Ptr = popPointsPtr + (idx1 as usize) * dimStride;
    let p2Ptr = popPointsPtr + (idx2 as usize) * dimStride;

    let hasSecond = generated + 1 < popSize;
    let c1Ptr = outOffspringPtr + (generated as usize) * dimStride;
    let c2Ptr = hasSecond ? outOffspringPtr + ((generated + 1) as usize) * dimStride : c2Scratch;

    if (nextRandF64(rngStatePtr) < pc) {
      for (let i: i32 = 0; i < dim; i++) {
        let off = (i as usize) << 3;
        let p1v = load<f64>(p1Ptr + off);
        let p2v = load<f64>(p2Ptr + off);
        if (nextRandF64(rngStatePtr) <= 0.5 && Math.abs(p1v - p2v) > 1e-14) {
          let y1 = p1v < p2v ? p1v : p2v;
          let y2 = p1v > p2v ? p1v : p2v;
          let lb = load<f64>(minBoundsPtr + off);
          let ub = load<f64>(maxBoundsPtr + off);
          let u = nextRandF64(rngStatePtr);
          let diff = y2 - y1;

          let beta1 = 1.0 + (2.0 * (y1 - lb)) / diff;
          if (beta1 < 1.0) beta1 = 1.0;
          let alpha1 = 2.0 - Math.pow(beta1, -sbxExp);
          let denom1 = 2.0 - u * alpha1;
          if (denom1 < 1e-15) denom1 = 1e-15;
          let betaq1 = u <= 1.0 / alpha1 ? Math.pow(u * alpha1, sbxPow) : Math.pow(1.0 / denom1, sbxPow);
          let ch1 = 0.5 * (y1 + y2 - betaq1 * diff);

          let beta2 = 1.0 + (2.0 * (ub - y2)) / diff;
          if (beta2 < 1.0) beta2 = 1.0;
          let alpha2 = 2.0 - Math.pow(beta2, -sbxExp);
          let denom2 = 2.0 - u * alpha2;
          if (denom2 < 1e-15) denom2 = 1e-15;
          let betaq2 = u <= 1.0 / alpha2 ? Math.pow(u * alpha2, sbxPow) : Math.pow(1.0 / denom2, sbxPow);
          let ch2 = 0.5 * (y1 + y2 + betaq2 * diff);

          if (ch1 < lb) ch1 = lb;
          else if (ch1 > ub) ch1 = ub;
          if (ch2 < lb) ch2 = lb;
          else if (ch2 > ub) ch2 = ub;

          store<f64>(c1Ptr + off, ch1);
          store<f64>(c2Ptr + off, ch2);
        } else {
          store<f64>(c1Ptr + off, p1v);
          store<f64>(c2Ptr + off, p2v);
        }
      }
    } else {
      memory.copy(c1Ptr, p1Ptr, dimStride);
      if (hasSecond) {
        memory.copy(c2Ptr, p2Ptr, dimStride);
      }
    }

    mutateIndividual(c1Ptr, dim, minBoundsPtr, maxBoundsPtr, pm, etaM, rngStatePtr);
    generated++;
    if (hasSecond) {
      mutateIndividual(c2Ptr, dim, minBoundsPtr, maxBoundsPtr, pm, etaM, rngStatePtr);
      generated++;
    }
  }

  heap.free(c2Scratch);
  heap.free(rngStatePtr);
}
