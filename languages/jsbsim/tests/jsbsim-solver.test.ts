// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  extractAeroParameters,
  linearizeFlightDynamics,
  parseJsbsim,
  solveFlightDynamics,
  trimFlightCondition,
} from "../src/index.js";

const TEST_XML = `<?xml version="1.0"?>
<fdm_config name="c172_test" version="2.0">
  <metrics>
    <wingarea unit="FT2"> 174.0 </wingarea>
    <wingspan unit="FT"> 36.0 </wingspan>
    <chord unit="FT"> 4.9 </chord>
    <location name="AERORP" unit="IN"><x>43.2</x><y>0.0</y><z>0.0</z></location>
  </metrics>
  <mass_balance>
    <emptywt unit="LBS"> 1500.0 </emptywt>
    <location name="CG" unit="IN"><x>41.5</x><y>0.0</y><z>0.0</z></location>
    <ixx unit="SLUG*FT2"> 948.0 </ixx>
    <iyy unit="SLUG*FT2"> 1346.0 </iyy>
    <izz unit="SLUG*FT2"> 1967.0 </izz>
    <ixz unit="SLUG*FT2"> 0.0 </ixz>
  </mass_balance>
  <propulsion>
    <engine file="Lycoming-O-320">
      <location unit="IN"><x>20.0</x><y>0.0</y><z>0.0</z></location>
      <max_thrust> 450.0 </max_thrust>
    </engine>
  </propulsion>
  <aerodynamics>
    <axis name="LIFT">
      <function name="aero/coefficient/CLwbh">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <table>
            <independentVar lookup="row">aero/alpha-rad</independentVar>
            <tableData>
              -0.20  -0.65
               0.00   0.32
               0.10   0.82
               0.20   1.32
            </tableData>
          </table>
        </product>
      </function>
    </axis>
    <axis name="DRAG">
      <function name="aero/coefficient/CD0">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <value> 0.028 </value>
        </product>
      </function>
    </axis>
    <axis name="PITCH">
      <function name="aero/coefficient/Cmalpha">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <value> -0.80 </value>
        </product>
      </function>
    </axis>
  </aerodynamics>
</fdm_config>`;

test("JSBSim Solver: integrates 6-DOF cruise trajectory", () => {
  const doc = parseJsbsim(TEST_XML);
  const res = solveFlightDynamics(doc, {
    duration: 5.0,
    timeStep: 0.02,
    initialAltitudeFt: 5000.0,
    initialSpeedFps: 180.0,
  });

  assert.equal(res.aircraftName, "c172_test");
  assert.ok(res.stepsCount >= 200);
  assert.ok(res.finalSpeed > 100.0 && res.finalSpeed < 300.0);
});

test("JSBSim Solver: trims steady flight and extracts Short-Period & Phugoid modes", () => {
  const doc = parseJsbsim(TEST_XML);
  const trim = trimFlightCondition(doc, { speedFps: 180.0, altitudeFt: 5000.0 });

  assert.equal(trim.converged, true);
  assert.ok(trim.throttle > 0.0 && trim.throttle < 1.0);

  const lin = linearizeFlightDynamics(doc, { speedFps: 180.0, altitudeFt: 5000.0 });
  assert.equal(lin.A.length, 4);
  assert.ok(lin.shortPeriod.naturalFrequencyRadSec > lin.phugoid.naturalFrequencyRadSec);
  assert.ok(lin.shortPeriod.dampingRatio > 0.0);
});

const MULTI_COEFF_C172_XML = `<?xml version="1.0"?>
<fdm_config name="c172p_multi" version="2.0">
  <metrics>
    <wingarea unit="FT2"> 174 </wingarea>
    <wingspan unit="FT"> 35.8 </wingspan>
    <chord unit="FT"> 4.9 </chord>
    <location name="AERORP" unit="IN"><x>43.2</x><y>0</y><z>59.4</z></location>
  </metrics>
  <mass_balance>
    <emptywt unit="LBS"> 1500 </emptywt>
    <location name="CG" unit="IN"><x>41</x><y>0</y><z>36.5</z></location>
    <ixx unit="SLUG*FT2"> 948 </ixx>
    <iyy unit="SLUG*FT2"> 1346 </iyy>
    <izz unit="SLUG*FT2"> 1967 </izz>
    <ixz unit="SLUG*FT2"> 0 </ixz>
  </mass_balance>
  <propulsion>
    <engine file="eng_io320">
      <location unit="IN"><x>-37.7</x><y>0</y><z>26.6</z></location>
    </engine>
  </propulsion>
  <aerodynamics>
    <axis name="DRAG">
      <function name="aero/coefficient/CDo">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><value>0.027</value></product>
      </function>
      <function name="aero/coefficient/CDDf">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property>
          <table><independentVar>fcs/flap-pos-deg</independentVar><tableData>0 0.0\n30 0.018</tableData></table>
        </product>
      </function>
      <function name="aero/coefficient/CDwbh">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property>
          <table>
            <independentVar lookup="row">aero/alpha-rad</independentVar>
            <independentVar lookup="column">fcs/flap-pos-deg</independentVar>
            <tableData>
                    0.0    30.0
              0.0   0.0052 0.0299
              0.1   0.0566 0.1148
            </tableData>
          </table>
        </product>
      </function>
      <function name="aero/coefficient/CDDe">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>fcs/mag-elevator-pos-rad</property><value>0.06</value></product>
      </function>
      <function name="aero/coefficient/CDbeta">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>aero/mag-beta-rad</property><value>0.17</value></product>
      </function>
    </axis>
    <axis name="SIDE">
      <function name="aero/coefficient/CYb">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property>
          <table>
            <independentVar lookup="row">aero/beta-rad</independentVar>
            <independentVar lookup="column">fcs/flap-pos-deg</independentVar>
            <tableData>
                    0.0     30.0
              -0.349 0.1370  0.1060
               0.000 0.0000  0.0000
               0.349 -0.1370 -0.1060
            </tableData>
          </table>
        </product>
      </function>
      <function name="aero/coefficient/CYdr">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>fcs/rudder-pos-rad</property><value>0.187</value></product>
      </function>
    </axis>
    <axis name="LIFT">
      <function name="aero/coefficient/CLwbh">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property>
          <table>
            <independentVar lookup="row">aero/alpha-rad</independentVar>
            <independentVar lookup="column">aero/stall-hyst-norm</independentVar>
            <tableData>
                    0.0    1.0
              -0.09 -0.22 -0.22
               0.00  0.25  0.25
               0.10  0.83  0.78
            </tableData>
          </table>
        </product>
      </function>
      <function name="aero/coefficient/CLDf">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property>
          <table><independentVar>fcs/flap-pos-deg</independentVar><tableData>0 0\n30 0.35</tableData></table>
        </product>
      </function>
      <function name="aero/coefficient/CLDe">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>fcs/elevator-pos-rad</property><value>0.43</value></product>
      </function>
      <function name="aero/coefficient/CLadot">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>aero/alphadot-rad_sec</property><value>1.7</value></product>
      </function>
      <function name="aero/coefficient/CLq">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>velocities/q-aero-rad_sec</property><value>3.9</value></product>
      </function>
    </axis>
    <axis name="ROLL">
      <function name="aero/coefficient/Clb">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/bw-ft</property>
          <table><independentVar>aero/beta-rad</independentVar><tableData>-0.349 0.0322\n0 0\n0.349 -0.0322</tableData></table>
        </product>
      </function>
      <function name="aero/coefficient/Clp">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/bw-ft</property><property>velocities/p-aero-rad_sec</property><value>-0.484</value></product>
      </function>
    </axis>
    <axis name="PITCH">
      <function name="aero/coefficient/Cmo">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property><value>0.10</value></product>
      </function>
      <function name="aero/coefficient/Cmalpha">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property><property>aero/alpha-rad</property><value>-1.80</value></product>
      </function>
      <function name="aero/coefficient/Cmq">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property><property>velocities/q-aero-rad_sec</property><value>-12.4</value></product>
      </function>
      <function name="aero/coefficient/Cmadot">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property><property>aero/alphadot-rad_sec</property><value>-7.27</value></product>
      </function>
      <function name="aero/coefficient/Cmde">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property><property>fcs/elevator-pos-rad</property><value>-1.122</value></product>
      </function>
      <function name="aero/coefficient/Cmdf">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/cbarw-ft</property>
          <table><independentVar>fcs/flap-pos-deg</independentVar><tableData>0 0\n30 -0.114</tableData></table>
        </product>
      </function>
    </axis>
    <axis name="YAW">
      <function name="aero/coefficient/Cnb">
        <product>
          <property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/bw-ft</property>
          <table><independentVar>aero/beta-rad</independentVar><tableData>-0.349 -0.0205\n0 0\n0.349 0.0205</tableData></table>
        </product>
      </function>
      <function name="aero/coefficient/Cnr">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/bw-ft</property><property>velocities/r-aero-rad_sec</property><value>-0.0937</value></product>
      </function>
      <function name="aero/coefficient/Cndr">
        <product><property>aero/qbar-psf</property><property>metrics/Sw-sqft</property><property>metrics/bw-ft</property><property>fcs/rudder-pos-rad</property><value>-0.0430</value></product>
      </function>
    </axis>
  </aerodynamics>
</fdm_config>`;

test("JSBSim Aero Extraction & Trim: does not overwrite CDo/CLalpha/Cmalpha/Cmo/CYb/Cnr with secondary functions", () => {
  const doc = parseJsbsim(MULTI_COEFF_C172_XML);
  const aero = extractAeroParameters(doc.model);

  assert.ok(Math.abs(aero.cd0 - 0.027) < 1e-6, `Expected cd0=0.027, got ${aero.cd0}`);
  assert.ok(Math.abs(aero.cl0 - 0.25) < 1e-6, `Expected cl0=0.25, got ${aero.cl0}`);
  assert.ok(Math.abs(aero.clAlpha - 5.8) < 1e-6, `Expected clAlpha=5.8, got ${aero.clAlpha}`);
  assert.ok(Math.abs(aero.clDe - 0.43) < 1e-6, `Expected clDe=0.43, got ${aero.clDe}`);
  assert.ok(Math.abs(aero.clq - 3.9) < 1e-6, `Expected clq=3.9, got ${aero.clq}`);
  assert.ok(Math.abs(aero.cm0 - 0.1) < 1e-6, `Expected cm0=0.10, got ${aero.cm0}`);
  assert.ok(Math.abs(aero.cmAlpha - -1.8) < 1e-6, `Expected cmAlpha=-1.80, got ${aero.cmAlpha}`);
  assert.ok(Math.abs(aero.cmq - -12.4) < 1e-6, `Expected cmq=-12.4, got ${aero.cmq}`);
  assert.ok(Math.abs(aero.cmDe - -1.122) < 1e-6, `Expected cmDe=-1.122, got ${aero.cmDe}`);
  assert.ok(aero.cyBeta < -0.35 && aero.cyBeta > -0.45, `Expected cyBeta ~ -0.39, got ${aero.cyBeta}`);
  assert.ok(aero.clBeta < -0.05 && aero.clBeta > -0.15, `Expected clBeta ~ -0.09, got ${aero.clBeta}`);
  assert.ok(Math.abs(aero.clp - -0.484) < 1e-6, `Expected clp=-0.484, got ${aero.clp}`);
  assert.ok(aero.cnBeta > 0.04 && aero.cnBeta < 0.08, `Expected cnBeta ~ 0.059, got ${aero.cnBeta}`);
  assert.ok(Math.abs(aero.cnr - -0.0937) < 1e-6, `Expected cnr=-0.0937, got ${aero.cnr}`);

  const trim = trimFlightCondition(doc, { speedFps: 180.0, altitudeFt: 5000.0 });
  assert.equal(trim.converged, true);
  assert.ok(trim.residualNorm < 1e-6);
  assert.ok(trim.throttle > 0.0 && trim.throttle <= 1.0);
  assert.ok(trim.cdTrim >= 0.027 && trim.cdTrim <= 0.06);

  const sim = solveFlightDynamics(doc, {
    duration: 10.0,
    timeStep: 0.02,
    initialSpeedFps: 180.0,
    initialAltitudeFt: 5000.0,
    throttle: trim.throttle,
  });
  assert.ok(Math.abs(sim.finalAltitude - 5000.0) < 10.0, `Expected steady level altitude, got ${sim.finalAltitude}`);
});

test("JSBSim Aero Extraction: handles separate CLo/CLalpha scalars without overwrites", () => {
  const scalarXml = `<?xml version="1.0"?>
<fdm_config name="scalar_test" version="2.0">
  <metrics><wingarea unit="FT2">174</wingarea><wingspan unit="FT">36</wingspan><chord unit="FT">4.9</chord></metrics>
  <mass_balance><emptywt unit="LBS">1500</emptywt><ixx>948</ixx><iyy>1346</iyy><izz>1967</izz></mass_balance>
  <aerodynamics>
    <axis name="LIFT">
      <function name="aero/coefficient/CLo"><value>0.22</value></function>
      <function name="aero/coefficient/CLalpha"><product><property>aero/alpha-rad</property><value>5.2</value></product></function>
      <function name="aero/coefficient/CLde"><product><property>fcs/elevator-pos-rad</property><value>0.41</value></product></function>
    </axis>
    <axis name="DRAG">
      <function name="aero/coefficient/CDde"><product><property>fcs/mag-elevator-pos-rad</property><value>0.09</value></product></function>
      <function name="aero/coefficient/CDo"><value>0.029</value></function>
    </axis>
    <axis name="PITCH">
      <function name="aero/coefficient/Cmde"><product><property>fcs/elevator-pos-rad</property><value>-1.05</value></product></function>
      <function name="aero/coefficient/Cmalpha"><product><property>aero/alpha-rad</property><value>-0.95</value></product></function>
      <function name="aero/coefficient/Cmo"><value>0.08</value></function>
    </axis>
  </aerodynamics>
</fdm_config>`;

  const doc = parseJsbsim(scalarXml);
  const aero = extractAeroParameters(doc.model);
  assert.ok(Math.abs(aero.cl0 - 0.22) < 1e-6);
  assert.ok(Math.abs(aero.clAlpha - 5.2) < 1e-6);
  assert.ok(Math.abs(aero.clDe - 0.41) < 1e-6);
  assert.ok(Math.abs(aero.cd0 - 0.029) < 1e-6);
  assert.ok(Math.abs(aero.cm0 - 0.08) < 1e-6);
  assert.ok(Math.abs(aero.cmAlpha - -0.95) < 1e-6);
  assert.ok(Math.abs(aero.cmDe - -1.05) < 1e-6);
});
