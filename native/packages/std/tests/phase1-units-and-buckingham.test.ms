// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 Round 2: `@modelscript/std/units` affine conversions & Buckingham-Pi.
import { arenaInit, alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  buckinghamPiGroups,
  unitCompatible,
  unitConvert,
  unitDiv,
  unitIsDimensionless,
  unitLookup,
  unitMul,
} from "@modelscript/std/units";

function approx(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

export function test_std_units_affine_and_algebra(): i32 {
  arenaInit(4);
  let sC: String = "degC";
  let sF: String = "degF";
  let sK: String = "K";
  let sM: String = "m";
  let sS: String = "s";
  let sMs: String = "m/s";

  let uC = unitLookup(sC.data as usize, sC.len as i32);
  let uF = unitLookup(sF.data as usize, sF.len as i32);
  let uK = unitLookup(sK.data as usize, sK.len as i32);
  let uM = unitLookup(sM.data as usize, sM.len as i32);
  let uS = unitLookup(sS.data as usize, sS.len as i32);
  let uMs = unitLookup(sMs.data as usize, sMs.len as i32);

  if (uC == 0 || uF == 0 || uK == 0 || uM == 0 || uS == 0 || uMs == 0) return 1;
  if (!unitCompatible(uC, uK) || !unitCompatible(uC, uF)) return 2;
  if (unitCompatible(uC, uM)) return 3;

  if (!approx(unitConvert(uC, uK, 100.0), 373.15, 1.0e-9)) return 4;
  if (!approx(unitConvert(uC, uF, 100.0), 212.0, 1.0e-6)) return 5;
  if (!approx(unitConvert(uF, uK, 32.0), 273.15, 1.0e-6)) return 6;

  let mPerS = unitDiv(uM, uS);
  if (!unitCompatible(mPerS, uMs)) return 7;
  let backM = unitMul(mPerS, uS);
  if (!unitCompatible(backM, uM)) return 8;
  let dimless = unitDiv(uM, uM);
  if (!unitIsDimensionless(dimless)) return 9;
  return 0;
}

export function test_std_units_buckingham_pi(): i32 {
  arenaInit(4);
  let sM: String = "m";
  let sS: String = "s";
  let sMs: String = "m/s";
  let uM = unitLookup(sM.data as usize, sM.len as i32);
  let uS = unitLookup(sS.data as usize, sS.len as i32);
  let uMs = unitLookup(sMs.data as usize, sMs.len as i32);

  // 3 quantities (m, s, m/s) spanning 2 dimensions (L, T) => 1 dimensionless Pi group: (m/s) * s / m.
  unsafe {
    let ptrs = alloc(3 * 8) as usize*;
    ptrs[0] = uM;
    ptrs[1] = uS;
    ptrs[2] = uMs;
    let out = alloc(9 * 8) as f64*;
    let nPi = buckinghamPiGroups(ptrs, 3, out);
    if (nPi != 1) return 1;
    // Row 0: [-1, 1, 1]
    if (!approx(out[0], -1.0, 1.0e-9)) return 2;
    if (!approx(out[1], 1.0, 1.0e-9)) return 3;
    if (!approx(out[2], 1.0, 1.0e-9)) return 4;
  }
  return 0;
}
