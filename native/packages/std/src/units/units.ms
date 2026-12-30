// SPDX-License-Identifier: AGPL-3.0-or-later
// SI Base-Exponent Dimension Algebra & Affine displayUnit Conversion Table (`@modelscript/std/units`).
// Ported from packages/compiler/std/units/units.ms.
import { powInteger } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";

export class UnitSpec {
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
  unsafe {
    let u: UnitSpec = ((gUnitsPtr + ((gUnitCount * sizeof(UnitSpec)) as usize)) as UnitSpec);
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
}

export function unitInitTable(): void {
  if (gUnitsPtr != 0) return;
  gUnitsPtr = alloc((MAX_UNITS * sizeof(UnitSpec)) as usize);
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

export function unitLookup(namePtr: usize, nameLen: i32): usize {
  unitInitTable();
  if (namePtr == 0 || nameLen <= 0) return 0;
  for (let i: i32 = 0; i < gUnitCount; i += 1) {
    let uPtr: usize = gUnitsPtr + ((i * sizeof(UnitSpec)) as usize);
    unsafe {
      let u: UnitSpec = (uPtr as UnitSpec);
      if (bytesSliceEqual(u.namePtr, u.nameLen as usize, namePtr, nameLen as usize)) return uPtr;
    }
  }
  return 0;
}

export function unitCompatible(aPtr: usize, bPtr: usize): bool {
  if (aPtr == 0 || bPtr == 0) return false;
  unsafe {
    let a: UnitSpec = (aPtr as UnitSpec);
    let b: UnitSpec = (bPtr as UnitSpec);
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
}

export function unitToSI(uPtr: usize, val: f64): f64 {
  if (uPtr == 0) return val;
  unsafe {
    let u: UnitSpec = (uPtr as UnitSpec);
    return val * u.scale + u.offset;
  }
}

export function unitFromSI(uPtr: usize, siVal: f64): f64 {
  if (uPtr == 0) return siVal;
  unsafe {
    let u: UnitSpec = (uPtr as UnitSpec);
    if (u.scale == 0.0) return siVal;
    return (siVal - u.offset) / u.scale;
  }
}

export function unitNewDim(m: i32, kg: i32, s: i32, a: i32, k: i32, mol: i32, cd: i32, scale: f64): usize {
  unitInitTable();
  let sc: f64 = scale if scale > 0.0 else 1.0;
  let up: usize = alloc(sizeof(UnitSpec) as usize);
  unsafe {
    let u: UnitSpec = (up as UnitSpec);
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
  }
  return up;
}

export function unitIsDimensionless(uPtr: usize): bool {
  if (uPtr == 0) return true;
  unsafe {
    let u: UnitSpec = (uPtr as UnitSpec);
    return u.m == 0 && u.kg == 0 && u.s == 0 && u.a == 0 && u.k == 0 && u.mol == 0 && u.cd == 0;
  }
}

export function unitMul(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  unsafe {
    let a: UnitSpec = (aPtr as UnitSpec);
    let b: UnitSpec = (bPtr as UnitSpec);
    return unitNewDim(a.m + b.m, a.kg + b.kg, a.s + b.s, a.a + b.a, a.k + b.k, a.mol + b.mol, a.cd + b.cd, a.scale * b.scale);
  }
}

export function unitDiv(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  unsafe {
    let a: UnitSpec = (aPtr as UnitSpec);
    let b: UnitSpec = (bPtr as UnitSpec);
    let sc: f64 = (a.scale / b.scale) if b.scale != 0.0 else a.scale;
    return unitNewDim(a.m - b.m, a.kg - b.kg, a.s - b.s, a.a - b.a, a.k - b.k, a.mol - b.mol, a.cd - b.cd, sc);
  }
}

export function unitPow(uPtr: usize, exp: i32): usize {
  if (uPtr == 0) return 0;
  unsafe {
    let u: UnitSpec = (uPtr as UnitSpec);
    let sc: f64 = powInteger(u.scale, exp);
    return unitNewDim(u.m * exp, u.kg * exp, u.s * exp, u.a * exp, u.k * exp, u.mol * exp, u.cd * exp, sc);
  }
}

export function unitConvert(fromPtr: usize, toPtr: usize, val: f64): f64 {
  if (!unitCompatible(fromPtr, toPtr)) return val;
  return unitFromSI(toPtr, unitToSI(fromPtr, val));
}

// Idiomatic value-type representation of an SI base-exponent dimension with affine conversion
// (`si = value * scale + offset`).
export struct Unit {
  m: i32;
  kg: i32;
  s: i32;
  a: i32;
  k: i32;
  mol: i32;
  cd: i32;
  scale: f64;
  offset: f64;

  static dim(
    m: i32,
    kg: i32,
    s: i32,
    a: i32,
    k: i32,
    mol: i32,
    cd: i32,
    scale: f64 = 1.0,
    offset: f64 = 0.0
  ): Unit {
    return Unit {
      m: m,
      kg: kg,
      s: s,
      a: a,
      k: k,
      mol: mol,
      cd: cd,
      scale: scale if scale != 0.0 else 1.0,
      offset: offset,
    };
  }

  isCompatible(other: Unit): bool {
    return (
      this.m == other.m &&
      this.kg == other.kg &&
      this.s == other.s &&
      this.a == other.a &&
      this.k == other.k &&
      this.mol == other.mol &&
      this.cd == other.cd
    );
  }

  isDimensionless(): bool {
    return (
      this.m == 0 &&
      this.kg == 0 &&
      this.s == 0 &&
      this.a == 0 &&
      this.k == 0 &&
      this.mol == 0 &&
      this.cd == 0
    );
  }

  toSI(val: f64): f64 {
    return val * this.scale + this.offset;
  }

  fromSI(siVal: f64): f64 {
    if (this.scale == 0.0) return siVal;
    return (siVal - this.offset) / this.scale;
  }

  // Converts `val` from `this` unit to `target`. Returns `val` unchanged if incompatible.
  convertTo(target: Unit, val: f64): f64 {
    if (!this.isCompatible(target)) return val;
    return target.fromSI(this.toSI(val));
  }

  mul(other: Unit): Unit {
    return Unit {
      m: this.m + other.m,
      kg: this.kg + other.kg,
      s: this.s + other.s,
      a: this.a + other.a,
      k: this.k + other.k,
      mol: this.mol + other.mol,
      cd: this.cd + other.cd,
      scale: this.scale * other.scale,
      offset: 0.0,
    };
  }

  div(other: Unit): Unit {
    let sc: f64 = (this.scale / other.scale) if other.scale != 0.0 else this.scale;
    return Unit {
      m: this.m - other.m,
      kg: this.kg - other.kg,
      s: this.s - other.s,
      a: this.a - other.a,
      k: this.k - other.k,
      mol: this.mol - other.mol,
      cd: this.cd - other.cd,
      scale: sc,
      offset: 0.0,
    };
  }

  pow(exp: i32): Unit {
    return Unit {
      m: this.m * exp,
      kg: this.kg * exp,
      s: this.s * exp,
      a: this.a * exp,
      k: this.k * exp,
      mol: this.mol * exp,
      cd: this.cd * exp,
      scale: powInteger(this.scale, exp) if this.scale != 0.0 else 1.0,
      offset: 0.0,
    };
  }
}

// High-level lookup facade over the built-in SI & affine unit registry.
export class UnitRegistry {
  static lookup(name: String): Unit? {
    let ptr = unitLookup(name.data as usize, name.len as i32);
    if (ptr == 0) return null;
    unsafe {
      let spec: UnitSpec = (ptr as UnitSpec);
      return Unit {
        m: spec.m,
        kg: spec.kg,
        s: spec.s,
        a: spec.a,
        k: spec.k,
        mol: spec.mol,
        cd: spec.cd,
        scale: spec.scale,
        offset: spec.offset,
      };
    }
  }
}
