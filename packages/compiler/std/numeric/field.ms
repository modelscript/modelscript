// SPDX-License-Identifier: AGPL-3.0-or-later
// Finite-Difference PDE Field Operators (grad, div, laplacian, Dirichlet/Neumann BCs).
import { stdAlloc } from "../alloc/arena";

export enum FieldBcKind {
  Dirichlet = 0,
  Neumann = 1
}

export enum FieldDim {
  Dim1D = 1,
  Dim2D = 2
}

export struct FieldGrid {
  dim: FieldDim;
  nx: i32;
  ny: i32;
  dx: f64;
  dy: f64;
  u: ptr<f64>;

  create1D(nx: i32, dx: f64): ptr<FieldGrid> {
    let n: i32 = nx if nx > 0 else 1;
    let g: ptr<FieldGrid> = stdAlloc(sizeof(FieldGrid) as i32) as ptr<FieldGrid>;
    g.dim = FieldDim.Dim1D;
    g.nx = n;
    g.ny = 1;
    g.dx = dx if dx > 0.0 else 1.0;
    g.dy = 1.0;
    g.u = stdAlloc(n * 8) as ptr<f64>;
    return g;
  }

  create2D(nx: i32, ny: i32, dx: f64, dy: f64): ptr<FieldGrid> {
    let n1: i32 = nx if nx > 0 else 1;
    let n2: i32 = ny if ny > 0 else 1;
    let g: ptr<FieldGrid> = stdAlloc(sizeof(FieldGrid) as i32) as ptr<FieldGrid>;
    g.dim = FieldDim.Dim2D;
    g.nx = n1;
    g.ny = n2;
    g.dx = dx if dx > 0.0 else 1.0;
    g.dy = dy if dy > 0.0 else 1.0;
    g.u = stdAlloc(n1 * n2 * 8) as ptr<f64>;
    return g;
  }

  size(): i32 {
    return this.nx * this.ny;
  }

  setAt1D(i: i32, val: f64): void {
    if (i >= 0 && i < this.nx) this.u[i] = val;
  }

  getAt1D(i: i32): f64 {
    if (i < 0 || i >= this.nx) return 0.0;
    return this.u[i];
  }

  setAt2D(x: i32, y: i32, val: f64): void {
    if (x >= 0 && x < this.nx && y >= 0 && y < this.ny) {
      this.u[y * this.nx + x] = val;
    }
  }

  getAt2D(x: i32, y: i32): f64 {
    if (x < 0 || x >= this.nx || y < 0 || y >= this.ny) return 0.0;
    return this.u[y * this.nx + x];
  }

  grad1D(outGrad: ptr<f64>): void {
    fieldGrad1dKernel(this.u, outGrad, this.nx, this.dx);
  }

  laplacian1D(outLap: ptr<f64>): void {
    fieldLaplacian1dKernel(this.u, outLap, this.nx, this.dx);
  }

  laplacian2D(outLap: ptr<f64>): void {
    fieldLaplacian2dKernel(this.u, outLap, this.nx, this.ny, this.dx, this.dy);
  }

  applyBc1D(bc: FieldBcKind, leftVal: f64, rightVal: f64): void {
    switch (bc) {
      Dirichlet => { fieldApplyDirichlet1dKernel(this.u, this.nx, leftVal, rightVal); },
      Neumann => { fieldApplyNeumann1dKernel(this.u, this.nx); }
    }
  }
}

@no_gc
export function fieldGrad1dKernel(u: ptr<f64>, out: ptr<f64>, n: i32, dx: f64): void {
  if (n < 2) return;
  let inv2dx: f64 = 0.5 / dx;
  out[0] = (u[1] - u[0]) / dx;
  for (let i: i32 = 1; i < n - 1; i += 1) {
    out[i] = (u[i + 1] - u[i - 1]) * inv2dx;
  }
  out[n - 1] = (u[n - 1] - u[n - 2]) / dx;
}

@no_gc
export function fieldLaplacian1dKernel(u: ptr<f64>, out: ptr<f64>, n: i32, dx: f64): void {
  if (n < 3) return;
  let invDx2: f64 = 1.0 / (dx * dx);
  out[0] = 0.0;
  for (let i: i32 = 1; i < n - 1; i += 1) {
    out[i] = (u[i + 1] - 2.0 * u[i] + u[i - 1]) * invDx2;
  }
  out[n - 1] = 0.0;
}

@no_gc
export function fieldLaplacian2dKernel(
  u: ptr<f64>,
  out: ptr<f64>,
  nx: i32,
  ny: i32,
  dx: f64,
  dy: f64
): void {
  let idx2: f64 = 1.0 / (dx * dx);
  let idy2: f64 = 1.0 / (dy * dy);
  for (let y: i32 = 1; y < ny - 1; y += 1) {
    for (let x: i32 = 1; x < nx - 1; x += 1) {
      let c: i32 = y * nx + x;
      let uc: f64 = u[c];
      out[c] = (u[c + 1] - 2.0 * uc + u[c - 1]) * idx2 + (u[c + nx] - 2.0 * uc + u[c - nx]) * idy2;
    }
  }
}

@no_gc
export function fieldApplyDirichlet1dKernel(u: ptr<f64>, n: i32, leftVal: f64, rightVal: f64): void {
  if (n <= 0) return;
  u[0] = leftVal;
  u[n - 1] = rightVal;
}

@no_gc
export function fieldApplyNeumann1dKernel(u: ptr<f64>, n: i32): void {
  if (n < 2) return;
  u[0] = u[1];
  u[n - 1] = u[n - 2];
}

@unsafe
export function fieldGrad1d(uPtr: usize, outPtr: usize, n: i32, dx: f64): void {
  if (n < 2) return;
  let inv2dx: f64 = 0.5 / dx;
  store<f64>(outPtr, (load<f64>(uPtr + 8) - load<f64>(uPtr)) / dx);
  for (let i: i32 = 1; i < n - 1; i++) {
    let up: f64 = load<f64>(uPtr + (((i + 1) * 8) as usize));
    let um: f64 = load<f64>(uPtr + (((i - 1) * 8) as usize));
    store<f64>(outPtr + ((i * 8) as usize), (up - um) * inv2dx);
  }
  store<f64>(outPtr + (((n - 1) * 8) as usize), (load<f64>(uPtr + (((n - 1) * 8) as usize)) - load<f64>(uPtr + (((n - 2) * 8) as usize))) / dx);
}

@unsafe
export function fieldLaplacian1d(uPtr: usize, outPtr: usize, n: i32, dx: f64): void {
  if (n < 3) return;
  let invDx2: f64 = 1.0 / (dx * dx);
  store<f64>(outPtr, 0.0);
  for (let i: i32 = 1; i < n - 1; i++) {
    let up: f64 = load<f64>(uPtr + (((i + 1) * 8) as usize));
    let uc: f64 = load<f64>(uPtr + ((i * 8) as usize));
    let um: f64 = load<f64>(uPtr + (((i - 1) * 8) as usize));
    store<f64>(outPtr + ((i * 8) as usize), (up - 2.0 * uc + um) * invDx2);
  }
  store<f64>(outPtr + (((n - 1) * 8) as usize), 0.0);
}

@unsafe
export function fieldLaplacian2d(uPtr: usize, outPtr: usize, nx: i32, ny: i32, dx: f64, dy: f64): void {
  let idx2: f64 = 1.0 / (dx * dx);
  let idy2: f64 = 1.0 / (dy * dy);
  for (let y: i32 = 1; y < ny - 1; y++) {
    for (let x: i32 = 1; x < nx - 1; x++) {
      let c: i32 = y * nx + x;
      let uc: f64 = load<f64>(uPtr + ((c * 8) as usize));
      let uxp: f64 = load<f64>(uPtr + (((c + 1) * 8) as usize));
      let uxm: f64 = load<f64>(uPtr + (((c - 1) * 8) as usize));
      let uyp: f64 = load<f64>(uPtr + (((c + nx) * 8) as usize));
      let uym: f64 = load<f64>(uPtr + (((c - nx) * 8) as usize));
      store<f64>(outPtr + ((c * 8) as usize), (uxp - 2.0 * uc + uxm) * idx2 + (uyp - 2.0 * uc + uym) * idy2);
    }
  }
}

@unsafe
export function fieldApplyDirichlet1d(uPtr: usize, n: i32, leftVal: f64, rightVal: f64): void {
  if (n <= 0) return;
  store<f64>(uPtr, leftVal);
  store<f64>(uPtr + (((n - 1) * 8) as usize), rightVal);
}

@unsafe
export function fieldApplyNeumann1d(uPtr: usize, n: i32): void {
  if (n < 2) return;
  store<f64>(uPtr, load<f64>(uPtr + 8));
  store<f64>(uPtr + (((n - 1) * 8) as usize), load<f64>(uPtr + (((n - 2) * 8) as usize)));
}
