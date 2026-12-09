// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync } from "@modelscript/dsl/xml";
import assert from "node:assert";
import test from "node:test";
import {
  parseCableDefnElement,
  parseTLineDefnElement,
  parseTliTloFile,
  solveTLineOrCableDefn,
} from "../src/parser/tline-cable-parser.js";

function findDef(xml: string, name: string) {
  const doc = parseXmlSync(xml);
  assert.ok(doc.root, "Expected XML root");
  const stack = [doc.root];
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el.name.toLowerCase() === "definition" && el.attributes.some((a) => a.name === "name" && a.value === name)) {
      return el;
    }
    stack.push(...el.children);
  }
  throw new Error(`Definition '${name}' not found`);
}

test("parseTLineDefnElement parses TLineDefn with conductors, ground wires, length, and rho", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="TLineTest" version="5.0">
  <definitions>
    <Definition name="Line500kV" id="def_tl_500" classid="TLineDefn">
      <paramlist>
        <param name="Length" value="150.0"/>
        <param name="Frequency" value="60.0"/>
        <param name="Rho" value="100.0"/>
        <param name="model_type" value="fdpm"/>
      </paramlist>
      <schematic>
        <User classid="UserCmp" defn="master:TLine_Conductor" id="c1" x="100" y="100">
          <paramlist>
            <param name="Phase" value="A"/>
            <param name="X" value="-10.5"/>
            <param name="Y" value="22.0"/>
            <param name="Sag" value="7.5"/>
            <param name="Radius" value="0.01407"/>
            <param name="Rdc" value="0.072"/>
            <param name="Bundle" value="2"/>
            <param name="BundleSpacing" value="0.457"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:TLine_Conductor" id="c2" x="150" y="100">
          <paramlist>
            <param name="Phase" value="B"/>
            <param name="X" value="0.0"/>
            <param name="Y" value="22.0"/>
            <param name="Sag" value="7.5"/>
            <param name="Radius" value="0.01407"/>
            <param name="Rdc" value="0.072"/>
            <param name="Bundle" value="2"/>
            <param name="BundleSpacing" value="0.457"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:TLine_Conductor" id="c3" x="200" y="100">
          <paramlist>
            <param name="Phase" value="C"/>
            <param name="X" value="10.5"/>
            <param name="Y" value="22.0"/>
            <param name="Sag" value="7.5"/>
            <param name="Radius" value="0.01407"/>
            <param name="Rdc" value="0.072"/>
            <param name="Bundle" value="2"/>
            <param name="BundleSpacing" value="0.457"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:Ground_Wire" id="g1" x="120" y="60">
          <paramlist>
            <param name="X" value="-6.5"/>
            <param name="Y" value="32.0"/>
            <param name="Sag" value="5.0"/>
            <param name="Radius" value="0.0055"/>
            <param name="Rdc" value="1.5"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:Ground_Wire" id="g2" x="180" y="60">
          <paramlist>
            <param name="X" value="6.5"/>
            <param name="Y" value="32.0"/>
            <param name="Sag" value="5.0"/>
            <param name="Radius" value="0.0055"/>
            <param name="Rdc" value="1.5"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
    <Definition name="CableDef" classid="CableDefn"/>
  </definitions>
</project>`;

  const defEl = findDef(xml, "Line500kV");
  const parsed = parseTLineDefnElement(defEl);
  assert.ok(parsed, "Expected PscxTLineDefn");
  assert.strictEqual(parsed.kind, "tline");
  assert.strictEqual(parsed.id, "def_tl_500");
  assert.strictEqual(parsed.name, "Line500kV");
  assert.strictEqual(parsed.lengthKm, 150.0);
  assert.strictEqual(parsed.frequencyHz, 60.0);
  assert.strictEqual(parsed.modelKind, "fdpm");
  assert.strictEqual(parsed.earthResistivityOhmMeter, 100.0);
  assert.strictEqual(parsed.tower.conductors.length, 5);

  const phases = parsed.tower.conductors.filter((c) => !c.isGroundWire);
  const grounds = parsed.tower.conductors.filter((c) => c.isGroundWire);
  assert.strictEqual(phases.length, 3);
  assert.strictEqual(grounds.length, 2);
  assert.strictEqual(phases[0]?.xMeters, -10.5);
  assert.strictEqual(phases[0]?.subConductorCount, 2);
  assert.strictEqual(grounds[0]?.yMeters, 32.0);

  // Non-TLineDefn returns undefined
  assert.strictEqual(parseTLineDefnElement(findDef(xml, "CableDef")), undefined);
});

test("parseTLineDefnElement parses master Line_Tower_3-Flat, Line_Ground, Line_FrePhase_Options, and partial fallback", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="PscadNativeTower" version="5.0">
  <definitions>
    <Definition name="LineNative" classid="TLineDefn">
      <schematic>
        <User classid="UserCmp" defn="master:tline_interface" id="10" x="50" y="50">
          <paramlist>
            <param name="Length" value="85.0"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:Line_FrePhase_Options" id="11" x="100" y="50"/>
        <User classid="UserCmp" defn="master:Line_Ground" id="12" x="150" y="50">
          <paramlist>
            <param name="GRRES" value="250.0"/>
          </paramlist>
        </User>
        <User classid="UserCmp" defn="master:Line_Tower_3-Flat" id="13" x="200" y="50">
          <paramlist>
            <param name="X" value="0"/>
            <param name="Y" value="28"/>
            <param name="XC" value="9.5"/>
            <param name="XG" value="6.0"/>
            <param name="YG" value="8.0"/>
            <param name="NG" value="2"/>
            <param name="RadiusC" value="0.018"/>
            <param name="DCResC" value="0.045"/>
            <param name="SAGC" value="8.0"/>
            <param name="NCondB" value="2"/>
            <param name="BSP" value="0.45"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
    <Definition name="PartialLine" classid="TLineDefn">
      <schematic>
        <User classid="UserCmp" defn="master:tline_cond" id="999" x="100" y="100"/>
      </schematic>
    </Definition>
  </definitions>
</project>`;

  const nativeDef = parseTLineDefnElement(findDef(xml, "LineNative"));
  assert.ok(nativeDef);
  assert.strictEqual(nativeDef.lengthKm, 85.0);
  assert.strictEqual(nativeDef.modelKind, "ulm");
  assert.strictEqual(nativeDef.earthResistivityOhmMeter, 250.0);
  assert.strictEqual(nativeDef.tower.conductors.length, 5);
  assert.strictEqual(nativeDef.tower.conductors[0]?.xMeters, -9.5);
  assert.strictEqual(nativeDef.tower.conductors[3]?.yMeters, 36.0);
  assert.strictEqual(nativeDef.tower.conductors[3]?.isGroundWire, true);

  // Partial tower geometry must still solve cleanly via sensible defaults
  const partialDef = parseTLineDefnElement(findDef(xml, "PartialLine"));
  assert.ok(partialDef);
  const partialRes = solveTLineOrCableDefn(partialDef);
  assert.ok(Number.isFinite(partialRes.surgeImpedanceOhm) && partialRes.surgeImpedanceOhm > 100);
  assert.ok(Number.isFinite(partialRes.travelTimeSec) && partialRes.travelTimeSec > 0);
});

test("parseCableDefnElement parses coaxial CableDefn and PSCAD Cable_Coax XML", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="CableTest" version="5.0">
  <definitions>
    <Definition name="Cable132kV" id="def_cab_132" classid="CableDefn">
      <paramlist>
        <param name="Length" value="15.0"/>
        <param name="Frequency" value="60.0"/>
        <param name="model_type" value="ulm"/>
        <param name="rho_soil" value="50.0"/>
        <param name="burial_depth" value="1.2"/>
        <param name="core_radius" value="0.018"/>
        <param name="core_rdc" value="0.028"/>
        <param name="insulation_radius" value="0.038"/>
        <param name="eps_r" value="2.3"/>
        <param name="sheath_radius" value="0.042"/>
        <param name="sheath_rdc" value="0.25"/>
        <param name="jacket_radius" value="0.046"/>
        <param name="jacket_eps_r" value="2.5"/>
      </paramlist>
    </Definition>
    <Definition name="CoaxNative" classid="CableDefn">
      <schematic>
        <User classid="UserCmp" defn="master:Line_Ground" id="21" x="100" y="100">
          <paramlist><param name="GRRES" value="80"/></paramlist>
        </User>
        <User classid="UserCmp" defn="master:Cable_Coax" id="22" x="150" y="100">
          <paramlist>
            <param name="LL" value="12.5"/>
            <param name="FLT" value="50"/>
            <param name="Y" value="1.5"/>
            <param name="R1" value="0"/>
            <param name="R2" value="0.022"/>
            <param name="RHOC" value="1.68e-8"/>
            <param name="R3" value="0.0395"/>
            <param name="EPS1" value="2.4"/>
            <param name="R4" value="0.044"/>
            <param name="RHOS" value="2.2e-7"/>
            <param name="R5" value="0.0475"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
    <Definition name="NotACable" classid="TLineDefn"/>
  </definitions>
</project>`;

  const cab = parseCableDefnElement(findDef(xml, "Cable132kV"));
  assert.ok(cab);
  assert.strictEqual(cab.kind, "cable");
  assert.strictEqual(cab.id, "def_cab_132");
  assert.strictEqual(cab.lengthKm, 15.0);
  assert.strictEqual(cab.modelKind, "ulm");
  assert.strictEqual(cab.cable.earthResistivityOhmMeter, 50.0);
  assert.strictEqual(cab.cable.burialDepthMeters, 1.2);
  assert.strictEqual(cab.cable.coreRadiusMeters, 0.018);
  assert.strictEqual(cab.cable.insulationRadiusMeters, 0.038);
  assert.strictEqual(cab.cable.insulationRelativePermittivity, 2.3);
  assert.strictEqual(cab.cable.sheathRadiusMeters, 0.042);
  assert.strictEqual(cab.cable.jacketRadiusMeters, 0.046);

  const coax = parseCableDefnElement(findDef(xml, "CoaxNative"));
  assert.ok(coax);
  assert.strictEqual(coax.lengthKm, 12.5);
  assert.strictEqual(coax.frequencyHz, 50);
  assert.strictEqual(coax.cable.earthResistivityOhmMeter, 80);
  assert.strictEqual(coax.cable.coreRadiusMeters, 0.022);
  assert.strictEqual(coax.cable.insulationRadiusMeters, 0.0395);
  assert.strictEqual(coax.cable.sheathRadiusMeters, 0.044);
  assert.strictEqual(coax.cable.jacketRadiusMeters, 0.0475);
  assert.ok(coax.cable.coreRdcOhmPerKm > 0.005 && coax.cable.coreRdcOhmPerKm < 0.05);

  assert.strictEqual(parseCableDefnElement(findDef(xml, "NotACable")), undefined);
});

test("parseTliTloFile parses .tli input and .tlo output text fixtures", () => {
  const tliContent = `! PSCAD Line Constants Input File (.tli)
Line Name = Corridor_500kV
Line Length = 120.0 km
Steady State Frequency = 60.0 Hz
Earth Resistivity = 100.0 Ohm*m
Model Type = FD_PHASE

CONDUCTORS:
! X(m)   Y(m)   Radius(m)  Rdc(Ohm/km)  Sag(m)  Bundle  Phase
-10.5    22.0   0.01407    0.072        7.5     2       A
  0.0    22.0   0.01407    0.072        7.5     2       B
 10.5    22.0   0.01407    0.072        7.5     2       C

GROUND WIRES:
 -6.5    32.0   0.0055     1.5          5.0     1
  6.5    32.0   0.0055     1.5          5.0     1
`;

  const parsedTli = parseTliTloFile(tliContent);
  assert.strictEqual(parsedTli.format, "tli");
  assert.strictEqual(parsedTli.name, "Corridor_500kV");
  assert.strictEqual(parsedTli.lengthKm, 120.0);
  assert.strictEqual(parsedTli.frequencyHz, 60.0);
  assert.strictEqual(parsedTli.earthResistivityOhmMeter, 100.0);
  assert.strictEqual(parsedTli.modelKind, "ulm");
  assert.strictEqual(parsedTli.conductors?.length, 5);
  assert.strictEqual(parsedTli.conductors?.[0]?.phase, "A");
  assert.strictEqual(parsedTli.conductors?.[3]?.isGroundWire, true);

  const tloContent = `! PSCAD Line Constants Output File (.tlo)
Line Name: Corridor_500kV
Line Length: 120.0 km
Frequency: 60.0 Hz

POSITIVE SEQUENCE (AT 60.0 HZ):
  R1 = 0.0365 Ohm/km   X1 = 0.3120 Ohm/km   B1 = 4.180 uS/km
  Zc = 273.2 Ohm       Velocity = 294800 km/s   Tau = 0.4071 ms

ZERO SEQUENCE (AT 60.0 HZ):
  R0 = 0.2890 Ohm/km   X0 = 1.0450 Ohm/km   B0 = 2.620 uS/km

PROPAGATION CONSTANT:
  gamma = 0.000067 + j*0.001278 1/km

POLE-RESIDUE VECTOR FIT:
  D0 = 0.003660
  POLE         RESIDUE
  -1.250e+01   2.100e-04
  -1.800e+02   1.050e-03
  -3.400e+03   4.200e-03
`;

  const parsedTlo = parseTliTloFile(tloContent);
  assert.strictEqual(parsedTlo.format, "tlo");
  assert.strictEqual(parsedTlo.lengthKm, 120.0);
  assert.strictEqual(parsedTlo.frequencyHz, 60.0);
  assert.strictEqual(parsedTlo.r1OhmPerKm, 0.0365);
  assert.strictEqual(parsedTlo.x1OhmPerKm, 0.312);
  assert.strictEqual(parsedTlo.b1MicroSiemensPerKm, 4.18);
  assert.strictEqual(parsedTlo.r0OhmPerKm, 0.289);
  assert.strictEqual(parsedTlo.x0OhmPerKm, 1.045);
  assert.strictEqual(parsedTlo.b0MicroSiemensPerKm, 2.62);
  assert.strictEqual(parsedTlo.surgeImpedanceOhm, 273.2);
  assert.strictEqual(parsedTlo.velocityKmPerSec, 294800);
  assert.ok(Math.abs((parsedTlo.travelTimeSec ?? 0) - 0.0004071) < 1e-7);
  assert.ok(Math.abs((parsedTlo.propagationConstant?.alphaPerKm ?? 0) - 0.000067) < 1e-8);
  assert.ok(Math.abs((parsedTlo.propagationConstant?.betaRadPerKm ?? 0) - 0.001278) < 1e-8);
  assert.strictEqual(parsedTlo.rationalFit?.d0, 0.00366);
  assert.deepStrictEqual(parsedTlo.rationalFit?.poles, [-12.5, -180, -3400]);
  assert.deepStrictEqual(parsedTlo.rationalFit?.residues, [0.00021, 0.00105, 0.0042]);
});

test("solveTLineOrCableDefn bridges parsed TLineDefn and CableDefn to LineConstantsSolver", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="BridgeTest" version="5.0">
  <definitions>
    <Definition name="Line500" classid="TLineDefn">
      <paramlist>
        <param name="Length" value="150.0"/>
        <param name="Rho" value="100.0"/>
      </paramlist>
      <schematic>
        <User classid="UserCmp" defn="master:Line_Tower_3-Flat" id="1">
          <paramlist>
            <param name="Y" value="22.0"/>
            <param name="XC" value="10.5"/>
            <param name="RadiusC" value="0.01407"/>
            <param name="DCResC" value="0.072"/>
            <param name="SAGC" value="7.5"/>
            <param name="NCondB" value="2"/>
            <param name="BSP" value="0.457"/>
            <param name="NG" value="2"/>
            <param name="XG" value="6.5"/>
            <param name="YG" value="32.0"/>
            <param name="RadiusG" value="0.0055"/>
            <param name="DCResG" value="1.5"/>
            <param name="SAGG" value="5.0"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
    <Definition name="Cab132" classid="CableDefn">
      <paramlist>
        <param name="Length" value="15.0"/>
        <param name="rho_soil" value="50.0"/>
        <param name="burial_depth" value="1.2"/>
        <param name="core_radius" value="0.018"/>
        <param name="core_rdc" value="0.028"/>
        <param name="insulation_radius" value="0.038"/>
        <param name="eps_r" value="2.3"/>
        <param name="sheath_radius" value="0.042"/>
        <param name="sheath_rdc" value="0.25"/>
        <param name="jacket_radius" value="0.046"/>
        <param name="jacket_eps_r" value="2.5"/>
      </paramlist>
    </Definition>
  </definitions>
</project>`;

  const tlineDef = parseTLineDefnElement(findDef(xml, "Line500"))!;
  const lineRes = solveTLineOrCableDefn(tlineDef, { numPoles: 6 });

  assert.strictEqual(lineRes.phaseCount, 3);
  assert.strictEqual(lineRes.lengthKm, 150.0);
  assert.ok(lineRes.r1OhmPerKm > 0.03 && lineRes.r1OhmPerKm < 0.06);
  assert.ok(lineRes.x1OhmPerKm > 0.25 && lineRes.x1OhmPerKm < 0.45);
  assert.ok(lineRes.b1MicroSiemensPerKm > 2.0 && lineRes.b1MicroSiemensPerKm < 8.0);
  assert.ok(lineRes.r0OhmPerKm > 2.0 * lineRes.r1OhmPerKm);
  assert.ok(lineRes.x0OhmPerKm > lineRes.x1OhmPerKm);
  assert.ok(lineRes.surgeImpedanceOhm > 240 && lineRes.surgeImpedanceOhm < 340);
  assert.ok(lineRes.velocityKmPerSec > 280000 && lineRes.velocityKmPerSec <= 300000);
  assert.ok(lineRes.travelTimeSec > 0.00045 && lineRes.travelTimeSec < 0.0006);
  assert.strictEqual(lineRes.rationalFit.poles.length, 6);
  for (const p of lineRes.rationalFit.poles) {
    assert.ok(p < 0, `Expected negative stable pole, got ${p}`);
  }

  const cableDef = parseCableDefnElement(findDef(xml, "Cab132"))!;
  const cableRes = solveTLineOrCableDefn(cableDef, { lengthKm: 20.0, numPoles: 4 });
  assert.strictEqual(cableRes.lengthKm, 20.0);
  assert.ok(cableRes.surgeImpedanceOhm > 25 && cableRes.surgeImpedanceOhm < 70);
  assert.ok(cableRes.velocityKmPerSec > 160000 && cableRes.velocityKmPerSec < 220000);
  assert.ok(cableRes.travelTimeSec > 0.00008 && cableRes.travelTimeSec < 0.00015);
  assert.strictEqual(cableRes.rationalFit.poles.length, 4);
  for (const p of cableRes.rationalFit.poles) {
    assert.ok(p < 0, `Expected negative stable cable pole, got ${p}`);
  }
});

test("parseTLineDefnElement handles Line_Tower_Universal and parseTliTloFile handles unit conversions and unitless multi-pairs", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="UniversalTower" version="5.0">
  <definitions>
    <Definition name="UnivLine" classid="TLineDefn">
      <schematic>
        <User classid="UserCmp" defn="master:Line_Tower_Universal" id="50">
          <paramlist>
            <param name="Nc" value="3"/>
            <param name="XC1" value="-8.0"/>
            <param name="YC1" value="25.0"/>
            <param name="XC2" value="0.0"/>
            <param name="YC2" value="30.0"/>
            <param name="XC3" value="8.0"/>
            <param name="YC3" value="25.0"/>
            <param name="NG" value="1"/>
            <param name="XG1" value="0.0"/>
            <param name="YG1" value="36.0"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
  </definitions>
</project>`;

  const univ = parseTLineDefnElement(findDef(xml, "UnivLine"));
  assert.ok(univ);
  assert.strictEqual(univ.tower.conductors.length, 4);
  assert.strictEqual(univ.tower.conductors[1]?.yMeters, 30.0);
  assert.strictEqual(univ.tower.conductors[3]?.isGroundWire, true);
  assert.strictEqual(univ.tower.conductors[3]?.yMeters, 36.0);

  const univRes = solveTLineOrCableDefn(univ, { lengthKm: 50.0, frequencyHz: 50.0, numPoles: 4 });
  assert.strictEqual(univRes.phaseCount, 3);
  assert.ok(
    univRes.surgeImpedanceOhm > 250 && univRes.surgeImpedanceOhm < 450,
    `Expected unbundled overhead Zc in (250, 450), got ${univRes.surgeImpedanceOhm}`,
  );

  const tloMixedUnits = `! Line Constants Output
Line Length = 50000 m
Frequency = 50.0 Hz
POSITIVE SEQUENCE:
  R1 = 0.032  L1 = 1.0 mH/km  C1 = 0.011 uF/km
  Tau = 170 us  Zc = 301.5 Ohm
ZERO SEQUENCE:
  R0 = 0.25  X0 = 0.95  B0 = 2.5
POLE-RESIDUE VECTOR FIT:
  D0 = 0.0033
  1  -15.0   0.00025
  2  -250.0  0.00110
`;
  const parsed = parseTliTloFile(tloMixedUnits);
  assert.strictEqual(parsed.format, "tlo");
  assert.strictEqual(parsed.lengthKm, 50.0);
  assert.strictEqual(parsed.frequencyHz, 50.0);
  assert.strictEqual(parsed.r1OhmPerKm, 0.032);
  assert.ok(Math.abs((parsed.x1OhmPerKm ?? 0) - 2 * Math.PI * 50 * 1e-3) < 1e-6);
  assert.ok(Math.abs((parsed.b1MicroSiemensPerKm ?? 0) - 2 * Math.PI * 50 * 0.011) < 1e-4);
  assert.ok(Math.abs((parsed.travelTimeSec ?? 0) - 170e-6) < 1e-9);
  assert.strictEqual(parsed.r0OhmPerKm, 0.25);
  assert.strictEqual(parsed.x0OhmPerKm, 0.95);
  assert.strictEqual(parsed.b0MicroSiemensPerKm, 2.5);
  assert.deepStrictEqual(parsed.rationalFit?.poles, [-15, -250]);
  assert.deepStrictEqual(parsed.rationalFit?.residues, [0.00025, 0.0011]);
});
