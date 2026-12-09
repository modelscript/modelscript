// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executePythonPsspyScript, generatePyodidePsspyBridgeCode, PsspySession } from "../src/psspy-shim.js";

const MESHED_3BUS_RAW = `0, 100.0, 33, 0, 1, 60.0 /
PSSPY SHIM 3-BUS TEST CASE
DYNAMIC WORKFLOW & MULTI-EVENT VALIDATION
   1, 'GEN1_BUS    ', 230.0000, 3,    1,    1,   1, 1.03000,   0.0000 /
   2, 'GEN2_BUS    ', 230.0000, 2,    1,    1,   1, 1.02000,  -1.0000 /
   3, 'LOAD_BUS    ', 230.0000, 1,    1,    1,   1, 1.00000,  -3.0000 /
0 / END OF BUS DATA, BEGIN LOAD DATA
   3, '1 ', 1,    1,    1,   150.000,    40.000,     0.000,     0.000,     0.000,     0.000,   1, 1, 0 /
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
   1, '1 ',   100.000,    20.000,   300.000,  -300.000, 1.03000,     0,   200.000, 0.00000, 0.20000, 0.00000, 0.00000, 1.00000, 1, 100.0,   250.000,    0.000 /
   2, '1 ',    80.000,    15.000,   200.000,  -200.000, 1.02000,     0,   150.000, 0.00000, 0.20000, 0.00000, 0.00000, 1.00000, 1, 100.0,   180.000,    0.000 /
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
   1,   2, '1 ', 0.00500, 0.05000, 0.02000,  300.00,  350.00,  400.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1,  10.00 /
   1,   3, '1 ', 0.00500, 0.05000, 0.02000,  300.00,  350.00,  400.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1,  10.00 /
   2,   3, '1 ', 0.00500, 0.05000, 0.02000,  300.00,  350.00,  400.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1,  10.00 /
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA, BEGIN AREA DATA
0 / END OF AREA DATA, BEGIN TWO-TERMINAL DC DATA
0 / END OF TWO-TERMINAL DC DATA, BEGIN VSC DC LINE DATA
0 / END OF VSC DC LINE DATA, BEGIN IMPEDANCE CORRECTION DATA
0 / END OF IMPEDANCE CORRECTION DATA, BEGIN MULTI-TERMINAL DC DATA
0 / END OF MULTI-TERMINAL DC DATA, BEGIN MULTI-SECTION LINE DATA
0 / END OF MULTI-SECTION LINE DATA, BEGIN ZONE DATA
0 / END OF ZONE DATA, BEGIN INTER-AREA TRANSFER DATA
0 / END OF INTER-AREA TRANSFER DATA, BEGIN OWNER DATA
0 / END OF OWNER DATA, BEGIN FACTS DEVICE DATA
0 / END OF FACTS DEVICE DATA, BEGIN SWITCHED SHUNT DATA
0 / END OF SWITCHED SHUNT DATA
Q
`;

const MESHED_3BUS_DYR = `
1 'GENCLS' 1 4.5 1.5 /
2 'GENCLS' 1 3.8 1.2 /
`;

describe("PsspySession high-frequency utility workflow APIs", () => {
  it("runs a complete TypeScript dynamic study: read -> fnsl -> cong/conl/ordr/fact/tysl -> dyre_new -> chsb -> strt_2 -> multi-event runs -> .out readback", () => {
    const sess = new PsspySession({
      "mesh3.raw": MESHED_3BUS_RAW,
      "mesh3.dyr": MESHED_3BUS_DYR,
    });

    assert.equal(sess.psseinit(50000), 0);
    assert.equal(sess.read(0, "mesh3.raw"), 0);

    const [pfErr, pfSol] = sess.fnsl([0, 0, 0, 1, 1, 0, 99, 0]);
    assert.equal(pfErr, 0);
    assert.equal(pfSol.converged, true);

    const [, vm3Pre] = sess.busdat(3, "PU");
    assert.ok(vm3Pre > 0.95 && vm3Pre < 1.05);

    // Dynamic prep sequence
    assert.equal(sess.cong(0), 0);
    assert.equal(sess.conl(0, 1, 1, [0, 0], [0.0, 100.0, 0.0, 100.0]), 0);
    assert.equal(sess.conl(0, 1, 2, [0, 0], [0.0, 100.0, 0.0, 100.0]), 0);
    assert.equal(sess.conl(0, 1, 3, [0, 0], [0.0, 100.0, 0.0, 100.0]), 0);
    assert.equal(sess.ordr(0), 0);
    assert.equal(sess.fact(), 0);
    assert.equal(sess.tysl(0), 0);

    assert.equal(sess.dynamicPrep.generatorsConverted, true);
    assert.equal(sess.dynamicPrep.loadsConverted, true);
    assert.equal(sess.dynamicPrep.matrixOrdered, true);
    assert.equal(sess.dynamicPrep.matrixFactorized, true);
    assert.equal(sess.dynamicPrep.networkSolved, true);

    // Verify ZIP conversion conserved total load at solved voltage
    const convertedLoad = sess.activeCase!.loads[0]!;
    assert.equal(convertedLoad.pl, 0);
    assert.equal(convertedLoad.ql, 0);
    assert.ok(Math.abs(convertedLoad.yp * vm3Pre * vm3Pre - 150.0) < 1e-3);
    assert.ok(Math.abs(-convertedLoad.yq * vm3Pre * vm3Pre - 40.0) < 1e-3);

    assert.equal(sess.dyre_new([1, 1, 1, 1], "mesh3.dyr"), 0);
    assert.equal(sess.chsb(0, 1, [-1, -1, -1, 1, 1, 0]), 0);
    assert.equal(sess.chsb(0, 1, [-1, -1, -1, 1, 13, 0]), 0);
    assert.equal(sess.getSelectedChannels().length, 2);
    assert.ok(sess.getSelectedChannels()[0]!.labels.includes("delta_Bus1_deg"));
    assert.ok(sess.getSelectedChannels()[1]!.labels.includes("Vm_Bus3_pu"));

    assert.equal(sess.strt_2([0, 0], "study.out"), 0);

    // Stage 1: Flat pre-fault run [0.0, 0.20]
    assert.equal(sess.run(0, 0.2, 1, 1, 1), 0);
    // Stage 2: Apply bolted 3-phase fault on bus 3 and run [0.20, 0.32]
    assert.equal(sess.dist_bus_fault(3, 1, 0.0, [0.0, -500.0]), 0);
    assert.equal(sess.run(0, 0.32, 1, 1, 1), 0);
    // Stage 3: Clear fault and run [0.32, 0.50]
    assert.equal(sess.dist_clear_fault(1), 0);
    assert.equal(sess.run(0, 0.5, 1, 1, 1), 0);
    // Stage 4: Trip branch 1-3 ckt '1' and run [0.50, 0.90]
    assert.equal(sess.dist_branch_trip(1, 3, "1"), 0);
    assert.equal(sess.run(0, 0.9, 1, 1, 1), 0);
    // Stage 5: Trip machine 2 and run [0.90, 1.20]
    assert.equal(sess.dist_machine_trip(2, "1"), 0);
    assert.equal(sess.run(0, 1.2, 1, 1, 1), 0);

    const out = sess.readOutChannels("study.out");
    assert.ok(out !== undefined, "Expected .out file to be written to virtualFiles");
    assert.ok(out.time.length >= 120);
    assert.ok(Math.abs(out.time[out.time.length - 1]! - 1.2) < 1e-4);

    // Ensure time array is strictly increasing
    for (let i = 1; i < out.time.length; i++) {
      assert.ok(out.time[i]! > out.time[i - 1]!, `Expected strictly increasing time at index ${i}`);
    }

    // Verify pre-fault voltage stays flat (~vm3Pre), faulted voltage drops sharply, and post-clear recovers
    const vm3Series = out.byName["Vm_Bus3_pu"]!;
    assert.ok(vm3Series instanceof Float64Array);
    const idxPre = Array.from(out.time).findIndex((t) => Math.abs(t - 0.15) < 0.005);
    const idxFault = Array.from(out.time).findIndex((t) => Math.abs(t - 0.25) < 0.005);
    const idxClear = Array.from(out.time).findIndex((t) => Math.abs(t - 0.45) < 0.005);
    assert.ok(idxPre >= 0 && idxFault >= 0 && idxClear >= 0);
    assert.ok(
      Math.abs(vm3Series[idxPre]! - vm3Pre) < 0.02,
      `Expected flat pre-fault voltage, got ${vm3Series[idxPre]}`,
    );
    assert.ok(vm3Series[idxFault]! < vm3Series[idxPre]! - 0.1, "Expected bus 3 voltage sag during fault");
    assert.ok(vm3Series[idxClear]! > vm3Series[idxFault]! + 0.1, "Expected bus 3 voltage recovery after clear");
  });

  it("executes full Python psspy script with dynamic prep, snap/rstr, change_channel_out_file, and multi-event timeline", () => {
    const pyScript = `
import psspy
psspy.psseinit(50000)
psspy.read(0, 'mesh3.raw')
psspy.fnsl([0, 0, 0, 1, 1, 0, 99, 0])
psspy.cong(0)
psspy.conl(0, 1, 1, [0, 0], [0.0, 100.0, 0.0, 100.0])
psspy.conl(0, 1, 2, [0, 0], [0.0, 100.0, 0.0, 100.0])
psspy.conl(0, 1, 3, [0, 0], [0.0, 100.0, 0.0, 100.0])
psspy.ordr(0)
psspy.fact()
psspy.tysl(0)
psspy.dyre_new([1, 1, 1, 1], 'mesh3.dyr')
psspy.chsb(0, 1, [-1, -1, -1, 1, 1, 0])
psspy.snap([-1, -1, -1, -1, -1], 'base.snp')
psspy.strt_2([0, 0], 'main.out')
psspy.run(0, 0.20, 1, 1, 1)
psspy.dist_bus_fault(3, 1, 0.0, [0.0, -500.0])
psspy.run(0, 0.32, 1, 1, 1)
psspy.dist_clear_fault(1)
psspy.run(0, 0.50, 1, 1, 1)
psspy.snap([-1, -1, -1, -1, -1], 'mid.snp')
psspy.dist_branch_trip(1, 3, '1')
psspy.run(0, 1.00, 1, 1, 1)
`;

    const sess = executePythonPsspyScript(pyScript, {
      "mesh3.raw": MESHED_3BUS_RAW,
      "mesh3.dyr": MESHED_3BUS_DYR,
    });

    assert.ok(sess.getFile("base.snp") instanceof Uint8Array);
    assert.ok(sess.getFile("mid.snp") instanceof Uint8Array);

    const mainOut = sess.readOutChannels("main.out");
    assert.ok(mainOut !== undefined);
    assert.ok(Math.abs(mainOut.time[mainOut.time.length - 1]! - 1.0) < 1e-4);

    // Restore from mid.snp (at t=0.50), redirect output file, and run without branch trip (trip machine instead)
    assert.equal(sess.rstr("mid.snp"), 0);
    assert.equal(sess.change_channel_out_file("alt_branch.out"), 0);
    assert.equal(sess.dist_machine_trip(2, "1"), 0);
    assert.equal(sess.run(0, 1.0, 1, 1, 1), 0);

    const altOut = sess.readOutChannels("alt_branch.out");
    assert.ok(altOut !== undefined);
    assert.ok(Math.abs(altOut.time[altOut.time.length - 1]! - 1.0) < 1e-4);

    // Pre-0.50 trajectory matches snapshot; post-0.50 trajectories diverge between branch-trip and machine-trip
    const idx045 = Array.from(mainOut.time).findIndex((t) => Math.abs(t - 0.45) < 0.005);
    const idx090 = Array.from(mainOut.time).findIndex((t) => Math.abs(t - 0.9) < 0.005);
    assert.ok(idx045 >= 0 && idx090 >= 0);
    const d1Main = mainOut.byName["delta_Bus1_deg"]!;
    const d1Alt = altOut.byName["delta_Bus1_deg"]!;
    assert.ok(Math.abs(d1Main[idx045]! - d1Alt[idx045]!) < 1e-6);
    assert.ok(Math.abs(d1Main[idx090]! - d1Alt[idx090]!) > 0.1, "Expected trajectories to diverge after t=0.50");

    // Restore base.snp onto a brand-new PsspySession and verify dyr/prep/channels are preserved
    const restoredSess = new PsspySession({ "base.snp": sess.getFile("base.snp")! });
    assert.equal(restoredSess.rstr("base.snp"), 0);
    assert.ok(restoredSess.activeCase?.dyr !== undefined);
    assert.equal(restoredSess.dynamicPrep.generatorsConverted, true);
    assert.equal(restoredSess.dynamicPrep.loadsConverted, true);
    assert.equal(restoredSess.getSelectedChannels().length, 1);
  });

  it("supports equipment modification APIs (bus_chng_3, machine_chng_2, branch_chng_2, load_chng_4) and _i/_f placeholders", () => {
    const pyScript = `
psspy.psseinit(50000)
psspy.read(0, 'mesh3.raw')
psspy.bus_chng_3(3, [_i, 2, 3, _i], [230.0, 1.01, -2.5], 'LOAD_NEW')
psspy.machine_chng_2(2, '1', [1], [95.0, 20.0, 220.0, -180.0, 1.03])
psspy.branch_chng_2(1, 3, '1', [1], [0.006, 0.06, 0.025, 320.0])
psspy.load_chng_4(3, '1', [1], [160.0, 45.0, 0.0, 0.0, 0.0, 0.0])
psspy.fnsl()
`;
    const sess = executePythonPsspyScript(pyScript, { "mesh3.raw": MESHED_3BUS_RAW });
    assert.equal(sess.lastPowerFlow?.converged, true);

    const bus3 = sess.activeCase!.buses.get(3)!;
    assert.equal(bus3.area, 2);
    assert.equal(bus3.zone, 3);
    assert.equal(bus3.name, "LOAD_NEW");

    const gen2 = sess.activeCase!.generators.find((g) => g.i === 2)!;
    assert.equal(gen2.pg, 95.0);
    assert.equal(gen2.vs, 1.03);

    const br13 = sess.activeCase!.branches.find((b) => b.i === 1 && b.j === 3)!;
    assert.equal(br13.r, 0.006);
    assert.equal(br13.x, 0.06);
    assert.equal(br13.rateA, 320.0);

    const load3 = sess.activeCase!.loads.find((l) => l.i === 3)!;
    assert.equal(load3.pl, 160.0);
    assert.equal(load3.ql, 45.0);

    // Direct TypeScript calls + error codes for missing elements / no active case
    const emptySess = new PsspySession();
    assert.equal(emptySess.cong(), 1);
    assert.equal(emptySess.conl(), 1);
    assert.equal(emptySess.ordr(), 1);
    assert.equal(emptySess.fact(), 1);
    assert.equal(emptySess.tysl(), 1);
    assert.equal(emptySess.chsb(), 1);
    assert.equal(emptySess.strt_2(), 1);
    assert.equal(emptySess.snap([-1, -1, -1, -1, -1], "x.snp"), 1);
    assert.equal(emptySess.rstr("missing.snp"), 1);
    assert.equal(emptySess.dist_branch_trip(1, 3, "1"), 1);
    assert.equal(emptySess.dist_machine_trip(2, "1"), 1);
    assert.equal(emptySess.bus_chng_3(3), 1);
    assert.equal(emptySess.branch_chng_2(1, 3), 1);

    assert.equal(sess.bus_chng_3(999, [1]), 2);
    assert.equal(sess.branch_chng_2(1, 999, "1"), 2);
    assert.equal(sess.dist_branch_trip(1, 999, "1"), 2);
    assert.equal(sess.dist_machine_trip(999, "1"), 2);
    assert.equal(sess.change_channel_out_file(""), 2);
  });

  it("includes all new dynamic prep, disturbance, snapshot, and chng APIs in Pyodide bridge code", () => {
    const bridge = generatePyodidePsspyBridgeCode();
    for (const api of [
      "cong",
      "conl",
      "ordr",
      "fact",
      "tysl",
      "strt_2",
      "change_channel_out_file",
      "chsb",
      "snap",
      "rstr",
      "dist_branch_trip",
      "dist_machine_trip",
      "bus_chng_3",
      "branch_chng_2",
      "machine_chng_2",
      "load_chng_4",
    ]) {
      assert.ok(bridge.includes(`"${api}"`), `Expected Pyodide bridge to expose ${api}`);
    }
  });
});
