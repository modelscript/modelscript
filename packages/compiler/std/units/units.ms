// SPDX-License-Identifier: AGPL-3.0-or-later
// SI Base-Exponent Dimension Algebra & Affine displayUnit Conversion Table.
// Shared between Modelica unit/displayUnit checking and ModelScript physical unit verification.

import { stdAlloc, stdSliceEq } from "../alloc/arena";

export struct UnitSpec {
  namePtr: usize;
  nameLen: i32;
  m: i32;
  kg: i32;
  s: i32;
  a: i32;
  k: i32;
  mol: i32;
  cd: i32;
  scale: f64;
  offset: f64;
}

const MAX_UNITS: i32 = 128;
let gUnitsPtr: usize = 0;
let gUnitCount: i32 = 0;

function regUnit(
  namePtr: usize,
  nameLen: i32,
  m: i32,
  kg: i32,
  s: i32,
  a: i32,
  k: i32,
  mol: i32,
  cd: i32,
  scale: f64,
  offset: f64
): void {
  if (gUnitCount >= MAX_UNITS) return;
  let u: UnitSpec = changetype<UnitSpec>(gUnitsPtr + ((gUnitCount * sizeof(UnitSpec)) as usize));
  u.namePtr = namePtr;
  u.nameLen = nameLen;
  u.m = m;
  u.kg = kg;
  u.s = s;
  u.a = a;
  u.k = k;
  u.mol = mol;
  u.cd = cd;
  u.scale = scale;
  u.offset = offset;
  gUnitCount += 1;
}

export fn unitInitTable(): void {
  if (gUnitsPtr != 0) return;
  gUnitsPtr = stdAlloc(MAX_UNITS * sizeof(UnitSpec));
  gUnitCount = 0;

  // Base SI units
  regUnit("1" as usize, 1, 0, 0, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("rad" as usize, 3, 0, 0, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("deg" as usize, 3, 0, 0, 0, 0, 0, 0, 0, 0.017453292519943295, 0.0);
  regUnit("m" as usize, 1, 1, 0, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("mm" as usize, 2, 1, 0, 0, 0, 0, 0, 0, 0.001, 0.0);
  regUnit("cm" as usize, 2, 1, 0, 0, 0, 0, 0, 0, 0.01, 0.0);
  regUnit("km" as usize, 2, 1, 0, 0, 0, 0, 0, 0, 1000.0, 0.0);
  regUnit("kg" as usize, 2, 0, 1, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("g" as usize, 1, 0, 1, 0, 0, 0, 0, 0, 0.001, 0.0);
  regUnit("s" as usize, 1, 0, 0, 1, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("ms" as usize, 2, 0, 0, 1, 0, 0, 0, 0, 0.001, 0.0);
  regUnit("min" as usize, 3, 0, 0, 1, 0, 0, 0, 0, 60.0, 0.0);
  regUnit("h" as usize, 1, 0, 0, 1, 0, 0, 0, 0, 3600.0, 0.0);
  regUnit("A" as usize, 1, 0, 0, 0, 1, 0, 0, 0, 1.0, 0.0);
  regUnit("mA" as usize, 2, 0, 0, 0, 1, 0, 0, 0, 0.001, 0.0);
  regUnit("K" as usize, 1, 0, 0, 0, 0, 1, 0, 0, 1.0, 0.0);
  regUnit("degC" as usize, 4, 0, 0, 0, 0, 1, 0, 0, 1.0, 273.15);
  regUnit("degF" as usize, 4, 0, 0, 0, 0, 1, 0, 0, 5.0 / 9.0, 255.3722222222222);
  regUnit("mol" as usize, 3, 0, 0, 0, 0, 0, 1, 0, 1.0, 0.0);
  regUnit("cd" as usize, 2, 0, 0, 0, 0, 0, 0, 1, 1.0, 0.0);

  // Derived mechanical, thermal, & electrical SI units
  regUnit("Hz" as usize, 2, 0, 0, -1, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("rad/s" as usize, 5, 0, 0, -1, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("rpm" as usize, 3, 0, 0, -1, 0, 0, 0, 0, 0.10471975511965977, 0.0);
  regUnit("m/s" as usize, 3, 1, 0, -1, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("m/s2" as usize, 4, 1, 0, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("N" as usize, 1, 1, 1, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("N.m" as usize, 3, 2, 1, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("J" as usize, 1, 2, 1, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("W" as usize, 1, 2, 1, -3, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("kW" as usize, 2, 2, 1, -3, 0, 0, 0, 0, 1000.0, 0.0);
  regUnit("Pa" as usize, 2, -1, 1, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("kPa" as usize, 3, -1, 1, -2, 0, 0, 0, 0, 1000.0, 0.0);
  regUnit("bar" as usize, 3, -1, 1, -2, 0, 0, 0, 0, 100000.0, 0.0);
  regUnit("V" as usize, 1, 2, 1, -3, -1, 0, 0, 0, 1.0, 0.0);
  regUnit("mV" as usize, 2, 2, 1, -3, -1, 0, 0, 0, 0.001, 0.0);
  regUnit("kV" as usize, 2, 2, 1, -3, -1, 0, 0, 0, 1000.0, 0.0);
  regUnit("Ohm" as usize, 3, 2, 1, -3, -2, 0, 0, 0, 1.0, 0.0);
  regUnit("S" as usize, 1, -2, -1, 3, 2, 0, 0, 0, 1.0, 0.0);
  regUnit("C" as usize, 1, 0, 0, 1, 1, 0, 0, 0, 1.0, 0.0);
  regUnit("F" as usize, 1, -2, -1, 4, 2, 0, 0, 0, 1.0, 0.0);
  regUnit("H" as usize, 1, 2, 1, -2, -2, 0, 0, 0, 1.0, 0.0);
  regUnit("Wb" as usize, 2, 2, 1, -2, -1, 0, 0, 0, 1.0, 0.0);
  regUnit("T" as usize, 1, 0, 1, -2, -1, 0, 0, 0, 1.0, 0.0);
  regUnit("m2" as usize, 2, 2, 0, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("m3" as usize, 2, 3, 0, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("cm2" as usize, 3, 2, 0, 0, 0, 0, 0, 0, 0.0001, 0.0);
  regUnit("mm2" as usize, 3, 2, 0, 0, 0, 0, 0, 0, 0.000001, 0.0);
  regUnit("km/s" as usize, 4, 1, 0, -1, 0, 0, 0, 0, 1000.0, 0.0);
  regUnit("m3/s2" as usize, 5, 3, 0, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("kg/m3" as usize, 5, -3, 1, 0, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("N/m" as usize, 3, 0, 1, -2, 0, 0, 0, 0, 1.0, 0.0);
  regUnit("J/kg" as usize, 4, 2, 0, -2, 0, 0, 0, 0, 1.0, 0.0);
}

export fn unitLookup(namePtr: usize, nameLen: i32): usize {
  unitInitTable();
  if (namePtr == 0 || nameLen <= 0) return 0;
  for (let i: i32 = 0; i < gUnitCount; i += 1) {
    let uPtr: usize = gUnitsPtr + ((i * sizeof(UnitSpec)) as usize);
    let u: UnitSpec = changetype<UnitSpec>(uPtr);
    if (stdSliceEq(u.namePtr, u.nameLen, namePtr, nameLen)) return uPtr;
  }
  return 0;
}

export fn unitCompatible(aPtr: usize, bPtr: usize): bool {
  if (aPtr == 0 || bPtr == 0) return false;
  let a: UnitSpec = changetype<UnitSpec>(aPtr);
  let b: UnitSpec = changetype<UnitSpec>(bPtr);
  return (
    a.m == b.m &&
    a.kg == b.kg &&
    a.s == b.s &&
    a.a == b.a &&
    a.k == b.k &&
    a.mol == b.mol &&
    a.cd == b.cd
  );
}

export fn unitToSI(uPtr: usize, val: f64): f64 {
  if (uPtr == 0) return val;
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  return val * u.scale + u.offset;
}

export fn unitFromSI(uPtr: usize, siVal: f64): f64 {
  if (uPtr == 0) return siVal;
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  if (u.scale == 0.0) return siVal;
  return (siVal - u.offset) / u.scale;
}

export fn unitNewDim(m: i32, kg: i32, s: i32, a: i32, k: i32, mol: i32, cd: i32, scale: f64): usize {
  unitInitTable();
  let sc: f64 = scale > 0.0 ? scale : 1.0;
  let up: usize = stdAlloc(sizeof(UnitSpec));
  let u: UnitSpec = changetype<UnitSpec>(up);
  u.namePtr = 0;
  u.nameLen = 0;
  u.m = m;
  u.kg = kg;
  u.s = s;
  u.a = a;
  u.k = k;
  u.mol = mol;
  u.cd = cd;
  u.scale = sc;
  u.offset = 0.0;
  return up;
}

export fn unitIsDimensionless(uPtr: usize): bool {
  if (uPtr == 0) return true;
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  return u.m == 0 && u.kg == 0 && u.s == 0 && u.a == 0 && u.k == 0 && u.mol == 0 && u.cd == 0;
}

export fn unitMul(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: UnitSpec = changetype<UnitSpec>(aPtr);
  let b: UnitSpec = changetype<UnitSpec>(bPtr);
  return unitNewDim(a.m + b.m, a.kg + b.kg, a.s + b.s, a.a + b.a, a.k + b.k, a.mol + b.mol, a.cd + b.cd, a.scale * b.scale);
}

export fn unitDiv(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: UnitSpec = changetype<UnitSpec>(aPtr);
  let b: UnitSpec = changetype<UnitSpec>(bPtr);
  let sc: f64 = b.scale != 0.0 ? (a.scale / b.scale) : a.scale;
  return unitNewDim(a.m - b.m, a.kg - b.kg, a.s - b.s, a.a - b.a, a.k - b.k, a.mol - b.mol, a.cd - b.cd, sc);
}

export fn unitPow(uPtr: usize, exp: i32): usize {
  if (uPtr == 0) return 0;
  let u: UnitSpec = changetype<UnitSpec>(uPtr);
  return unitNewDim(u.m * exp, u.kg * exp, u.s * exp, u.a * exp, u.k * exp, u.mol * exp, u.cd * exp, 1.0);
}

export fn unitConvert(fromPtr: usize, toPtr: usize, val: f64): f64 {
  if (!unitCompatible(fromPtr, toPtr)) return val;
  return unitFromSI(toPtr, unitToSI(fromPtr, val));
}
