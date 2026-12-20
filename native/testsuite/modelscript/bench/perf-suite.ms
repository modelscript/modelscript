// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-verifying cross-backend performance benchmark suite (WASM vs Native C23).
// Prints structured lines: `BENCH <name> <iters> <totalNs> <checksum>`
// Returns 0 iff all deterministic checksums and invariants pass.
import { BTreeMap } from "@modelscript/std/coll/btree-map";
import { TAU } from "@modelscript/std/core/math";
import { chacha20Poly1305Open, chacha20Poly1305Seal, sha256 } from "@modelscript/std/crypto";
import { Table } from "@modelscript/std/data/table";
import { Formatter } from "@modelscript/std/fmt";
import { JsonReader, JsonTokenKind } from "@modelscript/std/json/stream";
import { svdDecompose } from "@modelscript/std/math/dense";
import { fftInPlace, ifftInPlace } from "@modelscript/std/math/fft";
import { NdView2, nd2Matmul } from "@modelscript/std/math/ndview";
import { rk45Integrate, rosenbrock23Integrate } from "@modelscript/std/math/ode";
import { lbfgsMinimize } from "@modelscript/std/math/opt";
import {
  CooBuilder,
  CsrMatrix,
  IterativeSolveResult,
  solveCg,
} from "@modelscript/std/math/sparse";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import {
  regionActiveDepth,
  regionAllocatedBytes,
  regionEnter,
  regionExit,
} from "@modelscript/std/mem/region";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { String } from "@modelscript/std/text/string";

function emitBench(name: u8*, iters: i64, totalNs: u64, checksum: u64): void {
  let f = new Formatter();
  f.textCString("BENCH " as u8*)
    .textCString(name)
    .textCString(" " as u8*)
    .i64(iters)
    .textCString(" " as u8*)
    .u64(totalNs)
    .textCString(" " as u8*)
    .u64(checksum)
    .newline()
    .print();
}

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

// ---------- 1. simd_broadcast: fused f64 `(a .+ b) .* c` over 4,096 elements x 200 iters ----------

function benchSimdBroadcast(): u64 {
  let n: i32 = 4096;
  let iters: i64 = 200 as i64;
  let aBuf = alloc((n * 8) as usize) as f64*;
  let bBuf = alloc((n * 8) as usize) as f64*;
  let cBuf = alloc((n * 8) as usize) as f64*;
  for (let i = 0; i < n; i += 1) {
    aBuf[i] = ((i & 15) + 1) as f64;
    bBuf[i] = ((i & 7) + 2) as f64;
    cBuf[i] = ((i & 3) + 1) as f64;
  }
  let sa: f64[] = aBuf[0..n];
  let sb: f64[] = bBuf[0..n];
  let sc: f64[] = cBuf[0..n];

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < 200; iter += 1) {
    aBuf[(iter * 13) & 4095] = ((iter & 15) + 1) as f64;
    let r = (sa .+ sb) .* sc;
    let acc: i64 = 0 as i64;
    for (let i = 0; i < n; i += 64) {
      acc += r[i] as i64;
    }
    acc += r[n - 1] as i64;
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("simd_broadcast" as u8*, iters, totalNs, checksum);
  return checksum;
}

// ---------- 2. ndview_matmul: 32x32 @effects(no_alloc) nd2Matmul x 50 iters ----------

function benchNdviewMatmul(): u64 {
  let dim: isize = 32;
  let elems = dim * dim;
  let iters: i64 = 50 as i64;
  let aBuf = alloc((elems * 8) as usize) as f64*;
  let bBuf = alloc((elems * 8) as usize) as f64*;
  let cBuf = alloc((elems * 8) as usize) as f64*;
  for (let r: isize = 0; r < dim; r += 1) {
    for (let c: isize = 0; c < dim; c += 1) {
      let idx = r * dim + c;
      aBuf[idx] = (((r * 3 + c) & 7) + 1) as f64;
      bBuf[idx] = (((r + c * 5) & 7) + 1) as f64;
      cBuf[idx] = 0.0;
    }
  }
  let va = NdView2<f64>.fromRowMajor(aBuf, dim, dim);
  let vb = NdView2<f64>.fromRowMajor(bBuf, dim, dim);
  let vc = NdView2<f64>.fromRowMajor(cBuf, dim, dim);

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < 50; iter += 1) {
    aBuf[(iter * 31) & 1023] = ((iter & 7) + 1) as f64;
    nd2Matmul(va, vb, vc);
    let diagSum: i64 = 0 as i64;
    for (let d: isize = 0; d < dim; d += 1) {
      diagSum += cBuf[d * dim + d] as i64;
    }
    checksum = checksum + (diagSum as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("ndview_matmul" as u8*, iters, totalNs, checksum);
  return checksum;
}

// ---------- 3. tlsf_heap: 10,000 mixed-size TLSF Heap.allocate/deallocate cycles ----------

function tlsfSizeFor(i: i32): usize {
  let k = i & 15;
  switch (k) {
    case 0: return 16;
    case 1: return 32;
    case 2: return 48;
    case 3: return 64;
    case 4: return 24;
    case 5: return 96;
    case 6: return 128;
    case 7: return 192;
    case 8: return 256;
    case 9: return 80;
    case 10: return 512;
    case 11: return 40;
    case 12: return 1024;
    case 13: return 160;
    case 14: return 320;
    default: return 72;
  }
}

function benchTlsfHeap(): u64 {
  let iters: i32 = 10000;
  let ringLen: i32 = 16;
  let ring = alloc((ringLen as usize) * sizeof(usize)) as usize*;
  for (let i = 0; i < ringLen; i += 1) {
    ring[i] = 0;
  }

  // Prime TLSF once outside the timed loop.
  let warm = Heap.allocate(1024);
  Heap.deallocate(warm);

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let i: i32 = 0; i < iters; i += 1) {
    let slot = i & 15;
    let oldPtr = ring[slot];
    if (oldPtr != 0) {
      let tag = (oldPtr as u64*)[0];
      checksum = checksum ^ tag;
      checksum = checksum + (tag & (0xFFFF as u64));
      Heap.deallocate(oldPtr);
    }
    let sz = tlsfSizeFor(i);
    let p = Heap.allocate(sz);
    if (p == 0) {
      return 0 as u64;
    }
    (p as u64*)[0] = ((i as u64) * (2654435761 as u64)) + (sz as u64);
    ring[slot] = p;
  }
  for (let slot = 0; slot < ringLen; slot += 1) {
    let oldPtr = ring[slot];
    if (oldPtr != 0) {
      let tag = (oldPtr as u64*)[0];
      checksum = checksum ^ tag;
      checksum = checksum + (tag & (0xFFFF as u64));
      Heap.deallocate(oldPtr);
      ring[slot] = 0;
    }
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("tlsf_heap" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 4. region_scoped: 2,000 nested @region alloc + O(1) reset cycles ----------

class RegionWork {
  a: i32;
  b: i32;
  c: i32;
  d: i32;

  constructor(a: i32, b: i32) {
    this.a = a;
    this.b = b;
    this.c = a + b;
    this.d = a * b;
  }
}

@region
function regionInner(x: i32): i32 {
  let w = new RegionWork(x, 3);
  return w.a + w.b + w.c + w.d;
}

@region
function regionOuter(x: i32): i32 {
  let outer = new RegionWork(x, 2);
  let inner = regionInner(x + 1);
  return outer.a + outer.b + outer.c + outer.d + inner;
}

function benchRegionScoped(): u64 {
  let iters: i32 = 2000;
  // Prime region pool once before timing.
  let warm = regionEnter();
  regionExit(warm);

  let acc: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let i: i32 = 0; i < iters; i += 1) {
    let v = regionOuter(i % 97);
    acc = acc + (v as u64);
  }
  let t1 = monotonicNowNs();

  // Verify O(1) reset invariant: no leaked depth or live bytes.
  if (regionActiveDepth() != 0 || regionAllocatedBytes() != 0) {
    return 0 as u64;
  }
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("region_scoped" as u8*, iters as i64, totalNs, acc);
  return acc;
}

// ---------- 5. json_stream: streaming JsonReader over nested JSON x 500 iters ----------

function benchJsonStream(): u64 {
  let iters: i32 = 500;
  let doc = sv("{\"service\":\"modelscript\",\"version\":2,\"ok\":true,\"legacy\":false,\"note\":null,\"metrics\":{\"latency_ms\":12.5,\"throughput\":4096,\"nodes\":[1,2,3,4,5,6,7,8]},\"tags\":[\"wasm\",\"c23\",\"simd\",\"tlsf\",\"region\"],\"nested\":{\"a\":{\"b\":{\"c\":42,\"d\":[10,20,30]}}}}" as u8*);

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let i: i32 = 0; i < iters; i += 1) {
    let r = new JsonReader(doc);
    let tokCount: u64 = 0 as u64;
    let numSum: i64 = 0 as i64;
    let lenSum: u64 = 0 as u64;
    let done = false;
    while (!done) {
      let t = r.nextToken() catch (e) {
        let _e = e;
        return 0 as u64;
      };
      if (t.kind == JsonTokenKind.Eof) {
        done = true;
      } else {
        tokCount = tokCount + (1 as u64);
        lenSum = lenSum + (t.text.len as u64);
        if (t.kind == JsonTokenKind.Number) {
          numSum = numSum + (t.numVal as i64);
        } else if (t.kind == JsonTokenKind.Bool && t.boolVal) {
          numSum = numSum + (1 as i64);
        }
      }
    }
    checksum = checksum + tokCount * (131 as u64) + lenSum + (numSum as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("json_stream" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 6. btree_map: 2,000 inserts + 2,000 lookups in BTreeMap<i64, i64> ----------

function benchBtreeMap(): u64 {
  let n: i64 = 2000 as i64;
  let m = new BTreeMap<i64, i64>();

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let i: i64 = 0 as i64; i < n; i += (1 as i64)) {
    let key = (i * (1009 as i64) + (37 as i64)) % n;
    m.set(key, key * (7 as i64) + (3 as i64));
  }
  for (let i: i64 = 0 as i64; i < n; i += (1 as i64)) {
    let key = (i * (613 as i64) + (19 as i64)) % n;
    let valOpt = m.get(key);
    let val = valOpt ?? (-1 as i64);
    let expected = key * (7 as i64) + (3 as i64);
    if (val != expected) {
      return 0 as u64;
    }
    checksum = checksum + (val as u64);
  }
  let t1 = monotonicNowNs();
  if (m.len() != (n as isize)) {
    return 0 as u64;
  }
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("btree_map" as u8*, n, totalNs, checksum);
  return checksum;
}

// ---------- 7. sha256: sha256 hashing a 4 KiB buffer x 200 iters ----------

function benchSha256(): u64 {
  let bufLen: isize = 4096;
  let iters: i32 = 200;
  let buf = alloc(bufLen as usize) as u8*;
  let digest = alloc(32) as u8*;
  for (let i: isize = 0; i < bufLen; i += 1) {
    buf[i] = ((i * 37 + 13) & 255) as u8;
  }

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    buf[(iter * 19) & 4095] = ((iter * 29 + 7) & 255) as u8;
    sha256(buf, bufLen, digest);
    let word: u64 = ((digest[0] as u64) << (56 as u64))
      | ((digest[1] as u64) << (48 as u64))
      | ((digest[2] as u64) << (40 as u64))
      | ((digest[3] as u64) << (32 as u64))
      | ((digest[4] as u64) << (24 as u64))
      | ((digest[5] as u64) << (16 as u64))
      | ((digest[6] as u64) << (8 as u64))
      | (digest[7] as u64);
    checksum = checksum ^ word;
    checksum = checksum + (digest[31] as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("sha256" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 8. fft_256: 256-point FFT + IFFT round-trip x 200 iters ----------

function roundToI64(x: f64): i64 {
  return (x + 0.5) as i64 if x >= 0.0 else (x - 0.5) as i64;
}

function benchFft256(): u64 {
  let n: isize = 256;
  let iters: i32 = 200;
  let re = alloc((n * 8) as usize) as f64*;
  let im = alloc((n * 8) as usize) as f64*;

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    for (let i: isize = 0; i < n; i += 1) {
      re[i] = ((((i as i32) * 7 + 3) % 19) - 9) as f64;
      im[i] = 0.0;
    }
    if (!fftInPlace(re, im, n)) return 0 as u64;
    if (!ifftInPlace(re, im, n)) return 0 as u64;
    let acc: i64 = 0 as i64;
    for (let i: isize = 0; i < n; i += 1) {
      let r = roundToI64(re[i]);
      acc += r * (((i & 7) + 1) as i64);
    }
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("fft_256" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 9. table_groupby: 2,000-row Table groupByAggF64 + sortByF64 x 5 iters ----------

function benchTableGroupby(): u64 {
  let rows: isize = 2000;
  let iters: i32 = 5;
  let tbl = new Table();
  let keyCol = tbl.addI64Column(sv("key" as u8*));
  let valCol = tbl.addF64Column(sv("val" as u8*));
  let flagCol = tbl.addBoolColumn(sv("flag" as u8*));
  for (let i: isize = 0; i < rows; i += 1) {
    tbl.pushI64(keyCol, ((i * 7) % 50) as i64);
    tbl.pushF64(valCol, ((((i * 13 + 5) % 100) + 1)) as f64);
    tbl.pushBool(flagCol, (i & 1) == 0);
  }

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    let agg = tbl.groupByAggF64(keyCol, valCol);
    let sorted = agg.sortByF64(2, false);
    let numGroups = sorted.rowCount();
    if (numGroups != 50) return 0 as u64;
    let acc: i64 = 0 as i64;
    for (let r: isize = 0; r < numGroups; r += 1) {
      let s = sorted.getF64(2, r) as i64;
      acc += s * ((r + 1) as i64);
    }
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("table_groupby" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 10. sparse_cg: 50x50 Poisson CooBuilder -> CsrMatrix + @effects(no_alloc) solveCg x 100 iters ----------

@effects(no_alloc)
function runBenchCg(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  scratch: f64*,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  return solveCg(a, b, x, scratch, tol, maxIters);
}

function benchSparseCg(): u64 {
  let n: isize = 50;
  let iters: i32 = 100;
  let coo = new CooBuilder(n, n);
  for (let i: isize = 0; i < n; i += 1) {
    coo.add(i, i, 2.0);
    if (i > 0) coo.add(i, i - 1, -1.0);
    if (i + 1 < n) coo.add(i, i + 1, -1.0);
  }
  let a = coo.toCsr();
  let b = alloc((n * 8) as usize) as f64*;
  let x = alloc((n * 8) as usize) as f64*;
  let scratch = alloc((n * 3 * 8) as usize) as f64*;
  for (let i: isize = 0; i < n; i += 1) {
    b[i] = (((i * 7) % 11) + 1) as f64;
  }

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    b[(iter as isize) % n] = (((iter % 13) + 1) as f64);
    for (let i: isize = 0; i < n; i += 1) {
      x[i] = 0.0;
    }
    let res = runBenchCg(a, b, x, scratch, 1e-10, 500);
    if (!res.converged) return 0 as u64;
    let acc: i64 = res.iters as i64;
    for (let i: isize = 0; i < n; i += 5) {
      acc += roundToI64(x[i] * 100.0);
    }
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("sparse_cg" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 11. ode_rk45: harmonic oscillator rk45Integrate over [0, 2pi] x 200 iters ----------

function benchHarmonic(t: f64, y: f64*, dydt: f64*): void {
  let _t = t;
  dydt[0] = y[1];
  dydt[1] = -y[0];
}

function benchOdeRk45(): u64 {
  let iters: i32 = 200;
  let y = alloc((2 * 8) as usize) as f64*;
  let scratch = alloc((16 * 8) as usize) as f64*;
  let fn: (f64, f64*, f64*) => void = benchHarmonic;

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    y[0] = 1.0 + (((iter & 7) as f64) * 0.25);
    y[1] = ((iter & 3) as f64) * 0.1;
    let res = rk45Integrate(fn, 0.0, TAU, 0.1, y, scratch, 2, 1e-8, 1e-10, 2000);
    if (!res.converged) return 0 as u64;
    let acc: i64 = (res.steps as i64) + roundToI64(y[0] * 1000.0) + roundToI64(y[1] * 1000.0);
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("ode_rk45" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 12. svd_dense: 10x10 non-symmetric thin SVD x 50 iters ----------

function benchSvdDense(): u64 {
  let n: isize = 10;
  let elems = n * n;
  let iters: i32 = 50;
  let a = alloc((elems * 8) as usize) as f64*;
  let u = alloc((elems * 8) as usize) as f64*;
  let s = alloc((n * 8) as usize) as f64*;
  let vt = alloc((elems * 8) as usize) as f64*;
  let work = alloc((n * 8) as usize) as f64*;

  for (let r: isize = 0; r < n; r += 1) {
    for (let c: isize = 0; c < n; c += 1) {
      let base = (((r * 7 + c * 3 + 1) % 13) - 6) as f64;
      a[r * n + c] = base + (2.0 if r == c else 0.0);
    }
  }

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    a[((iter as isize) * 17) % elems] = (((iter % 9) - 4) as f64) + 1.5;
    if (!svdDecompose(a, u, s, vt, work, n, n, 64)) return 0 as u64;
    let acc: i64 = 0 as i64;
    for (let i: isize = 0; i < n; i += 1) {
      acc += roundToI64(s[i] * 1e6);
    }
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("svd_dense" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 13. lbfgs_opt: 10D extended Rosenbrock L-BFGS (m=6) x 50 iters ----------

function benchExtRosenbrock(x: f64*, g: f64*, n: isize, ctx: usize): f64 {
  let _ctx = ctx;
  let f = 0.0;
  let i: isize = 0;
  while (i < n) {
    let x0 = x[i];
    let x1 = x[i + 1];
    let t1 = x1 - x0 * x0;
    let t2 = 1.0 - x0;
    f += 100.0 * t1 * t1 + t2 * t2;
    g[i] = -400.0 * x0 * t1 - 2.0 * t2;
    g[i + 1] = 200.0 * t1;
    i += 2;
  }
  return f;
}

function benchLbfgsOpt(): u64 {
  let n: isize = 10;
  let m: isize = 6;
  let iters: i32 = 50;
  let x = alloc((n * 8) as usize) as f64*;
  let workLen = 2 * m * n + 2 * m + 5 * n;
  let work = alloc((workLen * 8) as usize) as f64*;
  let fg: (f64*, f64*, isize, usize) => f64 = benchExtRosenbrock;

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    let shift = ((iter & 3) as f64) * 0.05;
    let i: isize = 0;
    while (i < n) {
      x[i] = -1.2 - shift;
      x[i + 1] = 1.0 + shift;
      i += 2;
    }
    let res = lbfgsMinimize(fg, 0, x, work, n, m, 1e-9, 1000);
    if (!res.converged) return 0 as u64;
    let acc: i64 = roundToI64(res.fx * 1e6);
    for (let k: isize = 0; k < n; k += 1) {
      acc += roundToI64(x[k] * 1e6);
    }
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("lbfgs_opt" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 14. rosenbrock_stiff: stiff 2D linear system rosenbrock23Integrate x 100 iters ----------

function benchStiffCoupled(t: f64, y: f64*, dydt: f64*): void {
  let _t = t;
  dydt[0] = -500.5 * y[0] + 499.5 * y[1];
  dydt[1] = 499.5 * y[0] - 500.5 * y[1];
}

function benchRosenbrockStiff(): u64 {
  let iters: i32 = 100;
  let y = alloc((2 * 8) as usize) as f64*;
  let scratch = alloc((32 * 8) as usize) as f64*;
  let fn: (f64, f64*, f64*) => void = benchStiffCoupled;

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    y[0] = 1.0 + (((iter & 7) as f64) * 0.1);
    y[1] = ((iter & 3) as f64) * 0.05;
    let res = rosenbrock23Integrate(fn, 0.0, 2.0, 1e-3, y, scratch, 2, 1e-5, 1e-7, 1000);
    if (!res.converged) return 0 as u64;
    let acc: i64 = roundToI64(y[0] * 1e6) + roundToI64(y[1] * 1e6);
    checksum = checksum + (acc as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("rosenbrock_stiff" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

// ---------- 15. chacha20_aead: @effects(no_alloc) ChaCha20-Poly1305 seal + open over 2 KiB x 200 iters ----------

function benchChacha20Aead(): u64 {
  let msgLen: isize = 2048;
  let aadLen: isize = 32;
  let iters: i32 = 200;
  let key = alloc(32) as u8*;
  let nonce = alloc(12) as u8*;
  let aad = alloc(aadLen as usize) as u8*;
  let pt = alloc(msgLen as usize) as u8*;
  let ct = alloc(msgLen as usize) as u8*;
  let rt = alloc(msgLen as usize) as u8*;
  let tag = alloc(16) as u8*;

  for (let i: isize = 0; i < 32; i += 1) {
    key[i] = ((i * 11 + 3) & 255) as u8;
    aad[i] = ((i * 7 + 19) & 255) as u8;
  }
  for (let i: isize = 0; i < 12; i += 1) {
    nonce[i] = ((i * 13 + 5) & 255) as u8;
  }
  for (let i: isize = 0; i < msgLen; i += 1) {
    pt[i] = ((i * 29 + 17) & 255) as u8;
  }

  let checksum: u64 = 0 as u64;
  let t0 = monotonicNowNs();
  for (let iter: i32 = 0; iter < iters; iter += 1) {
    nonce[11] = (iter & 255) as u8;
    chacha20Poly1305Seal(key, nonce, aad, aadLen, pt, msgLen, ct, tag);
    if (!chacha20Poly1305Open(key, nonce, aad, aadLen, ct, msgLen, tag, rt)) {
      return 0 as u64;
    }
    if (rt[0] != pt[0] || rt[msgLen - 1] != pt[msgLen - 1]) {
      return 0 as u64;
    }
    let word: u64 = ((tag[0] as u64) << (56 as u64))
      | ((tag[1] as u64) << (48 as u64))
      | ((tag[2] as u64) << (40 as u64))
      | ((tag[3] as u64) << (32 as u64))
      | ((tag[4] as u64) << (24 as u64))
      | ((tag[5] as u64) << (16 as u64))
      | ((tag[6] as u64) << (8 as u64))
      | (tag[7] as u64);
    checksum = checksum ^ word;
    checksum = checksum + (tag[15] as u64);
  }
  let t1 = monotonicNowNs();
  let totalNs = (t1 - t0) if t1 >= t0 else (0 as u64);
  emitBench("chacha20_aead" as u8*, iters as i64, totalNs, checksum);
  return checksum;
}

export function main(): i32 {
  arenaInit(16);

  let c1 = benchSimdBroadcast();
  if (c1 != (58400 as u64)) return 1;

  let c2 = benchNdviewMatmul();
  if (c2 != (1044287 as u64)) return 2;

  let c3 = benchTlsfHeap();
  if (c3 != (5611201215808 as u64)) return 3;

  let c4 = benchRegionScoped();
  if (c4 != (884010 as u64)) return 4;

  let c5 = benchJsonStream();
  if (c5 != (5806000 as u64)) return 5;

  let c6 = benchBtreeMap();
  if (c6 != (13999000 as u64)) return 6;

  let c7 = benchSha256();
  if (c7 != (12045270179854558047 as u64)) return 7;

  let c8 = benchFft256();
  if (c8 != (18446744073709529016 as u64)) return 8;

  let c9 = benchTableGroupby();
  if (c9 != (10795000 as u64)) return 9;

  let c10 = benchSparseCg();
  if (c10 != (147498174 as u64)) return 10;

  let c11 = benchOdeRk45();
  if (c11 != (420750 as u64)) return 11;

  let c12 = benchSvdDense();
  if (c12 != (4670153182 as u64)) return 12;

  let c13 = benchLbfgsOpt();
  if (c13 != (500000000 as u64)) return 13;

  let c14 = benchRosenbrockStiff();
  if (c14 != (19171860 as u64)) return 14;

  let c15 = benchChacha20Aead();
  if (c15 == (0 as u64)) return 15;

  return 0;
}
