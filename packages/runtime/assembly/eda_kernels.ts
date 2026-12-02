// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared EDA Physical Design WebAssembly Kernels (`@modelscript/runtime`).
 *
 * Stateless, thread-safe linear-memory kernels backing:
 *   - Global Placement: Half-Perimeter Wirelength (HPWL) & quadratic barycenter force step
 *   - Detailed Routing DRC: Sorted-X BEOL box-pair spacing/short violation scan
 */

@inline
function clampF64(v: f64, lo: f64, hi: f64): f64 {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Computes Half-Perimeter Wirelength (HPWL) and performs `iters` quadratic barycenter
 * relaxation steps over a CSR cell-to-net hypergraph (`floorplan-place.ts` semantics).
 *
 * - `cxPtr`, `cyPtr`: `f64[numCells]` cell center coordinates (updated in-place when `iters > 0`)
 * - `cellWPtr`: `f64[numCells]` cell widths (optional `0` -> width `0`)
 * - `cellNetStartPtr`: `i32[numCells + 1]` CSR row offsets
 * - `cellNetIdsPtr`: `i32[nnz]` CSR net IDs per cell
 * - `netIoSumXPtr`, `netIoSumYPtr`, `netIoWeightPtr`: `f64[numNets]` fixed IO pin anchors (optional `0`)
 * - `outFxPtr`, `outFyPtr`: optional `f64[numCells]` displacement force outputs (`0` to skip)
 *
 * Returns total HPWL in database units after the relaxation step(s).
 */
export function eda_hpwlAndForceStep(
  numCells: i32,
  numNets: i32,
  cxPtr: usize,
  cyPtr: usize,
  cellWPtr: usize,
  cellNetStartPtr: usize,
  cellNetIdsPtr: usize,
  netIoSumXPtr: usize,
  netIoSumYPtr: usize,
  netIoWeightPtr: usize,
  coreX0: f64,
  coreY0: f64,
  coreW: f64,
  coreH: f64,
  rowH: f64,
  iters: i32,
  outFxPtr: usize,
  outFyPtr: usize,
): f64 {
  if (numNets <= 0) return 0.0;

  const netBytes = <usize>numNets << 3;
  const netSumXPtr = heap.alloc(netBytes);
  const netSumYPtr = heap.alloc(netBytes);
  const netWeightPtr = heap.alloc(netBytes);

  const runPasses: i32 = iters > 0 ? iters : outFxPtr != 0 && outFyPtr != 0 ? 1 : 0;
  const mutateCoords: bool = iters > 0;
  const maxY = coreY0 + coreH - rowH;

  for (let pass: i32 = 0; pass < runPasses; pass++) {
    if (netIoSumXPtr != 0 && netIoSumYPtr != 0 && netIoWeightPtr != 0) {
      memory.copy(netSumXPtr, netIoSumXPtr, netBytes);
      memory.copy(netSumYPtr, netIoSumYPtr, netBytes);
      memory.copy(netWeightPtr, netIoWeightPtr, netBytes);
    } else {
      memory.fill(netSumXPtr, 0, netBytes);
      memory.fill(netSumYPtr, 0, netBytes);
      memory.fill(netWeightPtr, 0, netBytes);
    }

    for (let i: i32 = 0; i < numCells; i++) {
      const pStart = load<i32>(cellNetStartPtr + (<usize>i << 2));
      const pEnd = load<i32>(cellNetStartPtr + (<usize>(i + 1) << 2));
      const iOff = <usize>i << 3;
      const x = load<f64>(cxPtr + iOff);
      const y = load<f64>(cyPtr + iOff);
      for (let p: i32 = pStart; p < pEnd; p++) {
        const nid = load<i32>(cellNetIdsPtr + (<usize>p << 2));
        if (nid < 0 || nid >= numNets) continue;
        const nOff = <usize>nid << 3;
        store<f64>(netSumXPtr + nOff, load<f64>(netSumXPtr + nOff) + x);
        store<f64>(netSumYPtr + nOff, load<f64>(netSumYPtr + nOff) + y);
        store<f64>(netWeightPtr + nOff, load<f64>(netWeightPtr + nOff) + 1.0);
      }
    }

    const recordForces = pass == runPasses - 1 && outFxPtr != 0 && outFyPtr != 0;
    for (let i: i32 = 0; i < numCells; i++) {
      const pStart = load<i32>(cellNetStartPtr + (<usize>i << 2));
      const pEnd = load<i32>(cellNetStartPtr + (<usize>(i + 1) << 2));
      const iOff = <usize>i << 3;
      const curX = load<f64>(cxPtr + iOff);
      const curY = load<f64>(cyPtr + iOff);
      let sumX: f64 = 0.0;
      let sumY: f64 = 0.0;
      let netCount: i32 = 0;

      for (let p: i32 = pStart; p < pEnd; p++) {
        const nid = load<i32>(cellNetIdsPtr + (<usize>p << 2));
        if (nid < 0 || nid >= numNets) continue;
        const nOff = <usize>nid << 3;
        const pw = load<f64>(netWeightPtr + nOff) - 1.0;
        if (pw > 0.0) {
          sumX += (load<f64>(netSumXPtr + nOff) - curX) / pw;
          sumY += (load<f64>(netSumYPtr + nOff) - curY) / pw;
          netCount++;
        }
      }

      if (netCount > 0) {
        const invCnt = 1.0 / <f64>netCount;
        const wCell = cellWPtr != 0 ? load<f64>(cellWPtr + iOff) : 0.0;
        const loX = coreX0 + wCell * 0.5;
        const hiX = coreX0 + coreW - wCell * 0.5;
        const clampedX = clampF64(sumX * invCnt, loX, hiX < loX ? loX : hiX);
        const clampedY = clampF64(sumY * invCnt, coreY0, maxY < coreY0 ? coreY0 : maxY);
        if (recordForces) {
          store<f64>(outFxPtr + iOff, clampedX - curX);
          store<f64>(outFyPtr + iOff, clampedY - curY);
        }
        if (mutateCoords) {
          store<f64>(cxPtr + iOff, clampedX);
          store<f64>(cyPtr + iOff, clampedY);
        }
      } else if (recordForces) {
        store<f64>(outFxPtr + iOff, 0.0);
        store<f64>(outFyPtr + iOff, 0.0);
      }
    }
  }

  // Compute total HPWL over all nets (including fixed IO anchors)
  const netMinXPtr = netSumXPtr;
  const netMaxXPtr = netSumYPtr;
  const netMinYPtr = netWeightPtr;
  const netMaxYPtr = heap.alloc(netBytes);

  for (let nid: i32 = 0; nid < numNets; nid++) {
    const nOff = <usize>nid << 3;
    const ioW = netIoWeightPtr != 0 ? load<f64>(netIoWeightPtr + nOff) : 0.0;
    if (ioW > 0.0 && netIoSumXPtr != 0 && netIoSumYPtr != 0) {
      const ioX = load<f64>(netIoSumXPtr + nOff) / ioW;
      const ioY = load<f64>(netIoSumYPtr + nOff) / ioW;
      store<f64>(netMinXPtr + nOff, ioX);
      store<f64>(netMaxXPtr + nOff, ioX);
      store<f64>(netMinYPtr + nOff, ioY);
      store<f64>(netMaxYPtr + nOff, ioY);
    } else {
      store<f64>(netMinXPtr + nOff, Infinity);
      store<f64>(netMaxXPtr + nOff, -Infinity);
      store<f64>(netMinYPtr + nOff, Infinity);
      store<f64>(netMaxYPtr + nOff, -Infinity);
    }
  }

  for (let i: i32 = 0; i < numCells; i++) {
    const pStart = load<i32>(cellNetStartPtr + (<usize>i << 2));
    const pEnd = load<i32>(cellNetStartPtr + (<usize>(i + 1) << 2));
    const iOff = <usize>i << 3;
    const x = load<f64>(cxPtr + iOff);
    const y = load<f64>(cyPtr + iOff);
    for (let p: i32 = pStart; p < pEnd; p++) {
      const nid = load<i32>(cellNetIdsPtr + (<usize>p << 2));
      if (nid < 0 || nid >= numNets) continue;
      const nOff = <usize>nid << 3;
      if (x < load<f64>(netMinXPtr + nOff)) store<f64>(netMinXPtr + nOff, x);
      if (x > load<f64>(netMaxXPtr + nOff)) store<f64>(netMaxXPtr + nOff, x);
      if (y < load<f64>(netMinYPtr + nOff)) store<f64>(netMinYPtr + nOff, y);
      if (y > load<f64>(netMaxYPtr + nOff)) store<f64>(netMaxYPtr + nOff, y);
    }
  }

  let hpwl: f64 = 0.0;
  for (let nid: i32 = 0; nid < numNets; nid++) {
    const nOff = <usize>nid << 3;
    const minX = load<f64>(netMinXPtr + nOff);
    const maxX = load<f64>(netMaxXPtr + nOff);
    if (maxX >= minX) {
      hpwl += maxX - minX + (load<f64>(netMaxYPtr + nOff) - load<f64>(netMinYPtr + nOff));
    }
  }

  heap.free(netSumXPtr);
  heap.free(netSumYPtr);
  heap.free(netWeightPtr);
  heap.free(netMaxYPtr);

  return hpwl;
}

/**
 * Sweep-and-prune BEOL DRC spacing/short box-pair scan (`detailed-route.ts` semantics).
 *
 * - `boxesPtr`: `f64[nBoxes * 6]` sorted ascending by `x0`: `[x0, y0, x1, y1, netId, layer]`
 * - `layerKeysPtr`: optional `i32[nLayers]` layer IDs (`0` -> uniform `minSpaceSqPtr[0]` for all layers)
 * - `minSpaceSqPtr`: `f64[nLayers]` (or `f64[1]`) minimum spacing squared per layer
 * - `outPairsPtr`: optional `i32[maxOut * 2]` packed `(i, j)` violation index pairs (`0` -> count only)
 *
 * Returns number of violation pairs written (capped at `maxOut` when `outPairsPtr != 0 && maxOut > 0`).
 */
export function eda_beolDrcBoxScan(
  boxesPtr: usize,
  nBoxes: i32,
  layerKeysPtr: usize,
  minSpaceSqPtr: usize,
  nLayers: i32,
  outPairsPtr: usize,
  maxOut: i32,
): i32 {
  if (nBoxes < 2 || minSpaceSqPtr == 0) return 0;

  let maxMinSq: f64 = 0.0;
  const layerCount: i32 = layerKeysPtr != 0 && nLayers > 0 ? nLayers : 1;
  for (let l: i32 = 0; l < layerCount; l++) {
    const sq = load<f64>(minSpaceSqPtr + (<usize>l << 3));
    if (sq > maxMinSq) maxMinSq = sq;
  }
  const maxMinSpace = Math.sqrt(maxMinSq > 0.0 ? maxMinSq : 0.0);

  let count: i32 = 0;
  const writePairs = outPairsPtr != 0 && maxOut > 0;

  for (let i: i32 = 0; i < nBoxes - 1; i++) {
    const aOff = (<usize>i * 6) << 3;
    const aLayer = <i32>load<f64>(boxesPtr + aOff + 40);

    let minSq: f64 = -1.0;
    if (layerKeysPtr != 0 && nLayers > 0) {
      for (let l: i32 = 0; l < nLayers; l++) {
        if (load<i32>(layerKeysPtr + (<usize>l << 2)) == aLayer) {
          minSq = load<f64>(minSpaceSqPtr + (<usize>l << 3));
          break;
        }
      }
      if (minSq <= 0.0) continue;
    } else {
      minSq = load<f64>(minSpaceSqPtr);
      if (minSq <= 0.0) continue;
    }

    const ax0 = load<f64>(boxesPtr + aOff);
    const ay0 = load<f64>(boxesPtr + aOff + 8);
    const ax1 = load<f64>(boxesPtr + aOff + 16);
    const ay1 = load<f64>(boxesPtr + aOff + 24);
    const aNet = <i32>load<f64>(boxesPtr + aOff + 32);

    for (let j: i32 = i + 1; j < nBoxes; j++) {
      const bOff = (<usize>j * 6) << 3;
      const bx0 = load<f64>(boxesPtr + bOff);
      if (bx0 - ax1 >= maxMinSpace) break;

      const bLayer = <i32>load<f64>(boxesPtr + bOff + 40);
      if (bLayer != aLayer) continue;

      const bNet = <i32>load<f64>(boxesPtr + bOff + 32);
      if (aNet < 0 && bNet < 0) continue;

      const by0 = load<f64>(boxesPtr + bOff + 8);
      const bx1 = load<f64>(boxesPtr + bOff + 16);
      const by1 = load<f64>(boxesPtr + bOff + 24);

      if (aNet == bNet) {
        if (aLayer != 710 || (ax0 == bx0 && ay0 == by0 && ax1 == bx1 && ay1 == by1)) {
          continue;
        }
      }

      const dx = ax0 > bx1 ? ax0 - bx1 : bx0 > ax1 ? bx0 - ax1 : 0.0;
      const dx2 = dx * dx;
      if (dx2 >= minSq) continue;

      const dy = ay0 > by1 ? ay0 - by1 : by0 > ay1 ? by0 - ay1 : 0.0;
      if (dx2 + dy * dy < minSq) {
        if (writePairs) {
          const outOff = (<usize>count * 2) << 2;
          store<i32>(outPairsPtr + outOff, i);
          store<i32>(outPairsPtr + outOff + 4, j);
          count++;
          if (count >= maxOut) return count;
        } else {
          count++;
        }
      }
    }
  }

  return count;
}
