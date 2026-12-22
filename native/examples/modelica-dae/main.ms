// SPDX-License-Identifier: AGPL-3.0-or-later
// SoA DAE harmonic oscillator (`der(x) = v`, `der(v) = -omega^2 * x`) integrated with RK4.
import { alloc } from "@modelscript/std/mem/arena";
import {
  DAE_KIND_DYNAMIC,
  DaeModel,
  daeAddParam,
  daeAddSimpleEq,
  daeAddStateVar,
  daeEvalEqRhs,
  daeExprDerVar,
  daeExprNeg,
  daeExprVar,
  daeMul,
  daeNew,
} from "@modelscript/std/dae";

function allocF64(count: i32): f64* {
  unsafe {
    return alloc((count * 8) as usize) as f64*;
  }
}

function allocI32(count: i32): i32* {
  unsafe {
    return alloc((count * 4) as usize) as i32*;
  }
}

function evalRhs(m: DaeModel, eqIdx: i32*, state: f64*, dx: f64*, prevX: f64*, t: f64, out: f64*): void {
  daeEvalEqRhs(m, eqIdx, 2, state, dx, t, prevX, out);
}

export function main(): i32 {
  let m = daeNew("HarmonicOscillator", DAE_KIND_DYNAMIC);
  let omega2 = daeAddParam(m, "omega2", 1.0);
  let xId = daeAddStateVar(m, "x", 1.0);
  let vId = daeAddStateVar(m, "v", 0.0);

  // der(x) = v; der(v) = -(omega2 * x)
  let eq0 = daeAddSimpleEq(m, daeExprDerVar(m, xId), daeExprVar(m, vId));
  let eq1 = daeAddSimpleEq(m, daeExprDerVar(m, vId), daeExprNeg(m, daeMul(m, daeExprVar(m, omega2), daeExprVar(m, xId))));

  let n = m.varCount;
  let state = allocF64(n);
  let tmp = allocF64(n);
  let dx = allocF64(n);
  let prevX = allocF64(n);
  let eqIdx = allocI32(2);
  let k1 = allocF64(2);
  let k2 = allocF64(2);
  let k3 = allocF64(2);
  let k4 = allocF64(2);

  unsafe {
    eqIdx[0] = eq0;
    eqIdx[1] = eq1;
    state[omega2] = 1.0;
    state[xId] = 1.0;
    state[vId] = 0.0;
    tmp[omega2] = 1.0;
    dx[0] = 0.0; dx[1] = 0.0; dx[2] = 0.0;
    prevX[0] = 1.0; prevX[1] = 1.0; prevX[2] = 0.0;
  }

  let t = 0.0;
  let dt = 0.01;
  let steps = 157; // ~pi/2 => x ~ 0, v ~ -1
  for (let s = 0; s < steps; s += 1) {
    unsafe {
      let x = state[xId];
      let v = state[vId];

      evalRhs(m, eqIdx, state, dx, prevX, t, k1);

      tmp[xId] = x + 0.5 * dt * k1[0];
      tmp[vId] = v + 0.5 * dt * k1[1];
      evalRhs(m, eqIdx, tmp, dx, prevX, t + 0.5 * dt, k2);

      tmp[xId] = x + 0.5 * dt * k2[0];
      tmp[vId] = v + 0.5 * dt * k2[1];
      evalRhs(m, eqIdx, tmp, dx, prevX, t + 0.5 * dt, k3);

      tmp[xId] = x + dt * k3[0];
      tmp[vId] = v + dt * k3[1];
      evalRhs(m, eqIdx, tmp, dx, prevX, t + dt, k4);

      state[xId] = x + (dt / 6.0) * (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0]);
      state[vId] = v + (dt / 6.0) * (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1]);
    }
    t += dt;
  }

  let xEnd = 0.0;
  let vEnd = 0.0;
  unsafe {
    xEnd = state[xId];
    vEnd = state[vId];
  }
  let energy = 0.5 * (xEnd * xEnd + vEnd * vEnd);
  println("t=" + format(t) + " x=" + format(xEnd) + " v=" + format(vEnd) + " E=" + format(energy));
  return 0;
}
