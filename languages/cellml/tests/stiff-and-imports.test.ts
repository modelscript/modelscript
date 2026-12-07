// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCellml, resolveCellmlImports } from "../src/parser/index.js";
import { solveCellml } from "../src/solvers/index.js";

const STIFF_DECAY_CELLML = `<?xml version="1.0" encoding="UTF-8"?>
<model name="stiff_fast_slow" xmlns="http://www.cellml.org/cellml/2.0#">
  <component name="env">
    <variable name="t" units="second"/>
  </component>
  <component name="system">
    <variable name="t" units="second"/>
    <variable name="y_fast" units="dimensionless" initial_value="1.0"/>
    <variable name="y_slow" units="dimensionless" initial_value="1.0"/>
    <math xmlns="http://www.w3.org/1998/Math/MathML">
      <apply>
        <eq/>
        <apply><diff/><bvar><ci>t</ci></bvar><ci>y_fast</ci></apply>
        <apply><times/><cn>-1000.0</cn><ci>y_fast</ci></apply>
      </apply>
      <apply>
        <eq/>
        <apply><diff/><bvar><ci>t</ci></bvar><ci>y_slow</ci></apply>
        <apply><minus/><ci>y_slow</ci></apply>
      </apply>
    </math>
  </component>
  <connection component_1="env" component_2="system">
    <map_variables variable_1="t" variable_2="t"/>
  </connection>
</model>`;

const ALGEBRAIC_LOOP_CELLML = `<?xml version="1.0" encoding="UTF-8"?>
<model name="coupled_algebraic_loop" xmlns="http://www.cellml.org/cellml/1.1#">
  <component name="loop">
    <variable name="time" units="second"/>
    <variable name="x" units="dimensionless"/>
    <variable name="y" units="dimensionless"/>
    <variable name="z" units="dimensionless" initial_value="0.0"/>
    <math formula="x = 0.5 * y + 2.0; y = 0.5 * x + 1.0; d(z)/d(time) = x + y"/>
  </component>
</model>`;

const PACEMAKER_RESET_CELLML = `<?xml version="1.0" encoding="UTF-8"?>
<model name="pacemaker_reset" xmlns="http://www.cellml.org/cellml/2.0#" version="2.0">
  <component name="oscillator">
    <variable name="time" units="millisecond"/>
    <variable name="V" units="millivolt" initial_value="-70.0"/>
    <math formula="d(V)/d(time) = 10.0"/>
    <reset variable="V" test_variable="V" order="1">
      <test_value formula="-40.0"/>
      <reset_value formula="-70.0"/>
    </reset>
  </component>
</model>`;

const IMPORTED_LIBRARY_CELLML = `<?xml version="1.0" encoding="UTF-8"?>
<model name="cardiac_ion_library" xmlns="http://www.cellml.org/cellml/1.1#">
  <units name="millivolt_lib">
    <unit units="volt" prefix="milli"/>
  </units>
  <component name="sodium_channel_template">
    <variable name="time" units="second" public_interface="in"/>
    <variable name="V" units="millivolt_lib" public_interface="in"/>
    <variable name="g_Na" units="dimensionless" initial_value="0.25"/>
    <variable name="E_Na" units="millivolt_lib" initial_value="50.0"/>
    <variable name="I_Na" units="dimensionless" public_interface="out"/>
    <math formula="I_Na = g_Na * (V - E_Na)"/>
  </component>
</model>`;

const MAIN_WITH_IMPORT_CELLML = `<?xml version="1.0" encoding="UTF-8"?>
<model name="modular_cardiac_cell" xmlns="http://www.cellml.org/cellml/1.1#" xmlns:xlink="http://www.w3.org/1999/xlink">
  <import xlink:href="ion_library.cellml">
    <units name="mV" units_ref="millivolt_lib"/>
    <component name="na_channel" component_ref="sodium_channel_template"/>
  </import>
  <component name="environment">
    <variable name="time" units="second" public_interface="out"/>
  </component>
  <component name="membrane">
    <variable name="time" units="second" public_interface="in"/>
    <variable name="V" units="mV" initial_value="-80.0" public_interface="out"/>
    <variable name="I_Na" units="dimensionless" public_interface="in"/>
    <math formula="d(V)/d(time) = -I_Na"/>
  </component>
  <connection>
    <map_components component_1="environment" component_2="membrane"/>
    <map_variables variable_1="time" variable_2="time"/>
  </connection>
  <connection>
    <map_components component_1="environment" component_2="na_channel"/>
    <map_variables variable_1="time" variable_2="time"/>
  </connection>
  <connection>
    <map_components component_1="membrane" component_2="na_channel"/>
    <map_variables variable_1="V" variable_2="V"/>
    <map_variables variable_1="I_Na" variable_2="I_Na"/>
  </connection>
</model>`;

describe("CellML Stiff Implicit Solvers, Algebraic Loops, <reset> Events & <import> Resolution", () => {
  it("integrates a stiff fast-slow system stably with TR-BDF2 and BDF1 where explicit RK4 diverges", () => {
    const doc = parseCellml(STIFF_DECAY_CELLML, "file:///stiff.cellml");

    // With dt = 0.05 and lambda = -1000, h*lambda = -50 -> RK4 blows up
    const rk4 = solveCellml(doc, { duration: 1.0, dt: 0.05, method: "rk4" });
    const rk4Fast = rk4.finalValues["system.y_fast"]!;
    assert.ok(!Number.isFinite(rk4Fast) || Math.abs(rk4Fast) > 1e6, `Expected RK4 instability, got ${rk4Fast}`);

    // TR-BDF2 and BDF1 stay strictly bounded and match exp(-1) for the slow component
    const trbdf2 = solveCellml(doc, { duration: 1.0, dt: 0.05, method: "trbdf2" });
    const bdf1 = solveCellml(doc, { duration: 1.0, dt: 0.05, method: "bdf1" });

    assert.ok(Math.abs(trbdf2.finalValues["system.y_fast"]!) < 1e-3);
    assert.ok(Math.abs(bdf1.finalValues["system.y_fast"]!) < 1e-2);

    const exactSlow = Math.exp(-1.0);
    assert.ok(Math.abs(trbdf2.finalValues["system.y_slow"]! - exactSlow) < 1e-3);
    assert.ok(Math.abs(bdf1.finalValues["system.y_slow"]! - exactSlow) < 2e-2);
  });

  it("converges cyclic coupled algebraic equations via damped Newton-Raphson", () => {
    const doc = parseCellml(ALGEBRAIC_LOOP_CELLML, "file:///alg_loop.cellml");
    const res = solveCellml(doc, { duration: 1.0, dt: 0.1, method: "trbdf2" });

    assert.ok((res.algebraicLoopsSolved ?? 0) > 0);
    assert.ok(Math.abs(res.finalValues["loop.x"]! - 10 / 3) < 1e-6);
    assert.ok(Math.abs(res.finalValues["loop.y"]! - 8 / 3) < 1e-6);
    // dz/dt = x + y = 6 -> z(1) = 6
    assert.ok(Math.abs(res.finalValues["loop.z"]! - 6.0) < 1e-4);
  });

  it("parses and executes CellML 2.0 <reset> events on an integrate-and-fire pacemaker", () => {
    const doc = parseCellml(PACEMAKER_RESET_CELLML, "file:///pacemaker.cellml");
    const osc = doc.components.get("oscillator");
    assert.equal(osc?.resets?.length, 1);

    // Rate = 10 mV/ms from -70 to -40 takes 3 ms per cycle -> across 8 ms, fires twice (t=3 and t=6)
    const res = solveCellml(doc, { duration: 8.0, dt: 0.5, method: "rk4" });
    assert.ok((res.resetEventsFired ?? 0) >= 2, `Expected >= 2 resets, got ${res.resetEventsFired}`);
    const vTrace = res.states["oscillator.V"]!;
    assert.ok(vTrace.every((v) => v >= -70.001 && v <= -39.999));
  });

  it("resolves modular <import xlink:href> components and units across files and simulates with TR-BDF2", () => {
    const mainDoc = parseCellml(MAIN_WITH_IMPORT_CELLML, "file:///main.cellml");
    assert.equal(mainDoc.imports?.length, 1);

    const resolved = resolveCellmlImports(mainDoc, (href) => {
      if (href === "ion_library.cellml") return IMPORTED_LIBRARY_CELLML;
      return undefined;
    });

    assert.ok(resolved.units.has("mV"));
    assert.ok(resolved.components.has("na_channel"));

    // dV/dt = -0.25*(V - 50), V(0) = -80 -> relaxes toward +50 mV
    const res = solveCellml(resolved, { duration: 10.0, dt: 0.25, method: "trbdf2" });
    const vFinal = res.finalValues["membrane.V"]!;
    const expected = 50.0 + (-80.0 - 50.0) * Math.exp(-0.25 * 10.0);
    assert.ok(Math.abs(vFinal - expected) < 0.1, `Expected V ~ ${expected.toFixed(2)}, got ${vFinal.toFixed(2)}`);
  });
});
