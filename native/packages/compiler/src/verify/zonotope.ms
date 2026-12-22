// SPDX-License-Identifier: AGPL-3.0-or-later
// Correlation-preserving Affine Arithmetic / Zonotope domain for certified
// floating-point rounding error bounds and cyber-physical reachability enclosures.
import { alloc } from "@modelscript/std/mem/arena";
import { Interval, ivRange, nextDown, nextUp } from "./interval";

export const MAX_ZONO_GENS: i32 = 16;
const ZONO_F64_EPS: f64 = 1.1102230246251568e-16;

function zAbs(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export class Zonotope {
  center: f64;
  gens: f64*;
  genCount: i32;
  err: f64;

  constructor(center: f64, genCount: i32, err: f64) {
    let gc = genCount if genCount <= MAX_ZONO_GENS else MAX_ZONO_GENS;
    this.center = center;
    this.genCount = gc;
    this.err = err;
    unsafe { this.gens = alloc((MAX_ZONO_GENS * 8) as usize) as f64*; }
    let i: i32 = 0;
    while (i < MAX_ZONO_GENS) {
      unsafe { this.gens[i] = 0.0; }
      i += 1;
    }
  }

  radius(): f64 {
    let r: f64 = this.err;
    let i: i32 = 0;
    while (i < this.genCount) {
      unsafe { r = nextUp(r + zAbs(this.gens[i])); }
      i += 1;
    }
    return r;
  }

  lo(): f64 {
    return nextDown(this.center - this.radius());
  }

  hi(): f64 {
    return nextUp(this.center + this.radius());
  }

  toInterval(): Interval {
    return ivRange(this.lo(), this.hi());
  }
}

export function zonoConst(v: f64): Zonotope {
  return new Zonotope(v, 0, zAbs(v) * ZONO_F64_EPS);
}

export function zonoFromInterval(lo: f64, hi: f64, symIdx: i32): Zonotope {
  let c = 0.5 * (lo + hi);
  let r = nextUp(0.5 * (hi - lo));
  let gc = (symIdx + 1) if (symIdx >= 0 && symIdx < MAX_ZONO_GENS) else 0;
  let z = new Zonotope(c, gc, 0.0);
  if (symIdx >= 0 && symIdx < MAX_ZONO_GENS) {
    unsafe { z.gens[symIdx] = r; }
  } else {
    z.err = r;
  }
  return z;
}

export function zonoAdd(a: Zonotope, b: Zonotope): Zonotope {
  let gc = a.genCount if a.genCount > b.genCount else b.genCount;
  let c = a.center + b.center;
  let roundErr = nextUp(a.err + b.err + zAbs(c) * ZONO_F64_EPS);
  let z = new Zonotope(c, gc, roundErr);
  let i: i32 = 0;
  while (i < gc) {
    unsafe { let ga = a.gens[i] if i < a.genCount else 0.0;
    let gb = b.gens[i] if i < b.genCount else 0.0;
    let s = ga + gb;
    z.gens[i] = s;
    z.err = nextUp(z.err + zAbs(s) * ZONO_F64_EPS); }
    i += 1;
  }
  return z;
}

export function zonoSub(a: Zonotope, b: Zonotope): Zonotope {
  let gc = a.genCount if a.genCount > b.genCount else b.genCount;
  let c = a.center - b.center;
  let roundErr = nextUp(a.err + b.err + zAbs(c) * ZONO_F64_EPS);
  let z = new Zonotope(c, gc, roundErr);
  let i: i32 = 0;
  while (i < gc) {
    unsafe { let ga = a.gens[i] if i < a.genCount else 0.0;
    let gb = b.gens[i] if i < b.genCount else 0.0;
    let d = ga - gb;
    z.gens[i] = d;
    z.err = nextUp(z.err + zAbs(d) * ZONO_F64_EPS); }
    i += 1;
  }
  return z;
}

export function zonoMul(a: Zonotope, b: Zonotope): Zonotope {
  let gc = a.genCount if a.genCount > b.genCount else b.genCount;
  let c = a.center * b.center;
  let nonlin = nextUp(a.radius() * b.radius());
  let roundErr = nextUp(nonlin + zAbs(a.center) * b.err + zAbs(b.center) * a.err + zAbs(c) * ZONO_F64_EPS);
  let z = new Zonotope(c, gc, roundErr);
  let i: i32 = 0;
  while (i < gc) {
    unsafe { let ga = a.gens[i] if i < a.genCount else 0.0;
    let gb = b.gens[i] if i < b.genCount else 0.0;
    let g = a.center * gb + b.center * ga;
    z.gens[i] = g;
    z.err = nextUp(z.err + zAbs(g) * ZONO_F64_EPS); }
    i += 1;
  }
  return z;
}
