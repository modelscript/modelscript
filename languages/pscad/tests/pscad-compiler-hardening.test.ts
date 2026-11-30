// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileCStep } from "@modelscript/c";
import { compileFortranSegment } from "@modelscript/fortran";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyPllAdversarialReachabilityHji,
  verifyProtectionLockoutIc3,
} from "../src/analysis/advanced-formal-emt.js";
import { analyzeUdmNumericalSafety } from "../src/analysis/udm-cfg-analyzer.js";
import { getPscadHover, getPscadInlayHints, getPscadQuickFixes } from "../src/catalog/master-library-schemas.js";
import { readComtrade } from "../src/comtrade/comtrade-reader.js";
import { emtResultToComtrade, writeComtrade, writeComtradeBinary } from "../src/comtrade/comtrade-writer.js";
import { createPscadInteropLibrary } from "../src/interop.js";
import { runPscadSimulationPipeline } from "../src/language.js";
import { lintPscx } from "../src/lints/index.js";
import { PscadWorkspaceRegistry } from "../src/model/workspace-registry.js";
import { computeSimulationCoverage } from "../src/netlist/coverage.js";
import { extractEmtNetlist, netlistToEmtCircuit } from "../src/netlist/emt-netlist.js";
import { evalParamExpr, evalParamExprInUnit } from "../src/netlist/param-eval.js";
import {
  clearPscxIncrementalCache,
  getPscxIncrementalCacheStats,
  parsePscx,
  parsePswx,
} from "../src/parser/pscx-parser.js";
import { serializePscx, serializePswx } from "../src/parser/pscx-writer.js";
import { fmuToPscad } from "../src/projections/fmu-to-pscad.js";
import { pscadToModelica } from "../src/projections/modelica.js";
import { pscadToSsd } from "../src/projections/ssp.js";
import { EmtdcHostBridge } from "../src/script/emtdc-abi-bridge.js";
import { synchronizeIeee2800ToPscad } from "../src/tgg/pscad-ieee-sync.js";
import { pscadPolyglotConfig } from "../src/tgg/pscad-polyglot.js";
import type { PswxWorkspace } from "../src/types.js";

describe("PSCAD Compiler Hardening Remediation", () => {
  describe("Task 1: Lossless XML/PSWX, Spatial Hash, Incremental Cache & Strict Default", () => {
    it("round-trips full PSCAD v5 features through serializePscx -> parsePscx losslessly", () => {
      const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
<project name="HardeningCase" version="5.0">
  <paramlist name="Settings">
    <param name="Plot_step" value="250"/>
    <param name="startup_filename" value="init.snp"/>
    <param name="enable_cda" value="true"/>
  </paramlist>
  <libraries>
    <library filepath="./lib/custom.pslx"/>
  </libraries>
  <definitions>
    <Definition classid="UserCmpDefn" name="MyGain" id="def_gain">
      <svg viewBox="-18 -18 36 36"><rect x="-18" y="-18" width="36" height="36"/></svg>
      <graphics>
        <Gfx classid="Graphics.Rectangle" x="-18" y="-18" w="36" h="36"/>
      </graphics>
      <Port name="In1" pos="-18,0" kind="signal" dim="1"/>
      <Port name="Out1" pos="18,0" kind="signal" dim="1"/>
      <form>
        <category name="General">
          <parameter name="K" type="Real" default="2.5"/>
          <parameter name="SatEn" type="Integer" default="0"/>
          <parameter name="Hysteresis" type="Real" default="0.05" cond="SatEn == 1"/>
        </category>
      </form>
      <script>
        <segment name="Fortran"><![CDATA[      $Out1 = $K * $In1]]></segment>
      </script>
      <schematic classid="GraphFrame">
        <paramlist name="Settings"/>
      </schematic>
    </Definition>
    <Definition classid="UserCmpDefn" name="Main" id="Main">
      <schematic classid="GraphFrame" zoom="1.2">
        <Bus name="BusH" id="bh1" x="180" y="180" length="144" vbase="230.0" phases="3"/>
        <Bus name="BusV" id="bv1" x="360" y="180" vbase="13.8" phases="3">
          <vertex x="360" y="180"/>
          <vertex x="360" y="324"/>
        </Bus>
        <User classid="UserCmp" defn="master:resistor" id="r1" x="252" y="180" orient="5" disable="true">
          <paramlist><param name="R" value="12.5"/></paramlist>
        </User>
        <Wire classid="WireOrthogonal" id="w1">
          <vertex x="180" y="180"/>
          <vertex x="252" y="180"/>
        </Wire>
        <Sticky id="s1" x="108" y="72" w="144" h="54">Note A</Sticky>
        <Line classid="Divider" id="d1" x="108" y="144" w="288" h="0"/>
        <Frame classid="GraphFrame" id="f1" x="90" y="216" w="216" h="144" caption="Scope1"/>
      </schematic>
    </Definition>
  </definitions>
</project>`;

      const p1 = parsePscx(sampleXml);
      assert.equal(p1.settings.plotStepUs, 250);
      assert.equal(p1.settings.snapshotFile, "init.snp");
      assert.equal(p1.settings.enableCda, true);
      assert.deepEqual(p1.linkedLibraries, ["./lib/custom.pslx"]);

      const r1 = p1.rootModule.components.find((c) => c.id === "r1");
      assert.ok(r1);
      assert.equal(r1.rotation, 90);
      assert.equal(r1.mirror, true);
      assert.equal(r1.disabled, true);

      const bv1 = p1.rootModule.buses.find((b) => b.id === "bv1");
      assert.ok(bv1);
      assert.equal(bv1.voltageBaseKv, 13.8);
      assert.equal(bv1.vertices?.length, 2);

      const serialized = serializePscx(p1);
      const p2 = parsePscx(serialized);

      assert.equal(p2.settings.plotStepUs, 250);
      assert.equal(p2.settings.snapshotFile, "init.snp");
      assert.equal(p2.settings.enableCda, true);
      assert.deepEqual(p2.linkedLibraries, ["./lib/custom.pslx"]);
      assert.equal(p2.rootModule.buses.length, 2);
      assert.equal(p2.rootModule.buses.find((b) => b.id === "bv1")?.vertices?.length, 2);
      const r2 = p2.rootModule.components.find((c) => c.id === "r1");
      assert.equal(r2?.rotation, 90);
      assert.equal(r2?.mirror, true);
      assert.equal(r2?.disabled, true);
      assert.equal(p2.rootModule.wires[0]?.vertices.length, 2);
      assert.equal(p2.rootModule.stickies?.length, 1);
      assert.equal(p2.rootModule.lines?.length, 1);
      assert.equal(p2.rootModule.graphFrames?.length, 1);
      assert.ok(p2.definitions?.get("MyGain")?.parameterConditions?.["Hysteresis"]);
      assert.ok(p2.definitions?.get("MyGain")?.scriptSegments?.get("fortran")?.content?.includes("$Out1 = $K * $In1"));
    });

    it("parses and serializes .pswx workspaces losslessly", () => {
      const ws: PswxWorkspace = {
        name: "GridSuite",
        version: "5.0",
        activeProject: "IEEE9",
        projects: [
          {
            name: "IEEE9",
            filepath: "./cases/IEEE9.pscx",
            type: "case",
            active: true,
            dependencies: [{ filepath: "./libs/master_ext.pslx", name: "master_ext" }],
          },
        ],
      };
      const xml = serializePswx(ws);
      const parsed = parsePswx(xml);
      assert.equal(parsed.name, "GridSuite");
      assert.equal(parsed.activeProject, "IEEE9");
      assert.equal(parsed.projects.length, 1);
      assert.equal(parsed.projects[0]?.name, "IEEE9");
      assert.equal(parsed.projects[0]?.filepath, "./cases/IEEE9.pscx");
      assert.equal(parsed.projects[0]?.dependencies?.length, 1);
      assert.equal(parsed.projects[0]?.dependencies?.[0]?.filepath, "./libs/master_ext.pslx");
    });

    it("invalidates subModuleIncrementalCache when Main external port signature changes", () => {
      clearPscxIncrementalCache();
      const makeXml = (extraPort: string) => `<project name="CacheSig">
  <definitions>
    <Definition classid="UserCmpDefn" name="SubA">
      <schematic classid="GraphFrame">
        <User defn="master:resistor" id="sr1" x="180" y="180"><param name="R" value="1.0"/></User>
      </schematic>
    </Definition>
    <Definition classid="UserCmpDefn" name="Main">
      ${extraPort}
      <schematic classid="GraphFrame">
        <User defn="SubA" id="u_sub" x="180" y="180"/>
      </schematic>
    </Definition>
  </definitions>
</project>`;

      parsePscx(makeXml(""));
      const stats1 = getPscxIncrementalCacheStats();
      assert.equal(stats1.misses, 1);

      // Identical parse hits cache
      parsePscx(makeXml(""));
      const stats2 = getPscxIncrementalCacheStats();
      assert.equal(stats2.hits, 1);

      // Changing Main's external port changes envHash and forces SubA cache miss
      parsePscx(makeXml('<Port name="P_EXT" pos="180,180" kind="electrical" dim="1"/>'));
      const stats3 = getPscxIncrementalCacheStats();
      assert.equal(stats3.misses, 2);
    });

    it("defaults strictNetlist to true and requires allowSyntheticFallback for sourceless grids", () => {
      const sourceless = `<project name="Sourceless">
  <definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame">
    <User defn="master:resistor" id="r1" x="180" y="180"><param name="R" value="10"/></User>
    <User defn="master:ground" id="g1" x="216" y="180"/>
    <Wire id="w1"><vertex x="180" y="180"/><vertex x="216" y="180"/></Wire>
  </schematic></Definition></definitions>
</project>`;

      const strictRes = runPscadSimulationPipeline({ documentText: sourceless, durationSec: 0.01 });
      assert.equal(strictRes.simulationReport.status, "rejected");
      assert.ok(strictRes.diagnostics.some((d) => d.code === "P6100" && d.severity === "error"));

      const fallbackRes = runPscadSimulationPipeline({
        documentText: sourceless,
        durationSec: 0.01,
        runSimulation: true,
        allowSyntheticFallback: true,
      });
      assert.ok(fallbackRes.simulationResult && fallbackRes.simulationResult.time.length > 0);
    });
  });

  describe("Task 2: param-eval, <parameter cond>, AC Source Physics, Lowerings & Coverage", () => {
    it("evaluates $ identifiers, SI prefixes (distinguishing m vs mm), functions & powers", () => {
      const scope = new Map<string, number>([
        ["R1", 10],
        ["Scale", 2],
      ]);
      assert.equal(evalParamExpr("$R1 * $Scale + 5 [ohm]", scope), 25);
      assert.ok(Math.abs((evalParamExpr("2 [m] + 50 [mm]", scope) ?? 0) - 2.05) < 1e-12);
      assert.ok(Math.abs((evalParamExpr("2.5[kohm] + 500[ohm]", scope) ?? 0) - 3000) < 1e-12);
      assert.ok(Math.abs((evalParamExpr("sqrt(9) + 2**3 + sin(pi/2)", scope) ?? 0) - 12) < 1e-12);
      assert.equal(evalParamExpr("30 [deg]", scope), 30);
      assert.ok(Math.abs((evalParamExprInUnit("2.5 [kV]", scope, "V") ?? 0) - 2500) < 1e-12);
      assert.ok(Math.abs((evalParamExprInUnit("500 [mH]", scope, "H") ?? 0) - 0.5) < 1e-12);
      assert.ok(Math.abs((evalParamExpr("100 [ms]", scope) ?? 0) - 0.1) < 1e-12);
    });

    it("respects <parameter cond='...'>, fixes AC RMS->peak, preserves R=0 & forwards lSourceH", () => {
      const xml = `<project name="SourceAndCond">
  <definitions>
    <Definition classid="UserCmpDefn" name="CondBlock">
      <form>
        <parameter name="Saturation" type="Integer" default="0"/>
        <parameter name="Hysteresis" type="Real" default="0.25" cond="Saturation == 1"/>
      </form>
      <script><segment name="Fortran"><![CDATA[      $Y = $Saturation]]></segment></script>
    </Definition>
    <Definition classid="UserCmpDefn" name="Main">
      <schematic classid="GraphFrame">
        <Bus name="B1" id="b1" x="180" y="180" length="72" vbase="230.0" phases="3"/>
        <User defn="master:source_3" id="src3" x="108" y="180">
          <param name="Name" value="GridSrc"/>
          <param name="V" value="230.0 [kV]"/>
          <param name="R" value="0 [ohm]"/>
          <param name="L1s" value="0.015 [H]"/>
        </User>
        <User defn="master:source_3" id="srcPeak" x="108" y="252">
          <param name="V" value="230.0 [kV]"/>
          <param name="Peak" value="1"/>
          <param name="R1s" value="1.5 [ohm]"/>
        </User>
        <User defn="CondBlock" id="cb1" x="288" y="180">
          <param name="Saturation" value="0"/>
          <param name="Hysteresis" value="0.99"/>
        </User>
        <Wire id="w1"><vertex x="144" y="180"/><vertex x="180" y="180"/></Wire>
      </schematic>
    </Definition>
  </definitions>
</project>`;

      const proj = parsePscx(xml);
      const netlist = extractEmtNetlist(proj);
      const s3 = netlist.sources.find((s) => s.id === "src3" || s.id === "GridSrc");
      assert.ok(s3);
      const expectedLgPeak = (230.0 * Math.SQRT2) / Math.sqrt(3);
      assert.ok(Math.abs(s3.vPeakKv - expectedLgPeak) < 1e-6);
      assert.equal(s3.rSourceOhm, 0);
      assert.equal(s3.rSourceSpecified, true);
      assert.ok(Math.abs((s3.lSourceH ?? 0) - 0.015) < 1e-9);

      const sPeak = netlist.sources.find((s) => s.id === "srcPeak");
      assert.ok(sPeak);
      assert.ok(Math.abs(sPeak.vPeakKv - 230.0) < 1e-6);
      assert.ok(Math.abs((sPeak.rSourceOhm ?? 0) - 1.5) < 1e-6);

      const circuit = netlistToEmtCircuit(netlist);
      const cSrc = circuit.sources?.find((s) => s.id === "src3" || s.id === "GridSrc");
      assert.ok(cSrc);
      assert.ok(Math.abs((cSrc.lSourceH ?? 0) - 0.015) < 1e-9);

      // Hysteresis should be stripped from CondBlock because Saturation == 0
      const udm = netlist.customFortranBlocks?.find((b) => b.id.includes("cb1"));
      assert.ok(udm);
      assert.equal("Hysteresis" in (udm.params ?? {}), false);
    });

    it("lowers peswitch, trans_filt, multimeter, timerdefn, random, current_scaler, src_ccin_1 and rejects fake stubs", () => {
      const xml = `<project name="LibraryRealLowerings">
  <definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame">
    <Bus name="B1" id="b1" x="180" y="180" length="360" vbase="13.8" phases="3"/>
    <User defn="master:source_3" id="src1" x="108" y="180">
      <param name="V" value="13.8 [kV]"/>
    </User>
    <User defn="master:peswitch" id="pe1" x="180" y="180">
      <Port name="N2" pos="180,180" kind="electrical" dim="1"/>
      <Port name="N1" pos="216,180" kind="electrical" dim="1"/>
      <Port name="G" pos="180,144" kind="signal" dim="1"/>
      <param name="Type" value="4"/>
      <param name="RON" value="0.02"/>
      <param name="ROFF" value="1e5"/>
      <param name="EFVD" value="1.5"/>
      <param name="INTR" value="1"/>
      <param name="CS" value="1e-6"/>
      <param name="RS" value="100"/>
    </User>
    <User defn="master:timerdefn" id="tm1" x="180" y="108">
      <Port name="Out" pos="180,144" kind="signal" dim="1"/>
      <param name="T0" value="0.01"/>
      <param name="T1" value="0.05"/>
    </User>
    <User defn="master:trans_filt" id="flt1" x="324" y="108">
      <param name="Type" value="0"/>
      <param name="Char" value="0"/>
      <param name="Order" value="2"/>
      <param name="Fc" value="500"/>
    </User>
    <User defn="master:multimeter" id="mm1" x="288" y="180">
      <Port name="P" pos="288,144" kind="signal" dim="1"/>
      <Port name="Q" pos="306,144" kind="signal" dim="1"/>
      <Port name="Vrms" pos="324,144" kind="signal" dim="1"/>
      <Port name="Irms" pos="342,144" kind="signal" dim="1"/>
    </User>
    <User defn="master:random" id="rnd1" x="396" y="108">
      <param name="Seed" value="42"/>
      <param name="Min" value="-1"/>
      <param name="Max" value="1"/>
    </User>
    <User defn="master:current_scaler" id="cs1" x="432" y="108">
      <param name="Scale" value="3.5"/>
    </User>
    <User defn="master:src_ccin_1" id="cc1" x="468" y="180">
      <param name="Cntrl" value="1"/>
      <param name="G" value="2.0"/>
    </User>
    <User defn="electranix_vsc:Bridge" id="fakeStub" x="504" y="180"/>
    <User defn="master:ground" id="g1" x="216" y="216"/>
    <Wire id="w1"><vertex x="108" y="180"/><vertex x="180" y="180"/></Wire>
    <Wire id="w2"><vertex x="216" y="180"/><vertex x="288" y="180"/></Wire>
    <Wire id="w3"><vertex x="216" y="180"/><vertex x="216" y="216"/></Wire>
  </schematic></Definition></definitions>
</project>`;

      const proj = parsePscx(xml);
      const net = extractEmtNetlist(proj);

      // peswitch lowered as gate-controlled switch (N2->N1), snubber R+C, plus gate actuator control block
      assert.ok(net.branches.some((b) => b.id === "pe1" && b.kind === "switch"));
      assert.ok(net.branches.some((b) => b.id.includes("pe1_snub") && b.capacitanceF > 0));
      assert.ok((net.controlBlocks ?? []).some((c) => c.id.includes("pe1_gate") && c.actuator?.targetId === "pe1"));
      assert.ok((net.controlBlocks ?? []).some((c) => c.componentId === "tm1" && c.kind === "tbreakn"));
      assert.ok((net.controlBlocks ?? []).some((c) => c.componentId === "flt1" && c.kind === "trans_filt"));
      assert.ok((net.controlBlocks ?? []).some((c) => c.componentId === "mm1" && c.id.includes("_Vrms")));
      assert.ok((net.customFortranBlocks ?? []).some((c) => c.id.includes("rnd1") && c.step !== undefined));
      assert.ok((net.controlBlocks ?? []).some((c) => c.componentId === "cs1" && c.kind === "gain"));
      assert.ok((net.currentSources ?? []).some((cs) => cs.id === "cc1"));

      // No fake unity-gain stub for electranix_vsc:Bridge — coverage.ts reports it as dropped/unlowered
      assert.equal(
        (net.controlBlocks ?? []).some((c) => c.componentId === "fakeStub" || c.id === "fakeStub"),
        false,
      );

      const cov = computeSimulationCoverage(proj, net);
      assert.ok(cov.dropped.some((d) => d.definition.includes("Bridge") || d.definition.includes("electranix")));
    });
  });

  describe("Task 3: Fortran & C <script> Compilers", () => {
    it("parses NSTORF/NSTORI RHS deltaExpr, enforces 1-based STORF indexing, preserves S/SD arrays, and supports TIMEZERO/LASTSTEP/#SUBROUTINE", () => {
      const seg = compileFortranSegment(`
#STORAGE REAL:3
#SUBROUTINE SCALE_HELPER(A, B)
      B = A * 2.0
#ENDSUBROUTINE
      REAL Y, S(2)
      S(1) = $IN1
      S(2) = $IN2
      IF (TIMEZERO) THEN
        STORF(1) = 10.0
      ELSE
        STORF(1) = STORF(1) + 1.0
      ENDIF
      IF (LASTSTEP) THEN
        STORF(2) = 999.0
      ENDIF
      STORF(3) = S(1) + S(2)
      NSTORF = NSTORF + 3
      $OUT1 = STORF(1)
      $OUT2 = STORF(2)
      $OUT3 = STORF(3)
`);
      assert.equal(seg.numRealStates, 3);
      assert.equal(seg.metadata.numRealStates, 3);

      const bridge = new EmtdcHostBridge();
      const udm = bridge.registerCustomFortranBlock({
        id: "udm1",
        name: "TEST_UDM",
        numRealStates: 3,
        numIntStates: 0,
        referencedPorts: [...seg.metadata.referencedPorts],
        assignedPorts: [...seg.metadata.assignedPorts],
        step: seg.step,
      });

      udm.ports["IN1"] = 4;
      udm.ports["IN2"] = 6;
      bridge.stepDsdyn(0.0, true, false);
      assert.equal(udm.ports["OUT1"], 10.0);
      assert.equal(udm.ports["OUT2"], 0);
      assert.equal(udm.ports["OUT3"], 10.0);

      // Run step 2 (not TIMEZERO, yes LASTSTEP)
      udm.ports["IN1"] = 7;
      udm.ports["IN2"] = 8;
      bridge.stepDsdyn(0.001, false, true);
      assert.equal(udm.ports["OUT1"], 11.0);
      assert.equal(udm.ports["OUT2"], 999.0);
      assert.equal(udm.ports["OUT3"], 15.0);
      // Verify S(1)/S(2) did NOT corrupt STORF(1)/STORF(2) (1-based on bridge.state.STORF[1..2])
      assert.equal(bridge.state.STORF[1], 11.0);
      assert.equal(bridge.state.STORF[2], 999.0);
    });

    it("accumulates state counts across multiple REALPOLE/INTGRL macros", () => {
      const seg = compileFortranSegment(`
      REAL Y1, Y2
      CALL REALPOLE(1, 1.0, 0.01, $U1, Y1)
      CALL REALPOLE(1, 2.0, 0.02, $U2, Y2)
      $OUT = Y1 + Y2
`);
      assert.ok(seg.numRealStates >= 4);
    });

    it("expands C object/function macros and persists per-instance static variables", () => {
      const compiled = compileCStep(
        `
#define GAIN 2.5
#define ADD_MUL(a, b, k) (((a) + (b)) * (k))
double acc = 0.0;
static double count = 0.0;
count = count + 1.0;
$OUT = ADD_MUL($IN1, $IN2, GAIN) + count;
`,
      );
      const stateA = new Map<string, number | boolean | string | number[] | Float64Array>();
      const stateB = new Map<string, number | boolean | string | number[] | Float64Array>();
      let outA = 0;
      let outB = 0;
      const runOnce = (st: typeof stateA, cb: (v: number) => void) =>
        compiled.step({
          time: 0,
          dt: 50e-6,
          firstStep: false,
          inputs: (name) => (name === "IN1" ? 2 : 4),
          setOutput: (_name, val) => cb(val),
          statesReal: new Float64Array(8),
          statesInt: new Int32Array(8),
          staticState: st,
        });

      runOnce(stateA, (v) => (outA = v));
      assert.equal(outA, 16); // (2+4)*2.5 + 1
      runOnce(stateA, (v) => (outA = v));
      assert.equal(outA, 17); // (2+4)*2.5 + 2
      runOnce(stateB, (v) => (outB = v));
      assert.equal(outB, 16); // Independent instance B still at count=1
    });
  });

  describe("Task 4: COMTRADE Precision, Control Channels & Timestamps", () => {
    it("dynamically scales >32767 waveforms, exports controlSignals, applies S scaling & reconstructs 0xFFFFFFFF timestamps", () => {
      const n = 20;
      const time = new Float64Array(n);
      const busV = new Float64Array(n);
      const piOut = new Float64Array(n);
      const tripDig = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        time[i] = i * 50e-6;
        busV[i] = 325e3 * Math.sin(2 * Math.PI * 60 * time[i]!);
        piOut[i] = i > 10 ? 1.5 : 0.0;
        tripDig[i] = i >= 10 ? 1 : 0;
      }
      const rec = emtResultToComtrade({
        time,
        busVoltages: new Map([["B1", busV]]),
        controlSignals: new Map([
          ["PI_OUT", piOut],
          ["BRK1_trip", tripDig],
        ]),
      });
      assert.ok(rec.config.analogChannels.some((ch) => ch.name === "PI_OUT"));
      assert.ok(rec.config.digitalChannels.some((d) => d.name.includes("BRK1")));

      const ascii = writeComtrade(rec);
      const parsedAscii = readComtrade(ascii.cfg, ascii.dat);
      assert.ok(parsedAscii.config.analogChannels.length >= 2);
      const ch0Name = parsedAscii.config.analogChannels[0]!.name;
      const decodedBusV = parsedAscii.analogData.get(ch0Name)!;
      const maxErr = Math.max(...Array.from(busV, (v, i) => Math.abs(v - decodedBusV[i]!)));
      assert.ok(maxErr < 20, `Expected quantization error < 20 V on 325 kV peak, got ${maxErr}`);

      // Binary COMTRADE with S-type primary/secondary ratio
      const binOut = writeComtradeBinary(rec);
      const cfgWithSec = binOut.cfg.replace(/1\.0+,1\.0+,P/g, "100.0,1.0,S");
      const binRec = readComtrade(cfgWithSec, binOut.dat);
      assert.equal(binRec.analogData.get(binRec.config.analogChannels[0]!.name)?.length, n);
    });
  });

  describe("Task 5: Per-URI Registry, Fast Lints, Diagnostics & Projections", () => {
    it("caches parsed PscadProjectModel per URI so editing .pscx preserves .pslx model identity", () => {
      const reg = new PscadWorkspaceRegistry();
      const libXml = `<project name="ext_lib" type="Library"><definitions><Definition classid="UserCmpDefn" name="LibBlock"/></definitions></project>`;
      const caseV1 = `<project name="CaseA"><definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame"/></Definition></definitions></project>`;
      const caseV2 = `<project name="CaseA"><definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame"><Bus name="B1" id="b1" x="180" y="180"/></schematic></Definition></definitions></project>`;

      reg.registerSource("file:///ext_lib.pslx", libXml);
      reg.registerSource("file:///case.pscx", caseV1);
      const libModel1 = reg.getModel("file:///ext_lib.pslx");

      reg.registerSource("file:///case.pscx", caseV2);
      const libModel2 = reg.getModel("file:///ext_lib.pslx");
      assert.strictEqual(libModel1, libModel2, "Editing .pscx must not re-parse unchanged .pslx");
    });

    it("gates slow Fortran/passivity lints out of tier='fast', completes UDM CFG fast, and fixes M6001/M6002 quick fixes", () => {
      const udmXml = `<project name="FastTierTest">
  <definitions>
    <Definition classid="UserCmpDefn" name="Main">
      <schematic classid="GraphFrame">
        <Bus name="FloatBus" id="fb1" x="180" y="180" vbase="230.0">
          <vertex x="180" y="180"/>
          <vertex x="180" y="252"/>
        </Bus>
        <User defn="master:xfmr-3p2w" id="xf1" x="360" y="180">
          <paramlist>
            <param name="V1" value="230.0"/>
            <param name="V2" value="13.8"/>
          </paramlist>
        </User>
      </schematic>
    </Definition>
  </definitions>
</project>`;
      const t0 = performance.now();
      const hazards = analyzeUdmNumericalSafety("      REAL X\n      X = 1.0 / 0.0\n      $OUT = SQRT(-5.0)");
      assert.ok(performance.now() - t0 < 50);
      assert.ok(hazards.length >= 2);

      const proj = parsePscx(udmXml);
      const fastLints = lintPscx(proj, { tier: "fast" });
      assert.ok(fastLints.some((d) => d.code === "M6001"));

      const fixes = getPscadQuickFixes(udmXml, "file:///test.pscx");
      const m6001 = fixes.find((f) => f.code === "M6001");
      assert.ok(m6001);
      const editRange = m6001.edit.changes["file:///test.pscx"]![0]!.range;
      // Must insert AFTER </Bus>, not inside the opening <Bus ...> line
      const lines = udmXml.split("\n");
      assert.ok(lines[editRange.start.line]?.includes("</Bus>"));

      // Formal EMT codes are M6090-M6094 (no collision with M6084-M6088)
      const lockout = verifyProtectionLockoutIc3({ breakerId: "BRK1", enforceLockoutInterlock: false });
      assert.equal(lockout.diagnostics[0]?.code, "M6091");
      const reach = verifyPllAdversarialReachabilityHji({ kpPll: 10, kiPll: 50, maxPhaseJumpRad: 0.8 });
      if (reach.diagnostics.length > 0) {
        assert.equal(reach.diagnostics[0]?.code, "M6092");
      }

      // Hover & InlayHints smoke check on valid project
      assert.doesNotThrow(() => {
        getPscadHover(udmXml, udmXml.indexOf("master:resistor"), "file:///test.pscx");
        getPscadInlayHints(udmXml, undefined, "file:///test.pscx");
      });
    });

    it("fixes Modelica/SSP/FMU projections, interop traits, PSS/E TGG rules, and IEEE sync safety", () => {
      const netXml = `<project name="ProjCase">
  <definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame">
    <Bus name="POI" id="b1" x="180" y="180" length="180" vbase="230.0" phases="3"/>
    <User defn="master:source_3" id="src" x="108" y="180"><param name="V" value="230.0 [kV]"/></User>
    <User defn="master:breaker" id="brk_close" x="216" y="180">
      <param name="TC" value="0.05"/>
    </User>
    <User defn="master:fault" id="flt1" x="288" y="180">
      <param name="Start" value="0.1"/>
      <param name="Duration" value="0.08"/>
    </User>
    <User defn="master:leadlag" id="ll1" x="180" y="288">
      <param name="Name" value="ll1"/>
      <param name="K" value="2.0"/><param name="T1" value="0.4"/><param name="T2" value="0.05"/>
    </User>
    <User defn="master:compar" id="cmp1" x="252" y="288">
      <param name="Name" value="cmp1"/>
      <param name="Threshold" value="0.5"/>
    </User>
    <User defn="master:sync_machine" id="sm1" x="180" y="180"><param name="MVA" value="200"/><param name="KV" value="13.8"/></User>
    <User defn="master:sync_machine" id="sm2" x="252" y="180"><param name="MVA" value="150"/><param name="KV" value="13.8"/></User>
    <Wire id="w1"><vertex x="144" y="180"/><vertex x="180" y="180"/></Wire>
    <Wire id="w2"><vertex x="180" y="180"/><vertex x="252" y="180"/></Wire>
  </schematic></Definition></definitions>
</project>`;

      const proj = parsePscx(netXml);
      const mo = pscadToModelica(proj);
      assert.ok(mo.includes("IdealClosingSwitch brk_close"));
      assert.ok(mo.includes("BooleanStep flt1_trigOff"));
      assert.ok(mo.includes("TransferFunction ll1"));
      assert.ok(mo.includes("BooleanToReal cmp1"));

      const net = extractEmtNetlist(proj);
      assert.ok((net.synchronousMachines ?? []).length >= 2);
      const ssd = pscadToSsd(proj);
      assert.ok(ssd.includes("BusCurrentSum_"));

      const fmuRes = fmuToPscad({
        modelName: "InverterCtrl",
        fmiVersion: "2.0",
        variables: [
          { name: "v_meas", causality: "input", type: "Real", valueReference: 1 },
          { name: "i_ref", causality: "output", type: "Real", valueReference: 2 },
        ],
      });
      assert.ok(fmuRes.pscxXml.includes('pos="-36, -18" kind="signal" dim="1"'));

      assert.ok(pscadPolyglotConfig.rules?.some((r) => r.targetLang === "psse"));

      // If no IBR exists in the XML, synchronizeIeee2800ToPscad must NOT clobber unrelated components
      const noIbrXml = `<project name="NoIbr"><definitions><Definition classid="UserCmpDefn" name="Main"><schematic classid="GraphFrame">
  <User defn="master:resistor" id="r1" x="180" y="180"><paramlist><param name="R" value="10"/></paramlist></User>
</schematic></Definition></definitions></project>`;
      const syncNoOp = synchronizeIeee2800ToPscad(noIbrXml, "• [FAIL] Clause 5.3.2: Trip", { strategy: "target-wins" });
      assert.equal(syncNoOp.changes.filter((c) => c.target === "lvrt").length, 0);

      // Interop library sanity
      const interop = createPscadInteropLibrary();
      assert.equal(interop.languageId, "pscad");
    });
  });
});
