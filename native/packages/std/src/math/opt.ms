// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation numerical optimization: 1D Golden Section & Brent minimization,
// Nelder-Mead simplex, dense BFGS, and limited-memory L-BFGS (Nocedal two-loop recursion).
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { abs, isNaN, max, sqrt } from "@modelscript/std/core/math";

const F64_EPS: f64 = 2.220446049250313e-16;
// (sqrt(5) - 1) / 2
const GOLDEN_RATIO_INV: f64 = 0.6180339887498949;
// (3 - sqrt(5)) / 2 = 1 - GOLDEN_RATIO_INV
const GOLDEN_C: f64 = 0.3819660112501051;

// Standard Nelder-Mead simplex coefficients.
const NM_ALPHA: f64 = 1.0;
const NM_GAMMA: f64 = 2.0;
const NM_RHO: f64 = 0.5;
const NM_SIGMA: f64 = 0.5;
const NM_DEFAULT_STEP: f64 = 0.05;

// Armijo backtracking line-search & curvature safeguard parameters.
const ARMIJO_C1: f64 = 1e-4;
const ARMIJO_BACKTRACK: f64 = 0.5;
const ARMIJO_MAX_STEPS: isize = 60;
const CURVATURE_REL_EPS: f64 = 1e-12;

export struct OptResult {
  x: f64;
  fx: f64;
  iters: isize;
  converged: bool;
}

export struct MultiOptResult {
  fx: f64;
  gradNorm: f64;
  iters: isize;
  evals: isize;
  converged: bool;
}

function isFiniteF64(x: f64): bool {
  let inf = 1.0 / 0.0;
  return x == x && x > -inf && x < inf;
}

function vecDot(a: f64*, b: f64*, n: isize): f64 {
  unsafe {
    let sum = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      sum += a[i] * b[i];
    }
    return sum;
  }
}

function vecNorm(a: f64*, n: isize): f64 {
  unsafe {
    let maxAbs = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let v = abs(a[i]);
      if (isNaN(v)) return v;
      if (v > maxAbs) maxAbs = v;
    }
    if (maxAbs == 0.0 || !isFiniteF64(maxAbs)) return maxAbs;
    let inv = 1.0 / maxAbs;
    let sumSq = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let t = a[i] * inv;
      sumSq += t * t;
    }
    return maxAbs * sqrt(sumSq);
  }
}

function vecCopy(dst: f64*, src: f64*, n: isize): void {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      dst[i] = src[i];
    }
  }
}

function setIdentity(h: f64*, n: isize): void {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      let row = i * n;
      for (let j: isize = 0; j < n; j += 1) {
        h[row + j] = 1.0 if i == j else 0.0;
      }
    }
  }
}

function setScaledIdentity(h: f64*, scale: f64, n: isize): void {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      let row = i * n;
      for (let j: isize = 0; j < n; j += 1) {
        h[row + j] = scale if i == j else 0.0;
      }
    }
  }
}

// 1D Golden-section minimization of unimodal `f(x, ctx)` on bracket [a, b].
// Swaps bounds if `a > b`. Returns `converged = false` for invalid bounds, `tol <= 0`, or `maxIter <= 0`.
export function goldenSectionMin(
  f: (f64, usize) => f64,
  ctx: usize,
  a: f64,
  b: f64,
  tol: f64,
  maxIter: isize
): OptResult {
  let nan = 0.0 / 0.0;
  if (!isFiniteF64(a) || !isFiniteF64(b) || !isFiniteF64(tol) || tol <= 0.0 || maxIter <= 0) {
    return OptResult { x: a, fx: nan, iters: 0, converged: false };
  }
  let lo = a;
  let hi = b;
  if (lo > hi) {
    lo = b;
    hi = a;
  }
  if (lo == hi) {
    let flo = f(lo, ctx);
    return OptResult { x: lo, fx: flo, iters: 0, converged: isFiniteF64(flo) };
  }

  let c = hi - GOLDEN_RATIO_INV * (hi - lo);
  let d = lo + GOLDEN_RATIO_INV * (hi - lo);
  let fc = f(c, ctx);
  let fd = f(d, ctx);
  if (!isFiniteF64(fc) || !isFiniteF64(fd)) {
    if (isFiniteF64(fc)) return OptResult { x: c, fx: fc, iters: 0, converged: false };
    if (isFiniteF64(fd)) return OptResult { x: d, fx: fd, iters: 0, converged: false };
    return OptResult { x: lo, fx: nan, iters: 0, converged: false };
  }

  for (let iter: isize = 1; iter <= maxIter; iter += 1) {
    let mid = 0.5 * (lo + hi);
    let stopTol = max(tol, 4.0 * F64_EPS * abs(mid));
    if (abs(hi - lo) <= stopTol || c == d || lo == mid || hi == mid) {
      if (fc <= fd) {
        return OptResult { x: c, fx: fc, iters: iter, converged: true };
      }
      return OptResult { x: d, fx: fd, iters: iter, converged: true };
    }

    if (fc < fd) {
      hi = d;
      d = c;
      fd = fc;
      c = hi - GOLDEN_RATIO_INV * (hi - lo);
      fc = f(c, ctx);
      if (!isFiniteF64(fc)) {
        return OptResult { x: d, fx: fd, iters: iter, converged: false };
      }
    } else {
      lo = c;
      c = d;
      fc = fd;
      d = lo + GOLDEN_RATIO_INV * (hi - lo);
      fd = f(d, ctx);
      if (!isFiniteF64(fd)) {
        return OptResult { x: c, fx: fc, iters: iter, converged: false };
      }
    }
  }

  if (fc <= fd) {
    return OptResult { x: c, fx: fc, iters: maxIter, converged: false };
  }
  return OptResult { x: d, fx: fd, iters: maxIter, converged: false };
}

// 1D Brent minimization combining parabolic interpolation with golden-section safeguard.
// Swaps bounds if `a > b`. Superlinear convergence on smooth unimodal functions.
export function brentMin1D(
  f: (f64, usize) => f64,
  ctx: usize,
  a: f64,
  b: f64,
  tol: f64,
  maxIter: isize
): OptResult {
  let nan = 0.0 / 0.0;
  if (!isFiniteF64(a) || !isFiniteF64(b) || !isFiniteF64(tol) || tol <= 0.0 || maxIter <= 0) {
    return OptResult { x: a, fx: nan, iters: 0, converged: false };
  }
  let lo = a;
  let hi = b;
  if (lo > hi) {
    lo = b;
    hi = a;
  }
  if (lo == hi) {
    let flo = f(lo, ctx);
    return OptResult { x: lo, fx: flo, iters: 0, converged: isFiniteF64(flo) };
  }

  let x = lo + GOLDEN_C * (hi - lo);
  let w = x;
  let v = x;
  let fx = f(x, ctx);
  if (!isFiniteF64(fx)) {
    return OptResult { x: x, fx: fx, iters: 0, converged: false };
  }
  let fw = fx;
  let fv = fx;
  let d = 0.0;
  let e = 0.0;

  for (let iter: isize = 1; iter <= maxIter; iter += 1) {
    let xm = 0.5 * (lo + hi);
    let tol1 = 4.0 * F64_EPS * abs(x) + 0.25 * tol;
    let tol2 = 2.0 * tol1;

    if (abs(x - xm) <= tol2 - 0.5 * (hi - lo)) {
      return OptResult { x: x, fx: fx, iters: iter, converged: true };
    }

    let useGolden = true;
    if (abs(e) > tol1) {
      let r = (x - w) * (fx - fv);
      let q = (x - v) * (fx - fw);
      let p = (x - v) * q - (x - w) * r;
      q = 2.0 * (q - r);
      if (q > 0.0) {
        p = -p;
      } else {
        q = -q;
      }
      let etemp = e;
      e = d;
      if (q != 0.0 && abs(p) < abs(0.5 * q * etemp) && p > q * (lo - x) && p < q * (hi - x)) {
        d = p / q;
        let uCand = x + d;
        if (uCand - lo < tol2 || hi - uCand < tol2) {
          d = tol1 if xm >= x else -tol1;
        }
        useGolden = false;
      }
    }
    if (useGolden) {
      e = (hi - x) if x < xm else (lo - x);
      d = GOLDEN_C * e;
    }

    let step = d if abs(d) >= tol1 else (tol1 if d >= 0.0 else -tol1);
    let u = x + step;
    let fu = f(u, ctx);
    if (!isFiniteF64(fu)) {
      return OptResult { x: x, fx: fx, iters: iter, converged: false };
    }

    // Use strict `<` so IEEE-754 rounding ties near a smooth minimum do not discard
    // the better point and drift to the edge of the sqrt(eps) flat plateau.
    if (fu < fx) {
      if (u < x) {
        hi = x;
      } else {
        lo = x;
      }
      v = w;
      fv = fw;
      w = x;
      fw = fx;
      x = u;
      fx = fu;
    } else {
      if (u < x) {
        lo = u;
      } else {
        hi = u;
      }
      if (fu <= fw || w == x) {
        v = w;
        fv = fw;
        w = u;
        fw = fu;
      } else if (fu <= fv || v == x || v == w) {
        v = u;
        fv = fu;
      }
    }
  }

  return OptResult { x: x, fx: fx, iters: maxIter, converged: false };
}

// Derivative-free Nelder-Mead simplex minimization of `f(x, n, ctx)`.
// Scratch requirements:
//   `simplexWork` length >= `(n + 1) * n`
//   `fWork` length >= `n + 1`
//   `scratchWork` length >= `4 * n` (`centroid, xr, xe, xc`)
// Uses `xOut[0..n]` as initial guess and writes the best vertex back into `xOut`.
// `MultiOptResult.gradNorm` reports the final simplex L-infinity parameter radius.
export function nelderMead(
  f: (f64*, isize, usize) => f64,
  ctx: usize,
  xOut: f64*,
  simplexWork: f64*,
  fWork: f64*,
  scratchWork: f64*,
  n: isize,
  step: f64,
  tol: f64,
  maxIter: isize
): MultiOptResult {
  unsafe {
    let nan = 0.0 / 0.0;
    if (n <= 0 || !isFiniteF64(step) || !isFiniteF64(tol) || tol <= 0.0 || maxIter <= 0) {
      return MultiOptResult { fx: nan, gradNorm: nan, iters: 0, evals: 0, converged: false };
    }

    let centroid = &scratchWork[0];
    let xr = &scratchWork[n];
    let xe = &scratchWork[2 * n];
    let xc = &scratchWork[3 * n];
    let initStep = NM_DEFAULT_STEP if step == 0.0 else step;
    let numVerts = n + 1;

    // Build initial simplex around xOut.
    vecCopy(&simplexWork[0], xOut, n);
    for (let k: isize = 1; k < numVerts; k += 1) {
      let vk = &simplexWork[k * n];
      vecCopy(vk, xOut, n);
      vk[k - 1] += initStep;
    }

    let evals: isize = 0;
    for (let k: isize = 0; k < numVerts; k += 1) {
      let fk = f(&simplexWork[k * n], n, ctx);
      evals += 1;
      if (!isFiniteF64(fk)) {
        return MultiOptResult { fx: fk, gradNorm: nan, iters: 0, evals: evals, converged: false };
      }
      fWork[k] = fk;
    }

    let invN = 1.0 / (n as f64);

    for (let iter: isize = 1; iter <= maxIter; iter += 1) {
      // Identify best, worst, and second-worst vertices.
      let iBest: isize = 0;
      let iWorst: isize = 0;
      for (let k: isize = 1; k < numVerts; k += 1) {
        if (fWork[k] < fWork[iBest]) iBest = k;
        if (fWork[k] > fWork[iWorst]) iWorst = k;
      }
      let iSecondWorst: isize = iBest;
      for (let k: isize = 0; k < numVerts; k += 1) {
        if (k != iWorst && fWork[k] > fWork[iSecondWorst]) {
          iSecondWorst = k;
        }
      }

      let fBest = fWork[iBest];
      let fWorst = fWork[iWorst];
      let fSecond = fWork[iSecondWorst];
      let vBest = &simplexWork[iBest * n];
      let vWorst = &simplexWork[iWorst * n];

      let xSpread = 0.0;
      for (let k: isize = 0; k < numVerts; k += 1) {
        if (k == iBest) continue;
        let vk = &simplexWork[k * n];
        for (let i: isize = 0; i < n; i += 1) {
          let d = abs(vk[i] - vBest[i]);
          if (d > xSpread) xSpread = d;
        }
      }
      let fSpread = fWorst - fBest;
      if (fSpread <= tol && xSpread <= tol) {
        vecCopy(xOut, vBest, n);
        return MultiOptResult {
          fx: fBest,
          gradNorm: xSpread,
          iters: iter - 1,
          evals: evals,
          converged: true,
        };
      }

      // Centroid of all vertices except iWorst.
      for (let i: isize = 0; i < n; i += 1) {
        centroid[i] = 0.0;
      }
      for (let k: isize = 0; k < numVerts; k += 1) {
        if (k == iWorst) continue;
        let vk = &simplexWork[k * n];
        for (let i: isize = 0; i < n; i += 1) {
          centroid[i] += vk[i];
        }
      }
      for (let i: isize = 0; i < n; i += 1) {
        centroid[i] *= invN;
      }

      // Reflection: xr = c + alpha * (c - worst).
      for (let i: isize = 0; i < n; i += 1) {
        xr[i] = centroid[i] + NM_ALPHA * (centroid[i] - vWorst[i]);
      }
      let fr = f(xr, n, ctx);
      evals += 1;

      let needShrink = false;
      if (isFiniteF64(fr) && fr < fBest) {
        // Expansion: xe = c + gamma * (xr - c).
        for (let i: isize = 0; i < n; i += 1) {
          xe[i] = centroid[i] + NM_GAMMA * (xr[i] - centroid[i]);
        }
        let fe = f(xe, n, ctx);
        evals += 1;
        if (isFiniteF64(fe) && fe < fr) {
          vecCopy(vWorst, xe, n);
          fWork[iWorst] = fe;
        } else {
          vecCopy(vWorst, xr, n);
          fWork[iWorst] = fr;
        }
      } else if (isFiniteF64(fr) && fr < fSecond) {
        vecCopy(vWorst, xr, n);
        fWork[iWorst] = fr;
      } else if (isFiniteF64(fr) && fr < fWorst) {
        // Outside contraction: xc = c + rho * (xr - c).
        for (let i: isize = 0; i < n; i += 1) {
          xc[i] = centroid[i] + NM_RHO * (xr[i] - centroid[i]);
        }
        let fc = f(xc, n, ctx);
        evals += 1;
        if (isFiniteF64(fc) && fc <= fr) {
          vecCopy(vWorst, xc, n);
          fWork[iWorst] = fc;
        } else {
          needShrink = true;
        }
      } else {
        // Inside contraction: xc = c + rho * (worst - c).
        for (let i: isize = 0; i < n; i += 1) {
          xc[i] = centroid[i] + NM_RHO * (vWorst[i] - centroid[i]);
        }
        let fc = f(xc, n, ctx);
        evals += 1;
        if (isFiniteF64(fc) && fc < fWorst) {
          vecCopy(vWorst, xc, n);
          fWork[iWorst] = fc;
        } else {
          needShrink = true;
        }
      }

      if (needShrink) {
        for (let k: isize = 0; k < numVerts; k += 1) {
          if (k == iBest) continue;
          let vk = &simplexWork[k * n];
          for (let i: isize = 0; i < n; i += 1) {
            vk[i] = vBest[i] + NM_SIGMA * (vk[i] - vBest[i]);
          }
          let fk = f(vk, n, ctx);
          evals += 1;
          if (!isFiniteF64(fk)) {
            vecCopy(xOut, vBest, n);
            return MultiOptResult {
              fx: fBest,
              gradNorm: xSpread,
              iters: iter,
              evals: evals,
              converged: false,
            };
          }
          fWork[k] = fk;
        }
      }
    }

    // Return best vertex found on iteration limit.
    let iBest: isize = 0;
    for (let k: isize = 1; k < numVerts; k += 1) {
      if (fWork[k] < fWork[iBest]) iBest = k;
    }
    let vBest = &simplexWork[iBest * n];
    let xSpread = 0.0;
    for (let k: isize = 0; k < numVerts; k += 1) {
      if (k == iBest) continue;
      let vk = &simplexWork[k * n];
      for (let i: isize = 0; i < n; i += 1) {
        let d = abs(vk[i] - vBest[i]);
        if (d > xSpread) xSpread = d;
      }
    }
    vecCopy(xOut, vBest, n);
    return MultiOptResult {
      fx: fWork[iBest],
      gradNorm: xSpread,
      iters: maxIter,
      evals: evals,
      converged: false,
    };
  }
}

// Dense BFGS quasi-Newton minimization with Armijo backtracking line search.
// `fg(x, gradOut, n, ctx)` computes objective value and writes its gradient into `gradOut`.
// Scratch requirements:
//   `hWork` length >= `n * n` (inverse Hessian approximation, initialized to identity)
//   `work` length >= `6 * n` (`g, gNew, p, s, y, hy`)
// Uses `xOut[0..n]` as initial guess and updates it in place.
export function bfgsMinimize(
  fg: (f64*, f64*, isize, usize) => f64,
  ctx: usize,
  xOut: f64*,
  hWork: f64*,
  work: f64*,
  n: isize,
  gradTol: f64,
  maxIter: isize
): MultiOptResult {
  unsafe {
    let nan = 0.0 / 0.0;
    if (n <= 0 || !isFiniteF64(gradTol) || gradTol <= 0.0 || maxIter <= 0) {
      return MultiOptResult { fx: nan, gradNorm: nan, iters: 0, evals: 0, converged: false };
    }

    let g = &work[0];
    let gNew = &work[n];
    let p = &work[2 * n];
    let s = &work[3 * n]; // Reused as xTry during Armijo line search.
    let y = &work[4 * n];
    let hy = &work[5 * n];

    let fx = fg(xOut, g, n, ctx);
    let evals: isize = 1;
    let gradNorm = vecNorm(g, n);
    if (!isFiniteF64(fx) || !isFiniteF64(gradNorm)) {
      return MultiOptResult { fx: fx, gradNorm: gradNorm, iters: 0, evals: evals, converged: false };
    }
    if (gradNorm <= gradTol) {
      return MultiOptResult { fx: fx, gradNorm: gradNorm, iters: 0, evals: evals, converged: true };
    }

    setIdentity(hWork, n);
    let firstUpdate = true;

    for (let iter: isize = 1; iter <= maxIter; iter += 1) {
      // Search direction: p = -H * g.
      for (let i: isize = 0; i < n; i += 1) {
        let row = i * n;
        let sum = 0.0;
        for (let j: isize = 0; j < n; j += 1) {
          sum += hWork[row + j] * g[j];
        }
        p[i] = -sum;
      }

      let gp = vecDot(g, p, n);
      let usedSteepest = false;
      if (!isFiniteF64(gp) || gp >= 0.0) {
        setIdentity(hWork, n);
        firstUpdate = true;
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = -g[i];
        }
        gp = vecDot(g, p, n);
        usedSteepest = true;
      }

      // Armijo backtracking line search; retry once with steepest descent if quasi-Newton fails.
      let accepted = false;
      let fTry = fx;
      for (let attempt: isize = 0; attempt < 2; attempt += 1) {
        let alpha = 1.0;
        for (let ls: isize = 0; ls < ARMIJO_MAX_STEPS; ls += 1) {
          let changed = false;
          for (let i: isize = 0; i < n; i += 1) {
            let cand = xOut[i] + alpha * p[i];
            if (cand != xOut[i]) changed = true;
            s[i] = cand;
          }
          if (!changed) break;

          fTry = fg(s, gNew, n, ctx);
          evals += 1;
          if (isFiniteF64(fTry) && fTry <= fx + ARMIJO_C1 * alpha * gp) {
            let gNewNorm = vecNorm(gNew, n);
            if (isFiniteF64(gNewNorm)) {
              accepted = true;
              break;
            }
          }
          alpha *= ARMIJO_BACKTRACK;
        }

        if (accepted || usedSteepest) break;
        setIdentity(hWork, n);
        firstUpdate = true;
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = -g[i];
        }
        gp = vecDot(g, p, n);
        usedSteepest = true;
      }

      if (!accepted) {
        return MultiOptResult {
          fx: fx,
          gradNorm: gradNorm,
          iters: iter,
          evals: evals,
          converged: false,
        };
      }

      // Commit step: s = xNew - xOut, y = gNew - g, xOut = xNew, g = gNew.
      for (let i: isize = 0; i < n; i += 1) {
        let xNew = s[i];
        s[i] = xNew - xOut[i];
        xOut[i] = xNew;
        y[i] = gNew[i] - g[i];
        g[i] = gNew[i];
      }
      fx = fTry;
      gradNorm = vecNorm(g, n);
      if (gradNorm <= gradTol) {
        return MultiOptResult {
          fx: fx,
          gradNorm: gradNorm,
          iters: iter,
          evals: evals,
          converged: true,
        };
      }

      // BFGS inverse-Hessian update with curvature safeguard.
      let sy = vecDot(s, y, n);
      let sNorm = vecNorm(s, n);
      let yNorm = vecNorm(y, n);
      if (isFiniteF64(sy) && sy > CURVATURE_REL_EPS * sNorm * yNorm) {
        if (firstUpdate) {
          let yy = vecDot(y, y, n);
          if (isFiniteF64(yy) && yy > 0.0) {
            setScaledIdentity(hWork, sy / yy, n);
          }
          firstUpdate = false;
        }

        for (let i: isize = 0; i < n; i += 1) {
          let row = i * n;
          let sum = 0.0;
          for (let j: isize = 0; j < n; j += 1) {
            sum += hWork[row + j] * y[j];
          }
          hy[i] = sum;
        }
        let yHy = vecDot(y, hy, n);
        let invSy = 1.0 / sy;
        let coeff = (sy + yHy) * invSy * invSy;
        if (isFiniteF64(coeff) && isFiniteF64(invSy)) {
          for (let i: isize = 0; i < n; i += 1) {
            let row = i * n;
            let si = s[i];
            let hyi = hy[i];
            for (let j: isize = 0; j < n; j += 1) {
              hWork[row + j] += coeff * si * s[j] - invSy * (hyi * s[j] + si * hy[j]);
            }
          }
        }
      }
    }

    return MultiOptResult {
      fx: fx,
      gradNorm: gradNorm,
      iters: maxIter,
      evals: evals,
      converged: false,
    };
  }
}

// Limited-memory BFGS (L-BFGS) minimization using Nocedal's two-loop recursion
// and an Armijo backtracking line search.
// `fg(x, gradOut, n, ctx)` computes objective value and writes its gradient into `gradOut`.
// Scratch requirement:
//   `work` length >= `2 * m * n + 2 * m + 5 * n`
//   (`sHist[m*n], yHist[m*n], rho[m], alpha[m], g[n], gNew[n], p[n], q[n], xTry[n]`)
// Uses `xOut[0..n]` as initial guess and updates it in place.
export function lbfgsMinimize(
  fg: (f64*, f64*, isize, usize) => f64,
  ctx: usize,
  xOut: f64*,
  work: f64*,
  n: isize,
  m: isize,
  gradTol: f64,
  maxIter: isize
): MultiOptResult {
  unsafe {
    let nan = 0.0 / 0.0;
    if (n <= 0 || m <= 0 || !isFiniteF64(gradTol) || gradTol <= 0.0 || maxIter <= 0) {
      return MultiOptResult { fx: nan, gradNorm: nan, iters: 0, evals: 0, converged: false };
    }

    let mn = m * n;
    let sHist = &work[0];
    let yHist = &work[mn];
    let rho = &work[2 * mn];
    let alphaHist = &work[2 * mn + m];
    let g = &work[2 * mn + 2 * m];
    let gNew = &work[2 * mn + 2 * m + n];
    let p = &work[2 * mn + 2 * m + 2 * n];
    let q = &work[2 * mn + 2 * m + 3 * n];
    let xTry = &work[2 * mn + 2 * m + 4 * n];

    let fx = fg(xOut, g, n, ctx);
    let evals: isize = 1;
    let gradNorm = vecNorm(g, n);
    if (!isFiniteF64(fx) || !isFiniteF64(gradNorm)) {
      return MultiOptResult { fx: fx, gradNorm: gradNorm, iters: 0, evals: evals, converged: false };
    }
    if (gradNorm <= gradTol) {
      return MultiOptResult { fx: fx, gradNorm: gradNorm, iters: 0, evals: evals, converged: true };
    }

    let head: isize = 0;
    let histCount: isize = 0;

    for (let iter: isize = 1; iter <= maxIter; iter += 1) {
      // Nocedal two-loop recursion to compute search direction p = -H_k * g_k.
      vecCopy(q, g, n);
      for (let t: isize = 0; t < histCount; t += 1) {
        let idx = head - 1 - t;
        if (idx < 0) idx += m;
        let sVec = &sHist[idx * n];
        let yVec = &yHist[idx * n];
        let a = rho[idx] * vecDot(sVec, q, n);
        alphaHist[idx] = a;
        for (let i: isize = 0; i < n; i += 1) {
          q[i] -= a * yVec[i];
        }
      }

      let gamma = 1.0;
      if (histCount > 0) {
        let newest = head - 1;
        if (newest < 0) newest += m;
        let sLast = &sHist[newest * n];
        let yLast = &yHist[newest * n];
        let syLast = vecDot(sLast, yLast, n);
        let yyLast = vecDot(yLast, yLast, n);
        if (isFiniteF64(syLast) && isFiniteF64(yyLast) && syLast > 0.0 && yyLast > 0.0) {
          gamma = syLast / yyLast;
        }
      }

      for (let i: isize = 0; i < n; i += 1) {
        p[i] = gamma * q[i];
      }

      let t: isize = histCount;
      while (t > 0) {
        t -= 1;
        let idx = head - 1 - t;
        if (idx < 0) idx += m;
        let sVec = &sHist[idx * n];
        let yVec = &yHist[idx * n];
        let beta = rho[idx] * vecDot(yVec, p, n);
        let diff = alphaHist[idx] - beta;
        for (let i: isize = 0; i < n; i += 1) {
          p[i] += diff * sVec[i];
        }
      }

      for (let i: isize = 0; i < n; i += 1) {
        p[i] = -p[i];
      }

      let gp = vecDot(g, p, n);
      let usedSteepest = false;
      if (!isFiniteF64(gp) || gp >= 0.0) {
        head = 0;
        histCount = 0;
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = -g[i];
        }
        gp = vecDot(g, p, n);
        usedSteepest = true;
      }

      // Armijo backtracking line search; retry once with steepest descent on failure.
      let accepted = false;
      let fTry = fx;
      for (let attempt: isize = 0; attempt < 2; attempt += 1) {
        let alpha = 1.0;
        for (let ls: isize = 0; ls < ARMIJO_MAX_STEPS; ls += 1) {
          let changed = false;
          for (let i: isize = 0; i < n; i += 1) {
            let cand = xOut[i] + alpha * p[i];
            if (cand != xOut[i]) changed = true;
            xTry[i] = cand;
          }
          if (!changed) break;

          fTry = fg(xTry, gNew, n, ctx);
          evals += 1;
          if (isFiniteF64(fTry) && fTry <= fx + ARMIJO_C1 * alpha * gp) {
            let gNewNorm = vecNorm(gNew, n);
            if (isFiniteF64(gNewNorm)) {
              accepted = true;
              break;
            }
          }
          alpha *= ARMIJO_BACKTRACK;
        }

        if (accepted || usedSteepest) break;
        head = 0;
        histCount = 0;
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = -g[i];
        }
        gp = vecDot(g, p, n);
        usedSteepest = true;
      }

      if (!accepted) {
        return MultiOptResult {
          fx: fx,
          gradNorm: gradNorm,
          iters: iter,
          evals: evals,
          converged: false,
        };
      }

      // Reuse q = s = xTry - xOut and p = y = gNew - g to avoid clobbering history if curvature fails.
      for (let i: isize = 0; i < n; i += 1) {
        let xNew = xTry[i];
        q[i] = xNew - xOut[i];
        xOut[i] = xNew;
        p[i] = gNew[i] - g[i];
        g[i] = gNew[i];
      }
      fx = fTry;
      gradNorm = vecNorm(g, n);
      if (gradNorm <= gradTol) {
        return MultiOptResult {
          fx: fx,
          gradNorm: gradNorm,
          iters: iter,
          evals: evals,
          converged: true,
        };
      }

      // Ring-buffer curvature update with safeguard.
      let sy = vecDot(q, p, n);
      let sNorm = vecNorm(q, n);
      let yNorm = vecNorm(p, n);
      if (isFiniteF64(sy) && sy > CURVATURE_REL_EPS * sNorm * yNorm) {
        vecCopy(&sHist[head * n], q, n);
        vecCopy(&yHist[head * n], p, n);
        rho[head] = 1.0 / sy;
        head += 1;
        if (head == m) head = 0;
        if (histCount < m) histCount += 1;
      }
    }

    return MultiOptResult {
      fx: fx,
      gradNorm: gradNorm,
      iters: maxIter,
      evals: evals,
      converged: false,
    };
  }
}
