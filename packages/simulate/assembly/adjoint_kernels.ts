// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Continuous & Hybrid Adjoint Sensitivity Kernels:
 * - `adjoint_hermite_interp`: O(1)-amortized cubic Hermite state/derivative + linear algebraic interpolation
 *   over packed `DenseHermiteCheckpointTape` linear-memory buffers.
 * - `adjoint_rk4_backward_step`: 4th-order Runge-Kutta backward linear adjoint ODE step
 *   (`d_lambda/dt = -J_y^T * lambda - dg/dy^T`) with 4th-order Hermite + 2-point Gauss-Legendre
 *   quadrature accumulation for parameter gradients (`int lambda^T J_p dt`).
 * - `adjoint_saltation_apply`: Discrete hybrid event jump update `lambda^- = S^T lambda^+`
 *   where `S = D_x Delta + ((f^+ - D_x Delta * f^-) n^T) / (n^T f^-)` (reduces to `I + ((f^+ - f^-) n^T) / (n^T f^-)`
 *   when `jacResetPtr == 0`).
 * - `adjoint_batch_quadrature`: SIMD (`f64x2`) vectorized quadrature over a packed trajectory of
 *   `lambda(t_k)` and `J_p(t_k)` (with optional direct `dg/dp(t_k)`).
 */

const INV_SQRT3: f64 = 0.57735026918962576451;

// Growable module-level scratch buffer to keep per-step kernel calls allocation-free in steady state.
let _scratchPtr: usize = 0;
let _scratchBytes: usize = 0;

@inline
function ensureScratch(bytes: usize): usize {
  if (bytes > _scratchBytes) {
    if (_scratchPtr != 0) {
      heap.free(_scratchPtr);
    }
    _scratchPtr = heap.alloc(bytes);
    _scratchBytes = bytes;
  }
  return _scratchPtr;
}

@inline
function dotProduct(aPtr: usize, bPtr: usize, n: i32): f64 {
  let acc = f64x2(0.0, 0.0);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    acc = f64x2.add(acc, f64x2.mul(v128.load(aPtr + off), v128.load(bPtr + off)));
  }
  let sum = f64x2.extract_lane(acc, 0) + f64x2.extract_lane(acc, 1);
  if (i < n) {
    const off = <usize>i << 3;
    sum += load<f64>(aPtr + off) * load<f64>(bPtr + off);
  }
  return sum;
}

/**
 * Evaluates `-J^T * v - g` into `outPtr`, where `jPtr` is row-major `n x n` (`J[i, j] = df_i / dy_j`),
 * `vPtr` is `f64[n]`, and `gPtr` is `f64[n]` (or `0` if omitted).
 */
@inline
function evalNegJtvMinusG(jPtr: usize, vPtr: usize, gPtr: usize, n: i32, outPtr: usize): void {
  if (gPtr != 0) {
    memory.copy(outPtr, gPtr, <usize>n << 3);
  } else {
    memory.fill(outPtr, 0, <usize>n << 3);
  }

  const limit = n & ~1;
  for (let i: i32 = 0; i < n; i++) {
    const vi = load<f64>(vPtr + (<usize>i << 3));
    if (vi == 0.0) continue;
    const viVec = f64x2.splat(vi);
    const rowPtr = jPtr + (<usize>(i * n) << 3);
    let j: i32 = 0;
    for (; j < limit; j += 2) {
      const off = <usize>j << 3;
      const cur = v128.load(outPtr + off);
      const jv = v128.load(rowPtr + off);
      v128.store(outPtr + off, f64x2.add(cur, f64x2.mul(viVec, jv)));
    }
    if (j < n) {
      const off = <usize>j << 3;
      store<f64>(outPtr + off, load<f64>(outPtr + off) + vi * load<f64>(rowPtr + off));
    }
  }

  // Negate accumulated `J^T * v + g` -> `-J^T * v - g`
  const negOne = f64x2.splat(-1.0);
  let j: i32 = 0;
  for (; j < limit; j += 2) {
    const off = <usize>j << 3;
    v128.store(outPtr + off, f64x2.mul(v128.load(outPtr + off), negOne));
  }
  if (j < n) {
    const off = <usize>j << 3;
    store<f64>(outPtr + off, -load<f64>(outPtr + off));
  }
}

/**
 * Computes `v[p] = (dgDpRowPtr != 0 ? dgDp[p] : 0) + sum_i lambda[i] * jp[i, p]` into `outVPtr`.
 * `jpPtr` is row-major `nStates x nParams`.
 */
@inline
function evalLambdaDotJp(
  lambdaPtr: usize,
  jpPtr: usize,
  dgDpRowPtr: usize,
  nStates: i32,
  nParams: i32,
  outVPtr: usize,
): void {
  if (dgDpRowPtr != 0) {
    memory.copy(outVPtr, dgDpRowPtr, <usize>nParams << 3);
  } else {
    memory.fill(outVPtr, 0, <usize>nParams << 3);
  }

  const limit = nParams & ~1;
  for (let i: i32 = 0; i < nStates; i++) {
    const li = load<f64>(lambdaPtr + (<usize>i << 3));
    if (li == 0.0) continue;
    const liVec = f64x2.splat(li);
    const rowPtr = jpPtr + (<usize>(i * nParams) << 3);
    let p: i32 = 0;
    for (; p < limit; p += 2) {
      const off = <usize>p << 3;
      v128.store(outVPtr + off, f64x2.add(v128.load(outVPtr + off), f64x2.mul(liVec, v128.load(rowPtr + off))));
    }
    if (p < nParams) {
      const off = <usize>p << 3;
      store<f64>(outVPtr + off, load<f64>(outVPtr + off) + li * load<f64>(rowPtr + off));
    }
  }
}

@inline
function findTapeSegment(tapePtr: usize, nSegs: i32, stride: i32, t: f64, hintSegIdx: i32): i32 {
  let currIdx = hintSegIdx;
  if (currIdx < 0) currIdx = 0;
  else if (currIdx >= nSegs) currIdx = nSegs - 1;

  const currPtr = tapePtr + (<usize>(currIdx * stride) << 3);
  if (t >= load<f64>(currPtr) && t <= load<f64>(currPtr + 8)) {
    return currIdx;
  }

  // Immediate predecessor (backward adjoint pass hot path)
  if (currIdx > 0) {
    const prevPtr = currPtr - (<usize>stride << 3);
    if (t >= load<f64>(prevPtr) && t <= load<f64>(prevPtr + 8)) {
      return currIdx - 1;
    }
  }

  // Immediate successor (forward pass hot path)
  if (currIdx < nSegs - 1) {
    const nextPtr = currPtr + (<usize>stride << 3);
    if (t >= load<f64>(nextPtr) && t <= load<f64>(nextPtr + 8)) {
      return currIdx + 1;
    }
  }

  // Boundary clamps
  if (t <= load<f64>(tapePtr)) {
    return 0;
  }
  const lastPtr = tapePtr + (<usize>((nSegs - 1) * stride) << 3);
  if (t >= load<f64>(lastPtr + 8)) {
    return nSegs - 1;
  }

  // Binary search fallback
  let low: i32 = 0;
  let high: i32 = nSegs - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const midPtr = tapePtr + (<usize>(mid * stride) << 3);
    const t0 = load<f64>(midPtr);
    const t1 = load<f64>(midPtr + 8);
    if (t < t0) {
      high = mid - 1;
    } else if (t > t1) {
      low = mid + 1;
    } else {
      return mid;
    }
  }

  if (low < 0) return 0;
  if (low >= nSegs) return nSegs - 1;
  return low;
}

/**
 * Cubic Hermite state and derivative interpolation (plus optional linear algebraic interpolation)
 * from a packed `DenseHermiteCheckpointTape` buffer.
 *
 * Segment layout (stride = `2 + 4 * nStates + 2 * nAlg` `f64`s):
 *   `[t0, t1, x0(nStates), x1(nStates), dx0(nStates), dx1(nStates), y0(nAlg), y1(nAlg)]`
 *
 * Any of `outXPtr`, `outDxPtr`, `outYPtr` may be `0` to skip computing that output.
 * Returns the matched segment index `0 <= idx < nSegs` (suitable as `hintSegIdx` for the next call),
 * or `-1` on invalid arguments.
 */
export function adjoint_hermite_interp(
  tapePtr: usize,
  nSegs: i32,
  nStates: i32,
  nAlg: i32,
  t: f64,
  hintSegIdx: i32,
  outXPtr: usize,
  outDxPtr: usize,
  outYPtr: usize,
): i32 {
  if (tapePtr == 0 || nSegs <= 0 || nStates < 0 || nAlg < 0) return -1;

  const stride = 2 + 4 * nStates + 2 * nAlg;
  const segIdx = findTapeSegment(tapePtr, nSegs, stride, t, hintSegIdx);
  const segPtr = tapePtr + (<usize>(segIdx * stride) << 3);

  const t0 = load<f64>(segPtr);
  const t1 = load<f64>(segPtr + 8);
  const h = t1 - t0;
  let clampedT = t;
  if (clampedT < t0) clampedT = t0;
  else if (clampedT > t1) clampedT = t1;
  const theta = h > 0.0 ? (clampedT - t0) / h : 0.0;
  const theta2 = theta * theta;

  const x0Ptr = segPtr + 16;
  const x1Ptr = x0Ptr + (<usize>nStates << 3);
  const dx0Ptr = x1Ptr + (<usize>nStates << 3);
  const dx1Ptr = dx0Ptr + (<usize>nStates << 3);

  const stateLimit = nStates & ~1;

  if (outXPtr != 0 && nStates > 0) {
    const theta3 = theta2 * theta;
    const h00 = 1.0 - 3.0 * theta2 + 2.0 * theta3;
    const h10 = h * (theta - 2.0 * theta2 + theta3);
    const h01 = 3.0 * theta2 - 2.0 * theta3;
    const h11 = h * (-theta2 + theta3);

    const vh00 = f64x2.splat(h00);
    const vh10 = f64x2.splat(h10);
    const vh01 = f64x2.splat(h01);
    const vh11 = f64x2.splat(h11);

    let i: i32 = 0;
    for (; i < stateLimit; i += 2) {
      const off = <usize>i << 3;
      const term0 = f64x2.mul(vh00, v128.load(x0Ptr + off));
      const term1 = f64x2.mul(vh10, v128.load(dx0Ptr + off));
      const term2 = f64x2.mul(vh01, v128.load(x1Ptr + off));
      const term3 = f64x2.mul(vh11, v128.load(dx1Ptr + off));
      v128.store(outXPtr + off, f64x2.add(f64x2.add(term0, term1), f64x2.add(term2, term3)));
    }
    if (i < nStates) {
      const off = <usize>i << 3;
      store<f64>(
        outXPtr + off,
        h00 * load<f64>(x0Ptr + off) +
          h10 * load<f64>(dx0Ptr + off) +
          h01 * load<f64>(x1Ptr + off) +
          h11 * load<f64>(dx1Ptr + off),
      );
    }
  }

  if (outDxPtr != 0 && nStates > 0) {
    if (h > 0.0) {
      const invH = 1.0 / h;
      const dh00 = (6.0 * theta2 - 6.0 * theta) * invH;
      const dh10 = 1.0 - 4.0 * theta + 3.0 * theta2;
      const dh01 = (-6.0 * theta2 + 6.0 * theta) * invH;
      const dh11 = -2.0 * theta + 3.0 * theta2;

      const vdh00 = f64x2.splat(dh00);
      const vdh10 = f64x2.splat(dh10);
      const vdh01 = f64x2.splat(dh01);
      const vdh11 = f64x2.splat(dh11);

      let i: i32 = 0;
      for (; i < stateLimit; i += 2) {
        const off = <usize>i << 3;
        const term0 = f64x2.mul(vdh00, v128.load(x0Ptr + off));
        const term1 = f64x2.mul(vdh10, v128.load(dx0Ptr + off));
        const term2 = f64x2.mul(vdh01, v128.load(x1Ptr + off));
        const term3 = f64x2.mul(vdh11, v128.load(dx1Ptr + off));
        v128.store(outDxPtr + off, f64x2.add(f64x2.add(term0, term1), f64x2.add(term2, term3)));
      }
      if (i < nStates) {
        const off = <usize>i << 3;
        store<f64>(
          outDxPtr + off,
          dh00 * load<f64>(x0Ptr + off) +
            dh10 * load<f64>(dx0Ptr + off) +
            dh01 * load<f64>(x1Ptr + off) +
            dh11 * load<f64>(dx1Ptr + off),
        );
      }
    } else {
      memory.copy(outDxPtr, dx0Ptr, <usize>nStates << 3);
    }
  }

  if (outYPtr != 0 && nAlg > 0) {
    const y0Ptr = dx1Ptr + (<usize>nStates << 3);
    const y1Ptr = y0Ptr + (<usize>nAlg << 3);
    const oneMinusTheta = 1.0 - theta;
    const v0 = f64x2.splat(oneMinusTheta);
    const v1 = f64x2.splat(theta);
    const algLimit = nAlg & ~1;
    let i: i32 = 0;
    for (; i < algLimit; i += 2) {
      const off = <usize>i << 3;
      v128.store(
        outYPtr + off,
        f64x2.add(f64x2.mul(v0, v128.load(y0Ptr + off)), f64x2.mul(v1, v128.load(y1Ptr + off))),
      );
    }
    if (i < nAlg) {
      const off = <usize>i << 3;
      store<f64>(outYPtr + off, oneMinusTheta * load<f64>(y0Ptr + off) + theta * load<f64>(y1Ptr + off));
    }
  }

  return segIdx;
}

/**
 * Performs one backward RK4 step of size `dt = t_next - t_curr >= 0` for the linear adjoint ODE:
 *   `d(lambda)/dt = -J_y(t)^T * lambda(t) - dg/dy(t)^T`
 * advancing `lambda(t_next)` -> `lambda(t_curr)`, and accumulates parameter gradient sensitivity:
 *   `accumGradP += int_{t_curr}^{t_next} lambda(t)^T * J_p(t) dt`
 * via 2-point Gauss-Legendre quadrature using 4th-order cubic Hermite interpolation of `lambda(t)`
 * at `t_q1 = t_mid - dt/(2*sqrt(3))` and `t_q2 = t_mid + dt/(2*sqrt(3))`.
 *
 * `gyNextPtr`, `gyMidPtr`, `gyCurrPtr` may be `0` when stage loss has no state dependence.
 * `jpQ1Ptr`, `jpQ2Ptr`, `accumGradPPtr` may be `0` (or `nParams == 0`) to skip parameter quadrature.
 * `outLambdaCurrPtr` may alias `lambdaNextPtr`.
 *
 * Returns `1` on success, `0` on invalid arguments.
 */
export function adjoint_rk4_backward_step(
  nStates: i32,
  nParams: i32,
  dt: f64,
  lambdaNextPtr: usize,
  jyNextPtr: usize,
  jyMidPtr: usize,
  jyCurrPtr: usize,
  gyNextPtr: usize,
  gyMidPtr: usize,
  gyCurrPtr: usize,
  jpQ1Ptr: usize,
  jpQ2Ptr: usize,
  outLambdaCurrPtr: usize,
  accumGradPPtr: usize,
): i32 {
  if (
    nStates <= 0 ||
    nParams < 0 ||
    dt < 0.0 ||
    lambdaNextPtr == 0 ||
    jyNextPtr == 0 ||
    jyMidPtr == 0 ||
    jyCurrPtr == 0 ||
    outLambdaCurrPtr == 0
  ) {
    return 0;
  }

  // Scratch layout: [lamNextCopy(n), k1(n), k2(n), k3(n), k4(n), tmp(n), lamQ1(n), lamQ2(n)]
  const scratchPtr = ensureScratch(<usize>(8 * nStates) << 3);
  const vecBytes = <usize>nStates << 3;
  const lamNextCopyPtr = scratchPtr;
  const k1Ptr = lamNextCopyPtr + vecBytes;
  const k2Ptr = k1Ptr + vecBytes;
  const k3Ptr = k2Ptr + vecBytes;
  const k4Ptr = k3Ptr + vecBytes;
  const tmpPtr = k4Ptr + vecBytes;
  const lamQ1Ptr = tmpPtr + vecBytes;
  const lamQ2Ptr = lamQ1Ptr + vecBytes;

  memory.copy(lamNextCopyPtr, lambdaNextPtr, vecBytes);

  const halfDt = 0.5 * dt;
  const sixthDt = dt / 6.0;
  const vHalfDt = f64x2.splat(halfDt);
  const vDt = f64x2.splat(dt);
  const vSixthDt = f64x2.splat(sixthDt);
  const vTwo = f64x2.splat(2.0);
  const limit = nStates & ~1;

  // Stage 1: k1 = -J_y(t_next)^T * lambda_next - g_y(t_next)
  evalNegJtvMinusG(jyNextPtr, lamNextCopyPtr, gyNextPtr, nStates, k1Ptr);

  // Stage 2: k2 = -J_y(t_mid)^T * (lambda_next - 0.5 * dt * k1) - g_y(t_mid)
  let i: i32 = 0;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    v128.store(tmpPtr + off, f64x2.sub(v128.load(lamNextCopyPtr + off), f64x2.mul(vHalfDt, v128.load(k1Ptr + off))));
  }
  if (i < nStates) {
    const off = <usize>i << 3;
    store<f64>(tmpPtr + off, load<f64>(lamNextCopyPtr + off) - halfDt * load<f64>(k1Ptr + off));
  }
  evalNegJtvMinusG(jyMidPtr, tmpPtr, gyMidPtr, nStates, k2Ptr);

  // Stage 3: k3 = -J_y(t_mid)^T * (lambda_next - 0.5 * dt * k2) - g_y(t_mid)
  for (i = 0; i < limit; i += 2) {
    const off = <usize>i << 3;
    v128.store(tmpPtr + off, f64x2.sub(v128.load(lamNextCopyPtr + off), f64x2.mul(vHalfDt, v128.load(k2Ptr + off))));
  }
  if (i < nStates) {
    const off = <usize>i << 3;
    store<f64>(tmpPtr + off, load<f64>(lamNextCopyPtr + off) - halfDt * load<f64>(k2Ptr + off));
  }
  evalNegJtvMinusG(jyMidPtr, tmpPtr, gyMidPtr, nStates, k3Ptr);

  // Stage 4: k4 = -J_y(t_curr)^T * (lambda_next - dt * k3) - g_y(t_curr)
  for (i = 0; i < limit; i += 2) {
    const off = <usize>i << 3;
    v128.store(tmpPtr + off, f64x2.sub(v128.load(lamNextCopyPtr + off), f64x2.mul(vDt, v128.load(k3Ptr + off))));
  }
  if (i < nStates) {
    const off = <usize>i << 3;
    store<f64>(tmpPtr + off, load<f64>(lamNextCopyPtr + off) - dt * load<f64>(k3Ptr + off));
  }
  evalNegJtvMinusG(jyCurrPtr, tmpPtr, gyCurrPtr, nStates, k4Ptr);

  // Update: lambda_curr = lambda_next - (dt / 6) * (k1 + 2*k2 + 2*k3 + k4)
  for (i = 0; i < limit; i += 2) {
    const off = <usize>i << 3;
    const sumK = f64x2.add(
      f64x2.add(v128.load(k1Ptr + off), v128.load(k4Ptr + off)),
      f64x2.mul(vTwo, f64x2.add(v128.load(k2Ptr + off), v128.load(k3Ptr + off))),
    );
    v128.store(
      outLambdaCurrPtr + off,
      f64x2.sub(v128.load(lamNextCopyPtr + off), f64x2.mul(vSixthDt, sumK)),
    );
  }
  if (i < nStates) {
    const off = <usize>i << 3;
    const sumK =
      load<f64>(k1Ptr + off) + 2.0 * (load<f64>(k2Ptr + off) + load<f64>(k3Ptr + off)) + load<f64>(k4Ptr + off);
    store<f64>(outLambdaCurrPtr + off, load<f64>(lamNextCopyPtr + off) - sixthDt * sumK);
  }

  // 2-point Gauss-Legendre quadrature over [t_curr, t_next] for int lambda^T J_p dt
  if (nParams > 0 && accumGradPPtr != 0 && jpQ1Ptr != 0 && jpQ2Ptr != 0 && dt > 0.0) {
    // Reuse tmpPtr for k_curr = d(lambda)/dt at t_curr = -J_y(t_curr)^T * lambda_curr - g_y(t_curr)
    evalNegJtvMinusG(jyCurrPtr, outLambdaCurrPtr, gyCurrPtr, nStates, tmpPtr);

    // Cubic Hermite interpolation of lambda(t) at tau1 = (1 - 1/sqrt(3))/2 and tau2 = (1 + 1/sqrt(3))/2
    const tau1 = 0.5 * (1.0 - INV_SQRT3);
    const tau2 = 0.5 * (1.0 + INV_SQRT3);

    const t1_2 = tau1 * tau1;
    const t1_3 = t1_2 * tau1;
    const a00 = 1.0 - 3.0 * t1_2 + 2.0 * t1_3;
    const a10 = dt * (tau1 - 2.0 * t1_2 + t1_3);
    const a01 = 3.0 * t1_2 - 2.0 * t1_3;
    const a11 = dt * (-t1_2 + t1_3);

    const t2_2 = tau2 * tau2;
    const t2_3 = t2_2 * tau2;
    const b00 = 1.0 - 3.0 * t2_2 + 2.0 * t2_3;
    const b10 = dt * (tau2 - 2.0 * t2_2 + t2_3);
    const b01 = 3.0 * t2_2 - 2.0 * t2_3;
    const b11 = dt * (-t2_2 + t2_3);

    const va00 = f64x2.splat(a00);
    const va10 = f64x2.splat(a10);
    const va01 = f64x2.splat(a01);
    const va11 = f64x2.splat(a11);

    const vb00 = f64x2.splat(b00);
    const vb10 = f64x2.splat(b10);
    const vb01 = f64x2.splat(b01);
    const vb11 = f64x2.splat(b11);

    for (i = 0; i < limit; i += 2) {
      const off = <usize>i << 3;
      const x0 = v128.load(outLambdaCurrPtr + off);
      const dx0 = v128.load(tmpPtr + off);
      const x1 = v128.load(lamNextCopyPtr + off);
      const dx1 = v128.load(k1Ptr + off);

      v128.store(
        lamQ1Ptr + off,
        f64x2.add(
          f64x2.add(f64x2.mul(va00, x0), f64x2.mul(va10, dx0)),
          f64x2.add(f64x2.mul(va01, x1), f64x2.mul(va11, dx1)),
        ),
      );
      v128.store(
        lamQ2Ptr + off,
        f64x2.add(
          f64x2.add(f64x2.mul(vb00, x0), f64x2.mul(vb10, dx0)),
          f64x2.add(f64x2.mul(vb01, x1), f64x2.mul(vb11, dx1)),
        ),
      );
    }
    if (i < nStates) {
      const off = <usize>i << 3;
      const x0 = load<f64>(outLambdaCurrPtr + off);
      const dx0 = load<f64>(tmpPtr + off);
      const x1 = load<f64>(lamNextCopyPtr + off);
      const dx1 = load<f64>(k1Ptr + off);
      store<f64>(lamQ1Ptr + off, a00 * x0 + a10 * dx0 + a01 * x1 + a11 * dx1);
      store<f64>(lamQ2Ptr + off, b00 * x0 + b10 * dx0 + b01 * x1 + b11 * dx1);
    }

    // Accumulate: gradP[p] += 0.5 * dt * sum_i (lamQ1[i] * JpQ1[i, p] + lamQ2[i] * JpQ2[i, p])
    const paramLimit = nParams & ~1;
    for (i = 0; i < nStates; i++) {
      const l1 = load<f64>(lamQ1Ptr + (<usize>i << 3)) * halfDt;
      const l2 = load<f64>(lamQ2Ptr + (<usize>i << 3)) * halfDt;
      if (l1 == 0.0 && l2 == 0.0) continue;
      const vl1 = f64x2.splat(l1);
      const vl2 = f64x2.splat(l2);
      const row1Ptr = jpQ1Ptr + (<usize>(i * nParams) << 3);
      const row2Ptr = jpQ2Ptr + (<usize>(i * nParams) << 3);
      let p: i32 = 0;
      for (; p < paramLimit; p += 2) {
        const off = <usize>p << 3;
        const contrib = f64x2.add(f64x2.mul(vl1, v128.load(row1Ptr + off)), f64x2.mul(vl2, v128.load(row2Ptr + off)));
        v128.store(accumGradPPtr + off, f64x2.add(v128.load(accumGradPPtr + off), contrib));
      }
      if (p < nParams) {
        const off = <usize>p << 3;
        store<f64>(
          accumGradPPtr + off,
          load<f64>(accumGradPPtr + off) + l1 * load<f64>(row1Ptr + off) + l2 * load<f64>(row2Ptr + off),
        );
      }
    }
  }

  return 1;
}

/**
 * Applies the discrete hybrid adjoint jump (saltation) update at an event `h(t, x) = 0`:
 *   `lambda^- = S^T * lambda^+`
 * where:
 *   - If `jacResetPtr == 0` (continuous state / pure mode switch):
 *     `S = I + ((f^+ - f^-) n^T) / (n^T f^-)`
 *   - If `jacResetPtr != 0` (`nStates x nStates` row-major `D = dDelta/dx` for reset `x^+ = Delta(x^-)`):
 *     `S = D + ((f^+ - D * f^-) n^T) / (n^T f^-)`
 *
 * `outLambdaMinusPtr` may alias `lambdaPlusPtr`.
 * Returns `1` if the saltation jump was applied (`|n^T f^-| > denomTol`), `0` on grazing/singular event
 * (in which case `D^T * lambda^+` or `lambda^+` is written without the singular division), or `-1` on invalid args.
 */
export function adjoint_saltation_apply(
  nStates: i32,
  lambdaPlusPtr: usize,
  fMinusPtr: usize,
  fPlusPtr: usize,
  normalPtr: usize,
  jacResetPtr: usize,
  denomTol: f64,
  outLambdaMinusPtr: usize,
): i32 {
  if (
    nStates <= 0 ||
    lambdaPlusPtr == 0 ||
    fMinusPtr == 0 ||
    fPlusPtr == 0 ||
    normalPtr == 0 ||
    outLambdaMinusPtr == 0
  ) {
    return -1;
  }

  const denom = dotProduct(normalPtr, fMinusPtr, nStates);
  const transversal = Math.abs(denom) > denomTol;
  const limit = nStates & ~1;

  if (jacResetPtr == 0) {
    if (!transversal) {
      if (outLambdaMinusPtr != lambdaPlusPtr) {
        memory.copy(outLambdaMinusPtr, lambdaPlusPtr, <usize>nStates << 3);
      }
      return 0;
    }

    // alpha = (lambda^+)^T * (f^+ - f^-) / (n^T f^-)
    let acc = f64x2(0.0, 0.0);
    let i: i32 = 0;
    for (; i < limit; i += 2) {
      const off = <usize>i << 3;
      const diff = f64x2.sub(v128.load(fPlusPtr + off), v128.load(fMinusPtr + off));
      acc = f64x2.add(acc, f64x2.mul(v128.load(lambdaPlusPtr + off), diff));
    }
    let num = f64x2.extract_lane(acc, 0) + f64x2.extract_lane(acc, 1);
    if (i < nStates) {
      const off = <usize>i << 3;
      num += load<f64>(lambdaPlusPtr + off) * (load<f64>(fPlusPtr + off) - load<f64>(fMinusPtr + off));
    }

    const alpha = num / denom;
    const vAlpha = f64x2.splat(alpha);
    for (i = 0; i < limit; i += 2) {
      const off = <usize>i << 3;
      v128.store(
        outLambdaMinusPtr + off,
        f64x2.add(v128.load(lambdaPlusPtr + off), f64x2.mul(vAlpha, v128.load(normalPtr + off))),
      );
    }
    if (i < nStates) {
      const off = <usize>i << 3;
      store<f64>(outLambdaMinusPtr + off, load<f64>(lambdaPlusPtr + off) + alpha * load<f64>(normalPtr + off));
    }
    return 1;
  }

  // General reset map D = dDelta/dx (row-major nStates x nStates):
  // outBuf = D^T * lambda^+
  const outBufPtr = ensureScratch(<usize>nStates << 3);
  memory.fill(outBufPtr, 0, <usize>nStates << 3);

  let num: f64 = 0.0;
  for (let i: i32 = 0; i < nStates; i++) {
    const rowPtr = jacResetPtr + (<usize>(i * nStates) << 3);
    const li = load<f64>(lambdaPlusPtr + (<usize>i << 3));

    if (li != 0.0) {
      const vli = f64x2.splat(li);
      let j: i32 = 0;
      for (; j < limit; j += 2) {
        const off = <usize>j << 3;
        v128.store(outBufPtr + off, f64x2.add(v128.load(outBufPtr + off), f64x2.mul(vli, v128.load(rowPtr + off))));
      }
      if (j < nStates) {
        const off = <usize>j << 3;
        store<f64>(outBufPtr + off, load<f64>(outBufPtr + off) + li * load<f64>(rowPtr + off));
      }

      if (transversal) {
        const dFmI = dotProduct(rowPtr, fMinusPtr, nStates);
        const fPlusI = load<f64>(fPlusPtr + (<usize>i << 3));
        num += li * (fPlusI - dFmI);
      }
    }
  }

  if (transversal) {
    const alpha = num / denom;
    const vAlpha = f64x2.splat(alpha);
    let j: i32 = 0;
    for (; j < limit; j += 2) {
      const off = <usize>j << 3;
      v128.store(
        outBufPtr + off,
        f64x2.add(v128.load(outBufPtr + off), f64x2.mul(vAlpha, v128.load(normalPtr + off))),
      );
    }
    if (j < nStates) {
      const off = <usize>j << 3;
      store<f64>(outBufPtr + off, load<f64>(outBufPtr + off) + alpha * load<f64>(normalPtr + off));
    }
  }

  memory.copy(outLambdaMinusPtr, outBufPtr, <usize>nStates << 3);
  return transversal ? 1 : 0;
}

/**
 * Vectorized quadrature over a packed trajectory of `lambda(t_k)` and `J_p(t_k)`:
 *   `outGradP[p] = int_{t_0}^{t_{nSteps-1}} (lambda(t)^T * J_p(t) + dg/dp(t)) dt`
 *
 * Memory layouts:
 * - `timesPtr`: `f64[nSteps]` (`t_0 <= t_1 <= ... <= t_{nSteps-1}`).
 * - `lambdasPtr`: `f64[nSteps * nStates]`, step `k` at offset `k * nStates`.
 * - `jpsPtr`: `f64[nSteps * nStates * nParams]`, step `k` row `i` param `p` at `(k * nStates + i) * nParams + p`.
 * - `dgDpPtr`: optional `f64[nSteps * nParams]` direct stage gradient at `k * nParams + p` (or `0` to omit).
 * - `rule`: `0` = Composite Trapezoidal rule; `1` = Composite generalized Simpson's rule on 3-point panels
 *   (exact quadratic integration on non-uniform grids, falling back to Trapezoidal on trailing/degenerate intervals).
 * - `outGradPPtr`: output `f64[nParams]` (zero-initialized by this kernel).
 *
 * Returns `1` on success, `0` on invalid arguments.
 */
export function adjoint_batch_quadrature(
  nSteps: i32,
  nStates: i32,
  nParams: i32,
  timesPtr: usize,
  lambdasPtr: usize,
  jpsPtr: usize,
  dgDpPtr: usize,
  rule: i32,
  outGradPPtr: usize,
): i32 {
  if (outGradPPtr != 0 && nParams > 0) {
    memory.fill(outGradPPtr, 0, <usize>nParams << 3);
  }
  if (nSteps < 2 || nStates <= 0 || nParams <= 0 || timesPtr == 0 || lambdasPtr == 0 || jpsPtr == 0 || outGradPPtr == 0) {
    return 0;
  }

  const jpStride = nStates * nParams;
  const paramBytes = <usize>nParams << 3;
  const paramLimit = nParams & ~1;

  if (rule == 1 && nSteps >= 3) {
    // Generalized 3-point Simpson's rule over pairs of intervals [t_k, t_{k+1}, t_{k+2}]
    const scratchPtr = ensureScratch(<usize>(3 * nParams) << 3);
    const v0Ptr = scratchPtr;
    const v1Ptr = v0Ptr + paramBytes;
    const v2Ptr = v1Ptr + paramBytes;

    evalLambdaDotJp(lambdasPtr, jpsPtr, dgDpPtr, nStates, nParams, v0Ptr);

    let k: i32 = 0;
    while (k + 2 < nSteps) {
      const t0 = load<f64>(timesPtr + (<usize>k << 3));
      const t1 = load<f64>(timesPtr + (<usize>(k + 1) << 3));
      const t2 = load<f64>(timesPtr + (<usize>(k + 2) << 3));
      const h0 = t1 - t0;
      const h1 = t2 - t1;

      const lam1Ptr = lambdasPtr + (<usize>((k + 1) * nStates) << 3);
      const jp1Ptr = jpsPtr + (<usize>((k + 1) * jpStride) << 3);
      const dg1Ptr = dgDpPtr != 0 ? dgDpPtr + (<usize>((k + 1) * nParams) << 3) : 0;
      evalLambdaDotJp(lam1Ptr, jp1Ptr, dg1Ptr, nStates, nParams, v1Ptr);

      const lam2Ptr = lambdasPtr + (<usize>((k + 2) * nStates) << 3);
      const jp2Ptr = jpsPtr + (<usize>((k + 2) * jpStride) << 3);
      const dg2Ptr = dgDpPtr != 0 ? dgDpPtr + (<usize>((k + 2) * nParams) << 3) : 0;
      evalLambdaDotJp(lam2Ptr, jp2Ptr, dg2Ptr, nStates, nParams, v2Ptr);

      let w0: f64 = 0.0;
      let w1: f64 = 0.0;
      let w2: f64 = 0.0;
      if (h0 > 0.0 && h1 > 0.0) {
        const H = h0 + h1;
        w0 = (H / 6.0) * (2.0 - h1 / h0);
        w1 = (H * H * H) / (6.0 * h0 * h1);
        w2 = (H / 6.0) * (2.0 - h0 / h1);
      } else {
        if (h0 > 0.0) {
          w0 += 0.5 * h0;
          w1 += 0.5 * h0;
        }
        if (h1 > 0.0) {
          w1 += 0.5 * h1;
          w2 += 0.5 * h1;
        }
      }

      const vw0 = f64x2.splat(w0);
      const vw1 = f64x2.splat(w1);
      const vw2 = f64x2.splat(w2);
      let p: i32 = 0;
      for (; p < paramLimit; p += 2) {
        const off = <usize>p << 3;
        const panel = f64x2.add(
          f64x2.add(f64x2.mul(vw0, v128.load(v0Ptr + off)), f64x2.mul(vw1, v128.load(v1Ptr + off))),
          f64x2.mul(vw2, v128.load(v2Ptr + off)),
        );
        v128.store(outGradPPtr + off, f64x2.add(v128.load(outGradPPtr + off), panel));
      }
      if (p < nParams) {
        const off = <usize>p << 3;
        store<f64>(
          outGradPPtr + off,
          load<f64>(outGradPPtr + off) +
            w0 * load<f64>(v0Ptr + off) +
            w1 * load<f64>(v1Ptr + off) +
            w2 * load<f64>(v2Ptr + off),
        );
      }

      memory.copy(v0Ptr, v2Ptr, paramBytes);
      k += 2;
    }

    // Trailing single interval if nSteps is even
    if (k + 1 < nSteps) {
      const dt = load<f64>(timesPtr + (<usize>(k + 1) << 3)) - load<f64>(timesPtr + (<usize>k << 3));
      if (dt > 0.0) {
        const lam1Ptr = lambdasPtr + (<usize>((k + 1) * nStates) << 3);
        const jp1Ptr = jpsPtr + (<usize>((k + 1) * jpStride) << 3);
        const dg1Ptr = dgDpPtr != 0 ? dgDpPtr + (<usize>((k + 1) * nParams) << 3) : 0;
        evalLambdaDotJp(lam1Ptr, jp1Ptr, dg1Ptr, nStates, nParams, v1Ptr);

        const halfDt = 0.5 * dt;
        const vHalfDt = f64x2.splat(halfDt);
        let p: i32 = 0;
        for (; p < paramLimit; p += 2) {
          const off = <usize>p << 3;
          const trap = f64x2.mul(vHalfDt, f64x2.add(v128.load(v0Ptr + off), v128.load(v1Ptr + off)));
          v128.store(outGradPPtr + off, f64x2.add(v128.load(outGradPPtr + off), trap));
        }
        if (p < nParams) {
          const off = <usize>p << 3;
          store<f64>(outGradPPtr + off, load<f64>(outGradPPtr + off) + halfDt * (load<f64>(v0Ptr + off) + load<f64>(v1Ptr + off)));
        }
      }
    }

    return 1;
  }

  // Composite Trapezoidal rule
  const scratchPtr = ensureScratch(<usize>(2 * nParams) << 3);
  let vPrevPtr = scratchPtr;
  let vCurrPtr = scratchPtr + paramBytes;

  evalLambdaDotJp(lambdasPtr, jpsPtr, dgDpPtr, nStates, nParams, vPrevPtr);

  for (let k: i32 = 1; k < nSteps; k++) {
    const lamKPtr = lambdasPtr + (<usize>(k * nStates) << 3);
    const jpKPtr = jpsPtr + (<usize>(k * jpStride) << 3);
    const dgKPtr = dgDpPtr != 0 ? dgDpPtr + (<usize>(k * nParams) << 3) : 0;
    evalLambdaDotJp(lamKPtr, jpKPtr, dgKPtr, nStates, nParams, vCurrPtr);

    const dt = load<f64>(timesPtr + (<usize>k << 3)) - load<f64>(timesPtr + (<usize>(k - 1) << 3));
    if (dt > 0.0) {
      const halfDt = 0.5 * dt;
      const vHalfDt = f64x2.splat(halfDt);
      let p: i32 = 0;
      for (; p < paramLimit; p += 2) {
        const off = <usize>p << 3;
        const trap = f64x2.mul(vHalfDt, f64x2.add(v128.load(vPrevPtr + off), v128.load(vCurrPtr + off)));
        v128.store(outGradPPtr + off, f64x2.add(v128.load(outGradPPtr + off), trap));
      }
      if (p < nParams) {
        const off = <usize>p << 3;
        store<f64>(
          outGradPPtr + off,
          load<f64>(outGradPPtr + off) + halfDt * (load<f64>(vPrevPtr + off) + load<f64>(vCurrPtr + off)),
        );
      }
    }

    // Swap rotating buffers
    const tmp = vPrevPtr;
    vPrevPtr = vCurrPtr;
    vCurrPtr = tmp;
  }

  return 1;
}
