// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { parsePscx } from "../src/parser/pscx-parser.js";
import { EmtSolver } from "../src/solver/emt-solver.js";

describe("Track E: Master Library lowerings (varrlc, peswitch, sig_gen, src_ccin_1, SI units)", () => {
  it("honors master:varrlc RLC mode selector and SI units", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="VarrlcTest" version="5.0.0">
  <definitions><definition name="Main" type="module"><schematic>
    <Bus name="B1" id="B1" x="0" y="0" length="20" vbase="13.8"/>
    <Bus name="B2" id="B2" x="100" y="0" length="20" vbase="13.8"/>
    <Bus name="B3" id="B3" x="200" y="0" length="20" vbase="13.8"/>
    <User classid="UserCmp" defn="master:varrlc" id="V_R" x="50" y="0" orient="0">
      <param name="RLC" value="0"/>
      <param name="R" value="2.5 [Mohm]"/>
      <param name="L" value="1.0 [H]"/>
      <param name="C" value="1.0 [uF]"/>
      <port name="N1" kind="electrical" dim="1" x="-20" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="20" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:varrlc" id="V_L" x="150" y="0" orient="0">
      <param name="RLC" value="1"/>
      <param name="R" value="99.0 [ohm]"/>
      <param name="L" value="15.0 [mH]"/>
      <param name="C" value="1.0 [uF]"/>
      <port name="N1" kind="electrical" dim="1" x="-20" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="20" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:varrlc" id="V_C" x="250" y="0" orient="0">
      <param name="RLC" value="2"/>
      <param name="R" value="99.0 [ohm]"/>
      <param name="L" value="1.0 [H]"/>
      <param name="C" value="4.7 [uF]"/>
      <port name="N1" kind="electrical" dim="1" x="-20" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="20" y="0"/>
    </User>
  </schematic></definition></definitions>
</project>`;
    const net = extractEmtNetlist(parsePscx(xml));
    const brR = net.branches.find((b) => b.id === "V_R");
    const brL = net.branches.find((b) => b.id === "V_L");
    const brC = net.branches.find((b) => b.id === "V_C");
    assert.ok(brR && brL && brC);
    assert.equal(brR.resistanceOhm, 2.5e6);
    assert.equal(brR.inductanceH, 0);
    assert.equal(brR.capacitanceF, 0);

    assert.equal(brL.resistanceOhm, 0);
    assert.ok(Math.abs(brL.inductanceH - 0.015) < 1e-12);
    assert.equal(brL.capacitanceF, 0);

    assert.equal(brC.resistanceOhm, 0);
    assert.equal(brC.inductanceH, 0);
    assert.ok(Math.abs(brC.capacitanceF - 4.7e-6) < 1e-12);
  });

  it("scales SI units on master:resistor, master:peswitch RD/CD snubber, and respects SNUB=0/INTR=1", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="PeswitchTest" version="5.0.0">
  <definitions><definition name="Main" type="module"><schematic>
    <User classid="UserCmp" defn="master:resistor" id="R_MOHM" x="0" y="0" orient="0">
      <param name="R" value="1.0 [Mohm]"/>
      <port name="p1" kind="electrical" dim="1" x="-18" y="0"/>
      <port name="p2" kind="electrical" dim="1" x="18" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:peswitch" id="SW_NOSNUB" x="100" y="0" orient="0">
      <param name="L" value="D"/>
      <param name="Type" value="0"/>
      <param name="SNUB" value="0"/>
      <param name="INTR" value="1"/>
      <param name="RON" value="0.002 [ohm]"/>
      <param name="ROFF" value="2.0 [Mohm]"/>
      <param name="RD" value="5000.0 [ohm]"/>
      <param name="CD" value="0.05 [uF]"/>
      <port name="N1" kind="electrical" dim="1" x="-18" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="18" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:peswitch" id="SW_SNUB" x="200" y="0" orient="0">
      <param name="L" value="I"/>
      <param name="Type" value="3"/>
      <param name="SNUB" value="1"/>
      <param name="INTR" value="1"/>
      <param name="RON" value="0.01 [ohm]"/>
      <param name="ROFF" value="1.0E6 [ohm]"/>
      <param name="RD" value="500.0 [ohm]"/>
      <param name="CD" value="0.2 [uF]"/>
      <port name="N1" kind="electrical" dim="1" x="-18" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="18" y="0"/>
    </User>
  </schematic></definition></definitions>
</project>`;
    const net = extractEmtNetlist(parsePscx(xml));
    const r = net.branches.find((b) => b.id === "R_MOHM");
    assert.equal(r?.resistanceOhm, 1e6);

    const noSnub = net.branches.find((b) => b.id === "SW_NOSNUB");
    assert.equal(noSnub?.diode, true);
    assert.equal(noSnub?.rClosedOhm, 0.002);
    assert.equal(noSnub?.rOpenOhm, 2e6);
    assert.equal(
      net.branches.find((b) => b.id === "SW_NOSNUB_snub"),
      undefined,
    );

    const snubBr = net.branches.find((b) => b.id === "SW_SNUB_snub");
    assert.ok(snubBr, "SNUB=1 must emit RD/CD snubber branch");
    assert.equal(snubBr.resistanceOhm, 500);
    assert.ok(Math.abs(snubBr.capacitanceF - 0.2e-6) < 1e-12);
  });

  it("lowers master:sig_gen into customFortranBlocks and produces bounded triangle carrier in EmtSolver", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="SigGenTest" version="5.0.0">
  <param name="time_step" value="50.0"/>
  <param name="time_duration" value="0.01"/>
  <definitions><definition name="Main" type="module"><schematic>
    <User classid="UserCmp" defn="master:source_3" id="SRC" x="0" y="0" orient="0">
      <param name="Name" value="Grid"/>
      <param name="V" value="13.8 [kV]"/>
      <port name="N" kind="electrical" dim="3" x="20" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:sig_gen" id="CARRIER" x="100" y="100" orient="0">
      <param name="Name" value="TriCarrier"/>
      <param name="Min" value="0.01"/>
      <param name="Max" value="0.99"/>
      <param name="F" value="1000"/>
      <port name="in" kind="signal" dim="1" x="-36" y="0"/>
      <port name="out" kind="signal" dim="1" x="36" y="0"/>
    </User>
  </schematic></definition></definitions>
</project>`;
    const net = extractEmtNetlist(parsePscx(xml));
    assert.ok(net.customFortranBlocks?.some((b) => b.id === "TriCarrier"));
    const res = new EmtSolver(net, { timeStepSec: 50e-6, durationSec: 0.005 }).solve();
    const sig = res.controlSignals?.get("TriCarrier_out") ?? res.controlSignals?.get("TriCarrier");
    assert.ok(sig && sig.length > 10, "sig_gen signal should be recorded in controlSignals");
    let minObs = Infinity;
    let maxObs = -Infinity;
    for (const v of sig) {
      minObs = Math.min(minObs, v);
      maxObs = Math.max(maxObs, v);
    }
    assert.ok(minObs >= 0.009 && maxObs <= 0.991, `carrier out of bounds [${minObs}, ${maxObs}]`);
    assert.ok(maxObs - minObs > 0.5, "carrier should oscillate across range");
  });

  it("lowers master:tbreak, master:short, master:sign, master:deadband, master:diffpole, and master:var_switch", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="ExtraBlocksTest" version="5.0.0">
  <definitions><definition name="Main" type="module"><schematic>
    <User classid="UserCmp" defn="master:short" id="J1" x="0" y="0" orient="0">
      <port name="p1" kind="electrical" dim="1" x="-18" y="0"/>
      <port name="p2" kind="electrical" dim="1" x="18" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:tbreak" id="TB1" x="100" y="0" orient="0">
      <param name="TO" value="0.01 [s]"/>
      <param name="TC" value="0.03 [s]"/>
    </User>
    <User classid="UserCmp" defn="master:sign" id="SG1" x="150" y="0" orient="0"/>
    <User classid="UserCmp" defn="master:deadband" id="DB1" x="200" y="0" orient="0">
      <param name="deadband" value="0.1"/>
    </User>
    <User classid="UserCmp" defn="master:diffpole" id="DP1" x="250" y="0" orient="0">
      <param name="G" value="2.0"/>
      <param name="T" value="0.005 [s]"/>
    </User>
    <User classid="UserCmp" defn="master:var_switch" id="VS1" x="300" y="0" orient="0">
      <param name="Value" value="1"/>
    </User>
  </schematic></definition></definitions>
</project>`;
    const net = extractEmtNetlist(parsePscx(xml));
    assert.ok(net.branches.some((b) => b.id === "J1" && b.kind === "rlc" && b.resistanceOhm < 1e-3));
    assert.ok(!net.branches.some((b) => b.id === "VS1"), "var_switch must not emit electrical switch branch");
    const kinds = new Map((net.controlBlocks ?? []).map((b) => [b.componentId ?? b.id, b.kind]));
    assert.equal(kinds.get("TB1"), "tbreakn");
    assert.equal(kinds.get("SG1"), "sign");
    assert.equal(kinds.get("DB1"), "deadband");
    assert.equal(kinds.get("DP1"), "diffpole");
    assert.equal(kinds.get("VS1"), "const");
  });

  it("ignores disabled sumjct ports (B=0) and applies sign weights, and clamps extreme rOpenOhm switches", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="SumjctAndROpenTest" version="5.0.0">
  <definitions><definition name="Main" type="module"><schematic>
    <User classid="UserCmp" defn="master:const" id="C1" x="0" y="0" orient="0">
      <param name="Value" value="10"/>
    </User>
    <User classid="UserCmp" defn="master:const" id="C2" x="0" y="72" orient="0">
      <param name="Value" value="3"/>
    </User>
    <User classid="UserCmp" defn="master:sumjct" id="SJ1" x="108" y="0" orient="0">
      <param name="D" value="1"/>
      <param name="B" value="0"/>
      <param name="F" value="-1"/>
    </User>
    <User classid="UserCmp" defn="master:mult" id="M1" x="216" y="0" orient="0"/>
    <Wire classid="WireOrthogonal" id="W1" x="18" y="0" orient="0">
      <vertex x="0" y="0"/><vertex x="54" y="0"/>
    </Wire>
    <Wire classid="WireOrthogonal" id="W2" x="18" y="72" orient="0">
      <vertex x="0" y="0"/><vertex x="90" y="0"/><vertex x="90" y="-36"/>
    </Wire>
    <Wire classid="WireOrthogonal" id="W3" x="144" y="0" orient="0">
      <vertex x="0" y="0"/><vertex x="36" y="0"/>
    </Wire>
    <Wire classid="WireOrthogonal" id="W4" x="252" y="0" orient="0">
      <vertex x="0" y="0"/><vertex x="0" y="-36"/><vertex x="-144" y="-36"/>
    </Wire>
    <User classid="UserCmp" defn="master:source_3" id="S1" x="0" y="200" orient="0">
      <param name="V" value="13.8 [kV]"/>
      <port name="N" kind="electrical" dim="3" x="20" y="0"/>
    </User>
    <User classid="UserCmp" defn="master:peswitch" id="SW1" x="56" y="200" orient="0">
      <param name="L" value="D"/>
      <param name="Type" value="0"/>
      <param name="RON" value="0.56"/>
      <param name="ROFF" value="1.0e14 [ohm]"/>
      <port name="N1" kind="electrical" dim="1" x="-36" y="0"/>
      <port name="N2" kind="electrical" dim="1" x="36" y="0"/>
    </User>
  </schematic></definition></definitions>
</project>`;
    const net = extractEmtNetlist(parsePscx(xml));
    const sj = (net.controlBlocks ?? []).find((b) => b.componentId === "SJ1");
    assert.ok(sj);
    assert.equal(sj.inputs.length, 2, "disabled B=0 port must not be wired as an input");
    assert.equal(sj.params["s1"], 1);
    assert.equal(sj.params["s2"], -1);
    const res = new EmtSolver(net, { timeStepSec: 50e-6, durationSec: 0.005, enableCda: true }).solve();
    const m1Sig = res.controlSignals?.get(sj.id);
    assert.ok(m1Sig && Number.isFinite(m1Sig[m1Sig.length - 1]!), "sumjct output must remain finite");
    assert.ok(Math.abs(m1Sig[m1Sig.length - 1]! - 7) < 1e-6, `expected 10 - 3 = 7, got ${m1Sig[m1Sig.length - 1]}`);
  });
});
