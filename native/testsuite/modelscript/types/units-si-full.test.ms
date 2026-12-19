// SPDX-License-Identifier: AGPL-3.0-or-later
// Full 7-dimension SI unit system, prefix decomposition, and engineering literals.

function approxEq(a: f64, b: f64, relTol: f64): bool {
  let diff = a - b;
  if (diff < 0.0) diff = -diff;
  let scale = a if a >= 0.0 else -a;
  let sb = b if b >= 0.0 else -b;
  if (sb > scale) scale = sb;
  if (scale == 0.0) return diff == 0.0;
  return diff <= relTol * scale;
}

function molarConcentration(n: f64<mol>, vol: f64<m^3>): f64<mol/m^3> {
  return n / vol;
}

function luminance(intensity: f64<cd>, area: f64<m^2>): f64<cd/m^2> {
  return intensity / area;
}

function resistanceFromVI(v: f64<V>, i: f64<A>): f64<V/A> {
  return v / i;
}

function conductanceFromIV(i: f64<A>, v: f64<V>): f64<A/V> {
  return i / v;
}

function molarGasEnergy(n: f64<mol>, temp: f64<K>, rGas: f64<J/mol/K>): f64<J> {
  return n * rGas * temp;
}

export function main(): i32 {
  // === 1. New SI base dimensions: mol (N), cd (J) ===
  let n1: f64<mol> = 2.0 mol;
  let n2: f64<mol> = 500 mmol;
  let n3: f64<mol> = 0.001 kmol;
  if (!approxEq((n1 + n2) as f64, 2.5, 1.0e-12)) return 1;
  if (!approxEq(n3 as f64, 1.0, 1.0e-12)) return 2;

  let c1: f64<cd> = 10.0 cd;
  let c2: f64<cd> = 250 mcd;
  if (!approxEq((c1 + c2) as f64, 10.25, 1.0e-12)) return 3;

  // Compound unit types with mol, cd, V/A, A/V, Wb/m^2, lm/m^2, J/mol/K
  let conc: f64<mol/m^3> = molarConcentration(4.0 mol, 2.0 m * 1.0 m * 1.0 m);
  if (conc as f64 != 2.0) return 4;

  let lum: f64<cd/m^2> = luminance(20.0 cd, 4.0 m * 1.0 m);
  if (lum as f64 != 5.0) return 5;

  let rOhm: f64<Ohm> = resistanceFromVI(10.0 V, 2.0 A);
  if (rOhm != 5.0 Ohm) return 6;

  let gSiem: f64<S> = conductanceFromIV(2.0 A, 10.0 V);
  if (gSiem != 0.2 S) return 7;

  let rFromS: f64<Ohm> = 1.0 / (0.25 S);
  if (rFromS != 4.0 Ohm) return 8;

  let gFromOhm: f64<S> = 1.0 / (4.0 Ohm);
  if (gFromOhm != 0.25 S) return 9;

  // === 2. Derived SI units: S, T, Wb, lm, lx, rad, sr ===
  let flux: f64<Wb> = 3.0 V * 2.0 s;
  if (flux != 6.0 Wb) return 10;

  let bField: f64<T> = flux / (2.0 m * 1.0 m);
  let bField2: f64<Wb/m^2> = bField;
  if (bField2 != 3.0 T) return 11;
  if (!approxEq((500 mT) as f64, 0.5, 1.0e-12)) return 12;

  let lumFlux: f64<lm> = 10.0 cd * 2.0 sr;
  if (lumFlux != 20.0 lm) return 13;

  let illum: f64<lx> = lumFlux / (4.0 m * 1.0 m);
  let illum2: f64<lm/m^2> = illum;
  if (illum2 != 5.0 lx) return 14;

  // rad and sr are dimensionless
  let ang: f64<rad> = 1.5 rad;
  let sol: f64<sr> = 2.0 sr;
  let angRaw: f64 = ang;
  let solRaw: f64 = sol;
  if (angRaw != 1.5 || solRaw != 2.0) return 15;

  // Ideal gas energy: n * R * T -> J
  let rConst: f64<J/mol/K> = 8.314462618 J / (1.0 mol * 1.0 K);
  let gasE: f64<J> = molarGasEnergy(1.0 mol, 100.0 K, rConst);
  if (!approxEq(gasE as f64, 831.4462618, 1.0e-9)) return 16;

  // === 3. Length prefixes: pm, nm, um, mm, cm, dm, km, Mm, dam, hm ===
  if (!approxEq((1 pm) as f64, 1.0e-12, 1.0e-12)) return 20;
  if (!approxEq((1 nm) as f64, 1.0e-9, 1.0e-12)) return 21;
  if (!approxEq((1 um) as f64, 1.0e-6, 1.0e-12)) return 22;
  if (!approxEq((1 mm) as f64, 1.0e-3, 1.0e-12)) return 23;
  if (!approxEq((1 cm) as f64, 1.0e-2, 1.0e-12)) return 24;
  if (!approxEq((1 dm) as f64, 1.0e-1, 1.0e-12)) return 25;
  if (!approxEq((1 dam) as f64, 10.0, 1.0e-12)) return 26;
  if (!approxEq((1 hm) as f64, 100.0, 1.0e-12)) return 27;
  if (!approxEq((1 km) as f64, 1000.0, 1.0e-12)) return 28;
  if (!approxEq((1 Mm) as f64, 1.0e6, 1.0e-12)) return 29;

  // === 4. Mass prefixes: ng, ug, mg, g, kg, Mg ===
  if (!approxEq((1 ng) as f64, 1.0e-12, 1.0e-12)) return 30;
  if (!approxEq((1 ug) as f64, 1.0e-9, 1.0e-12)) return 31;
  if (!approxEq((1 mg) as f64, 1.0e-6, 1.0e-12)) return 32;
  if (!approxEq((1 g) as f64, 1.0e-3, 1.0e-12)) return 33;
  if (!approxEq((1 kg) as f64, 1.0, 1.0e-12)) return 34;
  if (!approxEq((1 Mg) as f64, 1.0e3, 1.0e-12)) return 35;

  // === 5. Time & frequency prefixes ===
  if (!approxEq((1 ns) as f64, 1.0e-9, 1.0e-12)) return 40;
  if (!approxEq((1 us) as f64, 1.0e-6, 1.0e-12)) return 41;
  if (!approxEq((1 ms) as f64, 1.0e-3, 1.0e-12)) return 42;
  if (!approxEq((1 mHz) as f64, 1.0e-3, 1.0e-12)) return 43;
  if (!approxEq((1 kHz) as f64, 1.0e3, 1.0e-12)) return 44;
  if (!approxEq((1 MHz) as f64, 1.0e6, 1.0e-12)) return 45;
  if (!approxEq((1 GHz) as f64, 1.0e9, 1.0e-12)) return 46;

  // === 6. Electrical prefixes: V, W, F, H, Ohm, S, Pa ===
  if (!approxEq((1 mV) as f64, 1.0e-3, 1.0e-12)) return 50;
  if (!approxEq((1 kV) as f64, 1.0e3, 1.0e-12)) return 51;
  if (!approxEq((1 mW) as f64, 1.0e-3, 1.0e-12)) return 52;
  if (!approxEq((1 kW) as f64, 1.0e3, 1.0e-12)) return 53;
  if (!approxEq((1 MW) as f64, 1.0e6, 1.0e-12)) return 54;
  if (!approxEq((1 GW) as f64, 1.0e9, 1.0e-12)) return 55;
  if (!approxEq((1 pF) as f64, 1.0e-12, 1.0e-12)) return 56;
  if (!approxEq((1 nF) as f64, 1.0e-9, 1.0e-12)) return 57;
  if (!approxEq((1 uF) as f64, 1.0e-6, 1.0e-12)) return 58;
  if (!approxEq((1 mH) as f64, 1.0e-3, 1.0e-12)) return 59;
  if (!approxEq((1 uH) as f64, 1.0e-6, 1.0e-12)) return 60;
  if (!approxEq((1 kOhm) as f64, 1.0e3, 1.0e-12)) return 61;
  if (!approxEq((1 MOhm) as f64, 1.0e6, 1.0e-12)) return 62;
  if (!approxEq((1 mS) as f64, 1.0e-3, 1.0e-12)) return 63;
  if (!approxEq((1 kPa) as f64, 1.0e3, 1.0e-12)) return 64;
  if (!approxEq((1 MPa) as f64, 1.0e6, 1.0e-12)) return 65;

  // === 7. Engineering unit literals ===
  let rightAngle: f64<rad> = 90.0 deg;
  if (!approxEq(rightAngle as f64, 1.5707963267948966, 1.0e-12)) return 70;
  let fullCircle: f64 = 360.0 deg;
  if (!approxEq(fullCircle, 6.283185307179586, 1.0e-12)) return 71;

  if (1 min != 60 s) return 72;
  if (1 hr != 3600 s) return 73;
  if (1 bar != 100 kPa) return 74;
  if (1 atm != 101325 Pa) return 75;
  if (!approxEq((60 rpm) as f64, (1 Hz) as f64, 1.0e-12)) return 76;
  if (!approxEq((1 eV) as f64, 1.602176634e-19, 1.0e-12)) return 77;
  if (!approxEq((1 kWh) as f64, 3.6e6, 1.0e-12)) return 78;

  // === 8. Canonical scaling arithmetic ===
  let dist: f64<m> = 1 km + 500 m;
  if (dist != 1500 m) return 80;

  let dur: f64<s> = 1 hr;
  if (dur != 3600 s) return 81;

  let press: f64<Pa> = 1 bar;
  if (press != 100 kPa) return 82;

  let mass: f64<kg> = 1000 g;
  if (mass != 1 kg) return 83;

  // Exact mass-energy consistency: 1 kW * 1 hr == 1 kWh
  let energy: f64<J> = 1.0 kW * 1.0 hr;
  if (energy != 1.0 kWh) return 84;

  // Prefix non-ambiguity: m (meter), mol (mole), cd (candela), T (tesla), Pa, S
  let mLen: f64<m> = 1.0 m;
  if (mLen != 1.0 m) return 85;
  let mAmt: f64<mol> = 1.0 mol;
  if (mAmt != 1.0 mol) return 86;
  let mLum: f64<cd> = 1.0 cd;
  if (mLum != 1.0 cd) return 87;
  let mMag: f64<T> = 1.0 T;
  if (mMag != 1.0 T) return 88;
  let mCond: f64<S> = 1.0 S;
  if (mCond != 1.0 S) return 89;
  let mPres: f64<Pa> = 1.0 Pa;
  if (mPres != 1.0 Pa) return 90;

  return 0;
}
