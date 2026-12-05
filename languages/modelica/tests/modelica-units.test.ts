// SPDX-License-Identifier: AGPL-3.0-or-later

import * as path from "path";
import { fileURLToPath } from "url";
import { createWasmParser } from "../src-gen/bindings.js";
import {
  checkEquationUnits,
  DIMENSIONLESS,
  formatSIUnit,
  isDimensionless,
  parseUnit,
  SIUnit,
  unitDivide,
  unitMultiply,
  unitPower,
  unitsCompatible,
} from "../src/units.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Modelica SI Units System & Diagnostics", () => {
  describe("Unit Parsing & Arithmetic", () => {
    it("should parse base and derived SI units", () => {
      const m = parseUnit("m");
      expect(m).toEqual(new SIUnit(1, 0, 0, 0, 0, 0, 0));

      const kg = parseUnit("kg");
      expect(kg).toEqual(new SIUnit(0, 1, 0, 0, 0, 0, 0));

      const s = parseUnit("s");
      expect(s).toEqual(new SIUnit(0, 0, 1, 0, 0, 0, 0));

      const v = parseUnit("V");
      expect(v).toEqual(new SIUnit(2, 1, -3, -1, 0, 0, 0));

      const ohm = parseUnit("Ohm");
      expect(ohm).toEqual(new SIUnit(2, 1, -3, -2, 0, 0, 0));
    });

    it("should parse compound and nested units with division and products", () => {
      const vel = parseUnit("m/s");
      expect(vel).toEqual(new SIUnit(1, 0, -1, 0, 0, 0, 0));

      const acc = parseUnit("m/s2");
      expect(acc).toEqual(new SIUnit(1, 0, -2, 0, 0, 0, 0));

      const specHeat = parseUnit("J/(kg.K)");
      expect(specHeat).toEqual(new SIUnit(2, 0, -2, 0, -1, 0, 0));

      const dimensionless = parseUnit("1");
      expect(dimensionless).toEqual(DIMENSIONLESS);
      if (dimensionless) {
        expect(isDimensionless(dimensionless)).toBe(true);
      }
    });

    it("should perform unit multiplication, division, and exponentiation", () => {
      const m = parseUnit("m");
      const s = parseUnit("s");
      expect(m).not.toBeNull();
      expect(s).not.toBeNull();
      if (!m || !s) return;

      // m / s = m/s
      const vel = unitDivide(m, s);
      expect(vel).toEqual(new SIUnit(1, 0, -1, 0, 0, 0, 0));

      // (m/s) / s = m/s2
      const acc = unitDivide(vel, s);
      expect(acc).toEqual(new SIUnit(1, 0, -2, 0, 0, 0, 0));

      // m^2
      const area = unitPower(m, 2);
      expect(area).toEqual(new SIUnit(2, 0, 0, 0, 0, 0, 0));

      // V = I * R (Ohm * A = V)
      const ohm = parseUnit("Ohm");
      const a = parseUnit("A");
      const v = parseUnit("V");
      expect(ohm).not.toBeNull();
      expect(a).not.toBeNull();
      expect(v).not.toBeNull();
      if (!ohm || !a || !v) return;
      const volt = unitMultiply(ohm, a);
      expect(unitsCompatible(volt, v)).toBe(true);
    });

    it("should format SI units back to strings and check equation compatibility", () => {
      const vel = parseUnit("m/s");
      expect(vel).not.toBeNull();
      if (vel) {
        expect(formatSIUnit(vel)).toBe("m·s-1");
      }

      const check1 = checkEquationUnits(parseUnit("m/s"), parseUnit("m/s"));
      expect(check1.consistent).toBe(true);

      const check2 = checkEquationUnits(parseUnit("m/s"), parseUnit("m"));
      expect(check2.consistent).toBe(false);
      expect(check2.message).toContain("Unit mismatch");
    });
  });

  describe("WASM Linter Unit Mismatch Diagnostics (M3010)", () => {
    let facade: any;

    beforeAll(async () => {
      const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");
      const res = await createWasmParser(modelicaWasm);
      facade = res.facade;
    });

    it("should accept dimensionally consistent equations (v = der(x))", () => {
      const code = `model Kinematics
  Real x(unit="m");
  Real v(unit="m/s");
equation
  v = der(x);
end Kinematics;
`;
      const astNode = facade.parse(code);
      const diags = facade.getDiagnostics(astNode);
      const unitDiags = diags.filter((d: any) => d.code === 3010);
      expect(unitDiags.length).toBe(0);
    });

    it("should report warning 3010 for dimensionally inconsistent equations (v = x)", () => {
      const code = `model Inconsistent
  Real x(unit="m");
  Real v(unit="m/s");
equation
  v = x;
end Inconsistent;
`;
      const astNode = facade.parse(code);
      const diags = facade.getDiagnostics(astNode);
      const unitDiags = diags.filter((d: any) => d.code === 3010);
      expect(unitDiags.length).toBeGreaterThan(0);
      expect(unitDiags[0].code).toBe(3010);
    });

    it("should report warning 3022 for dimensionally inconsistent component binding", () => {
      const code = `model BindingMismatch
  Real x(unit="m");
  Real v(unit="m/s") = x * x;
equation
  x = 1.0;
end BindingMismatch;
`;
      const astNode = facade.parse(code);
      const diags = facade.getDiagnostics(astNode);
      const unitDiags = diags.filter((d: any) => d.code === 3022);
      expect(unitDiags.length).toBeGreaterThan(0);
      expect(unitDiags[0].code).toBe(3022);
      expect(unitDiags[0].message).toContain("Unit mismatch in component binding");
    });

    it("should accept numeric literal bindings on SI-typed parameters without M3022/M3010 warnings", () => {
      const code = `model ServoParams
  import SI = Modelica.Units.SI;
  parameter SI.Resistance R_arm = 1.25;
  parameter SI.Inductance L_arm = 0.012;
  parameter SI.Temperature T_amb = 298.15;
  Real x(unit="m");
equation
  x = 1.0;
end ServoParams;
`;
      const astNode = facade.parse(code);
      const diags = facade.getDiagnostics(astNode);
      const unitDiags = diags.filter((d: any) => d.code === 3022 || d.code === 3010);
      expect(unitDiags.length).toBe(0);
    });

    it("should check arbitrary compound SI units (N.m/rad, W/(m2.K), kg.m2/s2) accurately without false positives", () => {
      const okCode = `type Torque = Real(unit="N.m/rad");
model CompoundUnitsOk
  Torque tau;
  Real F(unit="N");
  Real r(unit="m");
  Real a(unit="rad");
  Real h(unit="W/(m2.K)");
  Real A(unit="m2");
  Real dT(unit="K");
  Real Q(unit="W");
  Real m(unit="kg");
  Real v(unit="m/s");
  Real E(unit="kg.m2/s2") = 0.5 * m * v^2;
  Real x(unit="m") = 1.0 + r;
equation
  tau = F * r / a;
  Q = h * A * dT;
  x = r;
end CompoundUnitsOk;
`;
      const okAst = facade.parse(okCode);
      const okDiags = facade.getDiagnostics(okAst).filter((d: any) => d.code === 3010 || d.code === 3022);
      expect(okDiags.length).toBe(0);

      const badCode = `model CompoundUnitsBad
  Real h(unit="W/(m2.K)");
  Real A(unit="m2");
  Real Q(unit="W");
  Real E(unit="kg.m2/s2") = Q;
equation
  Q = h * A;
end CompoundUnitsBad;
`;
      const badAst = facade.parse(badCode);
      const badDiags = facade.getDiagnostics(badAst);
      expect(badDiags.filter((d: any) => d.code === 3010).length).toBeGreaterThan(0);
      expect(badDiags.filter((d: any) => d.code === 3022).length).toBeGreaterThan(0);
    });

    it("should unwrap parenthesized binary expressions when inferring units (M3010)", () => {
      const okCode = `model GearboxUnitsOk
  parameter Real ratio = 97.0;
  parameter Real k_shaft(unit="N.m/rad") = 8.67e8;
  parameter Real c_shaft(unit="N.m.s/rad") = 6.21e6;
  input Real omega_low(unit="rad/s");
  input Real omega_high(unit="rad/s");
  output Real tau_low(unit="N.m");
  Real theta_twist(unit="rad");
equation
  tau_low = k_shaft * theta_twist + c_shaft * (omega_low - omega_high / ratio);
end GearboxUnitsOk;
`;
      const okAst = facade.parse(okCode);
      const okDiags = facade.getDiagnostics(okAst).filter((d: any) => d.code === 3010);
      expect(okDiags.length).toBe(0);

      const badCode = `model GearboxUnitsBad
  parameter Real ratio = 97.0;
  input Real omega_low(unit="rad/s");
  output Real tau_low(unit="N.m");
equation
  omega_low = (tau_low / ratio);
end GearboxUnitsBad;
`;
      const badAst = facade.parse(badCode);
      const badDiags = facade.getDiagnostics(badAst).filter((d: any) => d.code === 3010);
      expect(badDiags.length).toBeGreaterThan(0);
    });
  });
});
